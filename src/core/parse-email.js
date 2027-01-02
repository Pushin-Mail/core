import PostalMime from "postal-mime";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function decodeQuotedPrintableBytes(encoded) {
  const spaced = encoded.replace(/_/g, " ");
  const bytes = [];
  for (let i = 0; i < spaced.length; i++) {
    if (spaced[i] === "=" && /^[0-9a-fA-F]{2}$/.test(spaced.slice(i + 1, i + 3))) {
      bytes.push(parseInt(spaced.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(spaced.charCodeAt(i));
    }
  }
  return new Uint8Array(bytes);
}

function decodeBase64Bytes(encoded) {
  const bin = atob(encoded.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function decodeMimeHeader(header) {
  if (!header || typeof header !== "string") return header || "";
  const unfolded = header.replace(/\r?\n[ \t]+/g, " ");
  return unfolded.replace(/=\?([^?]+)\?([qbQB])\?([^?]*)\?=/g, (match, charset, encoding, data) => {
    try {
      const bytes = encoding.toUpperCase() === "B" ? decodeBase64Bytes(data) : decodeQuotedPrintableBytes(data);
      const decoder = new TextDecoder(charset.trim() || "utf-8");
      return decoder.decode(bytes);
    } catch {
      return match;
    }
  });
}

function decodeCodePoint(codePoint, entity) {
  return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
}

export function stripHtml(html) {
  if (!html || typeof html !== "string") return "";
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (entity, hex) => decodeCodePoint(parseInt(hex, 16), entity))
    .replace(/&#(\d+);/g, (entity, dec) => decodeCodePoint(parseInt(dec, 10), entity))
    .replace(/\s+/g, " ")
    .trim();
}

function formatAddress(addr) {
  if (!addr) return "";
  if (typeof addr === "string") return addr;
  if (Array.isArray(addr)) {
    return addr.map(formatAddress).filter(Boolean).join(", ");
  }
  if (addr.name && addr.address) return `${addr.name} <${addr.address}>`;
  return addr.address || addr.name || "";
}

function firstNonEmptyString(value) {
  if (typeof value === "string") return value.trim() ? value : "";
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && item.trim()) return item;
    }
    return "";
  }
  if (value !== null && value !== undefined && typeof value !== "object") return String(value);
  return "";
}

function normalizeHeaderMap(headers) {
  const map = Object.create(null);
  if (!headers) return map;
  const assign = (rawKey, rawValue) => {
    if (typeof rawKey !== "string") return;
    const key = rawKey.trim().toLowerCase().replace(/-/g, "_");
    if (!key || UNSAFE_KEYS.has(key)) return;
    const str = firstNonEmptyString(rawValue);
    if (str && !map[key]) map[key] = str;
  };
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (entry && typeof entry === "object") {
        assign(entry.key ?? entry.name, entry.value);
      }
    }
    return map;
  }
  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) {
      assign(key, value);
    }
  }
  return map;
}

function parseJsonIfObject(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : value;
  } catch {
    return value;
  }
}

function parseFormEntries(entries) {
  const out = Object.create(null);
  for (const [rawKey, rawValue] of entries) {
    if (typeof rawKey !== "string" || typeof rawValue !== "string") continue;
    const match = rawKey.match(/^([^[\]]+)\[([^[\]]+)\](?:\[([^[\]]*)\])?$/);
    if (match) {
      const outer = match[1] ?? "";
      const inner = match[2] ?? "";
      const third = match[3];
      if (!outer || !inner || UNSAFE_KEYS.has(outer) || UNSAFE_KEYS.has(inner) || (third && UNSAFE_KEYS.has(third))) {
        continue;
      }
      if (!out[outer] || typeof out[outer] !== "object" || Array.isArray(out[outer])) {
        out[outer] = Object.create(null);
      }
      const existing = out[outer][inner];
      if (!existing || (typeof existing === "string" && !existing.trim())) {
        out[outer][inner] = rawValue;
      }
      continue;
    }
    if (rawKey.includes("[") || rawKey.includes("]") || UNSAFE_KEYS.has(rawKey)) continue;
    if (rawKey === "envelope" || rawKey === "headers") {
      const parsed = parseJsonIfObject(rawValue);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && out[rawKey] && typeof out[rawKey] === "object" && !Array.isArray(out[rawKey])) {
        out[rawKey] = Object.assign(Object.create(null), parsed, out[rawKey]);
      } else if (!out[rawKey] || (typeof out[rawKey] === "string" && !out[rawKey].trim())) {
        out[rawKey] = parsed;
      }
      continue;
    }
    out[rawKey] = rawValue;
  }
  return out;
}

