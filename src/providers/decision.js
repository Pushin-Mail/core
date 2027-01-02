import { DEFAULT_PROMPT_PROFILE, getActiveBoxCategories, isBoxProfile, projectProfileForDecisionModel } from "../core/prompt-profile.js";
import { isKnownBoxCategoryId } from "../core/prompt-profile-verdict.js";
import { parseFiniteNumber } from "../core/envelope.js";
import { getErrorMessage } from "../core/errors.js";
import { VALID_ACCOUNT_TYPES } from "../core/config.js";
import { redactAiSecrets } from "./errors.js";

export const CASCADE_PRESETS = Object.freeze({
  cautious: Object.freeze({ lowThreshold: 0.05, highThreshold: 0.9 }),
  balanced: Object.freeze({ lowThreshold: 0.08, highThreshold: 0.85 }),
  aggressive: Object.freeze({ lowThreshold: 0.12, highThreshold: 0.78 })
});

const DEFAULT_URGENT_TERM_GROUPS = [
  ["urgent", "urgently"],
  ["critical", "critically"],
  ["outage", "outages"],
  ["security"],
  ["breach", "breaches", "breached"],
  ["locked"],
  ["deadline", "deadlines"],
  ["approval", "approvals"],
  ["asap"],
  ["emergency", "emergencies"],
  ["p0"],
  ["sev1"]
];
const CRITICAL_SECURITY_TERMS = ["outage", "outages", "security", "breach", "breaches", "breached"];
const DEFAULT_NOISE_TERMS = ["unsubscribe", "newsletter", "sale", "discount", "promo", "receipt", "shipping", "digest", "linkedin", "reddit"];
const SIGNAL_URGENT_TERMS = ["mentions_me", "reply_to_me"];
const BUILTIN_CATEGORIES_BY_ID = new Map(DEFAULT_PROMPT_PROFILE.categories.map((cat) => [cat.id, cat]));
const GENERIC_DECISION_LABELS = new Set([
  "URGENT",
  "NOT_URGENT",
  "NON_URGENT",
  "LABEL_0",
  "LABEL_1",
  "POSITIVE",
  "NEGATIVE",
  "TRUE",
  "FALSE"
]);

