export const settingsSourcesScript = `
  let sourceCatalog = [];
  let sourceCapabilities = { supportsImapIdle: false, supportsServerlessImapPoll: true, supportsProtonBridge: false, vaultReady: false };
  let sourceVaultSetup = { ready: false, runtime: 'cloudflare', canAutoConfigure: false };
  let sourceOAuthApps = {};
  let sourceRuntime = 'cloudflare';
  let connectedSources = [];
  let selectedProviderId = 'gmail';
  let selectedAuthMode = 'app_password';
  let discoveredHint = null;
  let devicePollTimer = null;
  let activeReconnectId = '';

  const QUICK_PROVIDER_IDS = ['gmail', 'outlook', 'icloud', 'yahoo', 'aol', 'fastmail', 'zoho', 'proton_bridge', 'custom_imap', 'custom_jmap'];
  const ZOHO_HOST_BY_REGION = {
    com: 'imappro.zoho.com',
    eu: 'imappro.zoho.eu',
    in: 'imappro.zoho.in',
    au: 'imappro.zoho.com.au',
    jp: 'imappro.zoho.jp',
    ca: 'imappro.zohocloud.ca'
  };

  const stopDevicePolling = () => {
    if (devicePollTimer) { clearInterval(devicePollTimer); devicePollTimer = null; }
  };

  const getSelectedPreset = () => sourceCatalog.find((p) => p.id === selectedProviderId) || null;

  const mapProviderToOAuthKey = (providerId) => {
    if (providerId === 'outlook') return 'ms_graph';
    return providerId;
  };

  const modeLabel = (mode) => {
    if (mode === 'app_password') return 'App Password (IMAP)';
    if (mode === 'jmap_token') return 'Read-Only API Token';
    if (mode === 'oauth_device_code') return 'Sign in (Device Code)';
    if (mode === 'oauth_pkce') return 'OAuth Sign-In (BYO)';
    return mode;
  };

  const renderSourceNotice = (msg, ok) => {
    const box = el('sourceActionResult');
    if (!box) return;
    box.innerHTML = '';
    if (!msg) return;
    const item = document.createElement('div');
    item.className = 'test-result ' + (ok ? 'pass' : 'fail');
    item.textContent = msg;
    box.appendChild(item);
  };

  const updateStep3Done = () => {
    const done = connectedSources.length > 0;
    const step = el('qsStep3');
    const num = el('qsNum3');
    if (step) step.classList.toggle('done', done);
    if (num) num.textContent = done ? '✓' : '3';
  };

  const renderProviderPicker = () => {
    const wrap = el('sourceProviderPills');
    if (!wrap) return;
    wrap.innerHTML = '';
    QUICK_PROVIDER_IDS.forEach((id) => {
      const preset = sourceCatalog.find((p) => p.id === id);
      if (!preset) return;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill tab-btn' + (selectedProviderId === id ? ' active' : '');
      const shortName = id === 'proton_bridge' ? 'Proton Bridge (Node)' : (id === 'custom_imap' ? 'Custom IMAP' : (id === 'custom_jmap' ? 'Custom JMAP' : preset.label.split(' / ')[0]));
      btn.textContent = shortName;
      btn.onclick = () => {
        stopDevicePolling();
        activeReconnectId = '';
        selectedProviderId = id;
        discoveredHint = null;
        const methods = preset.methods || [];
        selectedAuthMode = methods[0]?.mode || '';
        renderProviderPicker();
        renderSignInCard();
      };
      wrap.appendChild(btn);
    });
  };

  const renderSignInCard = () => {
    const card = el('sourceSignInCard');
    if (!card) return;
    const preset = getSelectedPreset();
    if (!preset) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    el('sourceCardTitle').textContent = preset.label;
    const modeTabs = el('sourceAuthModeTabs');
    modeTabs.innerHTML = '';
    const unsupported = el('sourceUnsupportedBox');
    const formWrap = el('sourceFormWrap');
    const oauthBox = el('sourceOAuthWrap');
    const deviceBox = el('sourceDeviceBox');
    deviceBox.classList.add('hidden');

    if (preset.tier === 'unsupported') {
      unsupported.textContent = preset.unsupportedReason || 'This provider is not supported directly.';
      unsupported.classList.remove('hidden');
      formWrap.classList.add('hidden');
      oauthBox.classList.add('hidden');
      return;
    }
    if (preset.id === 'proton_bridge' && !sourceCapabilities.supportsProtonBridge) {
      unsupported.textContent = 'Proton Mail Bridge requires a self-hosted Node.js/Docker process on the same machine as Bridge. Use Forwarding Webhook on serverless hosts.';
      unsupported.classList.remove('hidden');
      formWrap.classList.add('hidden');
      oauthBox.classList.add('hidden');
      return;
    }
    unsupported.classList.add('hidden');

    const methods = preset.methods || [];
    if (!methods.some((m) => m.mode === selectedAuthMode)) {
      selectedAuthMode = methods[0]?.mode || '';
    }
    methods.forEach((m) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill tab-btn' + (selectedAuthMode === m.mode ? ' active' : '');
      btn.textContent = modeLabel(m.mode);
      btn.onclick = () => {
        stopDevicePolling();
        activeReconnectId = '';
        selectedAuthMode = m.mode;
        renderSignInCard();
      };
      modeTabs.appendChild(btn);
    });
    modeTabs.classList.toggle('hidden', methods.length <= 1);

    const activeMethod = methods.find((m) => m.mode === selectedAuthMode) || methods[0];
    const helpParts = [];
    if (activeMethod?.note) helpParts.push(activeMethod.note + ' ');
    if (activeMethod?.helpUrl) helpParts.push({ label: 'Open provider setup page', href: activeMethod.helpUrl });
    appendRichParts(el('sourceMethodGuide'), helpParts);

    el('sourceRegionWrap').classList.toggle('hidden', preset.id !== 'zoho');
    const isOAuth = selectedAuthMode === 'oauth_pkce' || selectedAuthMode === 'oauth_device_code';
    formWrap.classList.toggle('hidden', isOAuth);
    oauthBox.classList.toggle('hidden', !isOAuth);

    const vaultReady = Boolean(sourceCapabilities.vaultReady);
    const connectBtn = el('sourceConnectBtn');
    const oauthBtn = el('sourceOAuthActionBtn');
    const saveOAuthBtn = el('sourceSaveOAuthAppBtn');
    const formHint = el('sourceVaultFormHint');
    const oauthHint = el('sourceVaultOAuthHint');
    const disabledTitle = vaultReady ? '' : 'Set SECRET_VAULT_KEY above first';
    if (connectBtn) { connectBtn.disabled = !vaultReady; connectBtn.title = disabledTitle; }
    if (oauthBtn) { oauthBtn.disabled = !vaultReady; oauthBtn.title = disabledTitle; }
    if (saveOAuthBtn) { saveOAuthBtn.disabled = !vaultReady; saveOAuthBtn.title = disabledTitle; }
    if (formHint) formHint.classList.toggle('hidden', vaultReady);
    if (oauthHint) oauthHint.classList.toggle('hidden', vaultReady);

    if (!isOAuth) {
      const isJmap = activeMethod?.connectorType === 'jmap';
      el('sourcePasswordLabel').textContent = isJmap ? 'Read-Only JMAP API Token:' : 'App Password (or IMAP Password):';
      el('sourcePasswordInput').placeholder = isJmap ? 'Paste Fastmail / JMAP read-only token' : '16-char app password';
      const showAdvanced = preset.id === 'custom_imap' || preset.id === 'custom_jmap' || preset.id === 'proton_bridge';
      el('sourceAdvancedDetails').open = showAdvanced;
      el('sourceImapFields').classList.toggle('hidden', isJmap);
      el('sourceJmapFields').classList.toggle('hidden', !isJmap);
      const region = el('sourceRegionSelect').value || 'com';
      const discoveredHost = discoveredHint?.host || '';
      const defaultHost = preset.id === 'zoho' ? (ZOHO_HOST_BY_REGION[region] || 'imappro.zoho.com') : (discoveredHost || activeMethod?.host || '');
      el('sourceHostInput').value = defaultHost;
      el('sourcePortInput').value = String(discoveredHint?.port || activeMethod?.port || (preset.id === 'proton_bridge' ? 1143 : 993));
      el('sourceTlsInput').checked = discoveredHint?.tls !== undefined ? Boolean(discoveredHint.tls) : (activeMethod?.tls !== false);
      el('sourceOriginInput').value = discoveredHint?.origin || activeMethod?.origin || '';
      return;
    }

    const oauthKey = mapProviderToOAuthKey(preset.id);
    const appMeta = sourceOAuthApps[oauthKey] || { configured: false, source: 'none' };
    el('sourceGmailTestingWarn').classList.toggle('hidden', preset.id !== 'gmail');
    const redirectUri = window.location.origin + '/sources/oauth/' + encodeURIComponent(oauthKey) + '/callback';
    el('sourceOAuthRedirectUri').textContent = redirectUri;
    el('sourceRedirectUriWrap').classList.toggle('hidden', selectedAuthMode === 'oauth_device_code');
    el('sourceOAuthStatusBadge').textContent = appMeta.configured ? ('Client ID: ' + appMeta.source) : 'Client ID required';
    el('sourceOAuthStatusBadge').className = 'badge ' + (appMeta.configured ? 'ok' : 'warn');
    el('sourceOAuthActionBtn').textContent = selectedAuthMode === 'oauth_device_code'
      ? 'Start Microsoft Sign-In'
      : ('Sign in with ' + preset.label.split(' / ')[0]);
    el('sourceOAuthSecretInput').disabled = appMeta.source === 'env';
    el('sourceOAuthClientIdInput').disabled = appMeta.source === 'env';
  };

  const renderConnectedSources = () => {
    const container = el('connectedSourcesList');
    const empty = el('connectedSourcesEmpty');
    if (!container || !empty) return;
    container.innerHTML = '';
    empty.classList.toggle('hidden', connectedSources.length > 0);
    updateStep3Done();

    connectedSources.forEach((src) => {
      const card = document.createElement('div');
      card.className = 'notification-target';

      const head = document.createElement('div');
      head.className = 'notification-target-header';
      const titleWrap = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = (src.label || src.email || src.providerId) + ' ';
      titleWrap.appendChild(strong);
      const badge = document.createElement('span');
      const statusClass = src.status === 'connected' ? 'ok' : (src.status === 'auth_expired' ? 'err' : 'warn');
      badge.className = 'badge ' + statusClass;
      badge.textContent = src.paused && src.status !== 'auth_expired' ? 'paused' : src.status;
      titleWrap.appendChild(badge);
      head.appendChild(titleWrap);
      card.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'hint';
      meta.textContent = [
        src.providerId,
        src.connectorType,
        src.email || '',
        'folders: ' + (src.folders || ['INBOX']).join(', '),
        src.lastSuccessAt ? ('last sync: ' + src.lastSuccessAt) : 'not synced yet'
      ].filter(Boolean).join(' · ');
      card.appendChild(meta);

      if (src.lastError) {
        const errLine = document.createElement('div');
        errLine.className = 'test-result fail';
        errLine.textContent = src.lastError;
        card.appendChild(errLine);
      }

      const actions = document.createElement('div');
      actions.className = 'btn-bar';
      const dryBtn = document.createElement('button');
      dryBtn.type = 'button';
      dryBtn.className = 'secondary small';
      dryBtn.textContent = 'Dry-Run (Last 3)';
      const dryOut = document.createElement('div');
      dryBtn.onclick = () => withButtonLoading(dryBtn, 'Running...', async () => {
        const res = await apiCall('/sources/' + encodeURIComponent(src.id) + '/dry-run', { method: 'POST', body: '{}' });
        dryOut.innerHTML = '';
        if (!res.ok) {
          const d = document.createElement('div');
          d.className = 'test-result fail';
          d.textContent = 'Dry-run failed: ' + (res.data?.error || res.status);
          dryOut.appendChild(d);
          return;
        }
        if ((res.data.emails || []).length === 0) {
          const d = document.createElement('div');
          d.className = 'test-result pass';
          d.textContent = 'Connected — no recent messages found in folder.';
          dryOut.appendChild(d);
          return;
        }
        res.data.emails.forEach((em) => {
          const d = document.createElement('div');
          d.className = 'test-result ' + (em.triage?.is_urgent ? 'pass' : '');
          d.textContent = (em.triage?.is_urgent ? '[URGENT] ' : '[SKIP] ') + (em.from || '?') + ' — ' + (em.subject || '(No Subject)') + ' (' + (em.triage?.reason || '') + ')';
          dryOut.appendChild(d);
        });
      });

      const syncBtn = document.createElement('button');
      syncBtn.type = 'button';
      syncBtn.className = 'secondary small';
      syncBtn.textContent = 'Sync Now';
      syncBtn.onclick = () => withButtonLoading(syncBtn, 'Syncing...', async () => {
        const res = await apiCall('/sources/' + encodeURIComponent(src.id) + '/sync', { method: 'POST', body: '{}' });
        renderSourceNotice(res.ok && !res.data.error ? ('Synced ' + (res.data.newCount || 0) + ' new email(s).') : ('Sync error: ' + (res.data?.error || res.status)), res.ok && !res.data.error);
        await loadEmailSources();
      });

      const reconBtn = document.createElement('button');
      reconBtn.type = 'button';
      reconBtn.className = (src.status === 'auth_expired' ? '' : 'secondary ') + 'small';
      reconBtn.textContent = 'Reconnect';
      reconBtn.onclick = async () => {
        if (src.authMode === 'oauth_pkce' || src.authMode === 'oauth_device_code') {
          selectedProviderId = src.providerId;
          selectedAuthMode = src.authMode;
          activeReconnectId = src.id;
          renderProviderPicker();
          renderSignInCard();
          await triggerOAuthAction(src.id);
          return;
        }
        const replacement = window.prompt('Enter new ' + (src.connectorType === 'jmap' ? 'JMAP API token' : 'App Password') + ' for ' + (src.label || src.email) + ':');
        if (!replacement) return;
        const payload = src.connectorType === 'jmap' ? { token: replacement } : { password: replacement };
        const res = await apiCall('/sources/' + encodeURIComponent(src.id) + '/reconnect', { method: 'POST', body: JSON.stringify(payload) });
        renderSourceNotice(res.ok ? 'Mailbox reconnected (cursor & rules preserved).' : ('Reconnect failed: ' + (res.data?.error || res.status)), res.ok);
        await loadEmailSources();
      };

      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'secondary small';
      pauseBtn.textContent = src.paused ? 'Resume' : 'Pause';
      pauseBtn.onclick = () => withButtonLoading(pauseBtn, 'Saving...', async () => {
        await apiCall('/sources/' + encodeURIComponent(src.id), { method: 'PATCH', body: JSON.stringify({ paused: !src.paused }) });
        await loadEmailSources();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'danger small';
      delBtn.textContent = 'Remove';
      delBtn.onclick = async () => {
        if (!window.confirm('Remove ' + (src.label || src.email) + ' and delete its encrypted credentials?')) return;
        const res = await apiCall('/sources/' + encodeURIComponent(src.id), { method: 'DELETE' });
        renderSourceNotice(res.ok ? 'Mailbox removed.' : ('Remove failed: ' + (res.data?.error || res.status)), res.ok);
        await loadEmailSources();
      };

      actions.appendChild(dryBtn);
      actions.appendChild(syncBtn);
      actions.appendChild(reconBtn);
      actions.appendChild(pauseBtn);
      actions.appendChild(delBtn);
      card.appendChild(actions);
      card.appendChild(dryOut);
      container.appendChild(card);
    });
  };

  const triggerOAuthAction = async (reconnectId) => {
    const preset = getSelectedPreset();
    if (!preset) return;
    const oauthKey = mapProviderToOAuthKey(preset.id);
    const body = {
      email: el('sourceEmailInput').value.trim(),
      label: el('sourceLabelInput').value.trim(),
      folders: el('sourceFoldersInput').value.trim() || 'INBOX',
      region: el('sourceRegionSelect').value || 'com',
      ...(reconnectId ? { reconnectAccountId: reconnectId } : {})
    };
    if (selectedAuthMode === 'oauth_device_code') {
      const res = await apiCall('/sources/oauth/ms_graph/device/start', { method: 'POST', body: JSON.stringify(body) });
      if (!res.ok) { renderSourceNotice(res.data?.error || 'Could not start Microsoft sign-in.', false); return; }
      const box = el('sourceDeviceBox');
      box.classList.remove('hidden');
      const link = el('sourceDeviceLink');
      link.href = res.data.verificationUri || 'https://microsoft.com/devicelogin';
      link.textContent = res.data.verificationUri || 'https://microsoft.com/devicelogin';
      el('sourceDeviceCode').textContent = res.data.userCode || '';
      el('sourceDeviceStatus').textContent = 'Waiting for you to approve sign-in...';
      stopDevicePolling();
      const pollMs = Math.max(3, Number(res.data.interval) || 5) * 1000;
      devicePollTimer = setInterval(async () => {
        const pollRes = await apiCall('/sources/oauth/ms_graph/device/poll', { method: 'POST', body: JSON.stringify({ flowId: res.data.flowId }) });
        if (pollRes.data?.status === 'authorized') {
          stopDevicePolling();
          activeReconnectId = '';
          box.classList.add('hidden');
          renderSourceNotice('Microsoft mailbox connected!', true);
          await loadEmailSources();
        } else if (pollRes.data?.status === 'expired' || pollRes.data?.status === 'declined' || (!pollRes.ok && pollRes.status !== 200)) {
          stopDevicePolling();
          el('sourceDeviceStatus').textContent = pollRes.data?.error || 'Sign-in cancelled or expired.';
        }
      }, pollMs);
      return;
    }
    const res = await apiCall('/sources/oauth/' + encodeURIComponent(oauthKey) + '/start', { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok || !res.data.authorizeUrl) {
      renderSourceNotice(res.data?.error || 'Could not start OAuth flow.', false);
      return;
    }
    window.location.assign(res.data.authorizeUrl);
  };

  const loadEmailSources = async () => {
    const [catRes, listRes] = await Promise.all([apiCall('/sources/catalog'), apiCall('/sources')]);
    if (catRes.ok) {
      sourceCatalog = catRes.data.providers || [];
      sourceCapabilities = catRes.data.capabilities || sourceCapabilities;
      sourceOAuthApps = catRes.data.oauthApps || {};
      sourceRuntime = catRes.data.runtime || sourceRuntime;
      if (catRes.data.vaultSetup) sourceVaultSetup = catRes.data.vaultSetup;
    }
    if (listRes.ok) {
      connectedSources = listRes.data.sources || [];
      sourceCapabilities.vaultReady = Boolean(listRes.data.vaultReady);
      if (listRes.data.vaultSetup) sourceVaultSetup = listRes.data.vaultSetup;
    }
    sourceVaultSetup = { ...sourceVaultSetup, ready: Boolean(sourceCapabilities.vaultReady), runtime: sourceVaultSetup.runtime || sourceRuntime };
    if (typeof renderVaultSetupBanner === 'function') {
      renderVaultSetupBanner(sourceRuntime, sourceVaultSetup);
    } else {
      el('sourceVaultBanner').classList.toggle('hidden', Boolean(sourceCapabilities.vaultReady));
    }
    el('sourceDeliveryBadge').textContent = sourceCapabilities.supportsImapIdle
      ? 'Real-time IMAP/IDLE + SSE'
      : 'Scheduled poll (every 2 min) — some providers may block cloud IPs';
    renderProviderPicker();
    renderSignInCard();
    renderConnectedSources();
  };

  const bindSourceControls = () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('sourceConnected') || params.get('sourceError')) {
      if (params.get('sourceConnected')) renderSourceNotice('Mailbox connected successfully!', true);
      else renderSourceNotice('Mailbox sign-in failed: ' + params.get('sourceError'), false);
      const clean = new URL(window.location.href);
      clean.searchParams.delete('sourceConnected');
      clean.searchParams.delete('sourceError');
      window.history.replaceState({}, '', clean.pathname + clean.search);
    }
    if (typeof bindVaultSetupControls === 'function') bindVaultSetupControls();
    const emailInput = el('sourceEmailInput');
    if (emailInput && typeof emailInput.addEventListener === 'function') {
      emailInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          el('sourceDetectBtn')?.click();
        }
      });
    }
    el('sourceCopyRedirectBtn').onclick = () => copyWithFeedback(el('sourceCopyRedirectBtn'), el('sourceOAuthRedirectUri').textContent);
    el('sourceDeviceCopyBtn').onclick = () => copyWithFeedback(el('sourceDeviceCopyBtn'), el('sourceDeviceCode').textContent);
    el('sourceJumpForwardBtn').onclick = () => {
      document.querySelector('[data-guide-tab="webhook"]')?.click();
    };
    el('sourceRegionSelect').onchange = () => {
      const region = el('sourceRegionSelect').value || 'com';
      if (selectedProviderId === 'zoho') el('sourceHostInput').value = ZOHO_HOST_BY_REGION[region] || 'imappro.zoho.com';
    };
    el('sourceDetectBtn').onclick = () => withButtonLoading(el('sourceDetectBtn'), 'Detecting...', async () => {
      activeReconnectId = '';
      const email = el('sourceEmailInput').value.trim();
      if (!email) return;
      const res = await apiCall('/sources/discover', { method: 'POST', body: JSON.stringify({ email }) });
      if (!res.ok) { renderSourceNotice('Auto-detect failed.', false); return; }
      discoveredHint = res.data;
      selectedProviderId = res.data.providerId || 'custom_imap';
      const preset = getSelectedPreset();
      selectedAuthMode = res.data.suggestedMethods?.[0] || preset?.methods?.[0]?.mode || '';
      renderProviderPicker();
      renderSignInCard();
      renderSourceNotice(res.data.matched ? ('Detected ' + (res.data.label || selectedProviderId) + ' (' + res.data.source + ').') : (res.data.unsupportedReason || 'No preset matched — enter server details manually.'), Boolean(res.data.matched));
    });
    el('sourceConnectBtn').onclick = () => withButtonLoading(el('sourceConnectBtn'), 'Connecting...', async () => {
      activeReconnectId = '';
      const preset = getSelectedPreset();
      const activeMethod = preset?.methods?.find((m) => m.mode === selectedAuthMode) || preset?.methods?.[0];
      const isJmap = activeMethod?.connectorType === 'jmap';
      const payload = {
        providerId: selectedProviderId,
        connectorType: isJmap ? 'jmap' : 'imap',
        authMode: isJmap ? 'jmap_token' : 'app_password',
        email: el('sourceEmailInput').value.trim(),
        label: el('sourceLabelInput').value.trim(),
        folders: el('sourceFoldersInput').value.trim() || 'INBOX',
        region: el('sourceRegionSelect').value || 'com',
        ...(isJmap
          ? { token: el('sourcePasswordInput').value.trim(), origin: el('sourceOriginInput').value.trim() }
          : { password: el('sourcePasswordInput').value.trim(), host: el('sourceHostInput').value.trim(), port: Number(el('sourcePortInput').value) || 993, tls: el('sourceTlsInput').checked })
      };
      const res = await apiCall('/sources/connect', { method: 'POST', body: JSON.stringify(payload) });
      if (!res.ok) { renderSourceNotice('Connect failed: ' + (res.data?.error || res.status), false); return; }
      el('sourcePasswordInput').value = '';
      renderSourceNotice('Mailbox connected (cursor bootstrapped to now — zero backfill flood).', true);
      await loadEmailSources();
    });
    el('sourceSaveOAuthAppBtn').onclick = () => withButtonLoading(el('sourceSaveOAuthAppBtn'), 'Saving...', async () => {
      const oauthKey = mapProviderToOAuthKey(selectedProviderId);
      const res = await apiCall('/sources/oauth-apps', {
        method: 'POST',
        body: JSON.stringify({
          provider: oauthKey,
          clientId: el('sourceOAuthClientIdInput').value.trim(),
          clientSecret: el('sourceOAuthSecretInput').value.trim()
        })
      });
      if (!res.ok) { renderSourceNotice('Could not save OAuth app: ' + (res.data?.error || res.status), false); return; }
      el('sourceOAuthSecretInput').value = '';
      sourceOAuthApps = res.data.oauthApps || sourceOAuthApps;
      renderSignInCard();
      renderSourceNotice('OAuth app credentials saved encrypted.', true);
    });
    el('sourceOAuthActionBtn').onclick = () => withButtonLoading(el('sourceOAuthActionBtn'), 'Starting...', async () => {
      await triggerOAuthAction(activeReconnectId);
    });
  };
`;
