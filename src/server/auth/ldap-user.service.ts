import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "@/server/db";
import { HttpError } from "@/server/auth/session";
import type { LdapUserProfile } from "./ldap-client";

/**
 * Find existing user (by stable external identity → email) or auto-provision with EMPLOYEE role.
 * اکانتی که sync پس‌زمینه ساخته باید در اولین لاگین همان اکانت بازگردانده شود — نه اکانت دوم.
 */
export async function findOrProvisionLdapUser(
  profile: LdapUserProfile & { objectGUID?: string; entryUUID?: string; dn?: string },
  orgId: string,
) {
  const email = profile.email.toLowerCase();

  // ۱) کلید پایدار: اکانت sync شده با externalId — حتی اگر ایمیلش عوض شده باشد
  const externalId = profile.objectGUID
    ? `guid:${profile.objectGUID}`
    : profile.entryUUID
      ? `uuid:${profile.entryUUID}`
      : profile.dn
        ? `dn:${profile.dn}`
        : null;
  if (externalId) {
    const byExternal = await prisma.user.findUnique({
      where: { externalId },
      include: { roles: { include: { role: true } } },
    });
    if (byExternal) {
      // ایمیل دایرکتوری عوض شده → به‌روزش کن (auth مالکیت identity را دارد)
      if (byExternal.email !== email) {
        return prisma.user.update({
          where: { id: byExternal.id },
          data: { email },
          include: { roles: { include: { role: true } } },
        });
      }
      return byExternal;
    }
  }

  const existing = await prisma.user.findUnique({
    where: { email },
    include: { roles: { include: { role: true } } },
  });

  if (existing) {
    if (!existing.isActive) {
      throw new HttpError(401, "حساب کاربری غیرفعال است", "ACCOUNT_DISABLED");
    }
    if (existing.orgId && existing.orgId !== orgId && !existing.isSuperAdmin) {
      throw new HttpError(401, "ایمیل، شماره موبایل یا رمز عبور اشتباه است", "BAD_CREDENTIALS");
    }

    // احراز هویت LDAP موفق — پیوند identity روی اکانت (بدون دست‌زدن به نقش‌ها/رمز محلی)
    const ldapOwned = existing.authProvider === "LDAP" || Boolean(existing.externalId);

    const needsUpdate =
      !ldapOwned ||
      existing.fullName !== profile.fullName ||
      (profile.jobTitle && existing.jobTitle !== profile.jobTitle) ||
      (profile.department && existing.department !== profile.department) ||
      (externalId && existing.externalId !== externalId);

    if (needsUpdate) {
      return prisma.user.update({
        where: { id: existing.id },
        data: {
          ...(externalId ? { externalId, authProvider: "LDAP" as const } : {}),
          fullName: profile.fullName,
          ...(profile.jobTitle ? { jobTitle: profile.jobTitle } : {}),
          ...(profile.department ? { department: profile.department } : {}),
        },
        include: { roles: { include: { role: true } } },
      });
    }

    return existing;
  }

  const employeeRole = await prisma.role.findUnique({ where: { key: "EMPLOYEE" } });
  if (!employeeRole) {
    throw new HttpError(500, "نقش EMPLOYEE در سیستم یافت نشد", "ROLE_MISSING");
  }

  const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);

  const user = await prisma.user.create({
    data: {
      email,
      fullName: profile.fullName,
      jobTitle: profile.jobTitle ?? null,
      department: profile.department ?? null,
      passwordHash,
      orgId,
      ...(externalId ? { externalId, authProvider: "LDAP" } : {}),
      roles: { create: [{ roleId: employeeRole.id }] },
    },
    include: { roles: { include: { role: true } } },
  });

  await prisma.personDirectory
    .upsert({
      where: { userId: user.id },
      update: {
        name: user.fullName,
        email: user.email,
        jobTitle: user.jobTitle,
        kind: "INTERNAL",
        orgId,
      },
      create: {
        orgId,
        name: user.fullName,
        kind: "INTERNAL",
        email: user.email,
        jobTitle: user.jobTitle,
        userId: user.id,
      },
    })
    .catch(() => {});

  return user;
}
