import { formatEnvelopeSender, isEnvelopeBatch, parseFiniteNumber } from "../core/envelope.js";
import { getActiveBoxCategories, isBoxProfile, projectProfileForDecisionModel } from "../core/prompt-profile.js";

const CLEF_MODEL_PATTERN = /^(?:@cf\/cloudflare\/)?clef(?:-(?:flash|2))?$/i;
const MAX_CHOICE_OPTIONS = 255;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BOX_NEITHER_CRITERIA = "Does not match any Notify me about or Don't notify me about box.";

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isUnitProbability(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function isClefModel(model) {
  return CLEF_MODEL_PATTERN.test(String(model || "").trim());
}

export function resolveSystemOneModel(model) {
  const trimmed = String(model || "").trim();
  const stripped = trimmed.replace(/^@cf\/cloudflare\//i, "");
  return isClefModel(trimmed) ? stripped.toLowerCase() : trimmed;
}

function buildSignalsState(signals) {
  const raw = isPlainObject(signals) ? signals : {};
  const state = {
    isDirectMessage: Boolean(raw.isDirectMessage),
    mentionsMe: Boolean(raw.mentionsMe),
    isReplyToMe: Boolean(raw.isReplyToMe),
    isSystemEvent: Boolean(raw.isSystemEvent)
  };
  if (Array.isArray(raw.attachmentTypes) && raw.attachmentTypes.length > 0) {
    state.attachmentTypes = raw.attachmentTypes.map((t) => String(t)).filter(Boolean);
  }
  return state;
}

function buildMessageStateEntry(msg) {
  const entry = {
    sender: formatEnvelopeSender(msg?.sender ?? msg?.from),
    body: String(msg?.bodyText ?? msg?.body ?? ""),
    signals: buildSignalsState(msg?.signals)
  };
  if (msg?.subject) entry.subject = String(msg.subject);
  if (msg?.date) entry.date = String(msg.date);
  if (Array.isArray(msg?.labels) && msg.labels.length > 0) {
    entry.labels = msg.labels.map((l) => String(l)).filter(Boolean);
  }
  if (Array.isArray(msg?.attachmentsMeta) && msg.attachmentsMeta.length > 0) {
    entry.attachmentsMeta = msg.attachmentsMeta;
  }
  if (msg?.quotedMessage?.text) {
    entry.quotedMessage = {
      sender: String(msg.quotedMessage.sender || ""),
      text: String(msg.quotedMessage.text)
    };
  }
  return entry;
}

function buildSystemOneState(input) {
  if (typeof input === "string") {
    return { body: input };
  }
  if (!isPlainObject(input)) {
    return { body: "" };
  }
  if (isEnvelopeBatch(input)) {
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const contextMessages = Array.isArray(input.contextMessages) ? input.contextMessages : [];
    const conv = isPlainObject(input.conversation) ? input.conversation : {};
    return {
      kind: "batch",
      source: {
        kind: String(input.source?.kind || "chat"),
        provider: String(input.source?.provider || "chat")
      },
      conversation: {
        id: String(conv.id || ""),
        type: String(conv.type || "dm"),
        name: String(conv.name || "")
      },
      signals: {
        isDirectMessage: messages.some((m) => Boolean(m?.signals?.isDirectMessage)),
        mentionsMe: messages.some((m) => Boolean(m?.signals?.mentionsMe)),
        isReplyToMe: messages.some((m) => Boolean(m?.signals?.isReplyToMe)),
        isSystemEvent: messages.some((m) => Boolean(m?.signals?.isSystemEvent))
      },
      context: contextMessages.map(buildMessageStateEntry),
      messages: messages.map(buildMessageStateEntry)
    };
  }

  const state = {
    source: {
      kind: String(input.source?.kind || "email"),
      provider: String(input.source?.provider || "email")
    },
    sender: formatEnvelopeSender(input.sender ?? input.from),
    subject: String(input.subject || ""),
    body: String(input.bodyText ?? input.body ?? ""),
    signals: buildSignalsState(input.signals)
  };
  if (input.to) state.to = String(input.to);
  if (input.date) state.date = String(input.date);
  if (Array.isArray(input.labels) && input.labels.length > 0) {
    state.labels = input.labels.map((l) => String(l)).filter(Boolean);
  }
  if (Array.isArray(input.attachmentsMeta) && input.attachmentsMeta.length > 0) {
    state.attachmentsMeta = input.attachmentsMeta;
  }
  if (isPlainObject(input.conversation) && (input.conversation.id || input.conversation.name)) {
    state.conversation = {
      id: String(input.conversation.id || ""),
      type: String(input.conversation.type || "email"),
      name: String(input.conversation.name || "")
    };
  }
  if (input.quotedMessage?.text) {
    state.quotedMessage = {
      sender: String(input.quotedMessage.sender || ""),
      text: String(input.quotedMessage.text)
    };
  }
  return state;
}

function buildSystemOneQuestions(profile) {
  if (isBoxProfile(profile)) {
    const { inclusions, exclusions, lockedExclusions, userExclusions } = getActiveBoxCategories(profile);
    const trueCriteria = inclusions.map((c) => String(c.promptGuidance || "").trim() || c.label).filter(Boolean).join(" ");
    const falseCriteria = exclusions.map((c) => String(c.promptGuidance || "").trim() || c.label).filter(Boolean).join(" ");
    const criteria = {};
    let count = 0;
    for (const cat of [...inclusions, ...exclusions]) {
      const id = String(cat.id || "").trim();
      if (!id || UNSAFE_KEYS.has(id) || hasOwn(criteria, id)) continue;
      criteria[id] = String(cat.promptGuidance || "").trim() || cat.label || id;
      count++;
      if (count >= MAX_CHOICE_OPTIONS - 1) break;
    }
    criteria.neither = BOX_NEITHER_CRITERIA;
    const conflictNote = lockedExclusions.length > 0
      ? " Mandatory org exclusions always win; for user boxes, the more specific instruction wins, and if unclear choose the matching Notify box."
      : (userExclusions.length > 0 ? " If both match, the more specific instruction wins; if unclear choose the matching Notify box." : "");
    return {
      urgent: {
        type: "noul",
        instructions: "Does this message match any \"Notify me about\" box (even if it does not sound urgent)?" + conflictNote,
        criteria: {
          true: trueCriteria || "Critical security alerts, outages, blockers, or time-sensitive direct requests.",
          false: falseCriteria || "Messages matching none of the Notify me about boxes."
        }
      },
      category: {
        type: "choice",
        instructions: "Which box best matches this message? Choose 'neither' if none match." + conflictNote,
        criteria
      }
    };
  }
  const hasActiveProfile = isPlainObject(profile) || Array.isArray(profile);
  const projected = projectProfileForDecisionModel(profile);
  const sorted = [...projected.categories].sort((a, b) => b.priority - a.priority);
  const inclusions = sorted.filter((c) => c.priority > 0 && c.notify !== "never");
  const exclusions = sorted.filter((c) => c.priority === 0 || c.notify === "never");
  const trueCriteria = inclusions.map((c) => c.promptGuidance || c.label).filter(Boolean).join(" ");
  const falseCriteria = exclusions.map((c) => c.promptGuidance || c.label).filter(Boolean).join(" ");

  const questions = {
    urgent: {
      type: "noul",
      instructions: "Does this message require an immediate mobile push notification?",
      criteria: {
        true: trueCriteria || "Critical security alerts, outages, blockers, or time-sensitive direct requests.",
        false: falseCriteria || "Promotions, newsletters, receipts, shipping alerts, social pings, or routine noise."
      }
    }
  };

  if (hasActiveProfile) {
    const criteria = {};
    let count = 0;
    for (const cat of sorted) {
      const id = String(cat.id || "").trim();
      if (!id || UNSAFE_KEYS.has(id) || hasOwn(criteria, id)) continue;
      criteria[id] = cat.promptGuidance || cat.label || id;
      count++;
      if (count >= MAX_CHOICE_OPTIONS) break;
    }
    if (count >= 2) {
      questions.category = {
        type: "choice",
        instructions: "Which triage category best matches this message?",
        criteria
      };
    }
  }

  return questions;
}

export function buildSystemOneRequest(input, options = {}) {
  const model = resolveSystemOneModel(options.model || "clef");
  return {
    model,
    state: buildSystemOneState(input),
    questions: buildSystemOneQuestions(options.profile)
  };
}

function readNoulAnswer(answers, questionId) {
  const answer = hasOwn(answers, questionId) ? answers[questionId] : undefined;
  if (!isPlainObject(answer) || answer.type !== "noul" || !isUnitProbability(answer.noul)) {
    throw new Error(`Malformed System One answer for '${questionId}': expected noul probability in [0, 1]`);
  }
  return answer.noul;
}

function readChoiceAnswer(answers, questionId, allowedCriteria) {
  const answer = hasOwn(answers, questionId) ? answers[questionId] : undefined;
  if (!isPlainObject(answer) || answer.type !== "choice" || typeof answer.choice !== "string" || !answer.choice) {
    throw new Error(`Malformed System One answer for '${questionId}': expected choice string`);
  }
  if (!hasOwn(allowedCriteria, answer.choice)) {
    throw new Error(`Malformed System One answer for '${questionId}': unknown option '${answer.choice}'`);
  }
  if (!isPlainObject(answer.probabilities)) {
    throw new Error(`Malformed System One answer for '${questionId}': expected probabilities object`);
  }
  const allowedKeys = Object.keys(allowedCriteria);
  for (const optionId of allowedKeys) {
    if (!hasOwn(answer.probabilities, optionId)) {
      throw new Error(`Malformed System One answer for '${questionId}': missing probability for '${optionId}'`);
    }
  }
  let maxProb = -1;
  for (const [optionId, prob] of Object.entries(answer.probabilities)) {
    if (!hasOwn(allowedCriteria, optionId)) {
      throw new Error(`Malformed System One answer for '${questionId}': unknown option '${optionId}' in probabilities`);
    }
    if (!isUnitProbability(prob)) {
      throw new Error(`Malformed System One answer for '${questionId}': invalid probability for '${optionId}'`);
    }
    if (prob > maxProb) maxProb = prob;
  }
  if (answer.probabilities[answer.choice] < maxProb) {
    throw new Error(`Malformed System One answer for '${questionId}': choice '${answer.choice}' does not have the highest probability`);
  }
  if (!isUnitProbability(answer.confidence)) {
    throw new Error(`Malformed System One answer for '${questionId}': expected confidence in [0, 1]`);
  }
  return answer;
}

export function parseSystemOneResponse(response, request, options = {}) {
  if (!isPlainObject(response) || !isPlainObject(response.answers)) {
    throw new Error("Malformed System One response: expected object with answers");
  }
  const questions = isPlainObject(request?.questions) ? request.questions : {};
  if (!isPlainObject(questions.urgent)) {
    throw new Error("Malformed System One request: missing 'urgent' question");
  }

  const rawThreshold = parseFiniteNumber(options.threshold);
  const threshold = rawThreshold !== null ? Math.max(0, Math.min(1, rawThreshold)) : 0.5;
  const urgentScore = readNoulAnswer(response.answers, "urgent");
  const isUrgent = urgentScore >= threshold;

  let categoryId = null;
  let confidence = urgentScore;
  let reason = `Decision model urgency score: ${urgentScore.toFixed(2)}`;

  if (isPlainObject(questions.category) && isPlainObject(questions.category.criteria)) {
    const choiceAnswer = readChoiceAnswer(response.answers, "category", questions.category.criteria);
    categoryId = choiceAnswer.choice;
    confidence = choiceAnswer.confidence;
    if (choiceAnswer.choice === "neither" && questions.category.criteria.neither === BOX_NEITHER_CRITERIA) {
      return {
        is_urgent: false,
        account_type: "OTHER",
        reason: `Decision model matched neither box (urgent: ${urgentScore.toFixed(2)}, confidence: ${choiceAnswer.confidence.toFixed(2)})`,
        summary: "",
        priority: 0,
        category_id: "none",
        confidence,
        urgent_score: urgentScore
      };
    }
    reason = `Decision model classified as ${choiceAnswer.choice} (urgent: ${urgentScore.toFixed(2)}, confidence: ${choiceAnswer.confidence.toFixed(2)})`;
  }

  const result = {
    is_urgent: isUrgent,
    account_type: "OTHER",
    reason,
    summary: "",
    category_id: categoryId,
    confidence,
    urgent_score: urgentScore
  };
  if (!isUrgent) {
    result.priority = 0;
  }
  return result;
}
