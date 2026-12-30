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
    ntfy: ['No account needed on ', { label: 'ntfy.sh', href: 'https://ntfy.sh' }, '. A private topic is auto-generated for you — subscribe to it in the ntfy app or open the link below.'],
    pushover: ['Open ', { label: 'pushover.net', href: 'https://pushover.net' }, ' to copy your User Key, and ', { label: 'pushover.net/apps/build', href: 'https://pushover.net/apps/build' }, ' to create an App Token.'],
    telegram: ['Step 1: Create a bot with ', { label: '@BotFather', href: 'https://t.me/BotFather' }, ' and paste Bot Token. Step 2: Message your bot /start, then click Detect Chat ID.'],
    discord: ['Channel Settings -> Integrations -> Webhooks -> New Webhook (', { label: 'Discord Webhook guide', href: 'https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks' }, '). Set channel notifications to All Messages for mobile push.'],
    slack: ['Create an Incoming Webhook in ', { label: 'Slack Apps', href: 'https://api.slack.com/apps' }, ' and paste the URL below.'],
    bark: ['Copy the Device Token shown on the home screen of the ', { label: 'Bark iOS app', href: 'https://github.com/Finb/Bark' }, '.'],
    gotify: ['Point Server URL and App Token at your self-hosted ', { label: 'Gotify', href: 'https://gotify.net' }, ' server.'],
    pushbullet: ['Create an Access Token under ', { label: 'Pushbullet Account Settings', href: 'https://www.pushbullet.com/#settings/account' }, '.'],
    apns: ['Generate an ES256 provider key in ', { label: 'Apple Developer Keys', href: 'https://developer.apple.com/account/resources/authkeys/list' }, '.'],
    fcm: ['Find your Project ID and credentials in the ', { label: 'Firebase Console', href: 'https://console.firebase.google.com' }, '.']
  };

  const PROVIDER_GUIDES = {
    cloudflare: ['Browse models in ', { label: 'Workers AI Docs', href: 'https://developers.cloudflare.com/workers-ai/models/' }, ' or manage gateways in ', { label: 'Cloudflare AI Gateway', href: 'https://dash.cloudflare.com/?to=/:account/ai/ai-gateway' }, '.'],
    openai: ['API keys: ', { label: 'OpenAI', href: 'https://platform.openai.com/api-keys' }, ' · ', { label: 'OpenRouter', href: 'https://openrouter.ai/keys' }, ' · ', { label: 'Groq', href: 'https://console.groq.com/keys' }, ' · Local: ', { label: 'Ollama', href: 'https://ollama.com' }, '.'],
    anthropic: ['Create an API key in ', { label: 'Anthropic Console', href: 'https://console.anthropic.com/settings/keys' }, '.'],
    gemini: ['Create an API key in ', { label: 'Google AI Studio', href: 'https://aistudio.google.com/apikey' }, '.']
  };

  const OPENAI_HOST_PRESETS = [
    { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
    { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    { label: 'Ollama (Local)', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' }
  ];

  const PUSHOVER_SOUNDS = [
    'pushover', 'bike', 'bugle', 'cashregister', 'classical', 'cosmic',
    'falling', 'gamelan', 'incoming', 'intermission', 'magic', 'mechanical',
    'pianobar', 'siren', 'spacealarm', 'tugboat', 'alien', 'climb',
    'persistent', 'echo', 'updown', 'vibrate', 'none'
  ];

  const generateNtfyTopic = () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = new Uint8Array(10);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let suffix = '';
    for (let i = 0; i < bytes.length; i++) suffix += alphabet[bytes[i] % alphabet.length];
    return 'email-triage-' + suffix;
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
