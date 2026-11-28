import { prisma } from "@/server/db";
import { getEffectiveLdapConfig } from "@/server/auth/ldap-settings.service";
import { syncLdapUsers } from "./ldap-sync.service";

/**
 * همگام‌سازی زمان‌بندی‌شده‌ی LDAP — فراخوانی از worker tick.
 *
 * - فاصله‌ی پیش‌فرض: ۶ ساعت (360 دقیقه) — قابل تنظیم از SystemMeta ldap:<orgId>.syncIntervalMin
 * - فقط سازمان‌هایی که LDAP فعال دارند
 * - LDAP قطع → هیچ کاربری غیرفعال نمی‌شود (sync FAILED ثبت می‌شود، state قبلی حفظ)
 * - هیچ server ی که خاموش است sync نمی‌گیرد (Mode A پاک می‌ماند)
 */

const DEFAULT_INTERVAL_MIN = 360;

const orgsToCheck = async () =>
  prisma.systemMeta.findMany({ where: { key: { startsWith: "ldap:" } } });

export async function runScheduledLdapSyncIfDue(): Promise<string | undefined> {
  const metas = await orgsToCheck();
  for (const meta of metas) {
    const v = meta.value as Record<string, unknown>;
    if (v.enabled !== true) continue;
    const orgId = meta.key.slice("ldap:".length);

    // تنظیمات کامل است؟ (بدون url/baseDn/bindDn sync بی‌معناست)
    if (!v.url || !v.baseDn || !v.bindDn) continue;

    // فاصله‌ی تنظیم‌شده
    const intervalMin = Number(v.syncIntervalMin ?? DEFAULT_INTERVAL_MIN);
    if (!Number.isFinite(intervalMin) || intervalMin < 15) continue; // حداقل ۱۵ دقیقه

    // آخرین sync موفق/کلی
    const last = await prisma.ldapSyncRun.findFirst({
      where: { orgId, status: { in: ["SUCCESS", "PARTIAL"] } },
      orderBy: { startedAt: "desc" },
    });
    if (last && Date.now() - last.startedAt.getTime() < intervalMin * 60_000) continue;

    try {
      const result = await syncLdapUsers(orgId, { trigger: "scheduled" });
      console.log(
        `[worker] ldap sync (${orgId}): ${result.status} — created ${result.created}, updated ${result.updated}, disabled ${result.disabled}`,
      );
      return `${orgId}:${result.status}`;
    } catch (e) {
      const msg = (e as { code?: string; message?: string }).code;
      if (msg === "SYNC_IN_PROGRESS") continue; // جریان دیگر دارد می‌رود — طبیعی
      console.error(`[worker] ldap sync (${orgId}) failed:`, (e as Error).message);
      // خطا در run ثبت شده (FAILED) — کاربرها دست نمی‌خورند
    }
  }
  return undefined;
}

/** فاصله‌ی sync سازمان را ذخیره کن (پنل ادمین) */
export async function setLdapSyncInterval(orgId: string, intervalMin: number) {
  if (!Number.isFinite(intervalMin) || intervalMin < 15 || intervalMin > 10080) {
    throw new Error("فاصله‌ی همگام‌سازی باید بین ۱۵ دقیقه و ۱ هفته باشد");
  }
  const key = `ldap:${orgId}`;
  const row = await prisma.systemMeta.findUnique({ where: { key } });
  if (!row) throw new Error("ابتدا LDAP را فعال و ذخیره کنید");
  const v = row.value as Record<string, unknown>;
  await prisma.systemMeta.update({
    where: { key },
    data: { value: { ...v, syncIntervalMin: intervalMin } },
  });
}
