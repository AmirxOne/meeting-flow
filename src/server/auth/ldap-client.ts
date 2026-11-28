import ldap from "ldapjs";
import {
  buildLdapUserFilter,
  resolveLdapConfig,
  type LdapConfig,
} from "./auth-config";

export interface LdapUserProfile {
  email: string;
  fullName: string;
  department?: string;
  jobTitle?: string;
  /** AD objectGUID (hex) — کلید پایدار identity */
  objectGUID?: string;
  /** OpenLDAP entryUUID */
  entryUUID?: string;
  /** DN کامل entry */
  dn?: string;
}

export interface LdapClient {
  authenticate(email: string, password: string): Promise<LdapUserProfile | null>;
  /** فهرست کاربران دایرکتوری برای پنل مدیریت (حداکثر limit نفر) */
  listUsers(limit?: number): Promise<LdapUserProfile[]>;
}

function promisifyBind(client: ldap.Client, dn: string, secret: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // مهلت کلی — سرورِ در دسترس نیست: خطای کنترل‌شده، نه crash process
    const timer = setTimeout(() => reject(new Error("connect ETIMEDOUT (bind timeout)")), 10000);
    client.bind(dn, secret, (err) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    });
  });
}

/** خطاهای late مربوط به socket — بدون این، uncaughtException کل process را می‌گیرد. */
export function attachLdapErrorSink(client: ldap.Client): void {
  client.on("error", () => {});
}

function promisifyUnbind(client: ldap.Client): Promise<void> {
  return new Promise((resolve) => {
    client.unbind(() => resolve());
  });
}

function searchUserDn(
  client: ldap.Client,
  config: LdapConfig,
  email: string,
): Promise<{ dn: string; attrs: Record<string, string> } | null> {
  const filter = buildLdapUserFilter(config.userFilter, email);

  return new Promise((resolve, reject) => {
    client.search(
      config.baseDn,
      {
        scope: "sub",
        filter,
        attributes: ["mail", "cn", "displayName", "department", "title", "userPrincipalName", "sAMAccountName", "objectGUID", "entryUUID"],
        sizeLimit: 2,
      },
      (err, res) => {
        if (err) {
          reject(err);
          return;
        }

        const entries: ldap.SearchEntry[] = [];
        res.on("searchEntry", (entry) => entries.push(entry));
        res.on("error", (searchErr) => reject(searchErr));
        res.on("end", () => {
          if (entries.length === 0) {
            resolve(null);
            return;
          }
          resolve({ dn: entries[0].dn.toString(), attrs: attrsFromEntry(entries[0]) });
        });
      },
    );
  });
}

function attrsFromEntry(entry: ldap.SearchEntry): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attr of entry.attributes) {
    const val = attr.vals?.[0];
    if (val == null) continue;
    // objectGUID در AD باینری است — به هکس پایدار تبدیل شود (toString مستقیم زباله می‌دهد)
    if (attr.type === "objectGUID" && Buffer.isBuffer(val)) {
      out[attr.type] = val.toString("hex");
    } else {
      out[attr.type] = val.toString();
    }
  }
  return out;
}

function readAttr(attrs: Record<string, string>, key: string): string | undefined {
  return attrs[key];
}

function profileFromAttrs(email: string, attrs: Record<string, string>): LdapUserProfile {
  // Active Directory: mail ممکن است خالی باشد — fallback به userPrincipalName و بعد identifier ورودی
  const mail =
    readAttr(attrs, "mail")?.toLowerCase() ??
    readAttr(attrs, "userPrincipalName")?.toLowerCase() ??
    email.toLowerCase();
  const fullName =
    readAttr(attrs, "displayName") ??
    readAttr(attrs, "cn") ??
    mail.split("@")[0];

  return {
    email: mail,
    fullName,
    department: readAttr(attrs, "department"),
    jobTitle: readAttr(attrs, "title"),
    ...(readAttr(attrs, "objectGUID") ? { objectGUID: readAttr(attrs, "objectGUID") } : {}),
    ...(readAttr(attrs, "entryUUID") ? { entryUUID: readAttr(attrs, "entryUUID") } : {}),
  };
}

/** Real LDAP client using ldapjs service-account search + user bind. */
export class LdapJsClient implements LdapClient {
  constructor(private readonly config: LdapConfig) {}

