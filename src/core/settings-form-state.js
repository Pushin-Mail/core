export function createSettingsFormState() {
  const DEFAULT_CASCADE_PRESETS = {
    cautious: { lowThreshold: 0.05, highThreshold: 0.9 },
    balanced: { lowThreshold: 0.08, highThreshold: 0.85 },
    aggressive: { lowThreshold: 0.12, highThreshold: 0.78 }
  };

  const SERVERLESS_RUNTIMES = new Set(["cloudflare", "vercel", "deno"]);

  const makeBoxCategory = (id, label, priority, notify, promptGuidance, quietHoursOverride = false) => ({
    id,
    label,
    priority,
    notify,
    enabled: true,
    quietHoursOverride: Boolean(quietHoursOverride),
    targetFilter: null,
    promptGuidance: String(promptGuidance ?? "")
  });

  const buildBoxPromptProfile = (boxes = {}) => {
    const priorityMode = Boolean(boxes.priorityMode);
    const categories = [];
    if (priorityMode) {
      const criticalText = String(boxes.critical ?? "");
      const importantText = String(boxes.important ?? "");
      const normalText = String(boxes.normal ?? "");
      const criticalQuiet = boxes.criticalQuietHoursOverride !== false;
      if (criticalText.trim()) categories.push(makeBoxCategory("critical", "Critical", 3, "always", criticalText, criticalQuiet));
      if (importantText.trim()) categories.push(makeBoxCategory("important", "Important", 2, "always", importantText, false));
      if (normalText.trim()) categories.push(makeBoxCategory("normal", "Normal", 1, "always", normalText, false));
    } else {
      const notifyText = String(boxes.notifyMe ?? "");
      if (notifyText.trim()) categories.push(makeBoxCategory("notify_me", "Notify me about", 2, "always", notifyText, false));
    }
    const dontNotifyText = String(boxes.dontNotify ?? "");
    if (dontNotifyText.trim()) categories.push(makeBoxCategory("dont_notify", "Don't notify me about", 0, "never", dontNotifyText, false));
    return {
      id: priorityMode ? "priority_boxes" : "plain_boxes",
      name: priorityMode ? "Priority Boxes" : "Plain-Language Boxes",
      mode: "boxes",
      priorityMode,
      categories
    };
  };

  const extractBoxState = (profile) => {
    const empty = {
      isBoxMode: false,
      priorityMode: false,
      notifyMe: "",
      critical: "",
      important: "",
      normal: "",
      dontNotify: "",
      criticalQuietHoursOverride: true
    };
    if (!profile || typeof profile !== "object" || profile.mode !== "boxes") return empty;
    const cats = Array.isArray(profile.categories) ? profile.categories : [];
    const byId = new Map(cats.filter((c) => c && typeof c === "object").map((c) => [c.id, c]));
    const criticalCat = byId.get("critical");
    return {
      isBoxMode: true,
      priorityMode: Boolean(profile.priorityMode),
      notifyMe: String(byId.get("notify_me")?.promptGuidance ?? ""),
      critical: String(criticalCat?.promptGuidance ?? ""),
      important: String(byId.get("important")?.promptGuidance ?? ""),
      normal: String(byId.get("normal")?.promptGuidance ?? ""),
      dontNotify: String(byId.get("dont_notify")?.promptGuidance ?? ""),
      criticalQuietHoursOverride: criticalCat ? Boolean(criticalCat.quietHoursOverride) : true
    };
  };

  const isLocalOrPrivateHost = (url) => {
    try {
      const parsed = new URL(String(url || "").trim());
      if (!/^https?:$/.test(parsed.protocol)) return false;
      const h = parsed.hostname || "";
      return /^(localhost|ollama|\[::1\])$/.test(h)
        || /^(127|10)\.\d+\.\d+\.\d+$/.test(h)
        || /^192\.168\.\d+\.\d+$/.test(h)
        || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)
        || /^\[f[cd][0-9a-f]{2}:/.test(h);
    } catch {
      return false;
    }
  };

  const isServerlessRuntimeName = (runtime) => SERVERLESS_RUNTIMES.has(String(runtime || "").trim().toLowerCase());

  const getServerlessPrivateUrlWarning = (runtime, rawUrl, kind = "ai") => {
    const rt = String(runtime || "").trim().toLowerCase();
    const url = String(rawUrl || "").trim();
    if (!isServerlessRuntimeName(rt) || !url || !isLocalOrPrivateHost(url)) return "";
    if (kind === "cascade") {
      return `Warning: ${url} is localhost or a private network address, which cannot be reached from ${rt}. Run Pushin Mail on Node/Docker on the same network, or expose the server over a public HTTPS tunnel with an API key.`;
    }
    return `Warning: ${url} is localhost or a private network address, which cannot be reached from ${rt}. Use a public HTTPS tunnel (such as Cloudflare Tunnel) or choose Ollama Cloud / a hosted provider.`;
  };

  const matchCascadePreset = (cascade, presetsInput) => {
    const low = Number(cascade?.lowThreshold);
    const high = Number(cascade?.highThreshold);
    const presets = presetsInput && typeof presetsInput === "object" ? presetsInput : DEFAULT_CASCADE_PRESETS;
    for (const key of ["cautious", "balanced", "aggressive"]) {
      const p = presets[key];
      if (p && Math.abs(low - Number(p.lowThreshold)) < 1e-9 && Math.abs(high - Number(p.highThreshold)) < 1e-9) {
        return key;
      }
    }
    return "custom";
  };

  const isUntouchedLegacyThresholds = (cascade) => (
    Math.abs(Number(cascade?.lowThreshold ?? 0.3) - 0.3) < 1e-9
    && Math.abs(Number(cascade?.highThreshold ?? 0.75) - 0.75) < 1e-9
  );

  const isLegacyDefaultCascade = (cascade) => (
    !cascade?.enabled
    && (cascade?.decisionProvider || "local-decision") === "local-decision"
    && (cascade?.decisionModel || "heuristic-v1") === "heuristic-v1"
    && isUntouchedLegacyThresholds(cascade)
  );

  const comparableUrl = (url) => String(url || "").trim().toLowerCase().replace(/\/+$/, "").replace(/\/(chat\/completions|messages)$/, "");

  const initAiCredentialFormState = (settings, selectedProvider, meta, providerLabelFn) => {
    const aiSavedKey = settings?.aiApiKey || "";
    const initialOwner = aiSavedKey ? (settings?.aiApiKeyProvider || settings?.aiProvider || "cloudflare") : "";
    const aiSavedOwner = initialOwner;
    const aiSavedBaseUrl = settings?.aiBaseUrl || "https://api.openai.com/v1";
    const aiKeyDrafts = initialOwner ? { [initialOwner]: { key: aiSavedKey, baseUrl: settings?.aiBaseUrl || "" } } : {};
    const providerId = selectedProvider?.id || settings?.aiProvider || "cloudflare";
    const notes = [];
    if (meta?.aiProviderError) notes.push(meta.aiProviderError);
    const aiForeignCredentials = Boolean(
      (selectedProvider?.requiresApiKey || selectedProvider?.supportsApiKey)
      && initialOwner
      && initialOwner !== providerId
    );
    const visibleKey = aiForeignCredentials ? "" : aiSavedKey;
    const visibleBaseUrl = aiForeignCredentials ? "" : (settings?.aiBaseUrl || "");
    const aiKeyOwner = aiForeignCredentials ? "" : initialOwner;
    if (aiForeignCredentials) {
      const label = typeof providerLabelFn === "function" ? providerLabelFn(providerId) : providerId;
      notes.push(`The saved API key and base URL belong to another provider and are not used for ${label}. Entering either one here replaces them.`);
    }
    return {
      aiSavedKey,
      aiSavedOwner,
      aiSavedBaseUrl,
      aiKeyOwner,
      aiKeyDrafts,
      aiForeignCredentials,
      visibleKey,
      visibleBaseUrl,
      notes
    };
  };

  const buildAiCredentialSavePayload = (aiForeignCredentials, aiKeyOwner, aiApiKey, aiBaseUrl) => {
    if (aiForeignCredentials && !aiApiKey && !aiBaseUrl) return {};
    return { aiApiKey, aiApiKeyProvider: aiKeyOwner, aiBaseUrl };
  };

  const switchAiCredentialFormProvider = (state, selected, currentKey, currentBaseUrl, providerCatalog, hostPresets, providerLabelFn) => {
    const drafts = { ...(state?.aiKeyDrafts || {}) };
    const notes = [];
    let nextKey = currentKey;
    let nextBaseUrl = currentBaseUrl;
    let nextOwner = state?.aiKeyOwner || "";

    if (selected?.requiresApiKey || selected?.supportsApiKey) {
      const previousOwner = nextOwner;
      if (previousOwner) drafts[previousOwner] = { key: currentKey, baseUrl: currentBaseUrl };
      const draft = drafts[selected.id];
      nextKey = draft?.key || "";
      if (draft) nextBaseUrl = draft.baseUrl;
      nextOwner = nextKey ? selected.id : "";
      if (previousOwner && previousOwner !== selected.id && !nextOwner) {
        const prevLabel = typeof providerLabelFn === "function" ? providerLabelFn(previousOwner) : previousOwner;
        notes.push(`The ${prevLabel} API key is not reused and is removed when you save. Enter a key for ${selected.label}${selected.requiresApiKey ? "." : " if your server needs one."}`);
      }
    }

    if (selected?.supportsBaseUrl && !drafts[selected.id]) {
      const current = comparableUrl(nextBaseUrl);
      const presets = Array.isArray(hostPresets) ? hostPresets : [];
      const catalog = Array.isArray(providerCatalog) ? providerCatalog : [];
      const own = [selected.defaultBaseUrl, ...(selected.id === "openai" ? presets.map((p) => p.baseUrl) : [])].map(comparableUrl);
      const known = [...catalog.map((p) => p.defaultBaseUrl), ...presets.map((p) => p.baseUrl)].map(comparableUrl);
      if (!current || (!own.includes(current) && known.includes(current))) {
        nextBaseUrl = selected.defaultBaseUrl || "";
      } else if (!own.includes(current)) {
        notes.push(`Your custom base URL was kept. Check that it serves ${selected.label} before saving.`);
      }
    }

    return {
      aiKeyOwner: nextOwner,
      aiKeyDrafts: drafts,
      visibleKey: nextKey,
      visibleBaseUrl: nextBaseUrl,
      notes
    };
  };

  return {
    DEFAULT_CASCADE_PRESETS,
    buildBoxPromptProfile,
    extractBoxState,
    isLocalOrPrivateHost,
    isServerlessRuntimeName,
    getServerlessPrivateUrlWarning,
    matchCascadePreset,
    isUntouchedLegacyThresholds,
    isLegacyDefaultCascade,
    initAiCredentialFormState,
    buildAiCredentialSavePayload,
    switchAiCredentialFormProvider
  };
}

const formState = createSettingsFormState();

export const {
  DEFAULT_CASCADE_PRESETS,
  buildBoxPromptProfile,
  extractBoxState,
  isLocalOrPrivateHost,
  isServerlessRuntimeName,
  getServerlessPrivateUrlWarning,
  matchCascadePreset,
  isUntouchedLegacyThresholds,
  isLegacyDefaultCascade,
  initAiCredentialFormState,
  buildAiCredentialSavePayload,
  switchAiCredentialFormProvider
} = formState;

export function renderSettingsFormStateScript() {
  return `(function(){var __name=function(fn){return fn;};window.PushinSettingsFormState=(${createSettingsFormState.toString()})();})();\n`;
}