function parseRawMultipartFormData(rawText) {
  const trimmed = rawText.trimStart();
  if (!trimmed.startsWith("--")) return null;
  if (!/Content-Disposition:\s*form-data\b/i.test(trimmed) || !/\bname=/i.test(trimmed)) return null;
  const firstNl = trimmed.indexOf("\n");
  if (firstNl === -1) return null;
  const boundaryLine = trimmed.slice(0, firstNl).replace(/\r$/, "").trim();
  if (!boundaryLine.startsWith("--") || boundaryLine.length <= 2) return null;
  const parts = trimmed.split(boundaryLine);
  const entries = [];
  for (let i = 1; i < parts.length; i++) {
    let part = parts[i] ?? "";
    if (!part || part.startsWith("--")) continue;
    if (part.startsWith("\r\n")) part = part.slice(2);
    else if (part.startsWith("\n")) part = part.slice(1);
    const crlfSplit = part.indexOf("\r\n\r\n");
    const lfSplit = part.indexOf("\n\n");
    let headerEnd = -1;
    let sepLen = 0;
    if (crlfSplit !== -1 && (lfSplit === -1 || crlfSplit <= lfSplit)) {
      headerEnd = crlfSplit;
      sepLen = 4;
    } else if (lfSplit !== -1) {
      headerEnd = lfSplit;
      sepLen = 2;
    }
    if (headerEnd === -1) continue;
    const headerBlock = part.slice(0, headerEnd);
    const dispMatch = headerBlock.match(/Content-Disposition:\s*form-data([^\r\n]*)/i);
    if (!dispMatch) continue;
    const disposition = dispMatch[1] ?? "";
    if (/;\s*filename\*?\s*=/i.test(disposition)) continue;
    const nameMatch = disposition.match(/;\s*name\s*=\s*(?:"([^"]+)"|([^;\s\r\n]+))/i);
    const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").trim();
    if (!name) continue;
    let body = part.slice(headerEnd + sepLen);
    if (body.endsWith("\r\n")) body = body.slice(0, -2);
    else if (body.endsWith("\n")) body = body.slice(0, -1);
    entries.push([name, body]);
  }
  return entries.length > 0 ? parseFormEntries(entries) : null;
}

function extractRawMimeField(json) {
  const root = json.data && typeof json.data === "object" ? json.data : json;
  if (root.email && typeof root.email === "object") return null;
  const hasStructuredContent = root.from !== undefined
    || root.sender !== undefined
    || root.plain !== undefined
    || root.reply_plain !== undefined
    || root.text !== undefined
    || root.body !== undefined
    || root.html !== undefined
    || root["body-plain"] !== undefined
    || root["body-html"] !== undefined
    || root["stripped-text"] !== undefined
    || root.subject !== undefined
    || root.headers !== undefined;
  if (hasStructuredContent) return null;
  if (typeof root.message === "string" && root.message.trim()) return root.message;
  if (typeof root.email === "string" && root.email.trim()) return root.email;
  return null;
}

function pickFirstText(candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return "";
}

function extractFromJsonPayload(json, maxBodyLength) {
  const root = json.data && typeof json.data === "object" ? json.data : json;
  const envelope = root.envelope && typeof root.envelope === "object" ? root.envelope : {};
  if (root.email && typeof root.email === "object") {
    const email = root.email;
    const emailHeaders = normalizeHeaderMap(email.headers);
    const rootHeaders = normalizeHeaderMap(root.headers);
    const rawBody = pickFirstText([email.body, email.text, email.plain, email.reply_plain])
      || (email.html ? stripHtml(email.html) : "");
    return {
      from: formatAddress(email.from || emailHeaders.from || rootHeaders.from || envelope.from) || "",
      to: formatAddress(email.to || emailHeaders.to || rootHeaders.to || envelope.to) || "",
      replyTo: formatAddress(email.reply_to || email.replyTo || emailHeaders.reply_to || rootHeaders.reply_to) || "",
      subject: decodeMimeHeader(email.subject || emailHeaders.subject || rootHeaders.subject) || "(No Subject)",
      body: String(rawBody).trim().slice(0, maxBodyLength),
      date: String(email.date || emailHeaders.date || rootHeaders.date || ""),
      messageId: String(email.message_id || email.messageId || emailHeaders.message_id || rootHeaders.message_id || "")
    };
  }

  const headers = normalizeHeaderMap(root.headers);
  const hasStructuredFields = root.sender !== undefined
    || root.from !== undefined
    || root.subject !== undefined
    || root.plain !== undefined
    || root.reply_plain !== undefined
    || root.text !== undefined
    || root.body !== undefined
    || root.html !== undefined
    || root["body-plain"] !== undefined
    || root["body-html"] !== undefined
    || root["stripped-text"] !== undefined
    || headers.from !== undefined
    || headers.subject !== undefined
    || envelope.from !== undefined;
  if (!hasStructuredFields) return null;

  const from = formatAddress(root.from || root.sender || headers.from || envelope.from) || "";
  const to = formatAddress(root.to || root.recipient || headers.to || envelope.to) || "";
  const replyTo = formatAddress(root.reply_to || root.replyTo || headers.reply_to) || "";
  const subject = decodeMimeHeader(root.subject || headers.subject) || "(No Subject)";
  const htmlBody = root.html || root["body-html"];
  const rawBody = pickFirstText([root.body, root.text, root.plain, root.reply_plain, root["stripped-text"], root["body-plain"]])
    || (htmlBody ? stripHtml(htmlBody) : "")
    || (typeof root.message === "string" ? root.message : "");
  return {
    from,
    to,
    replyTo,
    subject,
    body: String(rawBody).trim().slice(0, maxBodyLength),
    date: String(root.date || root.created_at || headers.date || ""),
    messageId: String(root.message_id || root.messageId || root["Message-Id"] || root["message-id"] || root.email_id || headers.message_id || "")
  };
}

