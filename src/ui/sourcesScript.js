export const settingsSourcesScript = `
  let sourceCatalog = [];
  let sourceCapabilities = { supportsImapIdle: false, supportsServerlessImapPoll: true, supportsProtonBridge: false, vaultReady: false };
  let sourceVaultSetup = { ready: false, runtime: 'cloudflare', canAutoConfigure: false };
  let sourceOAuthApps = {};
  let sourceRuntime = 'cloudflare';
  let connectedSources = [];
  let selectedProviderId = '';
  let selectedAuthMode = '';
  let discoveredHint = null;
  let devicePollTimer = null;
  let deviceSignInRun = 0;
  let sourceListRequests = 0;
  let sourceListApplied = 0;
  let oauthAppsVersion = 0;
  let activeReconnectId = '';
  let lastOAuthProviderKey = '';
  let lastOAuthDetailsKey = '';
  let lastPrefilledTenantKey = '';
  let activeOAuthGuide = null;

  const QUICK_PROVIDER_IDS = ['gmail', 'outlook', 'icloud', 'yahoo', 'aol', 'fastmail', 'zoho', 'proton_bridge', 'custom_imap', 'custom_jmap'];
  const ZOHO_HOST_BY_REGION = {
    com: 'imappro.zoho.com',
    eu: 'imappro.zoho.eu',
    in: 'imappro.zoho.in',
    au: 'imappro.zoho.com.au',
    jp: 'imappro.zoho.jp',
    ca: 'imappro.zohocloud.ca'
  };

  const getZohoImapHost = (region) => {
    if (typeof getZohoPortal === 'function') return getZohoPortal(region).imapHost;
    return Object.prototype.hasOwnProperty.call(ZOHO_HOST_BY_REGION, region)
      ? ZOHO_HOST_BY_REGION[region]
      : 'imappro.zoho.com';
  };

  const parseFoldersInput = (raw) => {
    const list = String(raw || '').split(',').map((f) => f.trim()).filter(Boolean);
    return list.length > 0 ? list : ['INBOX'];
  };

  const readInputs = (ids) => ids.map((id) => [id, el(id)?.value]);

  const clearUnchangedInputs = (before) => {
    before.forEach(([id, value]) => {
      const input = el(id);
      if (input && input.value === value) input.value = '';
    });
  };

  const OAUTH_APP_INPUTS = ['sourceOAuthClientIdInput', 'sourceOAuthSecretInput', 'sourceOAuthTenantInput'];

  const stopDevicePolling = () => {
    deviceSignInRun += 1;
    if (devicePollTimer) { clearInterval(devicePollTimer); devicePollTimer = null; }
  };

  const getSelectedPreset = () => sourceCatalog.find((p) => p.id === selectedProviderId) || null;

  const mapProviderToOAuthKey = (providerId) => {
    if (providerId === 'outlook') return 'ms_graph';
    return providerId;
  };

  const modeLabel = (mode) => {
    if (mode === 'app_password') return 'App password';
    if (mode === 'jmap_token') return 'Read-only token';
    if (mode === 'oauth_device_code') return 'Sign in with a code';
    if (mode === 'oauth_pkce') return 'Your own OAuth app';
    return mode;
  };

  const isOAuthMode = (mode) => mode === 'oauth_pkce' || mode === 'oauth_device_code';

  const pickDefaultMode = (preset) => {
    const methods = preset?.methods || [];
    const appMeta = sourceOAuthApps[mapProviderToOAuthKey(preset?.id)];
    const ready = methods.find((m) => !isOAuthMode(m.mode) || Boolean(appMeta?.configured));
    return (ready || methods[0])?.mode || '';
  };

  const COMPANION_HINTS = {
    outlook: 'If your workplace blocks sign-in codes, run this on your computer. First paste your admin token (input stays hidden) and press Enter; then it opens Microsoft sign-in in your browser. Using your own org Entra app? Save its Client ID and Directory (tenant) ID under "Your own OAuth app" and add http://localhost under Authentication → Mobile and desktop applications.',
    fastmail: 'To sign in with Fastmail instead of a token, run this on your computer. First paste your admin token (input stays hidden) and press Enter; then it opens Fastmail in your browser. Fastmail has no read-only sign-in, so this grants full access to your mailbox, although Pushin Mail only reads it. For read-only access, use a token.'
  };

  const buildCompanionCommand = (providerId, reconnectId) => (
    'npx --yes github:Pushin-Mail/core connect-' + providerId + ' --server ' + window.location.origin + (reconnectId ? ' --reconnect ' + reconnectId : '')
  );

  const COMPANION_NEEDS_HTTPS = 'Signing in from your computer needs HTTPS, so your admin token stays private. Open Settings through an https:// address to get the command.';

  const canRunCompanion = () => (
    window.location.origin.startsWith('https://') || /^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:|$)/.test(window.location.origin)
  );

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
        selectedAuthMode = pickDefaultMode(preset);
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
    deviceBox.classList.toggle('hidden', !devicePollTimer);
    el('sourceOtherWays')?.classList.add('hidden');
    el('sourceCompanionBox')?.classList.add('hidden');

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
      selectedAuthMode = pickDefaultMode(preset);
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
    const otherWays = el('sourceOtherWays');
    if (otherWays) otherWays.classList.toggle('hidden', methods.length <= 1);
    const companionBox = el('sourceCompanionBox');
    if (companionBox) {
      const companionReady = Boolean(sourceCapabilities.vaultReady) && (preset.id === 'fastmail' || (preset.id === 'outlook' && Boolean(sourceOAuthApps.ms_graph?.configured)));
      companionBox.classList.toggle('hidden', !companionReady);
      const runnable = canRunCompanion();
      el('sourceCompanionHint').textContent = runnable ? (COMPANION_HINTS[preset.id] || '') : COMPANION_NEEDS_HTTPS;
      el('sourceCompanionCmd').textContent = companionReady && runnable ? buildCompanionCommand(preset.id, '') : '';
      el('sourceCompanionCmd').classList.toggle('hidden', !runnable);
      el('sourceCompanionCopyBtn').classList.toggle('hidden', !runnable);
    }

    const activeMethod = methods.find((m) => m.mode === selectedAuthMode) || methods[0];
    const accessBadge = el('sourceAccessBadge');
    if (accessBadge) {
      const fullAccess = activeMethod?.readOnly === false;
      accessBadge.textContent = fullAccess ? 'Full mailbox access' : 'Read-only';
      accessBadge.className = 'badge ' + (fullAccess ? 'warn' : 'ok');
    }
    const region = el('sourceRegionSelect').value || 'com';
    const isOAuth = isOAuthMode(selectedAuthMode);
    const methodGuideEl = el('sourceMethodGuide');
    if (methodGuideEl) {
      methodGuideEl.innerHTML = '';
      methodGuideEl.classList.add('hidden');
    }

    el('sourceRegionWrap').classList.toggle('hidden', preset.id !== 'zoho');
    formWrap.classList.toggle('hidden', isOAuth);
    oauthBox.classList.toggle('hidden', !isOAuth);

    const vaultReady = Boolean(sourceCapabilities.vaultReady);
    const connectBtn = el('sourceConnectBtn');
    const oauthBtn = el('sourceOAuthActionBtn');
    const saveOAuthBtn = el('sourceSaveOAuthAppBtn');
    const clearOAuthBtn = el('sourceClearOAuthAppBtn');
    const formHint = el('sourceVaultFormHint');
    const oauthHint = el('sourceVaultOAuthHint');
    const blockedHint = el('sourceOAuthBlockedHint');
    const vaultDisabledTitle = vaultReady ? '' : 'Set SECRET_VAULT_KEY above first';
    if (connectBtn) { connectBtn.disabled = !vaultReady; connectBtn.title = vaultDisabledTitle; }
    if (formHint) formHint.classList.toggle('hidden', vaultReady);
    if (oauthHint) oauthHint.classList.toggle('hidden', vaultReady);

    if (!isOAuth) {
      activeOAuthGuide = null;
      const isJmap = activeMethod?.connectorType === 'jmap';
      const nonOAuthGuide = typeof getNonOAuthGuide === 'function' ? getNonOAuthGuide(preset, activeMethod, region) : null;
      const guideBox = el('sourceFormGuideBox');
      if (guideBox) guideBox.classList.toggle('hidden', !nonOAuthGuide);
      if (nonOAuthGuide) {
        el('sourceFormGuideTitle').textContent = nonOAuthGuide.title || 'Where to get these values';
        el('sourceFormGuideSummary').textContent = nonOAuthGuide.summary || '';
        const guideLink = el('sourceFormGuideLink');
        if (guideLink) {
          if (nonOAuthGuide.primaryLink && nonOAuthGuide.primaryLink.href && typeof isSafeHttpUrl === 'function' && isSafeHttpUrl(nonOAuthGuide.primaryLink.href)) {
            guideLink.href = nonOAuthGuide.primaryLink.href;
            guideLink.textContent = nonOAuthGuide.primaryLink.label;
            guideLink.classList.remove('hidden');
          } else {
            if (typeof guideLink.removeAttribute === 'function') guideLink.removeAttribute('href');
            guideLink.classList.add('hidden');
          }
        }
        const stepsList = el('sourceFormGuideSteps');
        if (stepsList) {
          stepsList.innerHTML = '';
          (nonOAuthGuide.steps || []).forEach((parts) => appendGuideStep(stepsList, parts));
        }
        el('sourcePasswordLabel').textContent = nonOAuthGuide.passwordLabel || (isJmap ? 'Read-Only JMAP API Token:' : 'App Password (or IMAP Password):');
        el('sourcePasswordInput').placeholder = nonOAuthGuide.passwordPlaceholder || (isJmap ? 'Paste Fastmail / JMAP read-only token' : '16-char app password');
      } else {
        el('sourcePasswordLabel').textContent = isJmap ? 'Read-Only JMAP API Token:' : 'App Password (or IMAP Password):';
        el('sourcePasswordInput').placeholder = isJmap ? 'Paste Fastmail / JMAP read-only token' : '16-char app password';
      }
      const showAdvanced = preset.id === 'custom_imap' || preset.id === 'custom_jmap' || preset.id === 'proton_bridge';
      el('sourceAdvancedDetails').open = showAdvanced;
      el('sourceImapFields').classList.toggle('hidden', isJmap);
      el('sourceJmapFields').classList.toggle('hidden', !isJmap);
      const discoveredHost = discoveredHint?.host || '';
      const defaultHost = preset.id === 'zoho' ? getZohoImapHost(region) : (discoveredHost || activeMethod?.host || '');
      el('sourceHostInput').value = defaultHost;
      el('sourcePortInput').value = String(discoveredHint?.port || activeMethod?.port || (preset.id === 'proton_bridge' ? 1143 : 993));
      el('sourceTlsInput').checked = discoveredHint?.tls !== undefined ? Boolean(discoveredHint.tls) : (activeMethod?.tls !== false);
      el('sourceOriginInput').value = discoveredHint?.origin || activeMethod?.origin || '';
      return;
    }

    const oauthKey = mapProviderToOAuthKey(preset.id);
    if (lastOAuthProviderKey && lastOAuthProviderKey !== oauthKey) {
      el('sourceOAuthClientIdInput').value = '';
      el('sourceOAuthSecretInput').value = '';
      const tenantInputEl = el('sourceOAuthTenantInput');
      if (tenantInputEl) tenantInputEl.value = '';
      lastPrefilledTenantKey = '';
    }
    lastOAuthProviderKey = oauthKey;
    const appMeta = sourceOAuthApps[oauthKey] || { configured: false, source: 'none' };
    const hasTenantError = Boolean(appMeta.tenantIdError);
    const modeAllowsBuiltIn = !(oauthKey === 'ms_graph' && selectedAuthMode === 'oauth_pkce');
    const builtInAvailableForAltMode = Boolean(oauthKey === 'ms_graph' && selectedAuthMode === 'oauth_pkce' && appMeta.source === 'builtin');
    const configured = Boolean(appMeta.configured && (appMeta.source !== 'builtin' || modeAllowsBuiltIn));
    const effectiveSource = configured ? appMeta.source : 'none';
    el('sourceGmailTestingWarn').classList.toggle('hidden', preset.id !== 'gmail');
    const outlookNotice = el('sourceOutlookNotice');
    if (outlookNotice) {
      if (preset.id === 'outlook' && !configured) {
        outlookNotice.className = 'test-result warn';
        outlookNotice.textContent = builtInAvailableForAltMode
          ? 'OAuth Redirect (PKCE) requires your own Azure App Registration with the Redirect URI for this server. For zero-Azure sign-in, click "Switch to Device Code (Built-in — No Setup)" below.'
          : 'Personal @hotmail.com / @outlook.com note: Microsoft blocks "+ New registration" outside a Microsoft Entra ID directory (Azure signup requires a card for verification; M365 Developer Program is restricted). Want zero Azure setup? Click "Use Email Forwarding Instead" below.';
      } else if (preset.id === 'outlook' && effectiveSource === 'builtin') {
        outlookNotice.className = 'test-result info';
        outlookNotice.textContent = 'You will get a short code to enter on the Microsoft sign-in page. Microsoft may mark Pushin Mail as "Unverified"; it only asks to read your mail. Work or school blocking codes or unverified apps? Open "Other ways to connect" below for Companion sign-in or your own org Entra app.';
      } else {
        outlookNotice.className = 'test-result warn hidden';
        outlookNotice.textContent = '';
      }
    }
    const redirectUri = window.location.origin + '/sources/oauth/' + encodeURIComponent(oauthKey) + '/callback';
    const guide = typeof getOAuthGuide === 'function'
      ? getOAuthGuide(preset.id, selectedAuthMode, window.location.origin, redirectUri, region, appMeta.source)
      : null;
    activeOAuthGuide = guide;

    const details = el('sourceOAuthCredsDetails');
    const detailsKey = oauthKey + ':' + selectedAuthMode + ':' + (configured ? '1' : '0') + ':' + (hasTenantError ? 'err' : 'ok');
    if (details) {
      if (detailsKey !== lastOAuthDetailsKey) {
        details.open = !configured || hasTenantError;
        lastOAuthDetailsKey = detailsKey;
      }
      details.className = configured && !hasTenantError ? 'sub-details oauth-setup-card' : 'oauth-setup-card needs-setup';
      details.classList.toggle('hidden', effectiveSource === 'builtin' && !hasTenantError);
    }
    if (guide) {
      el('sourceOAuthSetupTitle').textContent = guide.title;
      el('sourceOAuthWhy').textContent = guide.why;
      const linksBar = el('sourceOAuthLinksBar');
      if (linksBar) {
        linksBar.innerHTML = '';
        if (guide.portalLink) linksBar.appendChild(createExternalLink(guide.portalLink.label, guide.portalLink.href, 'btn-link'));
        (guide.extraLinks || []).forEach((item) => linksBar.appendChild(createExternalLink(item.label, item.href, 'btn-link secondary')));
        linksBar.classList.toggle('hidden', !guide.portalLink && !(guide.extraLinks || []).length);
      }
      const stepsEl = el('sourceOAuthSteps');
      if (stepsEl) {
        stepsEl.innerHTML = '';
        (guide.steps || []).forEach((parts) => appendGuideStep(stepsEl, parts));
      }
      el('sourceRedirectUriWrap').classList.toggle('hidden', !guide.showRedirectUri);
      el('sourceHomepageUrlWrap').classList.toggle('hidden', !guide.showHomepageUrl);
      el('sourceOAuthSecretWrap').classList.toggle('hidden', !guide.showSecretField);
      el('sourceOAuthTenantWrap')?.classList.toggle('hidden', !guide.showTenantField);
      el('sourceOAuthClientIdLabel').textContent = guide.clientIdLabel;
      el('sourceOAuthClientIdInput').placeholder = guide.clientIdPlaceholder;
      if (guide.showSecretField) {
        el('sourceOAuthSecretLabel').textContent = guide.secretLabel;
        el('sourceOAuthSecretInput').placeholder = guide.secretPlaceholder;
      }
      if (guide.showTenantField) {
        const tenantLabelEl = el('sourceOAuthTenantLabel');
        const tenantInputEl = el('sourceOAuthTenantInput');
        if (tenantLabelEl && guide.tenantLabel) tenantLabelEl.textContent = guide.tenantLabel;
        if (tenantInputEl && guide.tenantPlaceholder) tenantInputEl.placeholder = guide.tenantPlaceholder;
        const tenantPrefillKey = oauthKey + ':' + effectiveSource + ':' + (appMeta.tenantId || '');
        if (tenantInputEl && tenantPrefillKey !== lastPrefilledTenantKey) {
          lastPrefilledTenantKey = tenantPrefillKey;
          if (effectiveSource === 'vault' && appMeta.tenantId && !tenantInputEl.value) {
            tenantInputEl.value = appMeta.tenantId;
          }
        }
      }
      const envHint = el('sourceOAuthEnvHint');
      if (envHint) {
        if (effectiveSource === 'env') {
          envHint.textContent = 'Pinned via environment secret ' + (guide.envIdVar || '') + '. Manage or rotate it in your host environment.';
        } else if (effectiveSource === 'builtin') {
          envHint.textContent = 'Using built-in Pushin Mail Client ID. Save your own Client ID above (or set ' + (guide.envIdVar || 'MS_GRAPH_OAUTH_CLIENT_ID') + ') to override.';
        } else if (guide.envIdVar) {
          envHint.textContent = 'Server admins can also set ' + guide.envIdVar + (guide.envSecretVar ? ' and ' + guide.envSecretVar : '') + (guide.envTenantVar ? ' (optional ' + guide.envTenantVar + ')' : '') + ' as environment secrets.';
        } else {
          envHint.textContent = '';
        }
        envHint.classList.toggle('hidden', !envHint.textContent);
      }
      const altBtn = el('sourceOAuthSwitchAltModeBtn');
      if (altBtn) {
        altBtn.classList.toggle('hidden', !guide.altMode);
        altBtn.textContent = guide.altModeLabel || '';
      }
    } else {
      el('sourceRedirectUriWrap').classList.toggle('hidden', selectedAuthMode === 'oauth_device_code');
      el('sourceHomepageUrlWrap').classList.add('hidden');
      el('sourceOAuthSecretWrap').classList.toggle('hidden', selectedAuthMode === 'oauth_device_code');
      el('sourceOAuthTenantWrap')?.classList.toggle('hidden', oauthKey !== 'ms_graph');
    }

    el('sourceOAuthRedirectUri').textContent = redirectUri;
    el('sourceOAuthHomepageUrl').textContent = window.location.origin;

    const tenantSuffix = appMeta.tenantId ? (', tenant ' + appMeta.tenantId) : '';
    let statusText = 'Setup required — Client ID missing';
    if (hasTenantError) statusText = 'Invalid Directory (tenant) ID — fix or clear credentials';
    else if (effectiveSource === 'builtin') statusText = 'Built-in OAuth App ready';
    else if (effectiveSource === 'env') statusText = 'Configured via env (' + (appMeta.clientIdPreview || 'set') + tenantSuffix + ')';
    else if (effectiveSource === 'vault') statusText = 'Saved (' + (appMeta.clientIdPreview || 'set') + (appMeta.hasSecret ? ', secret set' : '') + tenantSuffix + ')';
    else if (builtInAvailableForAltMode) statusText = 'Setup required for PKCE — or switch to built-in Device Code';

    const statusBadge = el('sourceOAuthStatusBadge');
    statusBadge.textContent = statusText;
    statusBadge.className = 'badge ' + (hasTenantError ? 'err' : (configured ? 'ok' : 'warn'));
    statusBadge.classList.toggle('hidden', effectiveSource === 'builtin' && !hasTenantError);
    const setupBadge = el('sourceOAuthSetupBadge');
    if (setupBadge) {
      setupBadge.textContent = hasTenantError ? 'Invalid tenant' : (configured ? ('Ready (' + effectiveSource + ')') : 'Setup required');
      setupBadge.className = 'badge ' + (hasTenantError ? 'err' : (configured ? 'ok' : 'warn'));
    }

    const actionText = selectedAuthMode === 'oauth_device_code'
      ? 'Sign in with Microsoft'
      : ('Sign in with ' + preset.label.split(' / ')[0]);
    if (oauthBtn) {
      oauthBtn.textContent = actionText;
      oauthBtn.disabled = !vaultReady || !configured || hasTenantError;
      oauthBtn.title = !vaultReady ? vaultDisabledTitle : (hasTenantError ? appMeta.tenantIdError : (!configured ? 'Save an OAuth Client ID in the setup section above first' : ''));
    }
    if (blockedHint) blockedHint.classList.toggle('hidden', !vaultReady || configured);

    const fieldsLocked = !vaultReady || effectiveSource === 'env';
    el('sourceOAuthClientIdInput').disabled = fieldsLocked;
    el('sourceOAuthSecretInput').disabled = fieldsLocked;
    const tenantInputEl = el('sourceOAuthTenantInput');
    if (tenantInputEl) tenantInputEl.disabled = fieldsLocked;
    if (saveOAuthBtn) {
      saveOAuthBtn.disabled = fieldsLocked;
      saveOAuthBtn.title = !vaultReady ? vaultDisabledTitle : (effectiveSource === 'env' ? 'Pinned via environment secret' : '');
    }
    if (clearOAuthBtn) {
      clearOAuthBtn.classList.toggle('hidden', !vaultReady || effectiveSource !== 'vault');
      clearOAuthBtn.disabled = !vaultReady;
    }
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
        'folders: ' + (Array.isArray(src.folders) ? src.folders : ['INBOX']).join(', '),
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
        if (src.authMode === 'oauth_native') {
          if (!canRunCompanion()) {
            renderSourceNotice(COMPANION_NEEDS_HTTPS, false);
            return;
          }
          renderSourceNotice('To reconnect, run this on your computer: ' + buildCompanionCommand(src.providerId, src.id), true);
          return;
        }
        if (src.authMode === 'oauth_pkce' || src.authMode === 'oauth_device_code') {
          stopDevicePolling();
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
      folders: parseFoldersInput(el('sourceFoldersInput').value),
      region: el('sourceRegionSelect').value || 'com',
      ...(reconnectId ? { reconnectAccountId: reconnectId } : {})
    };
    if (selectedAuthMode === 'oauth_device_code') {
      stopDevicePolling();
      el('sourceDeviceBox').classList.add('hidden');
      const run = deviceSignInRun;
      const res = await apiCall('/sources/oauth/ms_graph/device/start', { method: 'POST', body: JSON.stringify(body) });
      if (run !== deviceSignInRun) return;
      if (!res.ok) { renderSourceNotice(res.data?.error || 'Could not start Microsoft sign-in.', false); return; }
      const box = el('sourceDeviceBox');
      box.classList.remove('hidden');
      const link = el('sourceDeviceLink');
      link.href = res.data.verificationUri || 'https://microsoft.com/devicelogin';
      el('sourceDeviceCode').textContent = res.data.userCode || '';
      el('sourceDeviceStatus').textContent = 'Waiting for you to approve sign-in...';
      let isChecking = false;
      const pollMs = Math.max(3, Number(res.data.interval) || 5) * 1000;
      devicePollTimer = setInterval(async () => {
        if (isChecking) return;
        isChecking = true;
        let pollRes = null;
        try {
          pollRes = await apiCall('/sources/oauth/ms_graph/device/poll', { method: 'POST', body: JSON.stringify({ flowId: res.data.flowId }) });
        } catch {
          return;
        } finally {
          isChecking = false;
        }
        if (run !== deviceSignInRun) {
          if (pollRes.data?.status === 'authorized') await loadEmailSources();
          return;
        }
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
    sourceListRequests += 1;
    const requestNumber = sourceListRequests;
    const startedAppsVersion = oauthAppsVersion;
    const [catRes, listRes] = await Promise.all([apiCall('/sources/catalog'), apiCall('/sources')]);
    if (requestNumber < sourceListApplied) return;
    if (listRes.ok) sourceListApplied = requestNumber;
    if (catRes.ok) {
      sourceCatalog = catRes.data.providers || [];
      sourceCapabilities = catRes.data.capabilities || sourceCapabilities;
      if (startedAppsVersion === oauthAppsVersion) sourceOAuthApps = catRes.data.oauthApps || {};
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
    if (typeof updatePreviewSourceOptions === 'function') updatePreviewSourceOptions(connectedSources);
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
    const copyHomepageBtn = el('sourceCopyHomepageBtn');
    if (copyHomepageBtn) copyHomepageBtn.onclick = () => copyWithFeedback(copyHomepageBtn, el('sourceOAuthHomepageUrl').textContent);
    el('sourceDeviceCopyBtn').onclick = () => copyWithFeedback(el('sourceDeviceCopyBtn'), el('sourceDeviceCode').textContent);
    const companionCopyBtn = el('sourceCompanionCopyBtn');
    if (companionCopyBtn) companionCopyBtn.onclick = () => copyWithFeedback(companionCopyBtn, el('sourceCompanionCmd').textContent);
    const jumpForward = () => {
      document.querySelector('[data-guide-tab="webhook"]')?.click();
    };
    el('sourceJumpForwardBtn').onclick = jumpForward;
    const oauthJumpForwardBtn = el('sourceOAuthJumpForwardBtn');
    if (oauthJumpForwardBtn) oauthJumpForwardBtn.onclick = jumpForward;
    const altModeBtn = el('sourceOAuthSwitchAltModeBtn');
    if (altModeBtn) {
      altModeBtn.onclick = () => {
        if (!activeOAuthGuide?.altMode) return;
        stopDevicePolling();
        activeReconnectId = '';
        selectedAuthMode = activeOAuthGuide.altMode;
        renderSignInCard();
      };
    }
    el('sourceRegionSelect').onchange = () => {
      const region = el('sourceRegionSelect').value || 'com';
      if (selectedProviderId === 'zoho') {
        el('sourceHostInput').value = getZohoImapHost(region);
        renderSignInCard();
      }
    };
    el('sourceDetectBtn').onclick = () => withButtonLoading(el('sourceDetectBtn'), 'Checking...', async () => {
      activeReconnectId = '';
      const email = el('sourceEmailInput').value.trim();
      if (!email) return;
      const startedProvider = selectedProviderId;
      const res = await apiCall('/sources/discover', { method: 'POST', body: JSON.stringify({ email }) });
      if (el('sourceEmailInput').value.trim() !== email || selectedProviderId !== startedProvider) return;
      if (!res.ok) { renderSourceNotice('Could not look up that address. Choose your provider below.', false); return; }
      stopDevicePolling();
      discoveredHint = res.data;
      selectedProviderId = res.data.providerId || 'custom_imap';
      const preset = getSelectedPreset();
      selectedAuthMode = pickDefaultMode(preset);
      renderProviderPicker();
      renderSignInCard();
      renderSourceNotice(res.data.matched ? '' : (res.data.unsupportedReason || 'We could not recognise this provider. Enter its server details below.'), Boolean(res.data.matched));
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
        folders: parseFoldersInput(el('sourceFoldersInput').value),
        region: el('sourceRegionSelect').value || 'com',
        ...(isJmap
          ? { token: el('sourcePasswordInput').value.trim(), origin: el('sourceOriginInput').value.trim() }
          : { password: el('sourcePasswordInput').value.trim(), host: el('sourceHostInput').value.trim(), port: Number(el('sourcePortInput').value) || 993, tls: el('sourceTlsInput').checked })
      };
      const typed = readInputs(['sourcePasswordInput']);
      const res = await apiCall('/sources/connect', { method: 'POST', body: JSON.stringify(payload) });
      if (!res.ok) { renderSourceNotice('Connect failed: ' + (res.data?.error || res.status), false); return; }
      clearUnchangedInputs(typed);
      renderSourceNotice('Mailbox connected (cursor bootstrapped to now — zero backfill flood).', true);
      await loadEmailSources();
    });
    el('sourceSaveOAuthAppBtn').onclick = () => withButtonLoading(el('sourceSaveOAuthAppBtn'), 'Saving...', async () => {
      const oauthKey = mapProviderToOAuthKey(selectedProviderId);
      const clientId = el('sourceOAuthClientIdInput').value.trim();
      const rawSecret = el('sourceOAuthSecretInput').value.trim();
      const showSecret = activeOAuthGuide ? Boolean(activeOAuthGuide.showSecretField) : (selectedAuthMode !== 'oauth_device_code');
      const showTenant = activeOAuthGuide ? Boolean(activeOAuthGuide.showTenantField) : (oauthKey === 'ms_graph');
      const clientSecret = showSecret ? rawSecret : '';
      const rawTenant = el('sourceOAuthTenantInput')?.value?.trim() || '';
      const tenantId = showTenant ? rawTenant : '';
      if (!clientId) {
        renderSourceNotice('Enter a Client ID first before saving.', false);
        return;
      }
      if (activeOAuthGuide?.secretRequired && !clientSecret) {
        renderSourceNotice('Client Secret is required for this OAuth flow. Copy both Client ID and Client Secret from the provider console.', false);
        return;
      }
      const typed = readInputs(OAUTH_APP_INPUTS);
      const res = await apiCall('/sources/oauth-apps', {
        method: 'POST',
        body: JSON.stringify({
          provider: oauthKey,
          clientId,
          clientSecret,
          ...(tenantId ? { tenantId } : {})
        })
      });
      if (!res.ok) { renderSourceNotice('Could not save OAuth app: ' + (res.data?.error || res.status), false); return; }
      clearUnchangedInputs(typed);
      lastPrefilledTenantKey = '';
      oauthAppsVersion += 1;
      sourceOAuthApps = res.data.oauthApps || sourceOAuthApps;
      renderSignInCard();
      renderSourceNotice('OAuth app saved encrypted! Click "' + el('sourceOAuthActionBtn').textContent + '" below to sign in.', true);
    });
    const clearOAuthBtn = el('sourceClearOAuthAppBtn');
    if (clearOAuthBtn) {
      clearOAuthBtn.onclick = () => withButtonLoading(clearOAuthBtn, 'Removing...', async () => {
        const oauthKey = mapProviderToOAuthKey(selectedProviderId);
        const typed = readInputs(OAUTH_APP_INPUTS);
        const res = await apiCall('/sources/oauth-apps', {
          method: 'POST',
          body: JSON.stringify({ provider: oauthKey, clear: true })
        });
        if (!res.ok) { renderSourceNotice('Could not remove OAuth app: ' + (res.data?.error || res.status), false); return; }
        clearUnchangedInputs(typed);
        lastPrefilledTenantKey = '';
        oauthAppsVersion += 1;
        sourceOAuthApps = res.data.oauthApps || sourceOAuthApps;
        renderSignInCard();
        renderSourceNotice('Saved OAuth app credentials removed.', true);
      });
    }
    el('sourceOAuthActionBtn').onclick = () => withButtonLoading(el('sourceOAuthActionBtn'), 'Starting...', async () => {
      await triggerOAuthAction(activeReconnectId);
    });
  };
`;
