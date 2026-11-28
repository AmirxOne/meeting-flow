import { NextRequest } from "next/server";
import { requirePermission, HttpError } from "@/server/auth/session";
import { ok, handleError, audit } from "@/server/http";
import { z } from "zod";
import { buildProviders } from "@/server/auth/provider-registry";
import { getLdapConfigSafe, saveLdapConfig, getEffectiveLdapConfig } from "@/server/auth/ldap-settings.service";

export const dynamic = "force-dynamic";

/** GET /api/admin/auth-providers — وضعیت روش‌های ورود (بدون Secret) */
export async function GET() {
  try {
    const actor = await requirePermission("org:manage");
    const providers = buildProviders().map((p) => ({
      id: p.id,
      label: p.label,
      enabled: p.isEnabled(),
    }));

    // تنظیمات مؤثر این سازمان: DB (پنل) → env → none — رمز هرگز برگردانده نمی‌شود
    const orgLdap = await getLdapConfigSafe(actor.orgId).catch(() => null);

    // وضعیت همگام‌سازی (فقط وقتی LDAP فعال است — در غیر این صورت گمراه‌کننده است)
    let syncStatus = null;
    if (orgLdap?.enabled) {
      const { getLdapSyncHistory } = await import("@/server/services/ldap-sync.service");
      syncStatus = await getLdapSyncHistory(actor.orgId, 10).catch(() => null);
    }

    return ok({ providers, orgLdap, syncStatus });
  } catch (e) {
    return handleError(e);
  }
}

const testSchema = z.object({
  action: z.literal("test-connection").or(z.literal("list-users")),
  /** اگر ارسال شود، همین مقادیر تست می‌شوند (قبل از ذخیره)؛ وگرنه تنظیمات ذخیره‌شده */
  url: z.string().trim().optional(),
  baseDn: z.string().trim().optional(),
  bindDn: z.string().trim().optional(),
  bindPassword: z.string().optional(),
  userFilter: z.string().trim().optional(),
  tlsRejectUnauthorized: z.boolean().optional(),
  sampleEmail: z.string().email().optional(),
});

/**
 * POST /api/admin/auth-providers — تست اتصال LDAP.
 * اولویت مقادیر: فرم ارسالی → تنظیمات ذخیره‌شده‌ی org → env.
 * Secret جایی لاگ یا پاس داده نمی‌شود.
 */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePermission("org:manage");
    const input = testSchema.parse(await req.json().catch(() => ({})));

    if (input.action === "list-users") {
      // فهرست زنده‌ی کاربران دایرکتوری برای پنل — با تنظیمات org (DB > env)
      let cfg = await getEffectiveLdapConfig(actor.orgId).catch(() => null);
      if (!cfg?.url || !cfg?.baseDn || !cfg?.bindDn) {
        return ok({ ok: false, message: "ابتدا تنظیمات LDAP را کامل و ذخیره کنید", users: [] });
      }
      // مقادیر فرم اگر ارسال شد (قبل از ذخیره)
      if (input.url && input.baseDn && input.bindDn) {
        cfg = {
          ...cfg,
          url: input.url, baseDn: input.baseDn, bindDn: input.bindDn,
          bindPassword: input.bindPassword?.trim() ? input.bindPassword : cfg.bindPassword,
        };
      }
      try {
        const { createLdapClient } = await import("@/server/auth/ldap-client");
        const client = createLdapClient({
          url: cfg.url, baseDn: cfg.baseDn, bindDn: cfg.bindDn,
          bindPassword: cfg.bindPassword, userFilter: cfg.userFilter,
          tlsRejectUnauthorized: cfg.tlsRejectUnauthorized,
        });
        const users = await client.listUsers(200);
        return ok({ ok: true, users, count: users.length });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        console.error("[ldap:list-users]", msg); // قابل مشاهده در docker logs
        return ok({ ok: false, message: `خواندن دایرکتوری ناموفق بود: ${msg || "خطای ناشناخته"}`, users: [] });
      }
    }

    if (input.action !== "test-connection") {
      return ok({ ok: false, message: "عملیات نامعتبر" });
    }

    let url = input.url;
    let baseDn = input.baseDn;
    let bindDn = input.bindDn;
    // فاصله/خالی از فیلد رمز = «دست‌نخورده» — هرگز با رمز خالی bind نکن
    let bindPassword = input.bindPassword?.trim() ? input.bindPassword : undefined;
    let userFilter = input.userFilter;
    let tls = input.tlsRejectUnauthorized;
    if (!url || !baseDn || !bindDn || bindPassword === undefined) {
      const cfg = await getEffectiveLdapConfig(actor.orgId).catch(() => null);
      if (cfg) {
        url = url || cfg.url;
        baseDn = baseDn || cfg.baseDn;
        bindDn = bindDn || cfg.bindDn;
        bindPassword = bindPassword?.trim()?.length ? bindPassword : cfg.bindPassword;
        userFilter = userFilter || cfg.userFilter;
        tls = tls ?? cfg.tlsRejectUnauthorized;
      }
    }

    if (!url || !baseDn || !bindDn) {
      return ok({
        ok: false,
        message: "آدرس سرور، Base DN و Bind DN لازم است — پر کنید و دوباره تست بگیرید",
      });
    }
    if (!/^ldap:\/\/|^ldaps:\/\//i.test(url)) {
      return ok({ ok: false, message: "آدرس سرور باید با ldap:// یا ldaps:// شروع شود" });
    }

    // dynamic import — کتابخانه فقط وقتی لود می‌شود که واقعاً تست می‌گیریم
    const { createLdapClient } = await import("@/server/auth/ldap-client");
    try {
      const client = createLdapClient({
        url,
        baseDn,
        bindDn,
        bindPassword: bindPassword ?? "",
        userFilter: userFilter || "(mail={{email}})",
        tlsRejectUnauthorized: tls ?? true,
      });

      // جست‌وجوی واقعی با حساب سرویس — anonymous bind برخی ADها را سبز نشان می‌دهد در حالی که رمز غلط است
      const probeCount = await client.listUsers(5);
      const searchTested = true;

      await audit({
        actorId: actor.id,
        orgId: actor.orgId,
        action: "LDAP_TEST",
        entity: "LdapSettings",
        entityId: actor.orgId,
        newValue: { reachable: true, searchTested: true, probeCount: probeCount.length },
      });
      return ok({
        ok: true,
        message: "اتصال برقرار است و جست‌وجوی دایرکتوری کار می‌کند",
        searchTested,
        probeCount: probeCount.length,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      const isNet = /timeout|connect|ECONNREFUSED|ETIMEDOUT|unreachable|EHOSTUNREACH/i.test(msg);
      await audit({
        actorId: actor.id,
        orgId: actor.orgId,
        action: "LDAP_TEST",
        entity: "LdapSettings",
        entityId: actor.orgId,
        newValue: { reachable: false },
      }).catch(() => undefined);
      const fromForm = !!input.bindPassword?.trim();
      return ok({
        ok: false,
        message: isNet
          ? "دایرکتوری پاسخ نداد — آدرس/پورت/فایروال را بررسی کنید"
          : fromForm
            ? "رمز سرویسِ تایپ‌شده رد شد — فیلد را خالی کنید تا از رمز ثبت‌شده استفاده شود، یا رمز درست دایرکتوری را وارد کنید"
            : "اتصال ناموفق بود — Bind DN یا رمز سرویسِ ثبت‌شده را بررسی کنید",
      });
    }
  } catch (e) {
    return handleError(e);
  }
}

