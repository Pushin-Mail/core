import { parseFiniteNumber } from "./envelope.js";
import { getActiveBoxCategories, isBoxProfile } from "./prompt-profile.js";

export function isKnownBoxCategoryId(profile, categoryId) {
  if (!isBoxProfile(profile) || !categoryId) return false;
  const { inclusions, exclusions } = getActiveBoxCategories(profile);
  return inclusions.some((c) => c.id === categoryId)
    || exclusions.some((c) => c.id === categoryId)
    || categoryId === "dont_notify";
}

function applyBoxCategoryPolicy(payload, profile, categoryId, confidence) {
  const { inclusions, exclusions } = getActiveBoxCategories(profile);
  const inclusionMap = new Map(inclusions.map((c) => [c.id, c]));
  const exclusionMap = new Map(exclusions.map((c) => [c.id, c]));
  const isKnownId = (id) => inclusionMap.has(id) || exclusionMap.has(id) || id === "dont_notify";
  const rawMatchedBoxes = Array.isArray(payload.matched_boxes)
    ? payload.matched_boxes.map((id) => String(id || "").trim()).filter(Boolean)
    : null;
  const matchedBoxes = rawMatchedBoxes !== null && (rawMatchedBoxes.length === 0 || rawMatchedBoxes.some(isKnownId))
    ? rawMatchedBoxes
    : null;
  const resolution = typeof payload.conflict_resolution === "string"
    ? payload.conflict_resolution.trim().toLowerCase()
    : "";
  const build = (matchedCategory, isUrgent, priority, resolvedId, unmatched) => ({
    matchedCategory,
    triage: {
      is_urgent: isUrgent,
      account_type: payload.account_type,
      reason: payload.reason,
      summary: typeof payload.summary === "string" ? payload.summary : "",
      priority,
      category_id: resolvedId,
      confidence
    },
    unmatched
  });
  const safeFallbackInclusion = () => {
    if (categoryId && inclusionMap.has(categoryId)) return inclusionMap.get(categoryId);
    const lowest = inclusions[inclusions.length - 1];
    return lowest ? { ...lowest, quietHoursOverride: false } : null;
  };
  const fallbackExclusion = exclusions.find((c) => c.locked !== true) || exclusions[0] || null;
  const lockedFromBoxes = matchedBoxes
    ? matchedBoxes.map((id) => exclusionMap.get(id)).find((cat) => cat && cat.locked === true)
    : null;
  const lockedFromCategory = categoryId && exclusionMap.get(categoryId)?.locked === true
    ? exclusionMap.get(categoryId)
    : null;
  const lockedExclusion = lockedFromBoxes || lockedFromCategory || null;
  if (lockedExclusion) {
    return build(lockedExclusion, false, 0, lockedExclusion.id, false);
  }

  if (matchedBoxes !== null) {
    if (matchedBoxes.length === 0) {
      if (payload.is_urgent === true && resolution !== "exclusion_more_specific" && categoryId && inclusionMap.has(categoryId)) {
        const matched = inclusionMap.get(categoryId);
        return build(matched, true, matched.priority, matched.id, false);
      }
      return build(fallbackExclusion, false, 0, "dont_notify", true);
    }
    const matchedInclusions = matchedBoxes
      .map((id) => inclusionMap.get(id))
      .filter(Boolean)
      .sort((a, b) => b.priority - a.priority);
    const matchedUserExclusion = matchedBoxes
      .map((id) => exclusionMap.get(id))
      .find((cat) => cat && cat.locked !== true) || (matchedBoxes.includes("dont_notify") ? (exclusionMap.get("dont_notify") || null) : null);
    const hasExclusionMatch = Boolean(matchedUserExclusion || matchedBoxes.includes("dont_notify"));
    if (matchedInclusions.length > 0 && hasExclusionMatch) {
      if (resolution === "exclusion_more_specific") {
        return build(matchedUserExclusion, false, 0, matchedUserExclusion?.id || "dont_notify", false);
      }
      const winner = matchedInclusions[0];
      return build(winner, true, winner.priority, winner.id, false);
    }
    if (matchedInclusions.length > 0) {
      const winner = matchedInclusions[0];
      return build(winner, true, winner.priority, winner.id, false);
    }
    if (hasExclusionMatch) {
      if (
        resolution === "inclusion_more_specific"
        || resolution === "unclear"
        || (payload.is_urgent === true && resolution !== "exclusion_more_specific" && categoryId && inclusionMap.has(categoryId))
      ) {
        const winner = safeFallbackInclusion();
        return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : "notify_me", false);
      }
      return build(matchedUserExclusion, false, 0, matchedUserExclusion?.id || "dont_notify", false);
    }
  }

  if (categoryId && inclusionMap.has(categoryId)) {
    const matched = inclusionMap.get(categoryId);
    return build(matched, true, matched.priority, matched.id, false);
  }
  const matchedExclusion = categoryId ? (exclusionMap.get(categoryId) || null) : null;
  if (matchedExclusion || categoryId === "dont_notify") {
    if (resolution !== "exclusion_more_specific" && (payload.is_urgent === true || resolution === "inclusion_more_specific" || resolution === "unclear")) {
      const winner = safeFallbackInclusion();
      return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : "notify_me", false);
    }
    return build(matchedExclusion, false, 0, matchedExclusion?.id || "dont_notify", false);
  }
  if (categoryId === "none" || categoryId === "unmatched") {
    return build(fallbackExclusion, false, 0, "dont_notify", true);
  }
  if (payload.is_urgent === true) {
    const winner = safeFallbackInclusion();
    return build(winner, true, winner ? winner.priority : 1, winner ? winner.id : null, false);
  }
  return build(fallbackExclusion, false, 0, "dont_notify", true);
}

