export const EMAIL_PROVIDER_CATALOG_VERSION = "1.0";

export const ZOHO_REGIONS = Object.freeze({
  com: Object.freeze({
    id: "com",
    label: "Global (.com)",
    authBase: "https://accounts.zoho.com/oauth/v2",
    apiBase: "https://mail.zoho.com/api",
    imapHost: "imappro.zoho.com",
    appPasswordUrl: "https://accounts.zoho.com/home#security/security_pwd"
  }),
  eu: Object.freeze({
    id: "eu",
    label: "Europe (.eu)",
    authBase: "https://accounts.zoho.eu/oauth/v2",
    apiBase: "https://mail.zoho.eu/api",
    imapHost: "imappro.zoho.eu",
    appPasswordUrl: "https://accounts.zoho.eu/home#security/security_pwd"
  }),
  in: Object.freeze({
    id: "in",
    label: "India (.in)",
    authBase: "https://accounts.zoho.in/oauth/v2",
    apiBase: "https://mail.zoho.in/api",
    imapHost: "imappro.zoho.in",
    appPasswordUrl: "https://accounts.zoho.in/home#security/security_pwd"
  }),
  au: Object.freeze({
    id: "au",
    label: "Australia (.com.au)",
    authBase: "https://accounts.zoho.com.au/oauth/v2",
    apiBase: "https://mail.zoho.com.au/api",
    imapHost: "imappro.zoho.com.au",
    appPasswordUrl: "https://accounts.zoho.com.au/home#security/security_pwd"
  }),
  jp: Object.freeze({
    id: "jp",
    label: "Japan (.jp)",
    authBase: "https://accounts.zoho.jp/oauth/v2",
    apiBase: "https://mail.zoho.jp/api",
    imapHost: "imappro.zoho.jp",
    appPasswordUrl: "https://accounts.zoho.jp/home#security/security_pwd"
  }),
  ca: Object.freeze({
    id: "ca",
    label: "Canada (.ca)",
    authBase: "https://accounts.zohocloud.ca/oauth/v2",
    apiBase: "https://mail.zohocloud.ca/api",
    imapHost: "imappro.zohocloud.ca",
    appPasswordUrl: "https://accounts.zohocloud.ca/home#security/security_pwd"
  })
});

