import { NextRequest } from "next/server";
import { requirePermission } from "@/server/auth/session";
import { ok, handleError, audit } from "@/server/http";
import { syncLdapUsers, getLdapSyncHistory } from "@/server/services/ldap-sync.service";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/ldap-sync — اجرای دستی همگام‌سازی (فقط ادمین org:manage).
 * جدا از «تست اتصال» — تست اتصال فقط bind/search می‌کند؛ این عملیات اکانت‌ها را می‌سازد/به‌روز می‌کند.
 */
export async function POST(req: NextRequest) {
  try {
    const actor = await requirePermission("org:manage");
    if (!actor.orgId) return ok({ ok: false, message: "سازمان یافت نشد" });

    const result = await syncLdapUsers(actor.orgId, { trigger: "manual" });
    await audit({
      actorId: actor.id,
      orgId: actor.orgId,
      action: "LDAP_SYNC",
      entity: "LdapSyncRun",
      entityId: result.runId,
      newValue: { ...result },
      ip: req.headers.get("x-forwarded-for"),
    });
    return ok({ ok: true, ...result });
  } catch (e) {
    return handleError(e);
  }
}

/** GET /api/admin/ldap-sync — تاریخچه و وضعیت آخرین اجراها */
export async function GET() {
  try {
    const actor = await requirePermission("org:manage");
    if (!actor.orgId) return ok({ ok: false, message: "سازمان یافت نشد" });
    const history = await getLdapSyncHistory(actor.orgId, 20);
    return ok({ ok: true, ...history });
  } catch (e) {
    return handleError(e);
  }
}
