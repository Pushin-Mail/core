const MODEL_ID_RE = /^[A-Za-z0-9@][A-Za-z0-9._/:@-]{0,127}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_INDEX = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

export function validateModelId(value) {
  const clean = String(value || "").trim();
  if (!MODEL_ID_RE.test(clean)) return null;
  if (clean.includes("..")) return null;
  return clean;
}

export function validateDateIso(value) {
  const match = String(value || "").trim().match(ISO_DATE_RE);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year
    || dt.getUTCMonth() + 1 !== month
    || dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function formatDateIso(year, month, day) {
  const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return validateDateIso(iso);
}

function parseMonthDayYear(raw) {
  const cleaned = String(raw || "").replace(/\*\*/g, "").replace(/(\d+)(st|nd|rd|th)\b/gi, "$1").trim();
  const match = cleaned.match(/([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (!match || !match[1]) return null;
  const month = MONTH_INDEX[match[1].toLowerCase()];
  if (!month) return null;
  return formatDateIso(Number(match[3]), month, Number(match[2]));
}

function parseSlashDate(raw) {
  const match = String(raw || "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const yearNum = Number(match[3]);
  const year = (match[3] || "").length === 2 ? 2000 + yearNum : yearNum;
  return formatDateIso(year, month, day);
}

function splitMarkdownRow(line) {
  return String(line || "")
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function extractBacktickIds(text) {
  const ids = [];
  for (const match of String(text || "").matchAll(/`([^`]+)`/g)) {
    const valid = validateModelId(match[1]);
    if (valid && !valid.startsWith("/")) ids.push(valid);
  }
  return ids;
}

function extractSection(markdown, headingRe) {
  const lines = String(markdown || "").split(/\r?\n/);
  const start = lines.findIndex((line) => headingRe.test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i] || "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function parseFirstReplacement(text) {
  const backticked = extractBacktickIds(text);
  if (backticked.length > 0) return backticked[0];
  const cleaned = String(text || "").trim();
  if (!cleaned || cleaned === "—" || cleaned === "-" || /^n\/a$/i.test(cleaned)) return null;
  const token = cleaned.split(/\s+/)[0];
  return validateModelId(token);
}

export function parseOpenAIDeprecations(markdown) {
  const upcoming = extractSection(markdown, /^##\s+Upcoming deprecations\b/i);
  const past = extractSection(markdown, /^##\s+Past deprecations\b/i);
  if (upcoming === null) {
    throw new Error("OpenAI deprecation page layout changed: missing Upcoming deprecations section.");
  }
  const entries = [];
  const parseTable = (section, replacementCol, sectionName, requireHeader) => {
    if (!section) return;
    let sawHeader = false;
    for (const line of section.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("|")) continue;
      if (/^\|\s*:?-{2,}/.test(trimmed)) continue;
      const cells = splitMarkdownRow(trimmed);
      if (/^shutdown date$/i.test(cells[0] || "")) {
        const modelColHeader = (cells[1] || "").toLowerCase();
        const replColHeader = (cells[replacementCol] || "").toLowerCase();
        if (!/affected model/.test(modelColHeader) || !/replacement/.test(replColHeader)) {
          throw new Error(`OpenAI ${sectionName} table columns changed: ${trimmed}`);
        }
        sawHeader = true;
        continue;
      }
      if (requireHeader && !sawHeader) {
        throw new Error(`OpenAI ${sectionName} table header missing or changed.`);
      }
      if (cells.length <= replacementCol) {
        if (requireHeader) {
          throw new Error(`OpenAI ${sectionName} row has too few columns: ${trimmed}`);
        }
        continue;
      }
      const models = extractBacktickIds(cells[1]);
      if (models.length === 0) {
        if (requireHeader && !/`\/v1\//.test(cells[1] || "")) {
          throw new Error(`OpenAI ${sectionName} row has no recognizable model ID: ${cells[1] || ""}`);
        }
        continue;
      }
      const date = parseMonthDayYear(cells[0]);
      if (!date) {
        throw new Error(`OpenAI ${sectionName} row has unreadable shutdown date: ${cells[0] || ""}`);
      }
      const replacement = parseFirstReplacement(cells[replacementCol]);
      for (const model of models) {
        entries.push({ model, shutdownDate: date, replacement });
      }
    }
    if (requireHeader && !sawHeader) {
      throw new Error(`OpenAI ${sectionName} table header missing.`);
    }
  };
  parseTable(upcoming, 3, "Upcoming deprecations", true);
  parseTable(past, 2, "Past deprecations", false);
  if (entries.length === 0) {
    throw new Error("OpenAI deprecation page layout changed: parsed zero model rows.");
  }
  return entries;
}

export function parseAnthropicDeprecations(markdown) {
  const statusSection = extractSection(markdown, /^##\s+Model status\b/i);
  if (statusSection === null) {
    throw new Error("Anthropic deprecation page layout changed: missing Model status section.");
  }
  const historySection = extractSection(markdown, /^##\s+Deprecation history\b/i) || "";
  const replacements = new Map();
  for (const line of historySection.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = splitMarkdownRow(line);
    if (cells.length < 3) continue;
    if (!parseMonthDayYear(cells[0])) continue;
    const models = extractBacktickIds(cells[1]);
    const replacement = parseFirstReplacement(cells[2]);
    for (const model of models) {
      if (replacement) replacements.set(model, replacement);
    }
  }
  let statusRows = 0;
  const entries = [];
  for (const line of statusSection.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    if (/^\|\s*:?-{2,}/.test(line.trim())) continue;
    const cells = splitMarkdownRow(line);
    if (cells.length < 4) continue;
    if (/^api model name$/i.test(cells[0] || "")) continue;
    const model = validateModelId((cells[0] || "").replace(/`/g, ""));
    if (!model) continue;
    const state = (cells[1] || "").toLowerCase();
    if (state !== "active" && state !== "deprecated" && state !== "retired" && state !== "legacy") {
      throw new Error(`Anthropic Model status row has unreadable state for ${model}: ${cells[1] || ""}`);
    }
    statusRows++;
    if (state !== "deprecated" && state !== "retired") continue;
    const dateCell = cells[3] || "";
    const shutdownDate = parseMonthDayYear(dateCell);
    if (!shutdownDate && !/to be announced/i.test(dateCell)) {
      throw new Error(`Anthropic Model status row has unreadable retirement date for ${model}: ${dateCell}`);
    }
    entries.push({
      model,
      shutdownDate,
      replacement: replacements.get(model) || null
    });
  }
  if (statusRows === 0) {
    throw new Error("Anthropic deprecation page layout changed: parsed zero status rows.");
  }
  return entries;
}

export function parseGeminiDeprecations(content) {
  const rows = String(content || "").match(/<tr>[\s\S]*?<\/tr>/gi) || [];
  if (rows.length === 0) {
    throw new Error("Gemini deprecation page layout changed: no table rows found.");
  }
  let parsedRows = 0;
  const entries = [];
  for (const row of rows) {
    const cells = [...row.matchAll(/<t[hd]>([\s\S]*?)<\/t[hd]>/gi)].map((m) => (m[1] || "").replace(/\s+/g, " ").trim());
    if (cells.length < 4) continue;
    const models = extractBacktickIds(cells[0]);
    if (models.length === 0) continue;
    parsedRows++;
    const dateCell = cells[2] || "";
    if (/no shutdown date/i.test(dateCell) || !dateCell || /^(tba|tbd|n\/a)$/i.test(dateCell)) continue;
    const shutdownDate = parseMonthDayYear(dateCell);
    if (!shutdownDate) {
      throw new Error(`Gemini deprecation row has unreadable shutdown date for ${models[0]}: ${dateCell}`);
    }
    const replacement = parseFirstReplacement(cells[3]);
    for (const model of models) {
      entries.push({ model, shutdownDate, replacement });
    }
  }
  if (parsedRows === 0) {
    throw new Error("Gemini deprecation page layout changed: parsed zero model rows.");
  }
  return entries;
}

export function parseGroqDeprecations(markdown) {
  const history = extractSection(markdown, /^##\s+\[?Deprecation History\b/i);
  if (history === null) {
    throw new Error("Groq deprecation page layout changed: missing Deprecation History section.");
  }
  const entries = [];
  for (const line of history.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    if (/^\|\s*:?-{2,}/.test(line.trim())) continue;
    const cells = splitMarkdownRow(line);
    if (cells.length < 3) continue;
    if (/^(deprecated model|model id)$/i.test(cells[0] || "")) continue;
    const model = validateModelId((cells[0] || "").replace(/`/g, ""));
    if (!model) continue;
    const shutdownDate = parseSlashDate(cells[1]);
    if (!shutdownDate) {
      throw new Error(`Groq deprecation row has unreadable shutdown date for ${model}: ${cells[1] || ""}`);
    }
    const replacement = parseFirstReplacement(cells[2]);
    entries.push({ model, shutdownDate, replacement });
  }
  if (entries.length === 0) {
    throw new Error("Groq deprecation page layout changed: parsed zero model rows.");
  }
  return entries;
}

export function parseCloudflareChangelog(markdown) {
  const text = String(markdown || "");
  if (!/^##\s+\d{4}-\d{2}-\d{2}/m.test(text)) {
    throw new Error("Cloudflare changelog layout changed: no dated sections found.");
  }
  const lines = text.split(/\r?\n/);
  const entries = [];
  let activeDate = null;
  let inList = false;
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      activeDate = null;
      inList = false;
      continue;
    }
    if (/deprecat/i.test(line)) {
      const foundDate = parseMonthDayYear(line);
      if (foundDate) activeDate = foundDate;
      if (/following models/i.test(line)) {
        if (!foundDate) {
          throw new Error(`Cloudflare changelog deprecation line has unreadable date: ${line.trim()}`);
        }
        inList = true;
        continue;
      }
    }
    if (!inList || !activeDate) continue;
    const bulletMatch = line.match(/^\s{1,6}-\s+(.+)$/);
    if (!bulletMatch) {
      if (line.trim() && !/^\s+/.test(line)) inList = false;
      else if (/^-\s+/.test(line)) inList = false;
      continue;
    }
    const item = (bulletMatch[1] || "").trim();
    const arrowParts = item.split(/\s*-->\s*/);
    const model = validateModelId((arrowParts[0] || "").replace(/`/g, ""));
    if (!model || !model.startsWith("@")) continue;
    const replacement = arrowParts[1] ? validateModelId(arrowParts[1].replace(/`/g, "")) : null;
    entries.push({ model, shutdownDate: activeDate, replacement });
  }
  if (entries.length === 0) {
    throw new Error("Cloudflare changelog layout changed: parsed zero deprecated models.");
  }
  return entries;
}

export function parseOpenRouterModels(rawJson) {
  const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.data) || parsed.data.length === 0) {
    throw new Error("OpenRouter model list layout changed: missing non-empty data array.");
  }
  const presentIds = new Set();
  const entries = [];
  for (const item of parsed.data) {
    if (!item || typeof item !== "object") continue;
    const id = validateModelId(item.id);
    if (!id) continue;
    presentIds.add(id);
    if (item.expiration_date === null || item.expiration_date === undefined || item.expiration_date === "") continue;
    const shutdownDate = validateDateIso(String(item.expiration_date).slice(0, 10));
    if (!shutdownDate) {
      throw new Error(`OpenRouter model ${id} has unreadable expiration_date: ${String(item.expiration_date)}`);
    }
    entries.push({ model: id, shutdownDate, replacement: null });
  }
  return { presentIds, entries };
}
