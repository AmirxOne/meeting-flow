import { prisma } from "@/server/db";
import { HttpError } from "@/server/auth/session";
import { getEffectiveLdapConfig } from "@/server/auth/ldap-settings.service";
import { createLdapClient } from "@/server/auth/ldap-client";
import type { LdapClient, LdapUserProfile } from "@/server/auth/ldap-client";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

/**
 * همگام‌سازی کاربران LDAP/AD با دیتابیس محلی.
 *
 * اصول (طبق spec):
 * - idempotent — اجرای مجدد همان نتیجه را می‌دهد؛ بدون تکرار اکانت
 * - کلید پایدار: objectGUID/entryUUID (externalId)، نه ایمیل
 * - اکانت local هرگز خودکار به LDAP تبدیل/merge نمی‌شود (تلفیق فقط با ایمیلِ دقیقاً منطبق و externalId خالی)
 * - کاربر غیرفعال در دایرکتوری → isActive=false (حذف فیزیکی هرگز)
 * - قطعی سرور LDAP → کاربرها دست نمی‌خورند (فقط sync FAILED ثبت می‌شود)
 * - قفل هم‌زمانی: یک RUNNING در هر لحظه — sync جدید رد می‌شود
 */

export interface LdapSyncStats {
  runId: string;
  status: "SUCCESS" | "FAILED" | "PARTIAL";
  eligibleCount: number;
  created: number;
  updated: number;
  disabled: number;
  reactivated: number;
  skipped: number;
  failed: number;
  error?: string;
}

/** شناسه‌ی پایدار: AD=objectGUID، LDAP=entryUUID، fallback: DN-derived hash */
function stableExternalId(profile: LdapUserProfile & { dn?: string; objectGUID?: string; entryUUID?: string }): string {
  if (profile.objectGUID) return `guid:${profile.objectGUID}`;
  if (profile.entryUUID) return `uuid:${profile.entryUUID}`;
  if (profile.dn) return `dn:${profile.dn}`;
  // fallback نهایی — ایمیل + نام (برای mock/AD بدون GUID قابل قبول؛ sync بعدی با همان کلید همان کاربر را می‌یابد)
  return `email:${(profile.email || profile.fullName).toLowerCase()}`;
}

/** رکورد دایرکتوری PeoplePicker را با اکانت هم‌راستا کن (idempotent upsert). */
async function syncDirectoryEntry(
  userId: string,
  orgId: string,
  email: string,
  fullName: string,
  jobTitle?: string | null,
) {
  const existing = await prisma.personDirectory.findUnique({ where: { userId } }).catch(() => null);
  if (existing) {
    if (existing.name !== fullName || existing.email !== email || existing.jobTitle !== (jobTitle ?? existing.jobTitle)) {
      await prisma.personDirectory.update({
        where: { id: existing.id },
        data: { name: fullName, email, ...(jobTitle ? { jobTitle } : {}), kind: "INTERNAL" },
      }).catch(() => {});
    }
    return;
  }
  // با ایمیل هم هست؟ (رکورد بدون userId قبلی) — پیوند بده
  const byEmail = email
    ? await prisma.personDirectory.findFirst({ where: { orgId, email } }).catch(() => null)
    : null;
  if (byEmail) {
    await prisma.personDirectory.update({
      where: { id: byEmail.id },
      data: { userId, name: fullName, kind: "INTERNAL", ...(jobTitle ? { jobTitle } : {}) },
    }).catch(() => {});
    return;
  }
  await prisma.personDirectory.create({
    data: { orgId, userId, name: fullName, email, kind: "INTERNAL", ...(jobTitle ? { jobTitle } : {}) },
  }).catch(() => {});
}

export interface SyncLdapOptions {
  trigger?: "initial" | "scheduled" | "manual";
  /** override client (تست‌ها) */
  client?: LdapClient;
}