async function parseMimeString(rawText, maxBodyLength) {
  try {
    const parsed = await PostalMime.parse(rawText);
    const from = formatAddress(parsed.from);
    const to = formatAddress(parsed.to);
    const replyTo = formatAddress(parsed.replyTo);
    const subject = decodeMimeHeader(parsed.subject) || "";
    let body = parsed.text || "";
    if (!body && parsed.html) {
      body = stripHtml(parsed.html);
    }
    return {
      from,
      to,
      replyTo,
      subject,
      body: body.trim().slice(0, maxBodyLength),
      date: parsed.date || "",
      messageId: parsed.messageId || ""
    };
  } catch {
    return parseEmailSimple(rawText, maxBodyLength);
  }
}

async function extractFromStructuredObject(obj, maxBodyLength) {
  const rawMime = extractRawMimeField(obj);
  if (rawMime !== null) {
    return parseMimeString(rawMime, maxBodyLength);
  }
  return extractFromJsonPayload(obj, maxBodyLength);
}

export async function parseEmail(rawEmail, { maxBodyLength = 2000 } = {}) {
  const isFormData = typeof FormData !== "undefined" && rawEmail instanceof FormData;
  const isSearchParams = typeof URLSearchParams !== "undefined" && rawEmail instanceof URLSearchParams;
  if (isFormData || isSearchParams) {
    const entries = [];
    rawEmail.forEach((value, key) => {
      entries.push([key, value]);
    });
    const structured = parseFormEntries(entries);
    const extracted = await extractFromStructuredObject(structured, maxBodyLength);
    if (extracted) return extracted;
    return { from: "", to: "", replyTo: "", subject: "(No Subject)", body: "", date: "", messageId: "" };
  }

  if (rawEmail && typeof rawEmail === "object") {
    const extracted = await extractFromStructuredObject(rawEmail, maxBodyLength);
    if (extracted) return extracted;
  }

  const rawText = typeof rawEmail === "string" ? rawEmail : "";
  const trimmed = rawText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed);
      if (json && typeof json === "object") {
        const extracted = await extractFromStructuredObject(json, maxBodyLength);
        if (extracted) return extracted;
      }
    } catch {
      return parseMimeString(rawText, maxBodyLength);
    }
  }

  const multipart = parseRawMultipartFormData(rawText);
  if (multipart) {
    const extracted = await extractFromStructuredObject(multipart, maxBodyLength);
    if (extracted) return extracted;
  }

  return parseMimeString(rawText, maxBodyLength);
}

export function parseEmailSimple(rawEmail, maxBodyLength = 2000) {
  const headerEndIndex = rawEmail.indexOf("\r\n\r\n");
  let body = headerEndIndex !== -1 ? rawEmail.slice(headerEndIndex + 4) : "";

  body = stripHtml(
    body
      .replace(/Content-Type:[^\n]+/gi, "")
      .replace(/Content-Transfer-Encoding:[^\n]+/gi, "")
  ).slice(0, maxBodyLength);

  const subjectMatch = rawEmail.match(/Subject:([^\r\n]*)/i);
  const subject = subjectMatch ? decodeMimeHeader(subjectMatch[1].trim()) : "(No Subject)";
  const fromMatch = rawEmail.match(/From:([^\r\n]*)/i);
  const from = fromMatch ? fromMatch[1].replace(/<([^>]*)>/, "$1").trim() : "Unknown Sender";
  const toMatch = rawEmail.match(/^To:([^\r\n]*)/im);
  const to = toMatch ? decodeMimeHeader(toMatch[1].trim()) : "";

  return { from, to, replyTo: "", subject, body, date: "", messageId: "" };
}
