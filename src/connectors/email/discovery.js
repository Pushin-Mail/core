import { lookupProviderByDomain, lookupProviderByMxHosts } from "./provider-catalog.js";

const DOMAIN_LABEL_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function extractEmailDomain(input) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return "";
  const atIndex = raw.lastIndexOf("@");
  const candidate = atIndex === -1 ? raw : raw.slice(atIndex + 1);
  return candidate.replace(/\.$/, "").trim();
}

function isSafePublicDomain(domain) {
  const normalized = String(domain || "").trim().toLowerCase();
  if (!normalized || normalized.length > 253) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local")) return false;
  if (IPV4_RE.test(normalized) || normalized.includes(":")) return false;
  return DOMAIN_LABEL_RE.test(normalized);
}

function readXmlTag(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]+)</${tag}>`, "i");
  const match = block.match(re);
  return match?.[1] ? match[1].trim() : "";
}

export function parseAutoconfigXml(xmlText) {
  const text = String(xmlText || "");
  if (!/<clientConfig\b/i.test(text) || !/<emailProvider\b/i.test(text)) {
    return null;
  }
  const serverBlocks = text.match(/<incomingServer\b[^>]*>[\s\S]*?<\/incomingServer>/gi) || [];
  for (const block of serverBlocks) {
    const typeMatch = block.match(/type\s*=\s*["']([^"']+)["']/i);
    const serverType = String(typeMatch?.[1] || "").toLowerCase();
    if (serverType !== "imap") continue;
    const host = readXmlTag(block, "hostname").toLowerCase();
    const port = Number(readXmlTag(block, "port"));
    const socketType = readXmlTag(block, "socketType").toUpperCase();
    const auth = readXmlTag(block, "authentication").toLowerCase();
    if (!host || !isSafePublicDomain(host) || !Number.isFinite(port) || port <= 0 || port > 65535) {
      continue;
    }
    if (socketType !== "SSL" && socketType !== "STARTTLS") continue;
    return {
      protocol: "imap",
      host,
      port,
      tls: socketType === "SSL",
      starttls: socketType === "STARTTLS",
      authentication: auth || "password-cleartext"
    };
  }
  return null;
}

async function fetchWithTimeout(fetchImpl, url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json, application/xml, text/xml" },
      signal: controller.signal
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function buildCatalogResponse(provider, domain, source) {
  return {
    matched: provider.tier !== "unsupported",
    domain,
    providerId: provider.id,
    label: provider.label,
    tier: provider.tier,
    source,
    region: provider.region || "",
    methods: provider.methods || [],
    runtimes: provider.runtimes || [],
    unsupportedReason: provider.unsupportedReason || "",
    suggestedMethods: (provider.methods || []).map((m) => m.mode)
  };
}

function sortSrvRecords(records) {
  if (!Array.isArray(records)) return [];
  return records
    .filter((r) => r && typeof r.name === "string" && r.name.trim() && Number(r.port) > 0)
    .sort((a, b) => (Number(a.priority || 0) - Number(b.priority || 0)) || (Number(b.weight || 0) - Number(a.weight || 0)));
}

export async function discoverEmailProvider(emailOrDomain, options = {}) {
  const domain = extractEmailDomain(emailOrDomain);
  if (!domain) {
    return {
      matched: false,
      domain: "",
      providerId: "custom_imap",
      label: "Custom IMAP Server",
      tier: "preset",
      source: "manual",
      methods: [],
      suggestedMethods: ["imap", "jmap"]
    };
  }

  const catalogMatch = lookupProviderByDomain(domain);
  if (catalogMatch) {
    return buildCatalogResponse(catalogMatch, domain, "catalog");
  }

  const allowNetwork = options.allowNetwork !== false;
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 4000;
  const dnsResolver = options.dnsResolver;

  if (allowNetwork && isSafePublicDomain(domain) && typeof fetchImpl === "function") {
    const jmapRes = await fetchWithTimeout(fetchImpl, `https://${domain}/.well-known/jmap`, timeoutMs);
    if (jmapRes && (jmapRes.status === 200 || jmapRes.status === 401)) {
      const contentType = String(jmapRes.headers?.get?.("content-type") || "").toLowerCase();
      let isJmap = jmapRes.status === 401 && !contentType.includes("text/html");
      if (jmapRes.status === 200) {
        const payload = await jmapRes.json().catch(() => null);
        isJmap = Boolean(payload && typeof payload === "object" && typeof payload.apiUrl === "string");
      }
      if (isJmap) {
        return {
          matched: true,
          domain,
          providerId: "custom_jmap",
          label: "Discovered JMAP Server",
          tier: "preset",
          source: "well_known_jmap",
          origin: `https://${domain}`,
          methods: [{ mode: "jmap_token", connectorType: "jmap", readOnly: true, origin: `https://${domain}` }],
          suggestedMethods: ["jmap_token"]
        };
      }
    }

    const emailParam = String(emailOrDomain || "").includes("@") ? String(emailOrDomain).trim() : `user@${domain}`;
    const autoconfigUrls = [
      `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(emailParam)}`,
      `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`
    ];
    for (const url of autoconfigUrls) {
      const res = await fetchWithTimeout(fetchImpl, url, timeoutMs);
      if (!res || !res.ok) continue;
      const xml = await res.text().catch(() => "");
      const parsed = parseAutoconfigXml(xml);
      if (parsed) {
        return {
          matched: true,
          domain,
          providerId: "custom_imap",
          label: "Discovered IMAP Server",
          tier: "preset",
          source: "autoconfig",
          host: parsed.host,
          port: parsed.port,
          tls: parsed.tls,
          methods: [{ mode: "app_password", connectorType: "imap", readOnly: true, host: parsed.host, port: parsed.port, tls: parsed.tls }],
          suggestedMethods: ["app_password"]
        };
      }
    }
  }

  if (allowNetwork && isSafePublicDomain(domain) && dnsResolver) {
    if (typeof dnsResolver.resolveMx === "function") {
      try {
        const mxRecords = await dnsResolver.resolveMx(domain);
        const mxMatch = lookupProviderByMxHosts(mxRecords);
        if (mxMatch) {
          return buildCatalogResponse(mxMatch, domain, "mx");
        }
      } catch {
        void 0;
      }
    }
    if (typeof dnsResolver.resolveSrv === "function") {
      try {
        const jmapSrv = sortSrvRecords(await dnsResolver.resolveSrv(`_jmap._tcp.${domain}`));
        const firstJmap = jmapSrv[0];
        if (firstJmap) {
          const portSuffix = Number(firstJmap.port) === 443 ? "" : `:${firstJmap.port}`;
          const origin = `https://${String(firstJmap.name).replace(/\.$/, "")}${portSuffix}`;
          return {
            matched: true,
            domain,
            providerId: "custom_jmap",
            label: "Discovered JMAP Server",
            tier: "preset",
            source: "srv",
            origin,
            methods: [{ mode: "jmap_token", connectorType: "jmap", readOnly: true, origin }],
            suggestedMethods: ["jmap_token"]
          };
        }
      } catch {
        void 0;
      }
      try {
        const imapSrv = sortSrvRecords(await dnsResolver.resolveSrv(`_imaps._tcp.${domain}`));
        const firstImap = imapSrv[0];
        if (firstImap) {
          const host = String(firstImap.name).replace(/\.$/, "");
          const port = Number(firstImap.port) || 993;
          return {
            matched: true,
            domain,
            providerId: "custom_imap",
            label: "Discovered IMAP Server",
            tier: "preset",
            source: "srv",
            host,
            port,
            tls: true,
            methods: [{ mode: "app_password", connectorType: "imap", readOnly: true, host, port, tls: true }],
            suggestedMethods: ["app_password"]
          };
        }
      } catch {
        void 0;
      }
    }
  }

  return {
    matched: false,
    domain,
    providerId: "custom_imap",
    label: "Custom IMAP Server",
    tier: "preset",
    source: "manual",
    methods: [],
    suggestedMethods: ["imap", "jmap"]
  };
}
