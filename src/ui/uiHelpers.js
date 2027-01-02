import { OPENAI_HOST_PRESETS } from "../providers/models.js";

export const settingsUiHelpers = `
  const appendRichParts = (container, parts) => {
    container.innerHTML = '';
    if (!Array.isArray(parts)) return;
    parts.forEach((part) => {
      if (typeof part === 'string') {
        container.appendChild(document.createTextNode(part));
        return;
      }
      if (!part || typeof part.href !== 'string' || !part.label) return;
      let parsedUrl = null;
      try {
        const candidate = new URL(part.href);
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') parsedUrl = candidate;
      } catch {
        parsedUrl = null;
      }
      if (!parsedUrl) {
        container.appendChild(document.createTextNode(String(part.label)));
        return;
      }
      const anchor = document.createElement('a');
      anchor.href = parsedUrl.toString();
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      anchor.textContent = String(part.label);
      container.appendChild(anchor);
    });
  };

  const CHANNEL_GUIDES = {
    ntfy: ['Subscribe to the topic below in the ', { label: 'ntfy app', href: 'https://docs.ntfy.sh/subscribe/phone/' }, ' to get alerts on your phone.'],
    pushover: ['Open ', { label: 'pushover.net', href: 'https://pushover.net' }, ' to copy your User Key, and ', { label: 'pushover.net/apps/build', href: 'https://pushover.net/apps/build' }, ' to create an App Token.'],
    telegram: ['Step 1: Create a bot with ', { label: '@BotFather', href: 'https://t.me/BotFather' }, ' and paste Bot Token. Step 2: Message your bot /start, then click Detect Chat ID.'],
    discord: ['Channel Settings -> Integrations -> Webhooks -> New Webhook (', { label: 'Discord Webhook guide', href: 'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks' }, '). Set channel notifications to All Messages for mobile push.'],
    slack: ['Create an Incoming Webhook in ', { label: 'Slack Apps', href: 'https://api.slack.com/apps' }, ' and paste the URL below.'],
    bark: ['Copy the Device Token shown on the home screen of the ', { label: 'Bark iOS app', href: 'https://github.com/Finb/Bark' }, '.'],
    gotify: ['Point Server URL and App Token at your self-hosted ', { label: 'Gotify', href: 'https://gotify.net' }, ' server.'],
    pushbullet: ['Create an Access Token under ', { label: 'Pushbullet Account Settings', href: 'https://www.pushbullet.com/#settings/account' }, '.'],
    apns: ['Generate an ES256 provider key in ', { label: 'Apple Developer Keys', href: 'https://developer.apple.com/account/resources/authkeys/list' }, '.'],
    fcm: ['Find your Project ID and credentials in the ', { label: 'Firebase Console', href: 'https://console.firebase.google.com' }, '.'],
    unifiedpush: ['Sends encrypted alerts to a paired phone through its ', { label: 'UnifiedPush', href: 'https://unifiedpush.org' }, ' app. The push server cannot read them. If the phone reports another connection, that one is used.'],
    'mobile-e2ee': ['Sends encrypted alerts to a paired phone over the Pushin Mail app\\'s own connection. Use this when the phone has no UnifiedPush app. If the phone reports another connection, that one is used.']
  };

  const PROVIDER_GUIDES = {
    cloudflare: ['Browse models in ', { label: 'Workers AI Docs', href: 'https://developers.cloudflare.com/workers-ai/models/' }, ' or manage gateways in ', { label: 'Cloudflare AI Gateway', href: 'https://dash.cloudflare.com/?to=/:account/ai/ai-gateway' }, '.'],
    openai: ['API keys: ', { label: 'OpenAI', href: 'https://platform.openai.com/api-keys' }, ' · ', { label: 'OpenRouter', href: 'https://openrouter.ai/keys' }, ' · ', { label: 'Groq', href: 'https://console.groq.com/keys' }, ' · Local: ', { label: 'Ollama', href: 'https://ollama.com' }, '.'],
    anthropic: ['Create an API key in ', { label: 'Anthropic Console', href: 'https://console.anthropic.com/settings/keys' }, '.'],
    gemini: ['Create an API key in ', { label: 'Google AI Studio', href: 'https://aistudio.google.com/apikey' }, '.'],
    ollama: ['Self-hosted ', { label: 'Ollama', href: 'https://ollama.com' }, ' — API key is optional on localhost, Docker Compose, or private LAN addresses.'],
    'ollama-cloud': ['Cloud-hosted ', { label: 'Ollama Cloud', href: 'https://ollama.com/settings/keys' }, ' — requires an API key.']
  };

  const OPENAI_HOST_PRESETS = ${JSON.stringify(OPENAI_HOST_PRESETS)};

  const PUSHOVER_SOUNDS = [
    'pushover', 'bike', 'bugle', 'cashregister', 'classical', 'cosmic',
    'falling', 'gamelan', 'incoming', 'intermission', 'magic', 'mechanical',
    'pianobar', 'siren', 'spacealarm', 'tugboat', 'alien', 'climb',
    'persistent', 'echo', 'updown', 'vibrate', 'none'
  ];

  const generateNtfyTopic = () => {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
      throw new Error('This browser cannot generate a secure topic. Use a different browser, or enter your own long random topic.');
    }
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    const bytes = new Uint8Array(26);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
  };

  const generateVaultKeyHex = () => {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
      throw new Error('Secure random generator (crypto.getRandomValues) is unavailable in this browser.');
    }
    const bytes = new Uint8Array(32);
    window.crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  };

  const getBrowserTimezoneOffset = () => -new Date().getTimezoneOffset();

  const formatUtcOffset = (minutes) => {
    const num = Number(minutes) || 0;
    const sign = num >= 0 ? '+' : '-';
    const abs = Math.abs(num);
    const hrs = String(Math.floor(abs / 60)).padStart(2, '0');
    const mins = String(abs % 60).padStart(2, '0');
    return 'UTC' + sign + hrs + ':' + mins;
  };

  const fallbackCopyText = (text) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  };

  const copyWithFeedback = async (btn, text) => {
    const value = String(text || '').trim();
    if (!value || value.startsWith('(')) return;
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try { await navigator.clipboard.writeText(value); ok = true; } catch { ok = fallbackCopyText(value); }
    } else {
      ok = fallbackCopyText(value);
    }
    if (!ok || !btn) return;
    const prev = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = prev;
    btn.textContent = 'Copied ✓';
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = prev;
      btn.classList.remove('copied');
    }, 1800);
  };

  const renderAiErrorBox = (container, aiError, fallbackMessage, options = {}) => {
    if (!container) return null;
    const item = document.createElement('div');
    item.className = 'test-result fail';
    const summaryText = (aiError && aiError.summary) ? String(aiError.summary) : String(fallbackMessage || 'AI request failed.');
    const prefix = options.label ? (String(options.label) + ': ') : '';
    const line = document.createElement('div');
    line.textContent = prefix + summaryText;
    item.appendChild(line);
    if (aiError && aiError.hint) {
      const hintLine = document.createElement('div');
      hintLine.className = 'hint';
      hintLine.textContent = String(aiError.hint);
      item.appendChild(hintLine);
    }
    if (aiError && aiError.command) {
      const cmdRow = document.createElement('div');
      cmdRow.className = 'inline-row';
      cmdRow.style.marginTop = '6px';
      const cmdBox = document.createElement('code');
      cmdBox.className = 'token-display';
      cmdBox.textContent = String(aiError.command);
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'secondary small';
      copyBtn.textContent = 'Copy command';
      copyBtn.onclick = () => copyWithFeedback(copyBtn, String(aiError.command));
      cmdRow.appendChild(cmdBox);
      cmdRow.appendChild(copyBtn);
      item.appendChild(cmdRow);
    }
    if (aiError && aiError.fixField && typeof options.onFix === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'secondary small';
      btn.textContent = aiError.fixLabel || 'Open AI settings';
      btn.onclick = () => options.onFix(aiError.fixField);
      item.appendChild(btn);
    }
    const detailText = (aiError && aiError.detail) ? String(aiError.detail) : '';
    if (detailText) {
      const details = document.createElement('details');
      details.className = 'sub-details';
      const summary = document.createElement('summary');
      summary.textContent = 'Details';
      const body = document.createElement('div');
      body.className = 'hint';
      body.style.wordBreak = 'break-word';
      body.textContent = detailText;
      details.appendChild(summary);
      details.appendChild(body);
      item.appendChild(details);
    }
    if (options.replace) container.innerHTML = '';
    container.prepend(item);
    return item;
  };

  const deleteAlertHistory = async (btn, status, apiCall) => {
    if (!window.confirm('Delete all saved alerts from your server? This cannot be undone.')) return;
    status.textContent = '';
    await withButtonLoading(btn, 'Deleting...', async () => {
      try {
        const res = await apiCall('/alerts', { method: 'DELETE' });
        if (res.ok) status.textContent = 'Saved alerts deleted.';
        else if (res.status === 401) status.textContent = 'Your sign-in has expired. Reload the page and sign in again.';
        else if (res.status === 403) status.textContent = 'Only an administrator can delete saved alerts.';
        else status.textContent = 'Could not delete all saved alerts. Try again.';
      } catch {
        status.textContent = 'Could not reach the server. Try again.';
      }
    });
  };

  const withButtonLoading = async (btn, busyLabel, fn) => {
    if (!btn) return fn();
    const prevText = btn.textContent;
    const prevDisabled = btn.disabled;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      return await fn();
    } finally {
      btn.disabled = prevDisabled;
      btn.textContent = prevText;
    }
  };
`;