const saveSchema = z.object({
  enabled: z.boolean(),
  url: z.string().trim().max(300),
  baseDn: z.string().trim().max(300),
  bindDn: z.string().trim().max(300),
  bindPassword: z.string().max(300).optional(), // خالی = دست‌نخورده
  userFilter: z.string().trim().max(300).optional(),
  tlsRejectUnauthorized: z.boolean().optional(),
  autoProvision: z.boolean().optional(),
});

/** PUT /api/admin/auth-providers — ذخیره‌ی تنظیمات LDAP سازمان (org:manage) */
export async function PUT(req: NextRequest) {
  try {
    const actor = await requirePermission("org:manage");
    if (!actor.orgId) {
      return ok({ ok: false, message: "سازمان یافت نشد" });
    }
    const input = saveSchema.parse(await req.json().catch(() => ({})));
    let saved;
    try {
      saved = await saveLdapConfig(actor.orgId, actor.id, input);
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : "تنظیمات نامعتبر است", "BAD_LDAP_SETTINGS");
    }
    await audit({
      actorId: actor.id,
      action: "UPDATE",
      entity: "LdapSettings",
      entityId: actor.orgId,
      newValue: { enabled: saved.enabled, url: saved.url, hasPassword: saved.hasPassword },
      ip: req.headers.get("x-forwarded-for"),
    });
    // فعال‌سازی → همگام‌سازی اولیه در پس‌زمینه (فایل نهایی جواب نمی‌گیرد — وضعیت از syncStatus قابل پیگیری است)
    let initialSync = "skipped";
    if (saved.enabled) {
      initialSync = "started";
      const { syncLdapUsers } = await import("@/server/services/ldap-sync.service");
      void syncLdapUsers(actor.orgId, { trigger: "initial" }).catch((err) => {
        console.error("[ldap] initial sync failed:", (err as Error).message);
      });
    }
    return ok({ ok: true, ldap: saved, initialSync, message: saved.enabled ? "LDAP فعال شد — همگام‌سازی اولیه آغاز شد" : "تنظیمات ذخیره شد (LDAP غیرفعال)" });
  } catch (e) {
    return handleError(e);
  }
}
