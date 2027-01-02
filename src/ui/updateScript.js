export const settingsUpdateScript = `
  let updateStateData = null;
  let updateCredsDirty = false;
  let updateStatusRequests = 0;
  let updateStatusApplied = 0;

  const trackUpdateStatus = () => {
    updateStatusRequests += 1;
    const requestNumber = updateStatusRequests;
    return () => {
      if (requestNumber < updateStatusApplied) return false;
      updateStatusApplied = requestNumber;
      return true;
    };
  };

  const UPDATE_CRED_FIELDS = [
    ['cfAccountId', 'cloudflareAccountId'],
    ['cfWorkerName', 'cloudflareWorkerName'],
    ['cfApiToken', 'cloudflareApiToken'],
    ['vercelDeployHookUrl', 'vercelDeployHookUrl'],
    ['vercelToken', 'vercelToken'],
    ['vercelProjectId', 'vercelProjectId'],
    ['vercelTeamId', 'vercelTeamId'],
    ['denoDeployToken', 'denoDeployToken'],
    ['denoDeployProjectId', 'denoDeployProjectId'],
    ['updateWebhookUrl', 'updateWebhookUrl'],
    ['updateWebhookSecret', 'updateWebhookSecret']
  ];

  const isSafeHttpsUrl = (raw) => {
    try {
      return new URL(String(raw || '')).protocol === 'https:';
    } catch {
      return false;
    }
  };

  const inferWorkerNameFromHostname = (hostname) => {
    const parts = String(hostname || '').trim().toLowerCase().split('.');
    if (parts.length !== 4 || parts[2] !== 'workers' || parts[3] !== 'dev') return '';
    return /^[a-z0-9][a-z0-9-]{0,62}$/.test(parts[0]) ? parts[0] : '';
  };

  const setFieldSourceBadge = (inputId, badgeId, meta) => {
    const input = el(inputId);
    const badge = el(badgeId);
    if (!input || !badge) return;
    const info = meta || { configured: false, source: 'none' };
    if (info.source === 'env') {
      badge.textContent = 'Pinned via env';
      badge.className = 'badge ok env-pinned-tag';
      input.disabled = true;
      input.placeholder = info.value ? info.value : 'Pinned via environment';
    } else if (info.source === 'store') {
      badge.textContent = 'Saved';
      badge.className = 'badge env-pinned-tag';
      input.disabled = false;
      if (input.type === 'password') input.placeholder = 'Saved (leave blank to keep)';
      else if (info.previewOnly && info.value) input.placeholder = 'Saved: ' + info.value + ' (leave blank to keep)';
    } else {
      badge.textContent = 'Not set';
      badge.className = 'badge warn env-pinned-tag';
      input.disabled = false;
    }
    if (info.value && input.type !== 'password' && !info.previewOnly && !input.value) {
      input.value = info.value;
    }
  };

  const collectUpdateCredentials = () => {
    const out = {};
    UPDATE_CRED_FIELDS.forEach(([domId, key]) => {
      const node = el(domId);
      if (!node || node.disabled) return;
      const val = node.value.trim();
      if (val) out[key] = val;
    });
    return out;
  };

  const hasUnsavedUpdateCredentials = () => (
    updateCredsDirty && !el('updateUseOnce')?.checked && Object.keys(collectUpdateCredentials()).length > 0
  );

  const UPDATE_PASSWORD_FIELDS = ['cfApiToken', 'vercelDeployHookUrl', 'vercelToken', 'denoDeployToken', 'updateWebhookSecret'];

  const clearSentCredentials = (sent, ids = UPDATE_PASSWORD_FIELDS) => {
    UPDATE_CRED_FIELDS.forEach(([id, key]) => {
      const node = el(id);
      if (ids.includes(id) && node && !node.disabled && node.value.trim() === (sent[key] || '')) node.value = '';
    });
  };

  const settleSentCredentials = (sent, ids) => {
    if (JSON.stringify(collectUpdateCredentials()) === JSON.stringify(sent)) updateCredsDirty = false;
    clearSentCredentials(sent, ids);
  };

  const renderUpdateStatus = (data) => {
    updateStateData = data || null;
    if (!data) return;
    const pill = el('updatePillBtn');
    const summaryBadge = el('updateSectionBadge');
    const alertBox = el('updateAlertBox');
    const current = data.current || {};
    const latest = data.latest || null;
    const adapter = data.adapter || {};
    const cfg = data.config || {};
    const st = data.state || {};
    const credFields = data.credentials?.fields || {};

    el('updateCurrentVersion').textContent = current.label || 'Untracked (source deploy)';
    el('updateLatestVersion').textContent = latest?.shortSha
      ? (latest.shortSha + (latest.version ? ' (v' + latest.version + ')' : ''))
      : (data.disabled ? 'Disabled' : 'Unavailable');
    el('updateCommitSummary').textContent = latest?.commitMessage || (data.checkedAt ? 'No commit summary' : 'Not checked yet');
    el('updateRuntimeLabel').textContent = adapter.runtime
      ? (adapter.runtime + (adapter.mode && adapter.mode !== adapter.runtime ? ' (' + adapter.mode + ')' : ''))
      : 'unknown';

    const compareLink = el('updateCompareLink');
    if (data.compareUrl && isSafeHttpsUrl(data.compareUrl)) {
      compareLink.href = data.compareUrl;
      compareLink.classList.remove('hidden');
    } else {
      compareLink.classList.add('hidden');
    }

    const mem = adapter.telemetry?.memory;
    const memLine = el('updateMemoryLine');
    if (mem) {
      memLine.textContent = 'Hot-swaps: ' + mem.swapCount + '/' + mem.maxHotSwaps + ' · RSS: ' + mem.rssMb + ' MB' + (mem.maxMemoryMb ? ' / ' + mem.maxMemoryMb + ' MB' : '') + (mem.limitReached ? ' (next update restarts cleanly)' : '');
      memLine.classList.remove('hidden');
    } else {
      memLine.classList.add('hidden');
    }

    const alerts = [];
    if (data.verificationError) alerts.push(data.verificationError);
    if (st.lastFailedSha && st.lastError) {
      alerts.push('Auto-update paused on ' + st.lastFailedSha.slice(0, 7) + ': ' + st.lastError + ' (manual Update Now can still retry).');
    }
    if (adapter.telemetry?.lastBootError) {
      alerts.push('Last boot fell back to baked-in code: ' + adapter.telemetry.lastBootError);
    }
    if (data.provisioning?.status === 'needs_credentials') {
      alerts.push('This version needs a Cloudflare Cron Trigger to check mail automatically. Save your Cloudflare update credentials below and it will be added for you.');
    } else if (data.provisioning?.status === 'failed') {
      alerts.push('Could not add the Cloudflare Cron Trigger that checks mail automatically: ' + (data.provisioning.error || 'unknown error') + '. Click Check Now to retry.');
    } else if (data.provisioning?.status === 'unverified') {
      alerts.push('Could not verify the Cloudflare Cron Trigger that checks mail automatically: ' + (data.provisioning.error || 'unknown error') + '. It was present earlier, so mail checks should still be running.');
    }
    if (alerts.length > 0) {
      alertBox.textContent = alerts.join(' ');
      alertBox.classList.remove('hidden');
    } else {
      alertBox.classList.add('hidden');
    }

    if (data.disabled) {
      summaryBadge.textContent = 'Checks disabled';
      summaryBadge.className = 'badge';
      pill.classList.add('hidden');
    } else if (!data.signatureValid && data.verificationError) {
      summaryBadge.textContent = 'Verification failed';
      summaryBadge.className = 'badge err';
      pill.classList.add('hidden');
    } else if (data.updateAvailable) {
      summaryBadge.textContent = 'Update available';
      summaryBadge.className = 'badge warn';
      pill.textContent = 'Update: ' + (latest?.shortSha || 'latest');
      pill.classList.remove('hidden');
    } else if (data.provisioning?.status === 'needs_credentials' || data.provisioning?.status === 'failed') {
      summaryBadge.textContent = 'Action needed';
      summaryBadge.className = 'badge warn';
      pill.classList.add('hidden');
    } else if (data.checkedAt) {
      summaryBadge.textContent = 'Up to date';
      summaryBadge.className = 'badge ok';
      pill.classList.add('hidden');
    } else {
      summaryBadge.textContent = 'Not checked';
      summaryBadge.className = 'badge';
      pill.classList.add('hidden');
    }

    el('updateApplyBtn').disabled = !data.signatureValid;
    el('updateAutoEnabled').checked = Boolean(cfg.autoUpdate);
    el('updateCadence').value = cfg.cadence || 'daily';
    el('updateNotifySuccess').checked = Boolean(cfg.notifyOnSuccess);

    const rollbackBtn = el('updateRollbackBtn');
    const dashLink = el('updateDashboardLink');
    rollbackBtn.classList.toggle('hidden', !adapter.supportsRollback);
    if (!adapter.supportsRollback && adapter.dashboardUrl && isSafeHttpsUrl(adapter.dashboardUrl)) {
      dashLink.href = adapter.dashboardUrl;
      dashLink.classList.remove('hidden');
    } else {
      dashLink.classList.add('hidden');
    }

    el('updateCliFallback').textContent = adapter.cliFallback || ('npx --yes github:' + (data.repo || 'Pushin-Mail/core'));
    el('updateVaultBadge').textContent = data.credentials?.vaultEncrypted
      ? 'Credentials encrypted via SecretVault'
      : 'Stored in dedicated non-exported key (set SECRET_VAULT_KEY to encrypt)';

    const rt = adapter.runtime || 'cloudflare';
    el('cfCredsGroup').classList.toggle('hidden', rt !== 'cloudflare');
    el('vercelCredsGroup').classList.toggle('hidden', rt !== 'vercel');
    el('denoCredsGroup').classList.toggle('hidden', rt !== 'deno');
    el('webhookCredsGroup').classList.toggle('hidden', rt === 'node');

    setFieldSourceBadge('cfAccountId', 'cfAccountIdBadge', credFields.cloudflareAccountId);
    setFieldSourceBadge('cfWorkerName', 'cfWorkerNameBadge', credFields.cloudflareWorkerName);
    if (rt === 'cloudflare') {
      const cfWorkerInput = el('cfWorkerName');
      const cfWorkerInfo = credFields.cloudflareWorkerName;
      if (cfWorkerInput && !cfWorkerInput.disabled && !cfWorkerInput.value && (!cfWorkerInfo || cfWorkerInfo.source === 'none')) {
        const inferred = inferWorkerNameFromHostname(window.location?.hostname);
        if (inferred) cfWorkerInput.value = inferred;
      }
    }
    setFieldSourceBadge('cfApiToken', 'cfApiTokenBadge', credFields.cloudflareApiToken);
    setFieldSourceBadge('vercelDeployHookUrl', 'vercelDeployHookUrlBadge', credFields.vercelDeployHookUrl);
    setFieldSourceBadge('vercelToken', 'vercelTokenBadge', credFields.vercelToken);
    setFieldSourceBadge('vercelProjectId', 'vercelProjectIdBadge', credFields.vercelProjectId);
    setFieldSourceBadge('vercelTeamId', 'vercelTeamIdBadge', credFields.vercelTeamId);
    setFieldSourceBadge('denoDeployToken', 'denoDeployTokenBadge', credFields.denoDeployToken);
    setFieldSourceBadge('denoDeployProjectId', 'denoDeployProjectIdBadge', credFields.denoDeployProjectId);
    setFieldSourceBadge('updateWebhookUrl', 'updateWebhookUrlBadge', credFields.updateWebhookUrl);
    setFieldSourceBadge('updateWebhookSecret', 'updateWebhookSecretBadge', credFields.updateWebhookSecret);
  };

  const loadUpdateStatus = async (force = false) => {
    const isNewest = trackUpdateStatus();
    try {
      const res = await apiCall(force ? '/system/update/status?refresh=1' : '/system/update/status');
      if (res.status === 401 || res.status === 403 || !isNewest()) return;
      if (res.ok) renderUpdateStatus(res.data);
      else {
        el('updateAlertBox').textContent = 'Update check failed: ' + (res.data?.error || res.status);
        el('updateAlertBox').classList.remove('hidden');
      }
    } catch {
      if (!isNewest()) return;
      el('updateAlertBox').textContent = 'Update check unavailable (offline or unreachable).';
      el('updateAlertBox').classList.remove('hidden');
    }
  };

  const pollForUpdatedSha = async (targetSha) => {
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1250));
      const isNewest = trackUpdateStatus();
      try {
        const res = await apiCall('/system/update/status');
        if (res.ok) {
          if (isNewest()) renderUpdateStatus(res.data);
          if (res.data.current?.commitSha === targetSha) {
            showResult('updateActionResult', 'Verified running version ' + targetSha.slice(0, 7) + '. Reloading page...', true);
            setTimeout(() => window.location.reload(), 900);
            return;
          }
        }
      } catch {}
    }
    showResult('updateActionResult', 'Update submitted. Refresh this page in a few seconds once the new version propagates.', true);
  };

  const saveUpdateCredentialsRequest = async () => {
    const creds = collectUpdateCredentials();
    const res = await apiCall('/system/update/credentials', { method: 'POST', body: JSON.stringify(creds) });
    if (res.ok) {
      settleSentCredentials(creds);
      await loadUpdateStatus(false);
      if (typeof loadEmailSources === 'function') await loadEmailSources();
    }
    return res;
  };

  const bindUpdateControls = () => {
    UPDATE_CRED_FIELDS.forEach(([id]) => {
      const node = el(id);
      if (!node || typeof node.addEventListener !== 'function') return;
      const onCredInput = () => {
        updateCredsDirty = true;
        if (typeof markDirty === 'function') markDirty();
      };
      node.addEventListener('input', onCredInput);
      node.addEventListener('change', onCredInput);
    });
    el('updatePillBtn').onclick = () => {
      const sec = el('softwareUpdatesSection');
      sec.open = true;
      sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    el('updateCheckBtn').onclick = () => withButtonLoading(el('updateCheckBtn'), 'Checking...', async () => {
      const isNewest = trackUpdateStatus();
      const res = await apiCall('/system/update/check', { method: 'POST', body: '{}' });
      if (res.ok) {
        if (isNewest()) renderUpdateStatus(res.data);
        showResult('updateActionResult', res.data.updateAvailable ? 'Update available.' : (res.data.signatureValid ? 'Already up to date.' : (res.data.verificationError || 'Verification failed.')), res.data.signatureValid);
      } else {
        showResult('updateActionResult', 'Check failed: ' + (res.data?.error || res.status), false);
      }
    });
    el('updateCopyCliBtn').onclick = () => copyWithFeedback(el('updateCopyCliBtn'), el('updateCliFallback').textContent);
    el('updateSaveCredsBtn').onclick = () => withButtonLoading(el('updateSaveCredsBtn'), 'Saving...', async () => {
      const res = await saveUpdateCredentialsRequest();
      if (res.ok) {
        showResult('updateActionResult', 'Update credentials saved.', true);
      } else {
        showResult('updateActionResult', 'Failed saving credentials: ' + (res.data?.error || res.status), false);
      }
    });
    el('updateClearCredsBtn').onclick = () => withButtonLoading(el('updateClearCredsBtn'), 'Clearing...', async () => {
      const typed = collectUpdateCredentials();
      const res = await apiCall('/system/update/credentials', { method: 'POST', body: JSON.stringify({ clear: true }) });
      if (res.ok) {
        settleSentCredentials(typed, UPDATE_CRED_FIELDS.map(([id]) => id));
        showResult('updateActionResult', 'Saved update credentials cleared.', true);
        await loadUpdateStatus(false);
        if (typeof loadEmailSources === 'function') await loadEmailSources();
      } else {
        showResult('updateActionResult', 'Clear failed: ' + (res.data?.error || res.status), false);
      }
    });
    el('updateSaveConfigBtn').onclick = () => withButtonLoading(el('updateSaveConfigBtn'), 'Saving...', async () => {
      const useOnce = el('updateUseOnce').checked;
      const payload = {
        autoUpdate: el('updateAutoEnabled').checked,
        cadence: el('updateCadence').value,
        notifyOnSuccess: el('updateNotifySuccess').checked,
        useOnce
      };
      const creds = collectUpdateCredentials();
      if (Object.keys(creds).length > 0) payload.credentials = creds;
      const isNewest = trackUpdateStatus();
      const res = await apiCall('/system/update/config', { method: 'POST', body: JSON.stringify(payload) });
      if (res.ok) {
        if (!useOnce) settleSentCredentials(creds);
        if (isNewest()) renderUpdateStatus(res.data.status);
        if (!useOnce && Object.keys(creds).length > 0 && typeof loadEmailSources === 'function') {
          await loadEmailSources();
        }
        showResult('updateActionResult', 'Auto-update settings saved.', true);
      } else {
        showResult('updateActionResult', 'Config save failed: ' + (res.data?.error || res.status), false);
      }
    });
    el('updateApplyBtn').onclick = () => withButtonLoading(el('updateApplyBtn'), 'Updating...', async () => {
      const useOnce = el('updateUseOnce').checked;
      const creds = useOnce ? collectUpdateCredentials() : {};
      const body = Object.keys(creds).length > 0 ? { credentials: creds } : {};
      const res = await apiCall('/system/update/apply', { method: 'POST', body: JSON.stringify(body) });
      if (useOnce) clearSentCredentials(creds);
      if (!res.ok) {
        showResult('updateActionResult', 'Update failed: ' + (res.data?.error || res.status), false);
        return;
      }
      if (res.data.alreadyUpToDate) {
        showResult('updateActionResult', 'Already running the latest signed version.', true);
        return;
      }
      if (res.data.mode === 'node-staged') {
        showResult('updateActionResult', 'Update downloaded and staged (' + (res.data.restartReason || 'guardrail') + '). Restart the process/container to activate ' + (res.data.latest?.shortSha || '') + '.', true);
        await loadUpdateStatus(false);
        return;
      }
      const vaultNote = res.data.vaultKeyProvisioned ? ' + SECRET_VAULT_KEY provisioned' : '';
      showResult('updateActionResult', 'Update applied (' + (res.data.mode || 'ok') + vaultNote + '). Verifying running version...', true);
      if (res.data.latest?.commitSha) await pollForUpdatedSha(res.data.latest.commitSha);
      else await loadUpdateStatus(false);
    });
    el('updateRollbackBtn').onclick = () => {
      if (!window.confirm('Roll back to the previous working version?')) return;
      withButtonLoading(el('updateRollbackBtn'), 'Rolling back...', async () => {
        const useOnce = el('updateUseOnce').checked;
        const creds = useOnce ? collectUpdateCredentials() : {};
        const body = Object.keys(creds).length > 0 ? { credentials: creds } : {};
        const res = await apiCall('/system/update/rollback', { method: 'POST', body: JSON.stringify(body) });
        if (useOnce) clearSentCredentials(creds);
        if (res.ok && res.data.rolledBack) {
          showResult('updateActionResult', 'Rollback completed (' + (res.data.targetSha || res.data.versionId || res.data.mode) + ').' + (res.data.autoUpdatePaused ? ' Auto-Update is now off so this version stays in place.' : ''), true);
          await loadUpdateStatus(false);
        } else {
          showResult('updateActionResult', 'Rollback failed: ' + (res.data?.error || res.status), false);
        }
      });
    };
  };
`;