const escapeRegExp = (term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toWordMatchers = (terms) => terms.map((term) => new RegExp(`\\b${escapeRegExp(term)}\\b`, "i"));
const URGENT_MATCHERS = DEFAULT_URGENT_TERM_GROUPS.map((group) => new RegExp(`\\b(?:${group.map(escapeRegExp).join("|")})\\b`, "i"));
const CRITICAL_SECURITY_MATCHERS = toWordMatchers(CRITICAL_SECURITY_TERMS);
const NOISE_MATCHERS = toWordMatchers(DEFAULT_NOISE_TERMS);
const SIGNAL_URGENT_MATCHERS = toWordMatchers(SIGNAL_URGENT_TERMS);
const DOWN_MATCHER = /\bdown\b/i;

function clampUnit(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
}

function isBuiltinCategory(cat) {
  const builtin = BUILTIN_CATEGORIES_BY_ID.get(cat.id);
  if (!builtin) return false;
  if (cat.label !== builtin.label) return false;
  if (cat.promptGuidance && cat.promptGuidance !== builtin.promptGuidance) return false;
  if (builtin.priority === 0) {
    return cat.priority === 0 || cat.notify === "never";
  }
  return cat.priority >= 2 || cat.priority === 0 || cat.notify === "never";
}

function hasCustomCategories(projected) {
  if (!projected || !Array.isArray(projected.categories) || projected.categories.length === 0) {
    return true;
  }
  return projected.categories.some((cat) => !isBuiltinCategory(cat));
}

function isGenericDecisionLabel(label) {
  const normalized = String(label || "").trim().toUpperCase().replace(/[-\s]+/g, "_");
  return GENERIC_DECISION_LABELS.has(normalized);
}

function isKnownDecisionLabel(decision, profile) {
  if (!decision || typeof decision !== "object") return false;
  const projected = projectProfileForDecisionModel(profile);
  const hasSystemOneScore = parseFiniteNumber(decision.urgent_score) !== null;
  const categoryId = typeof decision.category_id === "string" ? decision.category_id.trim() : "";
  if (categoryId === "none" && hasSystemOneScore && isBoxProfile(profile)) return true;
  if (categoryId && !projected.labels.includes(categoryId)) return false;
  const label = typeof decision.label === "string" ? decision.label.trim() : "";
  if (!label) return false;
  if (label === "none" && hasSystemOneScore && isBoxProfile(profile)) return true;
  if (projected.labels.includes(label)) return true;
  return isGenericDecisionLabel(label);
}

function getSystemOneEscalationReason(decision, profile, categoryId, score, urgentScore, lowThreshold, highThreshold) {
  const silentMinConfidence = 1 - lowThreshold;
  if (isBoxProfile(profile) && categoryId) {
    const { inclusions, exclusions, lockedExclusions } = getActiveBoxCategories(profile);
    const isInclusion = inclusions.some((c) => c.id === categoryId);
    const isExclusion = exclusions.some((c) => c.id === categoryId) || categoryId === "dont_notify";
    const isNeither = categoryId === "none";
    if (!isInclusion && !isExclusion && !isNeither) {
      return `unknown_category:${categoryId}`;
    }
    if (!isNeither && score <= lowThreshold) {
      return "box_low_confidence";
    }
    if (isNeither || isExclusion) {
      return (urgentScore <= lowThreshold && score >= silentMinConfidence) ? null : "uncertain_confidence";
    }
    if (urgentScore < highThreshold || score < highThreshold) {
      return "uncertain_confidence";
    }
    if (lockedExclusions.length > 0) {
      return "org_locked_exclusion_check";
    }
    return null;
  }
  if (categoryId) {
    const projected = projectProfileForDecisionModel(profile);
    if (!projected.labels.includes(categoryId)) {
      return `unknown_category:${categoryId}`;
    }
    if (projected.exclusions.includes(categoryId)) {
      return (urgentScore <= lowThreshold && score >= silentMinConfidence) ? null : "uncertain_confidence";
    }
    return (urgentScore >= highThreshold && score >= highThreshold) ? null : "uncertain_confidence";
  }
  return (urgentScore <= lowThreshold || urgentScore >= highThreshold) ? null : "uncertain_confidence";
}

export function getDecisionEscalationReason(decision, profile, lowThreshold, highThreshold, escalatedSet) {
  const score = parseFiniteNumber(decision?.score ?? decision?.confidence);
  if (!decision || score === null) return "invalid_decision_output";
  const categoryId = typeof decision.category_id === "string" && decision.category_id.trim()
    ? decision.category_id.trim()
    : null;
  if (categoryId && escalatedSet.has(categoryId)) return `escalated_category:${categoryId}`;
  const urgentScore = parseFiniteNumber(decision?.urgent_score);
  if (urgentScore !== null) {
    return getSystemOneEscalationReason(decision, profile, categoryId, score, urgentScore, lowThreshold, highThreshold);
  }
  const label = typeof decision.label === "string" ? decision.label.trim() : "";
  if (label !== "AMBIGUOUS" && !isKnownDecisionLabel(decision, profile)) {
    return label ? `unknown_category:${label}` : "unknown_category";
  }
  if (score <= lowThreshold || score >= highThreshold) {
    if (label === "AMBIGUOUS") return "unknown_category:AMBIGUOUS";
    if (score <= lowThreshold && categoryId && isKnownBoxCategoryId(profile, categoryId)) {
      return "box_low_confidence";
    }
    return null;
  }
  return "uncertain_confidence";
}

function buildResultFromScores(label, score, scoresByCategory, profile, threshold) {
  const projected = projectProfileForDecisionModel(profile);
  const clamped = clampUnit(score);
  const normalizedLabel = String(label || "").trim();
  const isExclusion = projected.exclusions.includes(normalizedLabel);
  const isUrgentLabel = !isExclusion && (
    projected.priorities[normalizedLabel] >= 2
    || (normalizedLabel.toUpperCase().includes("URGENT") && !normalizedLabel.toUpperCase().includes("NOT") && !normalizedLabel.toUpperCase().includes("NON"))
    || ["LABEL_1", "POSITIVE", "TRUE"].includes(normalizedLabel.toUpperCase())
  );
  const isUrgent = isExclusion ? false : (isUrgentLabel && clamped >= threshold);
  const priority = isUrgent ? (projected.priorities[normalizedLabel] ?? (clamped >= 0.8 ? 3 : 2)) : 0;
  const categoryId = projected.labels.includes(normalizedLabel) ? normalizedLabel : null;
  return {
    is_urgent: Boolean(isUrgent),
    account_type: "OTHER",
    priority,
    category_id: categoryId,
    confidence: clamped,
    label: normalizedLabel || (isUrgent ? "URGENT" : "NOT_URGENT"),
    score: clamped,
    scoresByCategory: scoresByCategory || (categoryId ? { [categoryId]: clamped } : {}),
    reason: `Decision model classified as ${normalizedLabel || (isUrgent ? "URGENT" : "NOT_URGENT")} (score: ${clamped.toFixed(2)})`,
    summary: ""
  };
}

export function normalizeDecisionOutput(rawOutput, profile = null, options = {}) {
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.5;
  if (!rawOutput) return null;

  if (Array.isArray(rawOutput)) {
    if (rawOutput.length === 0) return null;
    let top = rawOutput[0];
    const scores = {};
    for (const item of rawOutput) {
      if (item?.label) scores[item.label] = clampUnit(item.score);
      if (Number(item?.score ?? 0) > Number(top?.score ?? 0)) top = item;
    }
    if (!String(top?.label || "").trim()) return null;
    return buildResultFromScores(top?.label, top?.score, scores, profile, threshold);
  }

  if (typeof rawOutput !== "object") return null;

  if (rawOutput.scoresByCategory && typeof rawOutput.scoresByCategory === "object") {
    let bestLabel = rawOutput.label || "";
    let bestScore = -1;
    for (const [cat, val] of Object.entries(rawOutput.scoresByCategory)) {
      const s = clampUnit(val);
      if (s > bestScore) { bestScore = s; bestLabel = cat; }
    }
    if (!String(bestLabel).trim()) return null;
    const effectiveScore = rawOutput.score !== undefined ? rawOutput.score : Math.max(0, bestScore);
    return buildResultFromScores(bestLabel, effectiveScore, rawOutput.scoresByCategory, profile, threshold);
  }

  if (rawOutput.label !== undefined && rawOutput.score !== undefined) {
    if (!String(rawOutput.label || "").trim()) return null;
    return buildResultFromScores(rawOutput.label, rawOutput.score, null, profile, threshold);
  }

  if (typeof rawOutput.is_urgent === "boolean") {
    const score = clampUnit(rawOutput.confidence ?? rawOutput.score ?? (rawOutput.is_urgent ? 0.9 : 0.1));
    const categoryId = typeof rawOutput.category_id === "string" ? rawOutput.category_id.trim() : "";
    const preservedLabel = typeof rawOutput.label === "string" ? rawOutput.label.trim() : "";
    return {
      ...rawOutput,
      label: categoryId || preservedLabel || (rawOutput.is_urgent ? "URGENT" : "NOT_URGENT"),
      score,
      confidence: score,
      summary: typeof rawOutput.summary === "string" ? rawOutput.summary : ""
    };
  }
  return null;
}

function heuristicClassify(text, projected) {
  if (projected && hasCustomCategories(projected)) {
    return { label: "AMBIGUOUS", score: 0.5, scoresByCategory: {} };
  }
  const value = String(text || "");
  let urgentHits = 0;
  let noiseHits = 0;
  for (const matcher of URGENT_MATCHERS) if (matcher.test(value)) urgentHits++;
  for (const matcher of NOISE_MATCHERS) if (matcher.test(value)) noiseHits++;
  if (SIGNAL_URGENT_MATCHERS.some((matcher) => matcher.test(value))) urgentHits++;
  if (urgentHits === 0 && noiseHits === 0) return { label: "AMBIGUOUS", score: 0.5, scoresByCategory: {} };
  if (noiseHits > 0 && urgentHits === 0) {
    if (DOWN_MATCHER.test(value)) {
      return { label: "AMBIGUOUS", score: 0.5, scoresByCategory: {} };
    }
    const score = Math.max(0.05, 0.28 - Math.min(noiseHits - 1, 3) * 0.06);
    return { label: "newsletter_noise", score, scoresByCategory: { newsletter_noise: 1 - score } };
  }
  const score = Math.min(0.96, 0.72 + Math.min(urgentHits, 4) * 0.07 - Math.min(noiseHits, 2) * 0.15);
  const label = CRITICAL_SECURITY_MATCHERS.some((matcher) => matcher.test(value))
    ? "critical_security"
    : "work_blocker";
  return { label, score, scoresByCategory: { [label]: score } };
}

export function createLocalDecisionProvider(options = {}) {
  const classify = typeof options.classify === "function" ? options.classify : (input, projected) => heuristicClassify(input, projected);
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.5;
  const defaultProfile = options.profile || null;

  return {
    id: "local-decision",
    kind: "decision",
    async invoke(_env, _model, prompt, callOptions = {}) {
      const profile = callOptions.profile || defaultProfile;
      const projected = projectProfileForDecisionModel(profile);
      const raw = await classify(prompt, projected, callOptions);
      const normalized = normalizeDecisionOutput(raw, profile, { threshold: callOptions.threshold ?? threshold });
      if (!normalized) throw new Error("Local decision classifier returned invalid output");
      return normalized;
    }
  };
}

export async function evaluateDecisionStage(options = {}) {
  const {
    env,
    decisionInvoker,
    decisionModel = "heuristic-v1",
    decisionText = "",
    profile,
    lowThreshold = 0.3,
    highThreshold = 0.75,
    escalatedSet = new Set(),
    callOptions = {},
    secrets = []
  } = options;
  try {
    const raw = await decisionInvoker(env, decisionModel, decisionText, {
      ...callOptions,
      profile,
      threshold: callOptions.threshold ?? highThreshold
    });
    const normalized = normalizeDecisionOutput(raw, profile, { threshold: highThreshold });
    const score = parseFiniteNumber(normalized?.score ?? normalized?.confidence);
    const label = normalized?.label ?? normalized?.category_id ?? null;
    const catId = typeof normalized?.category_id === "string" ? normalized.category_id : null;
    const isSystemOne = parseFiniteNumber(normalized?.urgent_score) !== null;
    const escalationReason = getDecisionEscalationReason(normalized, profile, lowThreshold, highThreshold, escalatedSet);
    if (escalationReason || !normalized || score === null) {
      return {
        resolved: false,
        decision: normalized,
        candidate: null,
        cascadeMeta: {
          stage: "llm",
          escalated: true,
          decisionScore: score,
          decisionLabel: label,
          escalationReason: escalationReason || "invalid_decision_output"
        }
      };
    }
    const forceSilent = !isSystemOne && score <= lowThreshold;
    const candidate = {
      is_urgent: forceSilent ? false : Boolean(normalized.is_urgent),
      account_type: VALID_ACCOUNT_TYPES.has(normalized.account_type) ? normalized.account_type : "OTHER",
      reason: typeof normalized.reason === "string" ? normalized.reason : `Decision model (${label || "unknown"}, score: ${score.toFixed(2)})`,
      summary: typeof normalized.summary === "string" ? normalized.summary : "",
      priority: forceSilent ? 0 : (parseFiniteNumber(normalized.priority) ?? undefined),
      category_id: catId,
      confidence: score
    };
    return {
      resolved: true,
      decision: {
        ...normalized,
        is_urgent: candidate.is_urgent,
        ...(forceSilent ? { priority: 0 } : {})
      },
      candidate,
      cascadeMeta: {
        stage: "decision",
        escalated: false,
        decisionScore: score,
        decisionLabel: label
      }
    };
  } catch (err) {
    const safeMsg = Array.isArray(secrets) && secrets.length > 0
      ? redactAiSecrets(getErrorMessage(err), secrets)
      : getErrorMessage(err);
    return {
      resolved: false,
      decision: null,
      candidate: null,
      cascadeMeta: {
        stage: "llm",
        escalated: true,
        decisionScore: null,
        decisionLabel: null,
        escalationReason: `decision_error:${safeMsg}`
      }
    };
  }
}

export function createModelCascade(options = {}) {
  const {
    decisionInvoker,
    llmInvoker,
    lowThreshold = 0.3,
    highThreshold = 0.75,
    escalateCategories = [],
    profile = null
  } = options;
  if (typeof decisionInvoker !== "function") throw new Error("createModelCascade: decisionInvoker is required");
  if (typeof llmInvoker !== "function") throw new Error("createModelCascade: llmInvoker is required");
  const escalatedSet = new Set(Array.isArray(escalateCategories) ? escalateCategories : []);

  return async (env, model, prompt, callOptions = {}) => {
    const decisionInput = callOptions.rawText !== undefined ? callOptions.rawText : prompt;
    const activeProfile = callOptions.profile !== undefined ? callOptions.profile : profile;
    const stage = await evaluateDecisionStage({
      env,
      decisionInvoker,
      decisionModel: callOptions.decisionModel || "heuristic-v1",
      decisionText: decisionInput,
      profile: activeProfile,
      lowThreshold,
      highThreshold,
      escalatedSet,
      callOptions
    });
    if (stage.resolved && stage.decision) {
      return {
        ...stage.decision,
        _cascade: stage.cascadeMeta
      };
    }

    const llmResult = await llmInvoker(env, model, prompt, callOptions);
    return {
      ...llmResult,
      _cascade: stage.cascadeMeta
    };
  };
}
