export const settingsTargetScript = `
  const phoneLabel = (device) => device.name || ('Phone ' + device.deviceId.slice(4, 10));

  const fillDeviceSelect = (select, value) => {
    const phones = (typeof mobileDevices !== 'undefined' ? mobileDevices : []).filter((device) => device.status === 'claimed');
    const addOption = (optionValue, label) => {
      const option = document.createElement('option');
      option.value = optionValue;
      option.textContent = label;
      select.appendChild(option);
    };
    select.innerHTML = '';
    addOption('', phones.length > 0 ? 'Choose a phone' : 'No paired phones yet');
    phones.forEach((device) => addOption(device.deviceId, phoneLabel(device)));
    if (value && !phones.some((device) => device.deviceId === value)) addOption(value, typeof phoneListFailed !== 'undefined' && phoneListFailed ? 'Paired phone (could not load its name)' : 'Phone no longer paired');
    select.value = value || '';
  };

  const buildFieldInput = (field, value, channelType) => {
    const wrap = document.createElement('div');
    const lbl = document.createElement('label');
    lbl.textContent = field.label + (field.required ? ' *' : '');
    const isDevice = field.type === 'mobile-device';
    const inp = document.createElement(isDevice ? 'select' : 'input');
    if (!isDevice) inp.type = field.type || 'text';
    inp.placeholder = field.placeholder || '';
    inp.dataset.fieldKey = field.key;
    inp.dataset.required = field.required ? '1' : '0';
    if (channelType === 'pushover' && field.key === 'sound') {
      inp.setAttribute('list', 'soundList');
    }
    if (isDevice) {
      fillDeviceSelect(inp, value);
    } else if (value !== undefined && value !== null) {
      inp.value = typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    inp[isDevice ? 'onchange' : 'oninput'] = () => {
      if (typeof markDirty === 'function') markDirty();
    };
    wrap.appendChild(lbl);
    wrap.appendChild(inp);
    return wrap;
  };

  const readTargetCard = (card) => {
    const data = {
      id: card.dataset.id,
      name: card.querySelector('.targetName').value.trim(),
      enabled: card.querySelector('.targetEnabled').checked,
      type: card.querySelector('.targetType').value
    };
    card.querySelectorAll('[data-field-key]').forEach((inp) => {
      const val = inp.value.trim();
      if (val !== '') {
        data[inp.dataset.fieldKey] = inp.dataset.fieldKey === 'headers'
          ? (() => { try { return JSON.parse(val); } catch { return val; } })()
          : val;
      }
    });
    const accountTypes = Array.from(card.querySelectorAll('.targetAcctType:checked')).map((cb) => cb.value);
    if (accountTypes.length > 0 && accountTypes.length < 4) {
      data.accountTypes = accountTypes;
    }
    const categories = card.querySelector('.targetCategories').value.split(',').map((s) => s.trim()).filter(Boolean);
    if (categories.length > 0) {
      data.categories = categories;
    }
    return data;
  };

  const findMissingRequiredFields = (card) => {
    const missing = [];
    card.querySelectorAll('[data-field-key][data-required="1"]').forEach((inp) => {
      if (!inp.value.trim()) {
        const lbl = inp.previousElementSibling?.textContent?.replace(/\\s*\\*$/, '') || inp.dataset.fieldKey;
        missing.push(lbl);
      }
    });
    return missing;
  };

  const showCardResult = (card, message, pass) => {
    const box = card.querySelector('.cardTestResult');
    if (!box) return;
    box.textContent = message;
    box.className = 'cardTestResult test-result ' + (pass ? 'pass' : 'fail');
  };

  const renderTargetFields = (card, type, values) => {
    const container = card.querySelector('.targetFields');
    container.innerHTML = '';
    const schema = notifierSchemas.find((s) => s.type === type);
    if (!schema) return;
    const guide = typeof CHANNEL_GUIDES !== 'undefined' && Object.prototype.hasOwnProperty.call(CHANNEL_GUIDES, type)
      ? CHANNEL_GUIDES[type]
      : null;
    if (guide && typeof appendRichParts === 'function') {
      const hint = document.createElement('div');
      hint.className = 'hint';
      appendRichParts(hint, guide);
      container.appendChild(hint);
    } else if (schema.hint) {
      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = schema.hint;
      container.appendChild(hint);
    }
    const seeded = { ...values };
    if (type === 'ntfy' && !seeded.topic) {
      seeded.topic = generateNtfyTopicForCard(card);
    }
    schema.fields.forEach((field) => {
      const fallbackVal = field.key === 'token' ? (seeded.token || seeded.appToken)
        : field.key === 'user' ? (seeded.user || seeded.userKey)
        : field.key === 'url' ? (seeded.url || seeded.webhookUrl)
        : seeded[field.key];
      container.appendChild(buildFieldInput(field, fallbackVal, type));
    });
    if (type === 'ntfy') renderNtfyControls(card, container);
    if (type === 'telegram') {
      const detectBtn = document.createElement('button');
      detectBtn.type = 'button';
      detectBtn.className = 'secondary small';
      detectBtn.textContent = 'Detect Chat ID';
      detectBtn.onclick = () => withButtonLoading(detectBtn, 'Detecting...', async () => {
        const tokenInput = card.querySelector('[data-field-key="botToken"]');
        const botToken = tokenInput?.value.trim();
        if (!botToken) {
          showCardResult(card, 'Enter your Bot Token first, then click Detect Chat ID.', false);
          return;
        }
        const res = await apiCall('/test/telegram/chats', { method: 'POST', body: JSON.stringify({ botToken }) });
        if (card.querySelector('[data-field-key="botToken"]') !== tokenInput || tokenInput.value.trim() !== botToken) return;
        if (!res.ok || !res.data.chats?.length) {
          const msg = 'Telegram: ' + (res.data.message || 'No chats found. Send /start to your bot first.');
          showCardResult(card, msg, false);
          showResult('notificationTests', msg, false);
          return;
        }
        card.querySelector('[data-field-key="chatId"]').value = res.data.chats[0].chatId;
        if (typeof markDirty === 'function') markDirty();
        const okMsg = 'Detected chat: ' + res.data.chats[0].title + ' (' + res.data.chats[0].chatId + ')';
        showCardResult(card, okMsg, true);
        showResult('notificationTests', okMsg, true);
      });
      container.appendChild(detectBtn);
    }
  };

  const createTargetCard = (target = {}) => {
    const card = document.createElement('div');
    card.className = 'notification-target';
    card.dataset.id = target.id || ('target-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
    const type = target.type || (notifierSchemas[0]?.type || 'ntfy');

    card.innerHTML = '<div class="notification-target-header"><strong class="targetTitle"></strong><div class="btn-bar"><button type="button" class="secondary small moveUp">Up</button><button type="button" class="secondary small moveDown">Down</button><button type="button" class="small testTarget">Test</button><button type="button" class="danger small removeTarget">Remove</button></div></div><div class="row"><div><label>Label</label><input type="text" class="targetName" placeholder="e.g. Work Phone"></div><div><label>Channel</label><select class="targetType"></select></div></div><label class="inline-check"><input type="checkbox" class="targetEnabled"> Enabled</label><div class="targetFields"></div><div class="cardTestResult hidden"></div><details class="sub-details"><summary>Routing filters (optional)</summary><label>Filter by Account Type (leave all checked for all):</label><div class="chip-group"></div><label>Filter by Category IDs (comma-separated, optional):</label><input type="text" class="targetCategories" placeholder="critical_security, work_blocker"></details>';

    card.querySelector('.targetTitle').textContent = target.name || ('Target (' + type + ')');
    card.querySelector('.targetName').value = target.name || '';
    card.querySelector('.targetName').oninput = () => {
      card.querySelector('.targetTitle').textContent = card.querySelector('.targetName').value.trim() || ('Target (' + card.querySelector('.targetType').value + ')');
      if (typeof markDirty === 'function') markDirty();
    };
    card.querySelector('.targetEnabled').checked = target.enabled !== false;
    card.querySelector('.targetEnabled').onchange = () => { if (typeof markDirty === 'function') markDirty(); };
    card.querySelector('.targetCategories').value = Array.isArray(target.categories) ? target.categories.join(', ') : '';
    card.querySelector('.targetCategories').oninput = () => { if (typeof markDirty === 'function') markDirty(); };

    const select = card.querySelector('.targetType');
    notifierSchemas.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.type;
      opt.textContent = s.label;
      select.appendChild(opt);
    });
    select.value = type;
    select.onchange = () => {
      card.querySelector('.targetTitle').textContent = card.querySelector('.targetName').value.trim() || ('Target (' + select.value + ')');
      renderTargetFields(card, select.value, {});
      if (typeof markDirty === 'function') markDirty();
    };

    const chips = card.querySelector('.chip-group');
    const activeTypes = Array.isArray(target.accountTypes) && target.accountTypes.length > 0 ? target.accountTypes : ['PERSONAL', 'WORK', 'AUTOMATED', 'OTHER'];
    ['PERSONAL', 'WORK', 'AUTOMATED', 'OTHER'].forEach((acct) => {
      const lbl = document.createElement('label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'targetAcctType';
      cb.value = acct;
      cb.checked = activeTypes.includes(acct);
      cb.onchange = () => { if (typeof markDirty === 'function') markDirty(); };
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(acct));
      chips.appendChild(lbl);
    });

    renderTargetFields(card, type, target);
    card.querySelector('.removeTarget').onclick = () => {
      card.remove();
      if (typeof updateQuickStart === 'function') updateQuickStart();
      if (typeof markDirty === 'function') markDirty();
    };
    card.querySelector('.moveUp').onclick = () => {
      if (card.previousElementSibling) {
        card.parentNode.insertBefore(card, card.previousElementSibling);
        if (typeof markDirty === 'function') markDirty();
      }
    };
    card.querySelector('.moveDown').onclick = () => {
      if (card.nextElementSibling) {
        card.parentNode.insertBefore(card.nextElementSibling, card);
        if (typeof markDirty === 'function') markDirty();
      }
    };
    card.querySelector('.testTarget').onclick = async () => {
      const testBtn = card.querySelector('.testTarget');
      const missing = findMissingRequiredFields(card);
      if (missing.length > 0 || isNtfyPrivateServerInvalid(card)) {
        const msg = missing.length > 0 ? 'Fill required field(s) first: ' + missing.join(', ') : NTFY_PRIVATE_SERVER_ERROR;
        showCardResult(card, msg, false);
        showResult('notificationTests', msg, false);
        return;
      }
      await withButtonLoading(testBtn, 'Sending...', async () => {
        const payload = readTargetCard(card);
        const res = await apiCall('/test/notify', { method: 'POST', body: JSON.stringify(payload) });
        const msg = (payload.name || payload.type) + ': ' + (res.data.message || res.data.error || res.status);
        showCardResult(card, msg, res.ok);
        showResult('notificationTests', msg, res.ok);
        if (res.ok && typeof markTested === 'function') markTested();
      });
    };
    return card;
  };
`;