export function applyCategoryPolicy(payload, profile, settings) {
  const settingsPriority = parseFiniteNumber(settings?.defaultPriority);
  const defaultPriority = payload.is_urgent ? (settingsPriority !== null ? settingsPriority : 1) : 0;
  const categoryId = typeof payload.category_id === "string" ? payload.category_id.trim() : "";
  const rawConfidence = parseFiniteNumber(payload.confidence);
  const confidence = rawConfidence !== null ? Math.max(0, Math.min(1, rawConfidence)) : null;
  if (isBoxProfile(profile)) {
    return applyBoxCategoryPolicy(payload, profile, categoryId, confidence);
  }
  const matchedCategory = profile && categoryId ? profile.categories.find((c) => c.enabled && c.id === categoryId) || null : null;
  const rawPriority = parseFiniteNumber(payload.priority);
  let isUrgent = payload.is_urgent;
  let priority = rawPriority !== null ? Math.max(0, Math.min(3, Math.round(rawPriority))) : (matchedCategory ? matchedCategory.priority : defaultPriority);
  if (matchedCategory?.notify === "never" || matchedCategory?.priority === 0) {
    isUrgent = false;
    priority = 0;
  } else if (matchedCategory?.notify === "always") {
    isUrgent = true;
    if (priority === 0) priority = matchedCategory.priority;
  }
  return {
    matchedCategory,
    triage: {
      is_urgent: isUrgent,
      account_type: payload.account_type,
      reason: payload.reason,
      summary: typeof payload.summary === "string" ? payload.summary : "",
      priority,
      category_id: categoryId || null,
      confidence
    },
    unmatched: undefined
  };
}

export function resolveProfileBoxDisplayLabel(result, activeProfile) {
  if (result?._meta?.source === "rule") {
    return `Rule: ${result._meta.matchedRule?.rule || "rule"}`;
  }
  if (result?._meta?.unmatched === true) {
    return "Don't notify me about";
  }
  const catId = result?.category_id;
  if (catId === "dont_notify") return "Don't notify me about";
  if (isBoxProfile(activeProfile)) {
    const { inclusions, exclusion } = getActiveBoxCategories(activeProfile);
    if (catId) {
      const hit = inclusions.find((c) => c.id === catId);
      if (hit) return hit.label;
      if (exclusion && exclusion.id === catId) return exclusion.label;
    }
  } else if (activeProfile && Array.isArray(activeProfile.categories) && catId) {
    const hit = activeProfile.categories.find((c) => c && c.id === catId);
    if (hit?.label) return hit.label;
  }
  return catId || (result?.is_urgent ? "Notify me about" : "Don't notify me about");
}
