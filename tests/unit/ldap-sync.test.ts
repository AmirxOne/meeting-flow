import { describe, it, expect, vi, beforeEach } from "vitest";
import { syncLdapUsers } from "@/server/services/ldap-sync.service";
import { MockLdapClient } from "@/server/auth/ldap-client";
import type { PrismaClient } from "@prisma/client";

// prisma mock — فقط متدهایی که سرویس لمس می‌کند
vi.mock("@/server/db", () => {
  const prisma = {
    ldapSyncRun: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    role: { findUnique: vi.fn() },
    personDirectory: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), upsert: vi.fn() },
    systemMeta: { findMany: vi.fn(), findUnique: vi.fn() },
  };
  return { prisma };
});

vi.mock("@/server/auth/ldap-settings.service", () => ({
  getEffectiveLdapConfig: vi.fn(async () => ({
    enabled: true,
    url: "ldap://test",
    baseDn: "dc=test,dc=com",
    bindDn: "cn=svc",
    bindPassword: "pw",
    userFilter: "(mail={{email}})",
    tlsRejectUnauthorized: true,
    autoProvision: true,
  })),
}));

// syncLdapUsers client override دارد — createLdapClient import نمی‌شود اگر client بدهیم
vi.mock("@/server/auth/ldap-client", async () => {
  const actual = await vi.importActual("@/server/auth/ldap-client");
  return actual;
});

import { prisma } from "@/server/db";

const ORG = "org-1";

function mockRun() {
  const run = { id: "run-1", status: "RUNNING", startedAt: new Date() };
  (prisma.ldapSyncRun.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.ldapSyncRun.create as ReturnType<typeof vi.fn>).mockResolvedValue(run);
  (prisma.ldapSyncRun.update as ReturnType<typeof vi.fn>).mockImplementation(
    async (args: { data: Record<string, unknown> }) => ({ id: "run-1", ...args.data }),
  );
  return run;
}

const userStore = () => (prisma.user as unknown) as {
  findUnique: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
  create: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  (prisma.role.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "role-emp", key: "EMPLOYEE" });
  (prisma.personDirectory.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.personDirectory.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  (prisma.personDirectory.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "dir-1" });
  (prisma.personDirectory.update as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "dir-1" });
});

describe("LDAP sync — provisioning", () => {
  it("creates users without login, with stable externalId", async () => {
    mockRun();
    const u = userStore();
    u.findUnique.mockResolvedValue(null); // هیچ اکانتی نیست
    u.findMany.mockResolvedValue([]); // هیچ LDAP user فعلی
    u.create.mockImplementation(async (args: { data: { externalId: string } }) => ({ id: "new-1", ...args.data }));

    const client = new MockLdapClient({
      "a@corp.com": { password: "x", profile: { email: "a@corp.com", fullName: "الف", objectGUID: "guid-1" } },
      "b@corp.com": { password: "x", profile: { email: "b@corp.com", fullName: "ب", objectGUID: "guid-2" } },
    });

    const r = await syncLdapUsers(ORG, { client });
    expect(r.status).toBe("SUCCESS");
    expect(r.created).toBe(2);
    expect(u.create).toHaveBeenCalledTimes(2);
    // externalId پایدار guid:
    expect(u.create.mock.calls[0][0].data.externalId).toBe("guid:guid-1");
    expect(u.create.mock.calls[0][0].data.authProvider).toBe("LDAP");
  });

  it("idempotent — second run does not recreate", async () => {
    mockRun();
    const u = userStore();
    // اکانت guid:guid-1 هست و تازه sync شده
    u.findUnique.mockImplementation(async (args: { where: { externalId?: string } }) => {
      if (args.where.externalId === "guid:guid-1") {
        return {
          id: "u1", orgId: ORG, authProvider: "LDAP", externalId: "guid:guid-1",
          email: "a@corp.com", fullName: "الف", jobTitle: null, department: null,
          isActive: true, ldapSyncedAt: new Date(), roles: [],
        };
      }
      return null;
    });
    u.findMany.mockResolvedValue([
      { id: "u1", externalId: "guid:guid-1", isActive: true },
    ]);
    u.update.mockImplementation(async (args: { data: Record<string, unknown>; where: { id: string } }) => ({
      id: args.where.id, ...args.data,
    }));

    const client = new MockLdapClient({
      "a@corp.com": { password: "x", profile: { email: "a@corp.com", fullName: "الف", objectGUID: "guid-1" } },
    });

    const r = await syncLdapUsers(ORG, { client });
    expect(r.created).toBe(0);
    expect(r.updated).toBe(0);
    // حتی مهر زمانی هم نباید بنویسد (تازه sync شده)
    expect(u.update).not.toHaveBeenCalled();
  });

  it("links a local user with matching email (no password/role overwrite)", async () => {
    mockRun();
    const u = userStore();
    // اکانت local با همان ایمیل — externalId ندارد
    u.findUnique.mockImplementation(async (args: { where: { externalId?: string; email?: string } }) => {
      if (args.where.externalId === "guid:guid-9") return null;
      if (args.where.email === "ali@corp.com") {
        return {
          id: "local-1", orgId: ORG, authProvider: "LOCAL", externalId: null,
          email: "ali@corp.com", fullName: "علی قدیمی", isActive: true, roles: [],
        };
      }
      return null;
    });
    u.findMany.mockResolvedValue([]);
    u.update.mockImplementation(async (args: { data: Record<string, unknown>; where: { id: string } }) => ({
      id: args.where.id, ...args.data,
    }));

    const client = new MockLdapClient({
      "ali@corp.com": { password: "x", profile: { email: "ali@corp.com", fullName: "علی جدید", objectGUID: "guid-9" } },
    });

    const r = await syncLdapUsers(ORG, { client });
    expect(r.updated).toBe(1);
    // فقط پیوند identity + فیلدهای دایرکتوری — نه passwordHash، نه roles
    const data = u.update.mock.calls[0][0].data;
    expect(data.externalId).toBe("guid:guid-9");
    expect(data.authProvider).toBe("LDAP");
    expect(data.passwordHash).toBeUndefined();
    expect(data.roles).toBeUndefined();
  });
});

