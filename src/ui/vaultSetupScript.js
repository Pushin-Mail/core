export const settingsVaultSetupScript = `
  let generatedVaultKey = '';
  let vaultSetupState = { ready: false, runtime: 'cloudflare', canAutoConfigure: false };
  let vaultPollTimer = null;
  let vaultPollRun = 0;

  const stopVaultPolling = () => {
    vaultPollRun += 1;
    if (vaultPollTimer) { clearTimeout(vaultPollTimer); vaultPollTimer = null; }
  };

  const resolveInferredWorkerName = (host) => (
    typeof inferWorkerNameFromHostname === 'function' ? inferWorkerNameFromHostname(host) : ''
  );

  const buildCloudflareDashboardUrl = (accountId, workerName) => {
    if (accountId && workerName) {
      return 'https://dash.cloudflare.com/' + encodeURIComponent(accountId) + '/workers/services/view/' + encodeURIComponent(workerName) + '/production/settings';
    }
    if (workerName) {
      return 'https://dash.cloudflare.com/?to=/:account/workers/services/view/' + encodeURIComponent(workerName) + '/production/settings';
    }
    return 'https://dash.cloudflare.com/?to=/:account/workers';
  };

  const renderVaultNotice = (msg, ok) => {
    const box = el('sourceVaultActionResult');
    if (!box) return;
    box.innerHTML = '';
    if (!msg) return;
    const item = document.createElement('div');
    item.className = 'test-result ' + (ok ? 'pass' : 'fail');
    item.textContent = msg;
    box.appendChild(item);
  };

  const tryGenerateVaultKey = () => {
    try {
      return generateVaultKeyHex();
    } catch {
      return '';
    }
  };

  const renderGeneratedVaultKey = (runtime) => {
    if (!generatedVaultKey) generatedVaultKey = tryGenerateVaultKey();
    const display = el('sourceVaultGeneratedKey');
    const label = el('sourceVaultKeyLabel');
    if (!display || !label) return;
    if (!generatedVaultKey) {
      label.textContent = 'Generated SECRET_VAULT_KEY (256-bit random):';
      display.textContent = 'Browser crypto.getRandomValues is unavailable — use Auto-Generate or openssl rand -hex 32.';
      return;
    }
    if (runtime === 'node') {
      label.textContent = 'Add to .env or Docker environment:';
      display.textContent = 'SECRET_VAULT_KEY=' + generatedVaultKey;
    } else {
      label.textContent = 'Generated SECRET_VAULT_KEY (256-bit random):';
      display.textContent = generatedVaultKey;
    }
  };

  const appendVaultStep = (list, parts) => {
    const li = document.createElement('li');
    parts.forEach((part) => {
      if (typeof part === 'string') {
        li.appendChild(document.createTextNode(part));
        return;
      }
      if (!part || !part.tag) return;
      const node = document.createElement(part.tag);
      node.textContent = part.text;
      li.appendChild(node);
    });
    list.appendChild(li);
  };

  const renderVaultSetupBanner = (runtime, vaultSetup) => {
    const rt = (vaultSetup && vaultSetup.runtime) || runtime || 'cloudflare';
    const ready = Boolean(vaultSetup && vaultSetup.ready);
    vaultSetupState = {
      ready,
      runtime: rt,
      canAutoConfigure: Boolean(vaultSetup && vaultSetup.canAutoConfigure),
      hasApiToken: Boolean(vaultSetup && vaultSetup.hasApiToken),
      accountId: (vaultSetup && vaultSetup.accountId) || '',
      workerName: (vaultSetup && vaultSetup.workerName) || ''
    };

    const banner = el('sourceVaultBanner');
    if (!banner) return;
    banner.classList.toggle('hidden', ready);
    if (ready) {
      stopVaultPolling();
      generatedVaultKey = '';
      const display = el('sourceVaultGeneratedKey');
      if (display) display.textContent = '';
      renderVaultNotice('', true);
      return;
    }

    const inferredWorker = vaultSetupState.workerName || resolveInferredWorkerName(window.location?.hostname);
    const autoBox = el('sourceVaultAutoBox');
    if (autoBox) {
      autoBox.classList.toggle('hidden', !vaultSetupState.canAutoConfigure);
      const desc = el('sourceVaultAutoDesc');
      if (desc && vaultSetupState.canAutoConfigure) {
        desc.textContent = 'Saved Cloudflare Update credentials detected for worker "' + (inferredWorker || vaultSetupState.workerName) + '". Click below to generate and upload SECRET_VAULT_KEY automatically.';
      }
    }

    const dashLink = el('sourceVaultDashboardLink');
    const copyNameBtn = el('sourceVaultCopyNameBtn');
    const stepsList = el('sourceVaultSteps');
    const cfDetails = el('sourceVaultCfApiDetails');
    const cliDetails = el('sourceVaultCliDetails');
    const quickDeployWrap = el('sourceVaultQuickDeployWrap');
    const cliCmdDisplay = el('sourceVaultCliCmd');
    const routingJump = el('sourceVaultJumpRoutingBtn');

    if (stepsList) stepsList.innerHTML = '';

    if (rt === 'cloudflare') {
      if (dashLink) {
        dashLink.href = buildCloudflareDashboardUrl(vaultSetupState.accountId, inferredWorker);
        dashLink.textContent = 'Open Cloudflare Worker Settings ↗';
        dashLink.classList.remove('hidden');
      }
      if (copyNameBtn) copyNameBtn.classList.remove('hidden');
      if (stepsList) {
        const workerLabel = inferredWorker || 'your Worker';
        appendVaultStep(stepsList, ['Open ', { tag: 'strong', text: 'Workers & Pages → ' + workerLabel + ' → Settings → Variables and Secrets → Add' }, '.']);
        appendVaultStep(stepsList, ['Set ', { tag: 'strong', text: 'Type' }, ' to ', { tag: 'code', text: 'Secret' }, ', ', { tag: 'strong', text: 'Name' }, ' to ', { tag: 'code', text: 'SECRET_VAULT_KEY' }, ', and paste the generated key below into ', { tag: 'strong', text: 'Value' }, '.']);
        appendVaultStep(stepsList, ['Click ', { tag: 'strong', text: 'Deploy' }, ' in Cloudflare, then click ', { tag: 'strong', text: 'Check Again' }, ' below.']);
      }
      if (cfDetails) {
        cfDetails.classList.toggle('hidden', vaultSetupState.canAutoConfigure);
        const accInput = el('sourceVaultCfAccountId');
        const nameInput = el('sourceVaultCfWorkerName');
        if (accInput && !accInput.value && vaultSetupState.accountId) accInput.value = vaultSetupState.accountId;
        if (nameInput && !nameInput.value && inferredWorker) nameInput.value = inferredWorker;
      }
      if (cliDetails) cliDetails.classList.remove('hidden');
      if (quickDeployWrap) quickDeployWrap.classList.remove('hidden');
      if (cliCmdDisplay) cliCmdDisplay.textContent = 'npx wrangler secret put SECRET_VAULT_KEY';
      if (routingJump) routingJump.classList.remove('hidden');
    } else if (rt === 'vercel') {
      if (dashLink) {
        dashLink.href = 'https://vercel.com/dashboard';
        dashLink.textContent = 'Open Vercel Dashboard ↗';
        dashLink.classList.remove('hidden');
      }
      if (copyNameBtn) copyNameBtn.classList.remove('hidden');
      if (stepsList) {
        appendVaultStep(stepsList, ['Open ', { tag: 'strong', text: 'Project → Settings → Environment Variables' }, '.']);
        appendVaultStep(stepsList, ['Add ', { tag: 'code', text: 'SECRET_VAULT_KEY' }, ' with the generated key below as the value.']);
        appendVaultStep(stepsList, [{ tag: 'strong', text: 'Redeploy' }, ' your project, then click ', { tag: 'strong', text: 'Check Again' }, ' below.']);
      }
      if (cfDetails) cfDetails.classList.add('hidden');
      if (cliDetails) cliDetails.classList.remove('hidden');
      if (quickDeployWrap) quickDeployWrap.classList.add('hidden');
      if (cliCmdDisplay) cliCmdDisplay.textContent = 'vercel env add SECRET_VAULT_KEY';
      if (routingJump) routingJump.classList.add('hidden');
    } else if (rt === 'deno') {
      if (dashLink) {
        dashLink.href = 'https://dash.deno.com';
        dashLink.textContent = 'Open Deno Deploy Dashboard ↗';
        dashLink.classList.remove('hidden');
      }
      if (copyNameBtn) copyNameBtn.classList.remove('hidden');
      if (stepsList) {
        appendVaultStep(stepsList, ['Open ', { tag: 'strong', text: 'Project → Settings → Environment Variables' }, '.']);
        appendVaultStep(stepsList, ['Add ', { tag: 'code', text: 'SECRET_VAULT_KEY' }, ' with the generated key below as the value.']);
        appendVaultStep(stepsList, [{ tag: 'strong', text: 'Redeploy' }, ', then click ', { tag: 'strong', text: 'Check Again' }, ' below.']);
      }
      if (cfDetails) cfDetails.classList.add('hidden');
      if (cliDetails) cliDetails.classList.add('hidden');
      if (routingJump) routingJump.classList.add('hidden');
    } else {
      if (dashLink) dashLink.classList.add('hidden');
      if (copyNameBtn) copyNameBtn.classList.add('hidden');
      if (stepsList) {
        appendVaultStep(stepsList, ['Copy the line below into your ', { tag: 'code', text: '.env' }, ' file or ', { tag: 'code', text: 'docker-compose.yml' }, ' environment section.']);
        appendVaultStep(stepsList, ['Restart the Node.js server or container so the new secret loads.']);
        appendVaultStep(stepsList, ['Click ', { tag: 'strong', text: 'Check Again' }, ' below to unlock email sign-in.']);
      }
      if (cfDetails) cfDetails.classList.add('hidden');
      if (cliDetails) cliDetails.classList.add('hidden');
      if (routingJump) routingJump.classList.add('hidden');
    }

    renderGeneratedVaultKey(rt);
  };

  const pollForVaultReady = (fromConflict = false) => {
    stopVaultPolling();
    const run = vaultPollRun;
    let attempts = 0;
    const step = async () => {
      attempts++;
      try {
        const res = await apiCall('/sources');
        if (res.ok && res.data && res.data.vaultReady) {
          stopVaultPolling();
          await loadEmailSources();
          if (typeof loadUpdateStatus === 'function') await loadUpdateStatus(false);
          renderSourceNotice('SECRET_VAULT_KEY is active! You can now sign in to your email.', true);
          return;
        }
      } catch {}
      if (run !== vaultPollRun) return;
      if (attempts >= 8) {
        stopVaultPolling();
        const timeoutMsg = fromConflict
          ? 'SECRET_VAULT_KEY already exists on that Worker, but is not active here yet. Verify the Worker name, wait a few seconds, and click Check Again.'
          : 'SECRET_VAULT_KEY was uploaded to Cloudflare. Wait a few seconds for propagation and click Check Again.';
        renderVaultNotice(timeoutMsg, !fromConflict);
        return;
      }
      vaultPollTimer = setTimeout(step, 1250);
    };
    vaultPollTimer = setTimeout(step, 1250);
  };

  const uploadCloudflareVaultSecret = async (payload) => {
    const res = await apiCall('/sources/vault/cloudflare-secret', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      if (res.status === 409 && res.data?.code === 'vault_already_configured') {
        renderVaultNotice(res.data.error || 'SECRET_VAULT_KEY is already configured. Waiting for propagation...', true);
        pollForVaultReady(true);
        return;
      }
      renderVaultNotice('Could not upload SECRET_VAULT_KEY: ' + (res.data?.error || res.status), false);
      return;
    }
    renderVaultNotice('SECRET_VAULT_KEY uploaded to Cloudflare Worker "' + (res.data.workerName || '') + '". Waiting for activation...', true);
    pollForVaultReady(false);
  };

  const bindVaultSetupControls = () => {
    const autoBtn = el('sourceVaultAutoBtn');
    if (autoBtn) {
      autoBtn.onclick = () => withButtonLoading(autoBtn, 'Setting up...', async () => {
        if (!generatedVaultKey) generatedVaultKey = tryGenerateVaultKey();
        await uploadCloudflareVaultSecret(generatedVaultKey ? { secretValue: generatedVaultKey } : {});
      });
    }
    const cfUploadBtn = el('sourceVaultCfUploadBtn');
    if (cfUploadBtn) {
      cfUploadBtn.onclick = () => withButtonLoading(cfUploadBtn, 'Uploading...', async () => {
        const accountInput = el('sourceVaultCfAccountId');
        const workerInput = el('sourceVaultCfWorkerName');
        const tokenInput = el('sourceVaultCfApiToken');
        const cloudflareAccountId = accountInput ? accountInput.value.trim() : '';
        const cloudflareWorkerName = workerInput ? workerInput.value.trim() : '';
        const cloudflareApiToken = tokenInput ? tokenInput.value.trim() : '';
        if (tokenInput) tokenInput.value = '';
        if (!cloudflareApiToken || !cloudflareAccountId || !cloudflareWorkerName) {
          renderVaultNotice('Enter Account ID, Worker Name, and a Cloudflare API Token (Workers Scripts: Edit).', false);
          return;
        }
        if (!generatedVaultKey) generatedVaultKey = tryGenerateVaultKey();
        const payload = {
          credentials: { cloudflareApiToken, cloudflareAccountId, cloudflareWorkerName }
        };
        if (generatedVaultKey) payload.secretValue = generatedVaultKey;
        await uploadCloudflareVaultSecret(payload);
      });
    }
    const copyNameBtn = el('sourceVaultCopyNameBtn');
    if (copyNameBtn) copyNameBtn.onclick = () => copyWithFeedback(copyNameBtn, 'SECRET_VAULT_KEY');
    const copyKeyBtn = el('sourceVaultCopyKeyBtn');
    if (copyKeyBtn) {
      copyKeyBtn.onclick = () => copyWithFeedback(copyKeyBtn, generatedVaultKey);
    }
    const regenBtn = el('sourceVaultRegenKeyBtn');
    if (regenBtn) {
      regenBtn.onclick = () => {
        const nextKey = tryGenerateVaultKey();
        if (!nextKey) {
          renderVaultNotice('Secure random generator is unavailable in this browser. Use Auto-Generate or openssl rand -hex 32.', false);
          return;
        }
        generatedVaultKey = nextKey;
        renderGeneratedVaultKey(vaultSetupState.runtime);
        renderVaultNotice('Generated a new 256-bit key.', true);
      };
    }
    const checkBtn = el('sourceVaultCheckBtn');
    if (checkBtn) {
      checkBtn.onclick = () => withButtonLoading(checkBtn, 'Checking...', async () => {
        await loadEmailSources();
        if (typeof loadUpdateStatus === 'function' && sourceCapabilities.vaultReady) await loadUpdateStatus(false);
        if (sourceCapabilities.vaultReady) {
          renderSourceNotice('SECRET_VAULT_KEY detected! Email sign-in is ready.', true);
        } else {
          renderVaultNotice('SECRET_VAULT_KEY is not active yet. Save & deploy it in your host dashboard, wait a few seconds, and try again.', false);
        }
      });
    }
    const copyQuickBtn = el('sourceCopyQuickDeployCmd');
    if (copyQuickBtn) {
      copyQuickBtn.onclick = () => copyWithFeedback(copyQuickBtn, 'npx --yes github:Pushin-Mail/core');
    }
    const copyCmdBtn = el('sourceCopyVaultCmd');
    if (copyCmdBtn) {
      copyCmdBtn.onclick = () => copyWithFeedback(copyCmdBtn, el('sourceVaultCliCmd')?.textContent || 'npx wrangler secret put SECRET_VAULT_KEY');
    }
    const jumpWebhook = el('sourceVaultJumpWebhookBtn');
    if (jumpWebhook) {
      jumpWebhook.onclick = () => { document.querySelector('[data-guide-tab="webhook"]')?.click(); };
    }
    const jumpRouting = el('sourceVaultJumpRoutingBtn');
    if (jumpRouting) {
      jumpRouting.onclick = () => { document.querySelector('[data-guide-tab="routing"]')?.click(); };
    }
  };
`;