  async listUsers(limit = 200): Promise<LdapUserProfile[]> {
    const client = ldap.createClient({
      timeout: 8000,
      connectTimeout: 8000,
      url: this.config.url,
      tlsOptions: { rejectUnauthorized: this.config.tlsRejectUnauthorized },
    });
    attachLdapErrorSink(client);
    try {
      await promisifyBind(client, this.config.bindDn, this.config.bindPassword);
      return await new Promise<LdapUserProfile[]>((resolve, reject) => {
        const users: LdapUserProfile[] = [];
        // فیلتر یکسان سازگار با AD و OpenLDAP:
        // AD → شاخه‌ی objectClass=user (بدون computer/غیرفعال)؛ OpenLDAP → شاخه‌ی inetOrgPerson
        const filter =
          "(|(&(objectClass=user)(!(objectClass=computer))(!(userAccountControl:1.2.840.113556.1.4.803:=2)))(objectClass=inetOrgPerson))";
        let sizeLimited = false;
        client.search(
          this.config.baseDn,
          {
            scope: "sub",
            filter,
            attributes: ["mail", "cn", "displayName", "department", "title", "userPrincipalName", "sAMAccountName", "objectGUID", "entryUUID"],
            sizeLimit: limit,
          },
          (err, res) => {
            if (err) { reject(err); return; }
            res.on("searchEntry", (entry: ldap.SearchEntry) => {
              const attrs = attrsFromEntry(entry);
              const profile = profileFromAttrs(attrs.mail ?? entry.dn.toString(), attrs);
              profile.dn = entry.dn.toString();
              users.push(profile);
            });
            // ADهای بزرگ وسط جستجو SizeLimitExceeded می‌دهند — نتایج تا آن لحظه معتبرند
            res.on("error", (e) => {
              const err = e as { code?: number | string; name?: string };
              if (err?.code === 4 || err?.name === "SizeLimitExceededError") {
                sizeLimited = true;
                return; // منتظر end می‌مانیم (یا حتی اگر نیاید، همان را برمی‌گردانیم)
              }
              reject(e);
            });
            res.on("end", () => resolve(users));
            // اگر AD بعد از size-limit بدون end قطع کرد، بعد از مهلت کوتاه همان نتایج را برگردان
            if (sizeLimited) setTimeout(() => resolve(users), 500);
          },
        );
      });
    } finally {
      await promisifyUnbind(client).catch(() => {});
    }
  }

  async authenticate(email: string, password: string): Promise<LdapUserProfile | null> {
    const searchClient = ldap.createClient({
      timeout: 8000,
      connectTimeout: 8000,
      url: this.config.url,
      tlsOptions: { rejectUnauthorized: this.config.tlsRejectUnauthorized },
    });

    let userDn: string | null = null;
    let attrs: Record<string, string> = {};

    attachLdapErrorSink(searchClient);
    try {
      await promisifyBind(searchClient, this.config.bindDn, this.config.bindPassword);
      const found = await searchUserDn(searchClient, this.config, email);
      if (!found) return null; // کاربر در دایرکتوری نیست — خطا نیست
      userDn = found.dn;
      attrs = found.attrs;
    } catch (e) {
      // خطای اتصال/bind سرویس را قورت نمی‌دهیم — فراخواننده باید «unavailable» تشخیص دهد
      throw e;
    } finally {
      await promisifyUnbind(searchClient).catch(() => {});
    }

    const userClient = ldap.createClient({
      timeout: 8000,
      connectTimeout: 8000,
      url: this.config.url,
      tlsOptions: { rejectUnauthorized: this.config.tlsRejectUnauthorized },
    });

    attachLdapErrorSink(userClient);
    try {
      await promisifyBind(userClient, userDn, password);
      const profile = profileFromAttrs(email, attrs);
      profile.dn = userDn;
      return profile;
    } catch (e) {
      // InvalidCredentials (کد LDAP 49) = رمز اشتباه → invalid؛ بقیه (اتصال و…) rethrow
      const err = e as { name?: string; code?: number | string };
      if (err?.name === "InvalidCredentialsError" || err?.code === 49 || err?.code === "InvalidCredentialsError") {
        return null;
      }
      throw e;
    } finally {
      await promisifyUnbind(userClient).catch(() => {});
    }
  }
}

/** In-memory LDAP for dev/tests. */
export class MockLdapClient implements LdapClient {
  async listUsers(limit = 200): Promise<LdapUserProfile[]> {
    return Object.values(this.users).slice(0, limit).map((u) => u.profile);
  }

  constructor(
    private readonly users: Record<
      string,
      { password: string; profile: LdapUserProfile }
    >,
  ) {}

  async authenticate(email: string, password: string): Promise<LdapUserProfile | null> {
    const key = email.toLowerCase();
    const row = this.users[key];
    if (!row || row.password !== password) return null;
    return row.profile;
  }
}

export function createLdapClient(config: LdapConfig = resolveLdapConfig()): LdapClient {
  return new LdapJsClient(config);
}