export const EMAIL_PROVIDER_CATALOG = [
  {
    id: "gmail",
    label: "Gmail / Google Workspace",
    tier: "primary",
    domains: ["gmail.com", "googlemail.com"],
    mxPatterns: ["*.google.com", "*.googlemail.com", "aspmx.l.google.com"],
    methods: [
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "imap.gmail.com",
        port: 993,
        tls: true,
        helpUrl: "https://myaccount.google.com/apppasswords",
        note: "Requires 2-Step Verification. Zero Google Cloud setup and no 7-day token expiry."
      },
      {
        mode: "oauth_pkce",
        connectorType: "gmail",
        readOnly: true,
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        mobileLocalOnlyGuardrail: true,
        coreRequiresByoClientId: true,
        testingModeExpiryDays: 7,
        helpUrl: "https://console.cloud.google.com/apis/credentials",
        note: "Uses Gmail REST gmail.readonly (never IMAP XOAUTH2). Google Cloud Testing mode expires refresh tokens every 7 days."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "outlook",
    label: "Outlook / Hotmail / Microsoft 365",
    tier: "primary",
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com", "outlook.co.uk", "hotmail.co.uk"],
    mxPatterns: ["*.mail.protection.outlook.com", "*.olc.protection.outlook.com"],
    methods: [
      {
        mode: "oauth_device_code",
        connectorType: "ms_graph",
        readOnly: true,
        scopes: ["https://graph.microsoft.com/Mail.Read", "offline_access"],
        helpUrl: "https://microsoft.com/devicelogin",
        note: "Uses Microsoft Graph Mail.Read with zero redirect URI setup."
      },
      {
        mode: "oauth_pkce",
        connectorType: "ms_graph",
        readOnly: true,
        scopes: ["https://graph.microsoft.com/Mail.Read", "offline_access"],
        helpUrl: "https://entra.microsoft.com/",
        note: "Use for mobile public-client PKCE or enterprise M365 tenants that restrict device code flow."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "icloud",
    label: "Apple iCloud Mail",
    tier: "primary",
    domains: ["icloud.com", "me.com", "mac.com"],
    mxPatterns: ["*.mail.icloud.com"],
    methods: [
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "imap.mail.me.com",
        port: 993,
        tls: true,
        helpUrl: "https://account.apple.com/account/manage",
        note: "Apple provides no third-party IMAP OAuth. Generate an App-Specific Password in your Apple Account."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "yahoo",
    label: "Yahoo Mail",
    tier: "primary",
    domains: ["yahoo.com", "ymail.com", "rocketmail.com", "yahoo.co.uk", "yahoo.ca", "yahoo.fr", "yahoo.de", "yahoo.co.jp"],
    mxPatterns: ["*.yahoodns.net"],
    methods: [
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "imap.mail.yahoo.com",
        port: 993,
        tls: true,
        helpUrl: "https://login.yahoo.com/myaccount/security/app-password",
        note: "Yahoo restricts third-party mail OAuth scopes to vetted partners. Use a Yahoo App Password."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "aol",
    label: "AOL Mail",
    tier: "primary",
    domains: ["aol.com", "aim.com"],
    mxPatterns: ["*.aol.com", "mx-aol.mail.gm0.yahoodns.net"],
    methods: [
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "imap.aol.com",
        port: 993,
        tls: true,
        helpUrl: "https://login.aol.com/myaccount/security/app-password",
        note: "Generate an AOL App Password in Account Security."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "fastmail",
    label: "Fastmail",
    tier: "primary",
    domains: ["fastmail.com", "fastmail.fm", "fastmail.net", "fastmail.org", "fastmail.us", "messagingengine.com"],
    mxPatterns: ["*.messagingengine.com"],
    methods: [
      {
        mode: "jmap_token",
        connectorType: "jmap",
        readOnly: true,
        origin: "https://api.fastmail.com",
        helpUrl: "https://app.fastmail.com/settings/security/tokens",
        note: "Create a read-only JMAP API token (Mail read-only scope)."
      },
      {
        mode: "oauth_pkce",
        connectorType: "jmap",
        readOnly: false,
        origin: "https://api.fastmail.com",
        scopes: ["urn:ietf:params:oauth:scope:mail", "offline_access"],
        mobileZeroRegistration: true,
        helpUrl: "https://www.fastmail.com/for-developers/",
        note: "Grants full mail access because Fastmail OAuth has no read-only scope. Native apps register themselves; web redirects need a Fastmail-issued client."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "zoho",
    label: "Zoho Mail",
    tier: "primary",
    domains: ["zoho.com", "zohomail.com", "zoho.eu", "zohomail.eu", "zoho.in", "zohomail.in", "zoho.com.au", "zohomail.com.au", "zoho.jp", "zohocloud.ca"],
    mxPatterns: ["*.zoho.com", "*.zoho.eu", "*.zoho.in", "*.zoho.com.au", "*.zoho.jp", "*.zohocloud.ca"],
    regions: ["com", "eu", "in", "au", "jp", "ca"],
    methods: [
      {
        mode: "oauth_pkce",
        connectorType: "zoho",
        readOnly: true,
        scopes: ["ZohoMail.messages.READ", "ZohoMail.accounts.READ", "ZohoMail.folders.READ"],
        coreRequiresByoClientId: true,
        helpUrl: "https://api-console.zoho.com/",
        note: "Select your Zoho data center region. Zoho Mail REST uses scheduled polling (no native inbox webhooks)."
      },
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "imappro.zoho.com",
        port: 993,
        tls: true,
        helpUrl: "https://accounts.zoho.com/home#security/security_pwd",
        note: "Enable IMAP Access in Zoho Mail settings and use an Application-Specific Password."
      }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "proton_bridge",
    label: "Proton Mail Bridge (Local)",
    tier: "primary",
    domains: [],
    mxPatterns: [],
    methods: [
      {
        mode: "app_password",
        connectorType: "imap",
        readOnly: true,
        host: "127.0.0.1",
        port: 1143,
        tls: false,
        helpUrl: "https://proton.me/mail/bridge",
        note: "Requires desktop Proton Mail Bridge running on the same host (Node/Docker self-hosted only)."
      }
    ],
    runtimes: ["node"]
  },
  {
    id: "migadu",
    label: "Migadu",
    tier: "preset",
    domains: ["migadu.com"],
    mxPatterns: ["*.migadu.com"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.migadu.com", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "mailbox_org",
    label: "Mailbox.org",
    tier: "preset",
    domains: ["mailbox.org"],
    mxPatterns: ["*.mailbox.org"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.mailbox.org", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "posteo",
    label: "Posteo",
    tier: "preset",
    domains: ["posteo.de", "posteo.net", "posteo.org"],
    mxPatterns: ["*.posteo.de"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "posteo.de", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "gmx",
    label: "GMX Mail",
    tier: "preset",
    domains: ["gmx.com", "gmx.net", "gmx.de", "gmx.at", "gmx.ch"],
    mxPatterns: ["*.gmx.net", "*.gmx.com"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.gmx.net", port: 993, tls: true, note: "Enable IMAP in GMX settings; some cloud egress IPs may be blocked." }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "web_de",
    label: "WEB.DE",
    tier: "preset",
    domains: ["web.de"],
    mxPatterns: ["*.web.de"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.web.de", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "yandex",
    label: "Yandex Mail",
    tier: "preset",
    domains: ["yandex.com", "yandex.ru", "ya.ru"],
    mxPatterns: ["*.yandex.net", "*.yandex.ru"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.yandex.com", port: 993, tls: true, note: "Enable IMAP and generate an App Password in Yandex ID security settings." }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "mail_ru",
    label: "Mail.ru",
    tier: "preset",
    domains: ["mail.ru", "inbox.ru", "list.ru", "bk.ru"],
    mxPatterns: ["*.mail.ru"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.mail.ru", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "purelymail",
    label: "Purelymail",
    tier: "preset",
    domains: ["purelymail.com"],
    mxPatterns: ["*.purelymail.com"],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, host: "imap.purelymail.com", port: 993, tls: true }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "custom_jmap",
    label: "Custom JMAP Server",
    tier: "preset",
    domains: [],
    mxPatterns: [],
    methods: [
      { mode: "jmap_token", connectorType: "jmap", readOnly: true, note: "Works with Stalwart, Cyrus, and any RFC 8620/8621 JMAP server." }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "custom_imap",
    label: "Custom IMAP Server",
    tier: "preset",
    domains: [],
    mxPatterns: [],
    methods: [
      { mode: "app_password", connectorType: "imap", readOnly: true, port: 993, tls: true, note: "Read-only IMAP EXAMINE + BODY.PEEK[] over TLS." }
    ],
    runtimes: ["cloudflare", "node", "vercel", "deno", "mobile"]
  },
  {
    id: "proton_direct",
    label: "Proton Mail (Direct)",
    tier: "unsupported",
    domains: ["proton.me", "protonmail.com", "pm.me", "protonmail.ch"],
    mxPatterns: ["*.protonmail.ch", "mail.protonmail.ch"],
    methods: [],
    runtimes: [],
    unsupportedReason: "Proton Mail requires end-to-end encrypted Bridge access. Use Proton Mail Bridge on self-hosted Node/Docker, or email forwarding."
  },
  {
    id: "tuta",
    label: "Tuta (Tutanota)",
    tier: "unsupported",
    domains: ["tuta.com", "tuta.io", "tutanota.com", "tutanota.de"],
    mxPatterns: ["*.tutanota.de", "*.tuta.io"],
    methods: [],
    runtimes: [],
    unsupportedReason: "Tuta uses a closed protocol with no official IMAP, JMAP, or REST API."
  },
  {
    id: "hey",
    label: "HEY",
    tier: "unsupported",
    domains: ["hey.com"],
    mxPatterns: ["*.hey.com"],
    methods: [],
    runtimes: [],
    unsupportedReason: "HEY provides no official third-party IMAP, JMAP, or REST mail API. Use forwarding instead."
  }
];

function normalizeDomainInput(domain) {
  return String(domain || "").trim().toLowerCase().replace(/\.$/, "");
}

function matchesMxPattern(host, pattern) {
  const cleanHost = normalizeDomainInput(host);
  const cleanPattern = normalizeDomainInput(pattern);
  if (!cleanHost || !cleanPattern) return false;
  if (cleanPattern.startsWith("*.")) {
    const suffix = cleanPattern.slice(1);
    return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length;
  }
  return cleanHost === cleanPattern;
}

export function listEmailProviderCatalog() {
  return structuredClone(EMAIL_PROVIDER_CATALOG);
}

export function getEmailProviderPreset(id) {
  const target = String(id || "").trim().toLowerCase();
  const match = EMAIL_PROVIDER_CATALOG.find((entry) => entry.id === target);
  return match ? structuredClone(match) : null;
}

export function resolveZohoRegion(domainOrRegion) {
  const value = normalizeDomainInput(domainOrRegion);
  if (Object.prototype.hasOwnProperty.call(ZOHO_REGIONS, value)) {
    return ZOHO_REGIONS[value];
  }
  if (value.endsWith(".eu")) return ZOHO_REGIONS.eu;
  if (value.endsWith(".in")) return ZOHO_REGIONS.in;
  if (value.endsWith(".com.au") || value === "au") return ZOHO_REGIONS.au;
  if (value.endsWith(".jp")) return ZOHO_REGIONS.jp;
  if (value.endsWith(".ca") || value.includes("zohocloud.ca")) return ZOHO_REGIONS.ca;
  return ZOHO_REGIONS.com;
}

export function lookupProviderByDomain(domain) {
  const clean = normalizeDomainInput(domain);
  if (!clean) return null;
  const match = EMAIL_PROVIDER_CATALOG.find((entry) => entry.domains.some((d) => d === clean));
  if (!match) return null;
  const result = structuredClone(match);
  if (result.id === "zoho") {
    const region = resolveZohoRegion(clean);
    result.region = region.id;
    result.methods = result.methods.map((method) => (
      method.connectorType === "imap"
        ? { ...method, host: region.imapHost, helpUrl: region.appPasswordUrl }
        : method
    ));
  }
  return result;
}

export function lookupProviderByMxHosts(mxHosts) {
  const hosts = Array.isArray(mxHosts)
    ? mxHosts.map((h) => normalizeDomainInput(typeof h === "string" ? h : h?.exchange)).filter(Boolean)
    : [];
  for (const host of hosts) {
    for (const entry of EMAIL_PROVIDER_CATALOG) {
      if (entry.mxPatterns.some((pattern) => matchesMxPattern(host, pattern))) {
        const result = structuredClone(entry);
        if (result.id === "zoho") {
          const region = resolveZohoRegion(host);
          result.region = region.id;
          result.methods = result.methods.map((method) => (
            method.connectorType === "imap"
              ? { ...method, host: region.imapHost, helpUrl: region.appPasswordUrl }
              : method
          ));
        }
        return result;
      }
    }
  }
  return null;
}
