export const settingsClientScript = `
  let providerCatalog = [];
  let notifierSchemas = [];
  let metaState = {};
  let isDirty = false;
  let hasVerified = false;
  let isPopulating = false;
  let lastProviderId = 'cloudflare';
  let aiKeyOwner = '';
  let aiSavedKey = '';
  let aiSavedOwner = '';
  let aiSavedBaseUrl = '';
  let aiKeyDrafts = {};
  let aiForeignCredentials = false;
  let aiProviderDirty = false;
  let aiModelsDirty = false;
  let aiResultsVersion = 0;
  let cascadeDirty = false;
  let cascadeState = null;
  let cascadeLoadedUntouchedDefault = false;

  const el = (id) => document.getElementById(id);
  const getToken = () => el('adminToken').value.trim();

  const apiCall = async (path, options = {}) => {
    const url = new URL(path, window.location.origin);
    const token = getToken();
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(options.headers || {})
    };
    if (token) headers['X-Admin-Token'] = token;
    const res = await fetch(url.toString(), { ...options, headers });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text }; }
    return { ok: res.ok, status: res.status, data: json };
  };

  const setSaveStatus = (msg, kind = '') => {
    const toast = el('saveToast');
    toast.textContent = msg;
    toast.className = 'save-status' + (kind ? ' ' + kind : '');
    const badge = el('dirtyBadge');
    if (kind === 'dirty') { badge.textContent = 'Unsaved changes'; badge.className = 'badge warn'; }
    else if (kind === 'err') { badge.textContent = 'Error'; badge.className = 'badge warn'; }
    else { badge.textContent = 'Saved'; badge.className = 'badge ok'; }
  };

  const markDirty = () => {
    if (isPopulating) return;
    isDirty = true;
    setSaveStatus('You have unsaved changes', 'dirty');
    updateQuickStart();
  };

  const markTested = () => {
    hasVerified = true;
    updateQuickStart();
  };

  const showResult = (containerId, message, pass) => {
    const div = el(containerId);
    const item = document.createElement('div');
    item.className = 'test-result ' + (pass ? 'pass' : 'fail');
    item.textContent = message;
    div.prepend(item);
  };

  const updateOffsetBadge = () => {
    el('quietOffsetLabel').textContent = formatUtcOffset(el('quietOffset').value);
  };

  const updateQuickStart = () => {
    const cardCount = el('targetsContainer').querySelectorAll('.notification-target').length;
    const hasTarget = cardCount > 0 || Boolean(metaState.hasEnvPushover);
    el('targetsEmpty').classList.toggle('hidden', cardCount > 0);
    el('qsStep1').classList.toggle('done', hasTarget);
    el('qsNum1').textContent = hasTarget ? '✓' : '1';
    el('qsStep2').classList.toggle('done', hasVerified);
    el('qsNum2').textContent = hasVerified ? '✓' : '2';
    const note = el('envPushoverNote');
    if (cardCount === 0 && metaState.hasEnvPushover) {
      note.textContent = 'Pushover env fallback is active. You can add more channels below or jump straight to Step 2.';
    } else {
      note.textContent = 'Pick a channel to get urgent email alerts on your phone:';
    }
  };

  const populateSoundDatalist = () => {
    const list = el('soundList');
    if (!list || list.children.length > 0) return;
    PUSHOVER_SOUNDS.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s;
      list.appendChild(opt);
    });
  };

  const providerLabel = (id) => providerCatalog.find((p) => p.id === id)?.label || id;
  const comparableUrl = (url) => String(url || '').trim().toLowerCase().replace(/\\/+$/, '');

  const showAiNote = (messages) => {
    const note = el('aiSwitchNote');
    note.textContent = messages.join(' ');
    note.classList.toggle('hidden', messages.length === 0);
  };

  const clearAiResults = () => {
    aiResultsVersion += 1;
    ['aiConnectionResult', 'aiModelListResult', 'aiModelSuggestions'].forEach((id) => { if (el(id)) el(id).innerHTML = ''; });
  };

  const retiredModelSwaps = () => {
    const retired = providerCatalog.find((p) => p.id === el('aiProvider').value)?.retiredModels || {};
    return el('aiModels').value.split(',').map((m) => m.trim())
      .filter((m) => Object.prototype.hasOwnProperty.call(retired, m.replace(/^models\\//, '')))
      .map((m) => ({ from: m, to: retired[m.replace(/^models\\//, '')] }));
  };

  const updateModelsHint = () => {
    const hintEl = el('aiModelsHint');
    if (!hintEl) return;
    const selected = providerCatalog.find((p) => p.id === el('aiProvider').value);
    const raw = el('aiModels').value.trim();
    const envModels = metaState?.envAiModels || '';
    const recommended = (selected?.defaultModels || []).join(',');
    if (raw) {
      hintEl.textContent = 'Using custom model list. Clear this field to follow recommended models' + (recommended ? ' (' + recommended + ').' : '.');
      el('aiModels').placeholder = recommended ? 'Recommended: ' + recommended : 'Leave blank to use recommended models';
    } else if (envModels) {
      hintEl.textContent = 'Using AI_MODELS: ' + envModels;
      el('aiModels').placeholder = 'AI_MODELS: ' + envModels;
    } else {
      hintEl.textContent = recommended ? 'Using recommended models: ' + recommended : '';
      el('aiModels').placeholder = recommended ? 'Recommended: ' + recommended : 'Leave blank to use recommended models';
    }
    if (typeof updatePreviewCallEstimate === 'function') updatePreviewCallEstimate();
  };

  const updateActiveModelNote = () => {
    const note = el('aiActiveModelNote');
    if (!note) return;
    const status = metaState?.aiModelStatus;
    const parts = [];
    if (status?.swap?.summary) {
      parts.push(status.swap.summary);
    }
    if (Array.isArray(status?.upcomingRetirements) && status.upcomingRetirements.length > 0) {
      parts.push(status.upcomingRetirements.map((r) => (
        r.shutdownDate
          ? (r.model + ' retires on ' + r.shutdownDate + (r.replacement ? ' (replacement: ' + r.replacement + ')' : '') + '. No swap happens before that date.')
          : (r.model + ' is marked as retired (shutdown date not published)' + (r.replacement ? ' (replacement: ' + r.replacement + ')' : '') + '.')
      )).join(' '));
    }
    note.textContent = parts.join(' ');
    note.classList.toggle('hidden', parts.length === 0);
  };

  const updateRetiredNote = () => {
    const swaps = retiredModelSwaps();
    el('aiRetiredNote').classList.toggle('hidden', swaps.length === 0);
    el('aiRetiredText').textContent = swaps.map((s) => s.from + ' is retired or being retired. Switch to ' + s.to + '.').join(' ');
    el('aiRetiredSwitch').onclick = () => {
      const replacements = new Map(retiredModelSwaps().map((s) => [s.from, s.to]));
      const next = el('aiModels').value.split(',').map((m) => replacements.get(m.trim()) || m.trim()).filter(Boolean);
      el('aiModels').value = Array.from(new Set(next)).join(',');
      aiModelsDirty = true;
      if (typeof renderOrderedModels === 'function') renderOrderedModels();
      updateModelsHint();
      updateRetiredNote();
      markDirty();
    };
    if (swaps.length > 0) el('aiConfigSection').open = true;
    updateActiveModelNote();
  };

  const noteAiKeyInput = () => {
    const provider = el('aiProvider').value;
    const key = el('aiApiKey').value;
    aiKeyOwner = key ? provider : '';
    aiKeyDrafts[provider] = key ? { key, baseUrl: el('aiBaseUrl').value } : null;
  };

  const buildAiCredentialFields = () => {
    const aiApiKey = el('aiApiKey').value;
    const aiBaseUrl = el('aiBaseUrl').value;
    if (aiForeignCredentials && !aiApiKey && !aiBaseUrl) return {};
    return { aiApiKey, aiApiKeyProvider: aiKeyOwner, aiBaseUrl };
  };

  const loadAiFields = (s) => {
    aiSavedKey = s.aiApiKey || '';
    aiKeyOwner = aiSavedKey ? (s.aiApiKeyProvider || s.aiProvider || 'cloudflare') : '';
    aiSavedOwner = aiKeyOwner;
    aiSavedBaseUrl = s.aiBaseUrl || 'https://api.openai.com/v1';
    aiKeyDrafts = aiKeyOwner ? { [aiKeyOwner]: { key: aiSavedKey, baseUrl: s.aiBaseUrl || '' } } : {};
    el('aiModels').value = s.aiModels || '';
    if (typeof renderOrderedModels === 'function') renderOrderedModels();
    el('aiBaseUrl').value = s.aiBaseUrl || '';
    el('aiApiKey').value = aiSavedKey;
    aiForeignCredentials = false;
    aiProviderDirty = false;
    aiModelsDirty = false;
    renderProviderOptions(s.aiProvider || 'cloudflare');
    const provider = el('aiProvider').value;
    const selected = providerCatalog.find((p) => p.id === provider);
    const notes = [];
    if (metaState?.aiProviderError) {
      notes.push(metaState.aiProviderError);
      el('aiConfigSection').open = true;
    }
    aiForeignCredentials = Boolean((selected?.requiresApiKey || selected?.supportsApiKey) && aiKeyOwner && aiKeyOwner !== provider);
    if (aiForeignCredentials) {
      el('aiApiKey').value = '';
      el('aiBaseUrl').value = '';
      aiKeyOwner = '';
      notes.push('The saved API key and base URL belong to another provider and are not used for ' + providerLabel(provider) + '. Entering either one here replaces them.');
    }
    updateBaseUrlWarning();
    clearAiResults();
    showAiNote(notes);
    updateRetiredNote();
  };

  const reconcileSavedKey = (sent, saved) => {
    if (!sent.aiApiKey || !saved) return;
    aiSavedKey = saved.aiApiKey || '';
    aiSavedOwner = saved.aiApiKeyProvider || '';
    aiSavedBaseUrl = saved.aiBaseUrl || 'https://api.openai.com/v1';
    if (aiSavedKey) return;
    el('aiApiKey').value = '';
    aiKeyDrafts = {};
    noteAiKeyInput();
    showAiNote(['The saved API key belongs to another host, so it was removed. Enter a key for the current base URL if it needs one.']);
  };

  const isLocalOrPrivateHost = (url) => {
    try {
      const parsed = new URL(String(url || '').trim());
      if (!/^https?:$/.test(parsed.protocol)) return false;
      const h = parsed.hostname || '';
      return /^(localhost|ollama|\\[::1\\])$/.test(h)
        || /^(127|10)\\.\\d+\\.\\d+\\.\\d+$/.test(h)
        || /^192\\.168\\.\\d+\\.\\d+$/.test(h)
        || /^172\\.(1[6-9]|2\\d|3[01])\\.\\d+\\.\\d+$/.test(h)
        || /^\\[f[cd][0-9a-f]{2}:/.test(h);
    } catch {
      return false;
    }
  };

  const updateBaseUrlWarning = () => {
    const warn = el('aiBaseUrlWarning');
    if (!warn) return;
    const rt = String(metaState?.runtime || '').toLowerCase();
    const serverless = rt === 'cloudflare' || rt === 'vercel' || rt === 'deno';
    const url = el('aiBaseUrl').value.trim();
    const show = serverless && url && isLocalOrPrivateHost(url);
    warn.classList.toggle('hidden', !show);
    if (show) {
      warn.textContent = 'Warning: ' + url + ' is localhost or a private network address, which cannot be reached from ' + rt + '. Use a public HTTPS tunnel (such as Cloudflare Tunnel) or choose Ollama Cloud / a hosted provider.';
    }
  };

  const renderOllamaPresets = () => {
    const wrap = el('ollamaPresets');
    const hint = el('ollamaSuggestionHint');
    const guidance = metaState?.ollamaGuidance;
    if (hint) {
      hint.textContent = guidance?.suggestion || 'Use http://localhost:11434 on Node, http://ollama:11434 with Docker Compose, or a public HTTPS tunnel on Workers.';
    }
    if (!wrap) return;
    wrap.innerHTML = '';
    const presets = Array.isArray(guidance?.presets) ? guidance.presets : [];
    presets.forEach((preset) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.textContent = preset.label + ' (' + preset.baseUrl + ')';
      btn.onclick = () => {
        el('aiBaseUrl').value = preset.baseUrl;
        updateBaseUrlWarning();
        clearAiResults();
        markDirty();
      };
      wrap.appendChild(btn);
    });
  };

  const switchAiCredentials = (selected) => {
    const notes = [];
    if (selected.requiresApiKey || selected.supportsApiKey) {
      const previousOwner = aiKeyOwner;
      if (previousOwner) aiKeyDrafts[previousOwner] = { key: el('aiApiKey').value, baseUrl: el('aiBaseUrl').value };
      const draft = aiKeyDrafts[selected.id];
      el('aiApiKey').value = draft?.key || '';
      if (draft) el('aiBaseUrl').value = draft.baseUrl;
      aiKeyOwner = el('aiApiKey').value ? selected.id : '';
      if (previousOwner && previousOwner !== selected.id && !aiKeyOwner) {
        notes.push('The ' + providerLabel(previousOwner) + ' API key is not reused and is removed when you save. Enter a key for ' + selected.label + (selected.requiresApiKey ? '.' : ' if your server needs one.'));
      }
    }
    if (selected.supportsBaseUrl && !aiKeyDrafts[selected.id]) {
      const current = comparableUrl(el('aiBaseUrl').value);
      const own = [selected.defaultBaseUrl, ...(selected.id === 'openai' ? OPENAI_HOST_PRESETS.map((p) => p.baseUrl) : [])].map(comparableUrl);
      const known = [...providerCatalog.map((p) => p.defaultBaseUrl), ...OPENAI_HOST_PRESETS.map((p) => p.baseUrl)].map(comparableUrl);
      if (!current || (!own.includes(current) && known.includes(current))) {
        el('aiBaseUrl').value = selected.defaultBaseUrl || '';
      } else if (!own.includes(current)) {
        notes.push('Your custom base URL was kept. Check that it serves ' + selected.label + ' before saving.');
      }
    }
    showAiNote(notes);
  };

  const applyHostPreset = (preset) => {
    const previous = comparableUrl(el('aiBaseUrl').value || 'https://api.openai.com/v1');
    const notes = [];
    if (previous !== comparableUrl(preset.baseUrl)) {
      if (!OPENAI_HOST_PRESETS.some((p) => comparableUrl(p.baseUrl) === previous)) {
        notes.push('Replaced your custom base URL ' + el('aiBaseUrl').value + '.');
      }
      if (aiSavedKey && el('aiApiKey').value === aiSavedKey) {
        el('aiApiKey').value = '';
        noteAiKeyInput();
        notes.push('The saved API key was cleared so it is not sent to ' + preset.label + '.');
      }
    }
    el('aiBaseUrl').value = preset.baseUrl;
    el('aiModels').value = preset.model;
    aiModelsDirty = true;
    if (typeof renderOrderedModels === 'function') renderOrderedModels();
    if (aiSavedKey && aiSavedOwner === 'openai' && !el('aiApiKey').value && comparableUrl(preset.baseUrl) === comparableUrl(aiSavedBaseUrl)) {
      el('aiApiKey').value = aiSavedKey;
      noteAiKeyInput();
    }
    updateBaseUrlWarning();
    clearAiResults();
    showAiNote(notes);
    updateModelsHint();
    updateRetiredNote();
    markDirty();
  };

  const renderOpenAIPresets = () => {
    const wrap = el('openaiPresets');
    if (!wrap || wrap.children.length > 0) return;
    OPENAI_HOST_PRESETS.forEach((preset) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill';
      btn.textContent = preset.label;
      btn.onclick = () => applyHostPreset(preset);
      wrap.appendChild(btn);
    });
  };

  const ENV_KEY_BY_PROVIDER = {
    openai: { flag: 'openai', name: 'OPENAI_API_KEY' },
    anthropic: { flag: 'anthropic', name: 'ANTHROPIC_API_KEY' },
    gemini: { flag: 'gemini', name: 'GEMINI_API_KEY' },
    'ollama-cloud': { flag: 'ollamaCloud', name: 'OLLAMA_API_KEY' }
  };

  const updateEnvKeyBadge = () => {
    const badge = el('envAiKeyBadge');
    if (!badge) return;
    const provider = el('aiProvider').value;
    const entry = Object.prototype.hasOwnProperty.call(ENV_KEY_BY_PROVIDER, provider) ? ENV_KEY_BY_PROVIDER[provider] : null;
    const hasKey = Boolean(entry && metaState?.envAiKeys && metaState.envAiKeys[entry.flag]);
    badge.classList.toggle('hidden', !hasKey);
    if (hasKey && entry) {
      badge.textContent = 'Environment key detected (' + entry.name + ') — value is hidden.';
    }
  };

  const updateAiDetectionUi = () => {
    const step = el('qsStepAi');
    const num = el('qsNumAi');
    const status = el('qsAiStatus');
    const cfgBtn = el('qsAiConfigureBtn');
    const ollamaBtn = el('qsUseDetectedOllamaBtn');
    const det = metaState?.aiDetection;
    if (!step || !status) return;
    const configured = Boolean(metaState?.hasSavedAiProvider || det?.configured);
    step.classList.toggle('done', configured);
    if (num) num.textContent = configured ? '✓' : '!';
    status.textContent = det?.label || (configured ? 'AI provider configured.' : 'No AI provider detected yet. Choose one in AI Configuration.');
    if (cfgBtn) cfgBtn.classList.toggle('hidden', configured);
    if (ollamaBtn) {
      const showOllama = !metaState?.hasSavedAiProvider && det?.source === 'local_ollama' && Boolean(det.baseUrl);
      ollamaBtn.classList.toggle('hidden', !showOllama);
      if (showOllama) {
        ollamaBtn.onclick = () => {
          el('aiProvider').value = 'ollama';
          updateProviderFields(true);
          el('aiBaseUrl').value = det.baseUrl;
          updateBaseUrlWarning();
          if (Array.isArray(det.models) && det.models.length > 0) {
            el('aiModels').value = det.models[0];
            aiModelsDirty = true;
            if (typeof renderOrderedModels === 'function') renderOrderedModels();
            updateModelsHint();
          }
          if (el('aiConfigSection')) el('aiConfigSection').open = true;
          markDirty();
        };
      }
    }
    if (cfgBtn) {
      cfgBtn.onclick = () => {
        if (el('aiConfigSection')) el('aiConfigSection').open = true;
        el('aiProvider').scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        el('aiProvider').focus?.();
      };
    }
    updateEnvKeyBadge();
  };

  const probeLocalOllamaIfNeeded = async () => {
    if (metaState?.hasSavedAiProvider) return;
    if (metaState?.aiDetection?.source !== 'none') return;
    if (metaState?.runtime !== 'node') return;
    try {
      const res = await apiCall('/test/ai/detect', { method: 'GET' });
      if (res.ok && res.data?.detection) {
        metaState.aiDetection = res.data.detection;
        if (res.data.envAiKeys) metaState.envAiKeys = res.data.envAiKeys;
        updateAiDetectionUi();
      }
    } catch {
      void 0;
    }
  };

  const updateProviderFields = (autoSwitchDefaults = false) => {
    const nextId = el('aiProvider').value;
    const selected = providerCatalog.find((p) => p.id === nextId);
    el('gatewayWrap').classList.toggle('hidden', !selected?.supportsGateway);
    el('baseUrlWrap').classList.toggle('hidden', !selected?.supportsBaseUrl);
    el('apiKeyWrap').classList.toggle('hidden', !(selected?.requiresApiKey || selected?.supportsApiKey));
    if (el('apiKeyLabel')) {
      el('apiKeyLabel').textContent = selected?.requiresApiKey ? 'API Key:' : 'API Key (optional for local/LAN hosts):';
    }
    el('openaiPresetsWrap').classList.toggle('hidden', nextId !== 'openai');
    if (el('ollamaPresetsWrap')) el('ollamaPresetsWrap').classList.toggle('hidden', nextId !== 'ollama');
    if (nextId === 'ollama') renderOllamaPresets();
    updateBaseUrlWarning();
    updateEnvKeyBadge();
    const linksEl = el('aiProviderLinks');
    if (linksEl) {
      const guide = typeof PROVIDER_GUIDES !== 'undefined' && Object.prototype.hasOwnProperty.call(PROVIDER_GUIDES, nextId)
        ? PROVIDER_GUIDES[nextId]
        : null;
      if (guide && typeof appendRichParts === 'function') {
        appendRichParts(linksEl, guide);
        linksEl.classList.remove('hidden');
      } else {
        linksEl.innerHTML = '';
        linksEl.classList.add('hidden');
      }
    }
    if (autoSwitchDefaults && selected) {
      aiProviderDirty = true;
      if (metaState) metaState.aiProviderError = '';
      const currentModels = el('aiModels').value.trim();
      const prevProvider = providerCatalog.find((p) => p.id === lastProviderId);
      const isKnownPreset = OPENAI_HOST_PRESETS.some((p) => p.model === currentModels);
      const isDefaultModel = !currentModels || isKnownPreset || currentModels === (prevProvider?.defaultModels || []).join(',') || providerCatalog.some((p) => (p.defaultModels || []).join(',') === currentModels);
      if (isDefaultModel) {
        el('aiModels').value = '';
        aiModelsDirty = true;
        if (typeof renderOrderedModels === 'function') renderOrderedModels();
      }
      switchAiCredentials(selected);
      updateBaseUrlWarning();
      clearAiResults();
      updateRetiredNote();
      lastProviderId = nextId;
    }
    updateModelsHint();
  };

  const renderProviderOptions = (current) => {
    const select = el('aiProvider');
    select.innerHTML = '';
    providerCatalog.filter((p) => p.kind !== 'decision').forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.label;
      select.appendChild(opt);
    });
    const chosen = current || 'cloudflare';
    select.value = chosen;
    lastProviderId = chosen;
    updateProviderFields(false);
  };

  const POWER_AUTOMATE_BODY_TEMPLATE = [
    "setProperty(",
    "setProperty(",
    "setProperty(",
    "setProperty(",
    "setProperty(",
    "setProperty(",
    "setProperty(",
    'json(\\'{"kind":"email","provider":"power_automate"}\\'),',
    "'from',coalesce(triggerOutputs()?['body/from'],'')),",
    "'to',coalesce(triggerOutputs()?['body/toRecipients'],'')),",
    "'subject',coalesce(triggerOutputs()?['body/subject'],'')),",
    "'body',coalesce(triggerOutputs()?['body/bodyPreview'],'')),",
    "'messageId',coalesce(triggerOutputs()?['body/internetMessageId'],'')),",
    "'threadId',coalesce(triggerOutputs()?['body/conversationId'],'')),",
    "'date',coalesce(triggerOutputs()?['body/receivedDateTime'],''))"
  ].join('');

  const buildAppsScriptTemplate = (webhookUrl) => {
    const safeUrl = JSON.stringify(String(webhookUrl || 'YOUR_MESSAGE_WEBHOOK_URL'));
    return [
      'function pollInboxToPushinMail() {',
      '  const WEBHOOK_URL = ' + safeUrl + ';',
      '  const props = PropertiesService.getScriptProperties();',
      '  const seen = JSON.parse(props.getProperty("pushin_seen_ids") || "[]");',
      '  const seenSet = new Set(seen);',
      '  const cutoffMs = Date.now() - 3600000;',
      '  const threads = GmailApp.search("in:inbox is:unread newer_than:1h", 0, 20);',
      '  try {',
      '    threads.forEach(function (thread) {',
      '      thread.getMessages().forEach(function (msg) {',
      '        const id = msg.getId();',
      '        if (seenSet.has(id) || !msg.isUnread() || msg.getDate().getTime() < cutoffMs) return;',
      '        const payload = {',
      '          kind: "email",',
      '          provider: "apps_script",',
      '          from: msg.getFrom(),',
      '          to: msg.getTo(),',
      '          subject: msg.getSubject(),',
      '          body: msg.getPlainBody().slice(0, 4000),',
      '          messageId: id,',
      '          threadId: thread.getId(),',
      '          date: msg.getDate().toISOString()',
      '        };',
      '        try {',
      '          const res = UrlFetchApp.fetch(WEBHOOK_URL, {',
      '            method: "post",',
      '            contentType: "application/json",',
      '            muteHttpExceptions: true,',
      '            payload: JSON.stringify(payload)',
      '          });',
      '          if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {',
      '            seen.push(id);',
      '            seenSet.add(id);',
      '          }',
      '        } catch (err) {',
      '          console.error("Pushin Mail webhook failed for " + id + ": " + err);',
      '        }',
      '      });',
      '    });',
      '  } finally {',
      '    props.setProperty("pushin_seen_ids", JSON.stringify(seen.slice(-200)));',
      '  }',
      '}'
    ].join('\\n');
  };

  const updateUrlDisplays = () => {
    const token = getToken();
    const adminText = token
      ? (window.location.origin + '/settings?token=' + encodeURIComponent(token))
      : (window.location.origin + '/settings');
    el('adminUrl').textContent = adminText;
    el('adminUrlNote').classList.toggle('hidden', Boolean(token));
    const ingestToken = metaState.ingestToken || '';
    const ingestFallback = metaState.ingestToken === null ? '(Hidden for current role)' : '(KV not configured)';
    const ingestText = ingestToken ? (window.location.origin + '/inbound/email?token=' + encodeURIComponent(ingestToken)) : ingestFallback;
    const msgText = ingestToken ? (window.location.origin + '/inbound/message?token=' + encodeURIComponent(ingestToken)) : ingestFallback;
    el('ingestUrl').textContent = ingestText;
    el('quickIngestUrl').textContent = ingestText;
    el('ingestMessageUrl').textContent = msgText;
    const quickMsgEl = el('quickMessageIngestUrl');
    if (quickMsgEl) quickMsgEl.textContent = msgText;
    const appsScriptEl = el('appsScriptTemplate');
    if (appsScriptEl) appsScriptEl.textContent = buildAppsScriptTemplate(ingestToken ? msgText : 'YOUR_MESSAGE_WEBHOOK_URL');
    const powerAutomateEl = el('powerAutomateBodyTemplate');
    if (powerAutomateEl) powerAutomateEl.textContent = POWER_AUTOMATE_BODY_TEMPLATE;
    const pinnedHint = el('envPinnedHint');
    if (metaState.envPinnedIngest) {
      pinnedHint.textContent = 'INGEST_TOKEN is pinned via environment/secret; Rotate Ingest Token only updates the store.';
      pinnedHint.classList.remove('hidden');
    } else {
      pinnedHint.classList.add('hidden');
    }
  };

  const DEFAULT_CASCADE_PRESETS = {
    cautious: { lowThreshold: 0.05, highThreshold: 0.9 },
    balanced: { lowThreshold: 0.08, highThreshold: 0.85 },
    aggressive: { lowThreshold: 0.12, highThreshold: 0.78 }
  };

  const getCascadePresets = () => (metaState?.cascadePresets && typeof metaState.cascadePresets === 'object' ? metaState.cascadePresets : DEFAULT_CASCADE_PRESETS);

  const matchCascadePreset = (cascade) => {
    const low = Number(cascade?.lowThreshold);
    const high = Number(cascade?.highThreshold);
    const presets = getCascadePresets();
    for (const key of ['cautious', 'balanced', 'aggressive']) {
      const p = presets[key];
      if (p && Math.abs(low - Number(p.lowThreshold)) < 1e-9 && Math.abs(high - Number(p.highThreshold)) < 1e-9) {
        return key;
      }
    }
    return 'custom';
  };

  const isUntouchedLegacyThresholds = (c) => (
    Math.abs(Number(c?.lowThreshold ?? 0.3) - 0.3) < 1e-9
    && Math.abs(Number(c?.highThreshold ?? 0.75) - 0.75) < 1e-9
  );

  const isLegacyDefaultCascade = (c) => (
    !c?.enabled
    && (c?.decisionProvider || 'local-decision') === 'local-decision'
    && (c?.decisionModel || 'heuristic-v1') === 'heuristic-v1'
    && isUntouchedLegacyThresholds(c)
  );

  const updateCascadeBaseUrlWarning = () => {
    const warn = el('cascadeBaseUrlWarning');
    if (!warn) return;
    const rt = String(metaState?.runtime || '').toLowerCase();
    const serverless = rt === 'cloudflare' || rt === 'vercel' || rt === 'deno';
    const url = el('cascadeBaseUrl')?.value.trim() || '';
    const isSystemOne = (cascadeState?.decisionProvider || el('cascadeProvider')?.value) === 'system-one';
    const show = Boolean(isSystemOne && serverless && url && isLocalOrPrivateHost(url));
    warn.classList.toggle('hidden', !show);
    if (show) {
      warn.textContent = 'Warning: ' + url + ' is localhost or a private network address, which cannot be reached from ' + rt + '. Run Pushin Mail on Node/Docker on the same network, or expose the server over a public HTTPS tunnel with an API key.';
    }
  };

  const updateCascadeNotes = () => {
    const destEl = el('cascadeDestinationNote');
    const customEl = el('cascadeCustomNote');
    const lockedEl = el('cascadeLockedNote');
    const presetSel = el('cascadePreset');
    const providerSel = el('cascadeProvider');
    const serverFields = el('cascadeServerFields');
    const c = cascadeState || {};
    const provider = c.decisionProvider || 'local-decision';
    const model = c.decisionModel || 'heuristic-v1';
    const isSystemOne = provider === 'system-one';
    const isLocalDecision = provider === 'local-decision';
    const untouchedDefaults = cascadeLoadedUntouchedDefault && isLegacyDefaultCascade(c);
    if (providerSel) providerSel.value = isSystemOne ? 'system-one' : (isLocalDecision ? 'local-decision' : 'cloudflare');
    if (serverFields) serverFields.classList.toggle('hidden', !isSystemOne);
    if (destEl) {
      const prefix = c.enabled ? '' : 'Currently off. ';
      if (isSystemOne) {
        const target = String(c.decisionBaseUrl || '').trim();
        destEl.textContent = prefix + (target
          ? ('Email text is sent to ' + target + ' (POST /v1/systemone, model ' + (model || 'opendecider-nano') + '). Uncertain emails and errors go to your configured LLM.')
          : 'Enter a decision server URL (POST /v1/systemone). Uncertain emails and errors go to your configured LLM.');
      } else if (provider === 'cloudflare') {
        destEl.textContent = prefix + 'Email text is sent to Cloudflare Workers AI (' + model + '). Uncertain emails and errors go to your configured LLM.';
      } else if (isLocalDecision) {
        destEl.textContent = untouchedDefaults
          ? 'Currently off. Turning this on starts with Cloudflare Workers AI (@cf/cloudflare/clef-flash) and Cautious cutoffs. Uncertain emails and errors go to your configured LLM.'
          : (prefix + 'Email text stays on this server (built-in local keyword classifier). Uncertain emails go to your configured LLM.');
      } else {
        destEl.textContent = prefix + 'Email text is sent to decision provider "' + provider + '" (' + model + '). Uncertain emails and errors go to your configured LLM.';
      }
    }
    updateCascadeBaseUrlWarning();
    const matched = untouchedDefaults ? 'cautious' : matchCascadePreset(c);
    if (presetSel && typeof presetSel.querySelector === 'function') {
      let customOpt = presetSel.querySelector('option[value="custom"]');
      if (matched === 'custom') {
        if (!customOpt) {
          customOpt = document.createElement('option');
          customOpt.value = 'custom';
          presetSel.appendChild(customOpt);
        }
        customOpt.textContent = 'Custom (silent <= ' + Math.round((1 - Number(c.lowThreshold)) * 100) + '% uncertain / low ' + c.lowThreshold + ', alert >= ' + c.highThreshold + ')';
        presetSel.value = 'custom';
      } else {
        if (customOpt) customOpt.remove();
        presetSel.value = matched;
      }
    } else if (presetSel) {
      presetSel.value = matched;
    }
    if (customEl) {
      if (untouchedDefaults) {
        customEl.classList.remove('hidden');
        customEl.textContent = 'Cautious cutoffs (silent >= 95%, alert >= 90%) will apply when you turn Stage 1 on.';
      } else if (matched === 'custom') {
        customEl.classList.remove('hidden');
        customEl.textContent = 'Custom thresholds set via the API (lowThreshold=' + c.lowThreshold + ', highThreshold=' + c.highThreshold + ') are kept until you pick a preset above.';
      } else {
        customEl.classList.add('hidden');
      }
    }
    const lockedFields = Array.isArray(metaState?.lockedCascadeFields) ? new Set(metaState.lockedCascadeFields) : null;
    const lockAll = Boolean(metaState?.cascadeLocked && (!lockedFields || lockedFields.size === 0));
    const isFieldLocked = (...keys) => lockAll || Boolean(lockedFields && keys.some((k) => lockedFields.has(k)));
    if (lockedEl) lockedEl.classList.toggle('hidden', !metaState?.cascadeLocked);
    if (el('cascadeEnabled')) el('cascadeEnabled').disabled = isFieldLocked('enabled');
    if (el('cascadePreset')) el('cascadePreset').disabled = isFieldLocked('lowThreshold', 'highThreshold');
    if (el('cascadeProvider')) el('cascadeProvider').disabled = isFieldLocked('decisionProvider');
    if (el('cascadeBaseUrl')) el('cascadeBaseUrl').disabled = isFieldLocked('decisionBaseUrl');
    if (el('cascadeModel')) el('cascadeModel').disabled = isFieldLocked('decisionModel');
    if (el('cascadeApiKey')) el('cascadeApiKey').disabled = isFieldLocked('decisionApiKey');
  };

  const loadCascadeFields = (c) => {
    cascadeState = c && typeof c === 'object'
      ? { ...c }
      : { enabled: false, lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [], decisionProvider: 'local-decision', decisionModel: 'heuristic-v1', decisionBaseUrl: '', decisionApiKey: '', decisionApiKeyOrigin: '' };
    cascadeDirty = false;
    cascadeLoadedUntouchedDefault = isLegacyDefaultCascade(cascadeState);
    if (el('cascadeEnabled')) el('cascadeEnabled').checked = Boolean(cascadeState.enabled);
    if (el('cascadeBaseUrl')) el('cascadeBaseUrl').value = cascadeState.decisionBaseUrl || '';
    if (el('cascadeModel')) el('cascadeModel').value = cascadeState.decisionProvider === 'system-one' ? (cascadeState.decisionModel || 'opendecider-nano') : '';
    if (el('cascadeApiKey')) el('cascadeApiKey').value = cascadeState.decisionApiKey || '';
    updateCascadeNotes();
  };

  const populateSettings = (s) => {
    isPopulating = true;
    el('settingsArea').classList.remove('hidden');
    el('saveBar').classList.remove('hidden');
    if (s._meta && 'ingestToken' in s._meta) {
      metaState = { ...metaState, ...s._meta };
    }
    metaState.savedAiProvider = s.aiProvider || 'cloudflare';
    metaState.savedAiModels = s.aiModels || '';
    metaState.savedCascadeEnabled = Boolean(s.cascade?.enabled);
    updateUrlDisplays();
    loadAiFields(s);
    loadCascadeFields(s.cascade);
    el('aiGatewayId').value = s.aiGatewayId || '';
    el('aiTemperature').value = s.aiTemperature ?? 0.1;
    if (el('aiFailureMode')) el('aiFailureMode').value = s.aiFailureMode || 'retry';
    if (el('aiAutoSelectModel')) {
      el('aiAutoSelectModel').checked = Boolean(s.aiAutoSelectModel);
      el('aiAutoSelectModel').disabled = metaState?.aiModelStatus?.liveListAllowed === false;
    }
    el('sensitivity').value = s.sensitivity || 'balanced';
    el('maxBodyLength').value = s.maxBodyLength || 2000;
    el('urgencyPrompt').value = s.urgencyPrompt || '';
    renderPromptProfile(s.promptProfile, s.preferPromptProfile);
    el('summarize').checked = s.summarize !== false;
    el('includeReason').checked = s.includeReason !== false;
    el('includeAccountType').checked = s.includeAccountType !== false;
    el('notifyOnError').checked = s.notifyOnError !== false;
    el('defaultPriority').value = s.defaultPriority ?? 1;
    el('defaultSound').value = s.defaultSound || 'siren';
    const rules = s.rules || {};
    el('alwaysUrgentSenders').value = (rules.alwaysUrgentSenders || []).join(', ');
    el('neverUrgentSenders').value = (rules.neverUrgentSenders || []).join(', ');
    el('alwaysUrgentConversations').value = (rules.alwaysUrgentConversations || []).join(', ');
    el('ignoreConversations').value = (rules.ignoreConversations || []).join(', ');
    el('urgentKeywords').value = (rules.urgentKeywords || []).join(', ');
    el('ignoreKeywords').value = (rules.ignoreKeywords || []).join(', ');
    const qh = rules.quietHours || {};
    el('quietEnabled').checked = Boolean(qh.enabled);
    el('quietStart').value = qh.start || '22:00';
    el('quietEnd').value = qh.end || '07:00';
    el('quietOffset').value = qh.timezoneOffsetMinutes ?? 0;
    el('quietAllowRules').checked = qh.allowPriorityRules !== false;
    updateOffsetBadge();
    const container = el('targetsContainer');
    container.innerHTML = '';
    (s.notificationTargets || []).forEach((t) => container.appendChild(createTargetCard(t)));
    isPopulating = false;
    isDirty = false;
    setSaveStatus('All changes saved');
    updateQuickStart();
    updateAiDetectionUi();
    if (typeof updatePreviewCallEstimate === 'function') updatePreviewCallEstimate();
  };

  const buildSettingsPayload = () => ({
    urgencyPrompt: el('urgencyPrompt').value,
    ...(aiProviderDirty ? { aiProvider: el('aiProvider').value } : {}),
    ...(aiModelsDirty ? { aiModels: el('aiModels').value.trim() } : {}),
    aiGatewayId: el('aiGatewayId').value,
    ...buildAiCredentialFields(),
    aiTemperature: Number(el('aiTemperature').value),
    ...(el('aiFailureMode')?.value ? { aiFailureMode: el('aiFailureMode').value } : {}),
    ...(el('aiAutoSelectModel') ? { aiAutoSelectModel: Boolean(el('aiAutoSelectModel').checked) } : {}),
    sensitivity: el('sensitivity').value,
    maxBodyLength: Number(el('maxBodyLength').value),
    summarize: el('summarize').checked,
    includeReason: el('includeReason').checked,
    includeAccountType: el('includeAccountType').checked,
    notifyOnError: el('notifyOnError').checked,
    defaultPriority: Number(el('defaultPriority').value),
    defaultSound: el('defaultSound').value,
    preferPromptProfile: typeof resolvePreferPromptProfileForSave === 'function' ? resolvePreferPromptProfileForSave() : el('preferPromptProfile').checked,
    promptProfile: typeof resolveProfileForSave === 'function' ? resolveProfileForSave() : readPromptProfile(),
    ...(cascadeDirty && cascadeState ? { cascade: { ...cascadeState } } : {}),
    rules: {
      alwaysUrgentSenders: el('alwaysUrgentSenders').value,
      neverUrgentSenders: el('neverUrgentSenders').value,
      alwaysUrgentConversations: el('alwaysUrgentConversations').value,
      ignoreConversations: el('ignoreConversations').value,
      urgentKeywords: el('urgentKeywords').value,
      ignoreKeywords: el('ignoreKeywords').value,
      quietHours: {
        enabled: el('quietEnabled').checked,
        start: el('quietStart').value,
        end: el('quietEnd').value,
        timezoneOffsetMinutes: Number(el('quietOffset').value) || 0,
        allowPriorityRules: el('quietAllowRules').checked
      }
    },
    notificationTargets: Array.from(el('targetsContainer').querySelectorAll('.notification-target')).map(readTargetCard)
  });

  const saveAllSettings = async (btn) => withButtonLoading(btn, 'Saving...', async () => {
    const incompleteCard = Array.from(el('targetsContainer').querySelectorAll('.notification-target')).find((card) => isNtfyPrivateServerInvalid(card));
    if (incompleteCard) {
      showCardResult(incompleteCard, NTFY_PRIVATE_SERVER_ERROR, false);
      setSaveStatus('Save failed: ' + NTFY_PRIVATE_SERVER_ERROR, 'err');
      showResult('testResults', 'Error: ' + NTFY_PRIVATE_SERVER_ERROR, false);
      return false;
    }
    const payload = buildSettingsPayload();
    const res = await apiCall('/settings', { method: 'POST', body: JSON.stringify(payload) });
    if (!res.ok) {
      setSaveStatus('Save failed: ' + (res.data.error || res.status), 'err');
      showResult('testResults', 'Error: ' + (res.data.error || res.status), false);
      return false;
    }
    reconcileSavedKey(payload, res.data.settings);
    if (typeof hasUnsavedUpdateCredentials === 'function' && hasUnsavedUpdateCredentials()) {
      const credRes = await saveUpdateCredentialsRequest();
      if (!credRes.ok) {
        const errMsg = credRes.data?.error || credRes.status;
        setSaveStatus('Save failed: ' + errMsg, 'err');
        showResult('testResults', 'Error saving credentials: ' + errMsg, false);
        showResult('updateActionResult', 'Failed saving credentials: ' + errMsg, false);
        return false;
      }
      showResult('updateActionResult', 'Update credentials saved.', true);
    }
    if (res.data?._meta && 'aiProviderError' in res.data._meta) {
      metaState.aiProviderError = res.data._meta.aiProviderError || '';
    }
    if (res.data?.settings) {
      metaState.savedAiProvider = res.data.settings.aiProvider || metaState.savedAiProvider || 'cloudflare';
      metaState.savedAiModels = res.data.settings.aiModels || '';
      if (res.data.settings.cascade && typeof res.data.settings.cascade === 'object') {
        metaState.savedCascadeEnabled = Boolean(res.data.settings.cascade.enabled);
        loadCascadeFields(res.data.settings.cascade);
      }
      if (typeof updatePreviewCallEstimate === 'function') updatePreviewCallEstimate();
    }
    if (res.data?._meta && 'aiModelStatus' in res.data._meta) {
      metaState.aiModelStatus = res.data._meta.aiModelStatus;
      updateActiveModelNote();
    }
    aiProviderDirty = false;
    aiModelsDirty = false;
    cascadeDirty = false;
    isDirty = false;
    setSaveStatus('All changes saved ✓', 'ok');
    showResult('testResults', 'All settings saved successfully', true);
    return true;
  });

  const loadAll = async (silentOn401 = false) => {
    populateSoundDatalist();
    renderOpenAIPresets();
    const [provRes, notRes, setRes] = await Promise.all([apiCall('/providers'), apiCall('/notifiers'), apiCall('/settings')]);
    if (!setRes.ok) {
      if (silentOn401 && setRes.status === 401) { el('authDrawer').classList.remove('hidden'); return false; }
      alert('Error loading settings: ' + (setRes.data.error || setRes.status));
      return false;
    }
    providerCatalog = provRes.data.providers || [];
    notifierSchemas = notRes.data.notifiers || [];
    populateSettings(setRes.data);
    return true;
  };

  const addQuickTarget = (type) => {
    const card = createTargetCard({ type, enabled: true });
    el('targetsContainer').appendChild(card);
    updateQuickStart();
    markDirty();
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.querySelector('[data-field-key], .targetName')?.focus();
  };

  const initWelcomeBanner = () => {
    const params = new URLSearchParams(window.location.search);
    if (!params.get('welcome')) return;
    let welcomeTok = '';
    try {
      welcomeTok = sessionStorage.getItem('et_welcome_token') || '';
      sessionStorage.removeItem('et_welcome_token');
    } catch {}
    if (!welcomeTok) return;
    el('welcomeAdminToken').textContent = welcomeTok;
    el('welcomeAdminUrl').textContent = window.location.origin + '/settings?token=' + encodeURIComponent(welcomeTok);
    el('welcomeBanner').classList.remove('hidden');
  };

  bindPipelineTests();
  if (typeof bindPlainBoxControls === 'function') bindPlainBoxControls();
  if (typeof bindAiControls === 'function') bindAiControls();
  if (typeof bindUpdateControls === 'function') bindUpdateControls();
  if (typeof bindSourceControls === 'function') bindSourceControls();
  el('toggleAuthDrawer').onclick = () => el('authDrawer').classList.toggle('hidden');
  el('showSettings').onclick = () => loadAll(false);
  el('signOutBtn').onclick = async () => {
    await apiCall('/setup/logout', { method: 'POST' });
    try { sessionStorage.removeItem('et_welcome_token'); } catch {}
    window.location.assign('/');
  };
  el('dismissWelcome').onclick = () => {
    try { sessionStorage.removeItem('et_welcome_token'); } catch {}
    el('welcomeBanner').classList.add('hidden');
    const u = new URL(window.location.href);
    u.searchParams.delete('welcome');
    window.history.replaceState({}, '', u.pathname + u.search);
  };
  el('copyWelcomeUrl').onclick = () => copyWithFeedback(el('copyWelcomeUrl'), el('welcomeAdminUrl').textContent);
  el('copyWelcomeToken').onclick = () => copyWithFeedback(el('copyWelcomeToken'), el('welcomeAdminToken').textContent);
  el('copyAdminUrl').onclick = () => copyWithFeedback(el('copyAdminUrl'), el('adminUrl').textContent);
  el('copyIngestUrl').onclick = () => copyWithFeedback(el('copyIngestUrl'), el('ingestUrl').textContent);
  el('quickCopyIngest').onclick = () => copyWithFeedback(el('quickCopyIngest'), el('quickIngestUrl').textContent);
  el('copyIngestMessageUrl').onclick = () => copyWithFeedback(el('copyIngestMessageUrl'), el('ingestMessageUrl').textContent);
  const quickCopyMsgBtn = el('quickCopyMessageIngest');
  if (quickCopyMsgBtn) quickCopyMsgBtn.onclick = () => copyWithFeedback(quickCopyMsgBtn, el('quickMessageIngestUrl').textContent);
  const copyAppsScriptBtn = el('copyAppsScriptBtn');
  if (copyAppsScriptBtn) copyAppsScriptBtn.onclick = () => copyWithFeedback(copyAppsScriptBtn, el('appsScriptTemplate').textContent);
  const copyPowerAutomateBtn = el('copyPowerAutomateBtn');
  if (copyPowerAutomateBtn) copyPowerAutomateBtn.onclick = () => copyWithFeedback(copyPowerAutomateBtn, el('powerAutomateBodyTemplate').textContent);

  document.querySelectorAll('[data-quick-channel]').forEach((btn) => { btn.onclick = () => addQuickTarget(btn.dataset.quickChannel); });
  el('quickMoreChannels').onclick = () => addQuickTarget(notifierSchemas[0]?.type || 'ntfy');
  document.querySelectorAll('[data-guide-tab]').forEach((btn) => {
    btn.onclick = () => {
      const tab = btn.dataset.guideTab;
      document.querySelectorAll('[data-guide-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      el('guideTabSignin').classList.toggle('hidden', tab !== 'signin');
      el('guideTabWebhook').classList.toggle('hidden', tab !== 'webhook');
      el('guideTabRouting').classList.toggle('hidden', tab !== 'routing');
    };
  });

  el('aiApiKey').oninput = () => { noteAiKeyInput(); markDirty(); };
  el('aiBaseUrl').oninput = () => { updateBaseUrlWarning(); markDirty(); };
  el('aiModels').oninput = () => { aiModelsDirty = true; if (typeof renderOrderedModels === 'function') renderOrderedModels(); updateModelsHint(); updateRetiredNote(); markDirty(); };
  el('aiProvider').onchange = () => { updateProviderFields(true); markDirty(); };
  if (el('cascadeEnabled')) {
    el('cascadeEnabled').onchange = () => {
      const nextEnabled = Boolean(el('cascadeEnabled').checked);
      if (!cascadeState) cascadeState = { enabled: false, lowThreshold: 0.3, highThreshold: 0.75, escalateCategories: [], decisionProvider: 'local-decision', decisionModel: 'heuristic-v1' };
      if (nextEnabled && cascadeLoadedUntouchedDefault && isLegacyDefaultCascade(cascadeState)) {
        const cautious = getCascadePresets().cautious;
        cascadeState = {
          ...cascadeState,
          enabled: true,
          decisionProvider: 'cloudflare',
          decisionModel: '@cf/cloudflare/clef-flash',
          lowThreshold: cautious.lowThreshold,
          highThreshold: cautious.highThreshold
        };
        cascadeLoadedUntouchedDefault = false;
      } else {
        cascadeState = { ...cascadeState, enabled: nextEnabled };
      }
      cascadeDirty = true;
      updateCascadeNotes();
      if (typeof updatePreviewCallEstimate === 'function') updatePreviewCallEstimate();
      markDirty();
    };
  }
  if (el('cascadePreset')) {
    el('cascadePreset').onchange = () => {
      const chosen = el('cascadePreset').value;
      const preset = getCascadePresets()[chosen];
      if (!preset) return;
      const switchFromDefault = cascadeLoadedUntouchedDefault && isLegacyDefaultCascade(cascadeState);
      cascadeState = {
        ...(cascadeState || { enabled: false, escalateCategories: [], decisionProvider: 'cloudflare', decisionModel: '@cf/cloudflare/clef-flash' }),
        lowThreshold: preset.lowThreshold,
        highThreshold: preset.highThreshold,
        ...(switchFromDefault ? { decisionProvider: 'cloudflare', decisionModel: '@cf/cloudflare/clef-flash' } : {})
      };
      cascadeLoadedUntouchedDefault = false;
      cascadeDirty = true;
      updateCascadeNotes();
      markDirty();
    };
  }
  if (el('cascadeProvider')) {
    el('cascadeProvider').onchange = () => {
      const raw = el('cascadeProvider').value;
      const chosen = raw === 'system-one' ? 'system-one' : (raw === 'local-decision' ? 'local-decision' : 'cloudflare');
      const prev = cascadeState || {};
      const shouldApplyCautious = chosen !== 'local-decision' && (prev.decisionProvider || 'local-decision') === 'local-decision' && isUntouchedLegacyThresholds(prev);
      const cautious = getCascadePresets().cautious;
      cascadeState = {
        ...prev,
        decisionProvider: chosen,
        decisionModel: chosen === 'system-one'
          ? (el('cascadeModel')?.value.trim() || 'opendecider-nano')
          : (chosen === 'local-decision' ? 'heuristic-v1' : '@cf/cloudflare/clef-flash'),
        ...(shouldApplyCautious ? { lowThreshold: cautious.lowThreshold, highThreshold: cautious.highThreshold } : {})
      };
      cascadeLoadedUntouchedDefault = false;
      if (chosen === 'system-one' && el('cascadeModel') && !el('cascadeModel').value.trim()) {
        el('cascadeModel').value = 'opendecider-nano';
      }
      cascadeDirty = true;
      updateCascadeNotes();
      markDirty();
    };
  }
  if (el('cascadeBaseUrl')) {
    el('cascadeBaseUrl').oninput = () => {
      const nextUrl = el('cascadeBaseUrl').value.trim();
      const prevUrl = String(cascadeState?.decisionBaseUrl || '').trim();
      const sameOrigin = (() => {
        try { return new URL(nextUrl).origin === new URL(prevUrl).origin; } catch { return false; }
      })();
      cascadeState = {
        ...(cascadeState || {}),
        decisionProvider: 'system-one',
        decisionBaseUrl: nextUrl,
        ...(sameOrigin ? {} : { decisionApiKey: '', decisionApiKeyOrigin: '' })
      };
      if (!sameOrigin && el('cascadeApiKey') && el('cascadeApiKey').value) {
        el('cascadeApiKey').value = '';
      }
      cascadeDirty = true;
      updateCascadeNotes();
      markDirty();
    };
  }
  if (el('cascadeModel')) {
    el('cascadeModel').oninput = () => {
      cascadeState = { ...(cascadeState || {}), decisionProvider: 'system-one', decisionModel: el('cascadeModel').value.trim() || 'opendecider-nano' };
      cascadeDirty = true;
      updateCascadeNotes();
      markDirty();
    };
  }
  if (el('cascadeApiKey')) {
    el('cascadeApiKey').oninput = () => {
      cascadeState = { ...(cascadeState || {}), decisionProvider: 'system-one', decisionApiKey: el('cascadeApiKey').value };
      cascadeDirty = true;
      markDirty();
    };
  }
  el('useDefaultModels').onclick = () => {
    const p = providerCatalog.find((item) => item.id === el('aiProvider').value);
    el('aiModels').value = '';
    aiModelsDirty = true;
    if (typeof renderOrderedModels === 'function') renderOrderedModels();
    if (p?.defaultBaseUrl && !el('aiBaseUrl').value) el('aiBaseUrl').value = p.defaultBaseUrl;
    updateBaseUrlWarning();
    updateModelsHint();
    updateRetiredNote();
    markDirty();
  };
  el('quietEnabled').onchange = () => {
    if (el('quietEnabled').checked && Number(el('quietOffset').value || 0) === 0 && getBrowserTimezoneOffset() !== 0) {
      el('quietOffset').value = getBrowserTimezoneOffset();
      updateOffsetBadge();
    }
    markDirty();
  };
  el('quietOffset').oninput = () => { updateOffsetBadge(); markDirty(); };
  el('useBrowserTz').onclick = () => { el('quietOffset').value = getBrowserTimezoneOffset(); updateOffsetBadge(); markDirty(); };
  el('rotateIngest').onclick = () => withButtonLoading(el('rotateIngest'), 'Rotating...', async () => {
    const res = await apiCall('/settings/rotate-token', { method: 'POST', body: JSON.stringify({ key: 'INGEST_TOKEN' }) });
    if (res.ok) {
      metaState.ingestToken = res.data.token;
      metaState.envPinnedIngest = Boolean(res.data.envPinned);
      updateUrlDisplays();
      showResult('testResults', res.data.envPinned ? 'Store token rotated, but INGEST_TOKEN is env-pinned.' : 'Ingest token rotated.', !res.data.envPinned);
    } else {
      showResult('testResults', 'Rotate failed: ' + (res.data.error || res.status), false);
    }
  });
  el('addTarget').onclick = () => addQuickTarget(notifierSchemas[0]?.type || 'ntfy');
  el('loadDefaultProfile').onclick = () => {
    renderPromptProfile({ categories: defaultProfileCategories }, true);
    if (typeof plainBoxModeActive !== 'undefined') { plainBoxModeActive = false; advancedCategoriesEdited = true; updateBoxNotices(); }
    markDirty();
  };
  el('addCategory').onclick = () => {
    el('profileCategoriesContainer').appendChild(createCategoryRow({ enabled: true, priority: 2, notify: 'if_urgent' }));
    if (typeof plainBoxModeActive !== 'undefined') { plainBoxModeActive = false; advancedCategoriesEdited = true; updateBoxNotices(); }
    markDirty();
  };
  el('updatePrompt').onclick = () => withButtonLoading(el('updatePrompt'), 'Updating...', async () => {
    const res = await apiCall('/settings', { method: 'POST', body: JSON.stringify({ urgencyPrompt: el('urgencyPrompt').value }) });
    showResult('testResults', res.ok ? 'Prompt updated successfully' : 'Error: ' + (res.data.error || res.status), res.ok);
  });
  el('saveSettings').onclick = () => saveAllSettings(el('saveSettings'));
  el('stickySaveBtn').onclick = () => saveAllSettings(el('stickySaveBtn'));
  el('exportSettings').onclick = () => withButtonLoading(el('exportSettings'), 'Exporting...', async () => {
    const token = getToken();
    const headers = token ? { 'X-Admin-Token': token } : {};
    const res = await fetch('/settings/export', { headers });
    if (!res.ok) {
      showResult('testResults', 'Export failed (' + res.status + ').', false);
      return;
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = 'email-triage-settings.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
  });
  el('importSettings').onclick = () => el('importFileInput').click();
  el('importFileInput').onchange = () => {
    const file = el('importFileInput').files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        const res = await apiCall('/settings/import', { method: 'POST', body: JSON.stringify(parsed) });
        if (res.ok) {
          if (res.data._meta && 'aiProviderError' in res.data._meta) {
            metaState.aiProviderError = res.data._meta.aiProviderError || '';
          }
          if (res.data._meta && 'aiModelStatus' in res.data._meta) {
            metaState.aiModelStatus = res.data._meta.aiModelStatus;
          }
          populateSettings(res.data.settings);
          showResult('testResults', 'Settings imported successfully.', true);
        }
        else showResult('testResults', 'Import failed: ' + (res.data.error || res.status), false);
      } catch { showResult('testResults', 'Import failed: Invalid JSON file.', false); }
      el('importFileInput').value = '';
    };
    reader.readAsText(file);
  };
  el('resetSettings').onclick = () => withButtonLoading(el('resetSettings'), 'Resetting...', async () => {
    const res = await apiCall('/settings/reset', { method: 'POST', body: JSON.stringify({ keepTargets: true }) });
    if (res.ok) {
      if (res.data._meta && 'aiProviderError' in res.data._meta) {
        metaState.aiProviderError = res.data._meta.aiProviderError || '';
      }
      if (res.data._meta && 'aiModelStatus' in res.data._meta) {
        metaState.aiModelStatus = res.data._meta.aiModelStatus;
      }
      populateSettings(res.data.settings);
      showResult('testResults', 'Reset rules & prompt to defaults (targets kept)', true);
    }
  });

  const onAreaMutation = (e) => {
    if (e.target.closest('#softwareUpdatesSection') || e.target.closest('#emailSourcesArea')) return;
    if (e.target.closest('section, details') && !e.target.id?.startsWith('test') && !e.target.id?.startsWith('msg') && e.target.id !== 'previewSourceSelect') markDirty();
  };
  el('settingsArea').addEventListener('input', onAreaMutation);
  el('settingsArea').addEventListener('change', onAreaMutation);
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !el('settingsArea').classList.contains('hidden')) {
      e.preventDefault();
      saveAllSettings(el('stickySaveBtn'));
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (isDirty) { e.preventDefault(); e.returnValue = ''; }
  });

  const initialParams = new URLSearchParams(window.location.search);
  const initialToken = initialParams.get('token');
  initWelcomeBanner();
  if (initialToken) el('adminToken').value = initialToken;
  loadAll(true).then((loaded) => {
    if (loaded && initialToken) {
      el('adminToken').value = '';
      updateUrlDisplays();
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('token');
      window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search);
    }
    if (loaded && typeof loadUpdateStatus === 'function') loadUpdateStatus(false);
    if (loaded && typeof loadEmailSources === 'function') loadEmailSources();
    if (loaded) probeLocalOllamaIfNeeded();
  });
`;
