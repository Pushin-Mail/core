export const settingsNtfyTargetScript = `
  const NTFY_PUBLIC_SERVER = 'https://ntfy.sh';
  const NTFY_PRIVATE_GUIDE_URL = 'https://github.com/Pushin-Mail/core/blob/main/docs/user/deployment.md#private-ntfy-server';
  const NTFY_MODE_LABELS = { quick: 'Quick (ntfy.sh)', private: 'Private (your server)' };
  const NTFY_MODE_NOTICES = {
    quick: ['No account needed. Anyone who knows this topic name can read these alerts and send fake ones, unless you reserve it with an ntfy account. ntfy.sh can also read them. Keep the name secret, or choose Private for sensitive email.'],
    private: ['Alerts go only through your own ntfy server. Block anonymous access and add an access token so only you can read or send them. ', { label: 'Setup guide', href: NTFY_PRIVATE_GUIDE_URL }, '.']
  };

  const parseNtfyServer = (server) => {
    try {
      return new URL(server || NTFY_PUBLIC_SERVER);
    } catch {
      return null;
    }
  };

  const detectNtfyMode = (server) => (parseNtfyServer(server)?.hostname === 'ntfy.sh' ? 'quick' : 'private');

  const sendsNtfyTokenInsecurely = (server, token) => {
    const parsed = parseNtfyServer(server);
    if (!token || !parsed || parsed.protocol !== 'http:') return false;
    return !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  };

  const ntfyField = (card, key) => card.querySelector('[data-field-key="' + key + '"]');

  const NTFY_PRIVATE_SERVER_ERROR = 'Enter the full URL of your own ntfy server, such as https://ntfy.example.com, or choose Quick (ntfy.sh).';

  const isNtfyPrivateServerInvalid = (card) => {
    if (card.querySelector('.targetType').value !== 'ntfy' || card.dataset.ntfyMode !== 'private') return false;
    const parsed = parseNtfyServer(ntfyField(card, 'server')?.value.trim());
    return !parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.hostname === 'ntfy.sh';
  };

  const generateNtfyTopicForCard = (card) => {
    try {
      return generateNtfyTopic();
    } catch (err) {
      showCardResult(card, err.message, false);
      return '';
    }
  };

  const updateNtfySubscribePreview = (card, previewEl) => {
    const topic = ntfyField(card, 'topic')?.value.trim() || '';
    const server = (ntfyField(card, 'server')?.value.trim() || NTFY_PUBLIC_SERVER).replace(/\\/+$/, '');
    if (!topic || (card.dataset.ntfyMode === 'private' && detectNtfyMode(server) === 'quick')) {
      previewEl.textContent = '';
      previewEl.classList.add('hidden');
      return;
    }
    const link = server + '/' + encodeURIComponent(topic);
    let parsedUrl = null;
    try {
      const candidate = new URL(link);
      if (candidate.protocol === 'http:' || candidate.protocol === 'https:') parsedUrl = candidate;
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl) {
      previewEl.textContent = 'Enter a valid http:// or https:// Server URL to preview subscribe link.';
      previewEl.classList.remove('hidden');
      return;
    }
    appendRichParts(previewEl, ['Subscribe URL: ', { label: parsedUrl.toString(), href: parsedUrl.toString() }]);
    previewEl.classList.remove('hidden');
  };

  const renderNtfyControls = (card, container) => {
    const fields = { topic: ntfyField(card, 'topic'), server: ntfyField(card, 'server'), token: ntfyField(card, 'token') };
    const savedByMode = {};
    const makeButton = (label, className, onclick) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = className;
      btn.textContent = label;
      btn.onclick = onclick;
      return btn;
    };
    const makeBox = (className) => {
      const box = document.createElement('div');
      box.className = className;
      return box;
    };
    const modeBar = makeBox('btn-bar');
    const notice = makeBox('hint');
    const tools = makeBox('btn-bar');
    const tokenWarning = makeBox('test-result warn hidden');
    const preview = makeBox('hint hidden');
    tokenWarning.textContent = 'This server uses http://, so the access token would be sent unencrypted. Alerts will not be sent until you switch to https://.';

    const refresh = () => {
      tokenWarning.classList.toggle('hidden', !sendsNtfyTokenInsecurely(fields.server.value.trim(), fields.token.value.trim()));
      updateNtfySubscribePreview(card, preview);
    };
    const showMode = (mode) => {
      const isPrivate = mode === 'private';
      card.dataset.ntfyMode = mode;
      Object.keys(modeButtons).forEach((key) => {
        modeButtons[key].className = key === mode ? 'small' : 'secondary small';
        modeButtons[key].setAttribute('aria-pressed', String(key === mode));
      });
      fields.server.parentElement.classList.toggle('hidden', !isPrivate && parseNtfyServer(fields.server.value.trim())?.protocol !== 'http:');
      fields.server.placeholder = 'https://ntfy.example.com';
      fields.server.dataset.required = isPrivate ? '1' : '0';
      fields.server.previousElementSibling.textContent = isPrivate ? 'Server URL *' : 'Server URL';
      appendRichParts(notice, NTFY_MODE_NOTICES[mode]);
      refresh();
    };
    const switchMode = (mode) => {
      const current = card.dataset.ntfyMode;
      if (mode === current) return;
      savedByMode[current] = { topic: fields.topic.value, server: fields.server.value, token: fields.token.value };
      const next = savedByMode[mode] || { topic: generateNtfyTopicForCard(card), server: '', token: '' };
      Object.keys(fields).forEach((key) => { fields[key].value = next[key]; });
      showMode(mode);
      if (typeof markDirty === 'function') markDirty();
    };
    const modeButtons = {};
    Object.keys(NTFY_MODE_LABELS).forEach((mode) => {
      modeButtons[mode] = makeButton(NTFY_MODE_LABELS[mode], 'secondary small', () => switchMode(mode));
      modeBar.appendChild(modeButtons[mode]);
    });
    tools.appendChild(makeButton('Generate New Topic', 'secondary small', () => {
      const topic = generateNtfyTopicForCard(card);
      if (!topic) return;
      fields.topic.value = topic;
      refresh();
      if (typeof markDirty === 'function') markDirty();
    }));
    const copyTopicBtn = makeButton('Copy Topic', 'secondary small', () => {
      if (typeof copyWithFeedback === 'function') copyWithFeedback(copyTopicBtn, fields.topic.value.trim());
    });
    tools.appendChild(copyTopicBtn);

    container.insertBefore(modeBar, container.firstChild);
    container.insertBefore(notice, modeBar.nextSibling);
    [tools, tokenWarning, preview].forEach((node) => container.appendChild(node));
    Object.values(fields).forEach((input) => input.addEventListener('input', refresh));
    showMode(detectNtfyMode(fields.server.value.trim()));
  };
`;