describe("LDAP sync — lifecycle", () => {
  it("disables LDAP users missing from directory (never deletes)", async () => {
    mockRun();
    const u = userStore();
    u.findUnique.mockResolvedValue(null);
    u.findMany.mockResolvedValue([
      { id: "u-gone", externalId: "guid:guid:gone", isActive: true },
    ]);
    u.create.mockResolvedValue({ id: "x" });
    u.update.mockResolvedValue({ id: "x" });

    // دایرکتوری فقط نفر دیگری دارد — guid:gone غایب است
    const client = new MockLdapClient({
      "a@corp.com": { password: "x", profile: { email: "a@corp.com", fullName: "الف", objectGUID: "guid-1" } },
    });

    const r = await syncLdapUsers(ORG, { client });
    expect(r.disabled).toBe(1);
    // حذف فیزیکی هرگز — فقط isActive=false
    const disableCall = (u.update.mock.calls as unknown as [{ where: { id: string }; data: Record<string, unknown> }][]).find(
      (c) => c[0].where.id === "u-gone",
    );
    expect(disableCall).toBeTruthy();
    expect(disableCall![0].data.isActive).toBe(false);
  });

  it("reactivates a previously disabled LDAP user who returns", async () => {
    mockRun();
    const u = userStore();
    u.findUnique.mockImplementation(async (args: { where: { externalId?: string } }) => {
      if (args.where.externalId === "guid:guid:back") {
        return {
          id: "u-back", orgId: ORG, authProvider: "LDAP", externalId: "guid:guid:back",
          email: "back@corp.com", fullName: "برگشته", jobTitle: null, department: null,
          isActive: false, ldapSyncedAt: new Date(Date.now() - 86400000), roles: [],
        };
      }
      return null;
    });
    u.findMany.mockResolvedValue([{ id: "u-back", externalId: "guid:back", isActive: false }]);
    u.update.mockResolvedValue({ id: "u-back" });

    const client = new MockLdapClient({
      "back@corp.com": { password: "x", profile: { email: "back@corp.com", fullName: "برگشته", objectGUID: "guid:back" } },
    });

    const r = await syncLdapUsers(ORG, { client });
    expect(r.reactivated).toBe(1);
  });

  it("connection failure → no users touched, run FAILED, error thrown", async () => {
    mockRun();
    const u = userStore();
    u.findMany.mockResolvedValue([{ id: "u1", externalId: "guid:1", isActive: true }]);

    const broken = new MockLdapClient({});
    // listUsers می‌اندازد — شبیه قطعی سرور
    broken.listUsers = async () => {
      throw new Error("connect ECONNREFUSED");
    };

    await expect(syncLdapUsers(ORG, { client: broken })).rejects.toThrow("ECONNREFUSED");
    // هیچ update/create روی کاربرها
    expect(u.update).not.toHaveBeenCalled();
    expect(u.create).not.toHaveBeenCalled();
    // run با FAILED ثبت شد
    const failUpdate = ((prisma.ldapSyncRun.update as ReturnType<typeof vi.fn>).mock.calls as unknown as [{ data: { status?: string } }][]).find(
      (c) => c[0].data.status === "FAILED",
    );
    expect(failUpdate).toBeTruthy();
  });

  it("rejects concurrent sync (lock)", async () => {
    (prisma.ldapSyncRun.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "running", status: "RUNNING", startedAt: new Date(),
    });
    await expect(syncLdapUsers(ORG, { client: new MockLdapClient({}) })).rejects.toMatchObject({
      code: "SYNC_IN_PROGRESS",
    });
  });
});

describe("LDAP sync — mode A (disabled)", () => {
  it("sync refuses to run when LDAP not enabled", async () => {
    const { getEffectiveLdapConfig } = await import("@/server/auth/ldap-settings.service");
    (getEffectiveLdapConfig as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    await expect(syncLdapUsers(ORG, { client: new MockLdapClient({}) })).rejects.toMatchObject({
      code: "LDAP_DISABLED",
    });
  });
});