export async function syncLdapUsers(orgId: string, opts: SyncLdapOptions = {}): Promise<LdapSyncStats> {
  const cfg = await getEffectiveLdapConfig(orgId).catch(() => null);
  if (!cfg?.enabled || !cfg.url || !cfg.baseDn || !cfg.bindDn) {
    throw new HttpError(400, "LDAP فعال یا کامل تنظیم نشده است", "LDAP_DISABLED");
  }

  // قفل هم‌زمانی — RUNNING فعال؟
  const running = await prisma.ldapSyncRun.findFirst({
    where: { orgId, status: "RUNNING", startedAt: { gt: new Date(Date.now() - 30 * 60 * 1000) } },
  });
  if (running) {
    throw new HttpError(409, "همگام‌سازی دیگری در حال اجراست", "SYNC_IN_PROGRESS");
  }

  const run = await prisma.ldapSyncRun.create({
    data: { orgId, trigger: opts.trigger ?? "scheduled", status: "RUNNING" },
  });

  try {
    const client = opts.client ?? createLdapClient({
      url: cfg.url, baseDn: cfg.baseDn, bindDn: cfg.bindDn,
      bindPassword: cfg.bindPassword, userFilter: cfg.userFilter,
      tlsRejectUnauthorized: cfg.tlsRejectUnauthorized,
    });

    const profiles = await client.listUsers(1000);

    const stats = { created: 0, updated: 0, disabled: 0, reactivated: 0, skipped: 0, failed: 0 };

    // اکانت‌های LDAPِ فعلی این org — برای disabled detection
    const existingLdapUsers = await prisma.user.findMany({
      where: { orgId, authProvider: "LDAP" },
      select: { id: true, externalId: true, isActive: true },
    });
    const seenExternalIds = new Set<string>();

    for (const profile of profiles) {
      const email = (profile.email ?? "").toLowerCase();
      const name = profile.fullName?.trim() ?? "";
      if (!email || !name) { stats.skipped++; continue; }

      const externalId = stableExternalId(profile as never);
      seenExternalIds.add(externalId);

      try {
        // ۱) با externalId (کلید اصلی — تغییر ایمیل هم پوشش داده می‌شود)
        const byExternal = externalId
          ? await prisma.user.findUnique({ where: { externalId } })
          : null;

        // ۲) با ایمیل — فقط اگر اکانت local است و هنوز externalId ندارد (taming coexistence)
        const byEmail = email ? await prisma.user.findUnique({ where: { email } }) : null;

        if (byExternal && byExternal.orgId === orgId) {
          // update — فقط فیلدهای متعلق به دایرکتوری
          const needsUpdate =
            byExternal.fullName !== name ||
            byExternal.email !== email ||
            (profile.jobTitle && byExternal.jobTitle !== profile.jobTitle) ||
            (profile.department && byExternal.department !== profile.department) ||
            !byExternal.isActive;
          if (needsUpdate) {
            await prisma.user.update({
              where: { id: byExternal.id },
              data: {
                fullName: name,
                ...(profile.jobTitle ? { jobTitle: profile.jobTitle } : {}),
                ...(profile.department ? { department: profile.department } : {}),
                // حساب دایرکتوری فعال است → حساب محلی هم فعال
                ...(byExternal.isActive ? {} : { isActive: true }),
                email,
                ldapSyncedAt: new Date(),
              },
            });
            if (!byExternal.isActive) stats.reactivated++; else stats.updated++;
          } else {
            // فقط مهر زمانی — بدون write اضافی فقط اگر بیشتر از یک ساعت گذشته
            if (!byExternal.ldapSyncedAt || Date.now() - byExternal.ldapSyncedAt.getTime() > 3600_000) {
              await prisma.user.update({ where: { id: byExternal.id }, data: { ldapSyncedAt: new Date() } });
            }
            // دایرکتوری (PeoplePicker) — حتی وقتی خود user تغییری نکرده
            await syncDirectoryEntry(byExternal.id, orgId, email, name, profile.jobTitle ?? null);
          }
        } else if (byEmail && byEmail.orgId === orgId && !byEmail.isSuperAdmin && (
          // اکانت local بدون پیوند → link
          (byEmail.authProvider === "LOCAL" && !byEmail.externalId) ||
          // اکانت LDAP قبلی که GUID دایرکتوری عوض شده (حذف/ساخت مجدد) → همان اکانت، identity جدید
          (byEmail.authProvider === "LDAP" && byEmail.externalId && byEmail.externalId !== externalId)
        )) {
          // اکانت local با همان ایمیل → فقط پیوند identity، بدون دست‌زدن به رمز/نقش
          await prisma.user.update({
            where: { id: byEmail.id },
            data: {
              authProvider: "LDAP",
              externalId,
              fullName: name,
              email,
              ...(profile.jobTitle ? { jobTitle: profile.jobTitle } : {}),
              ...(profile.department ? { department: profile.department } : {}),
              ldapSyncedAt: new Date(),
              ...(byEmail.isActive ? {} : { isActive: true }),
            },
          });
          await syncDirectoryEntry(byEmail.id, orgId, email, name, profile.jobTitle ?? null);
          if (!byEmail.isActive) stats.reactivated++; else stats.updated++;
        } else if (byEmail && byEmail.orgId !== orgId && !byEmail.isSuperAdmin) {
          // ایمیل در سازمان دیگر — skip، هرگز merge بین سازمان‌ها
          stats.skipped++;
        } else {
          // create — رمز تصادفی (لاگین واقعی از LDAP می‌آید؛ رمز محلی هرگز استفاده نمی‌شود)
          const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
          const employeeRole = await prisma.role.findUnique({ where: { key: "EMPLOYEE" } });
          const created = await prisma.user.create({
            data: {
              email,
              fullName: name,
              jobTitle: profile.jobTitle ?? null,
              department: profile.department ?? null,
              passwordHash,
              orgId,
              authProvider: "LDAP",
              externalId,
              ldapSyncedAt: new Date(),
              ...(employeeRole ? { roles: { create: [{ roleId: employeeRole.id }] } } : {}),
            },
          });
          // برای PeoplePicker و همه‌ی ماژول‌های انتخاب کاربر
          await syncDirectoryEntry(created.id, orgId, email, name, profile.jobTitle ?? null);
          stats.created++;
        }
      } catch (e) {
        // خطای رکورد واحد — ادامه بده (PARTIAL)
        stats.failed++;
        console.error("[ldap-sync] record failed:", email, (e as Error).message);
      }
    }

    // غیرفعال‌سازی: کاربر LDAP که دایرکتوری دیگر نمی‌بیند (اگر sync کامل و موفق بود)
    const gone = existingLdapUsers.filter(
      (u) => u.isActive && u.externalId && !seenExternalIds.has(u.externalId),
    );
    for (const u of gone) {
      await prisma.user.update({
        where: { id: u.id },
        data: { isActive: false },
      });
      stats.disabled++;
    }

    const status: LdapSyncStats["status"] =
      stats.failed > 0 ? "PARTIAL" : "SUCCESS";

    const finished = await prisma.ldapSyncRun.update({
      where: { id: run.id },
      data: {
        status,
        finishedAt: new Date(),
        eligibleCount: profiles.length,
        ...stats,
      },
    });
    return { runId: run.id, status, eligibleCount: profiles.length, ...stats };
  } catch (e) {
    // خطای کلان (اتصال/…) — هیچ کاربری غیرفعال نشده؛ وضعیت فقط ثبت می‌شود
    await prisma.ldapSyncRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        error: (e as Error).message.slice(0, 300),
      },
    }).catch(() => {});
    throw e;
  }
}

/** آخرین sync های موفق/کلی برای پنل */
export async function getLdapSyncHistory(orgId: string, take = 10) {
  const runs = await prisma.ldapSyncRun.findMany({
    where: { orgId },
    orderBy: { startedAt: "desc" },
    take,
    select: {
      id: true, trigger: true, status: true, startedAt: true, finishedAt: true,
      error: true, eligibleCount: true, created: true, updated: true,
      disabled: true, reactivated: true, skipped: true, failed: true,
    },
  });
  const lastSuccess = runs.find((r) => r.status === "SUCCESS" || r.status === "PARTIAL");
  return {
    runs,
    lastSuccessAt: lastSuccess?.finishedAt ?? null,
    lastAttemptAt: runs[0]?.startedAt ?? null,
    lastStatus: runs[0]?.status ?? null,
  };
}
