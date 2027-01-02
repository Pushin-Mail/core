export const settingsProfileScript = `
  const defaultProfileCategories = [
    { id: 'critical_security', label: 'Critical Security & Outages', priority: 3, notify: 'always', enabled: true, quietHoursOverride: true, promptGuidance: 'Security alerts, account lockouts, production outages, or severe failures needing immediate action.', targetFilter: null },
    { id: 'work_blocker', label: 'Work Blockers & Decisions', priority: 2, notify: 'if_urgent', enabled: true, quietHoursOverride: false, promptGuidance: 'Someone explicitly blocked on your approval, review, contract, offer, or timely response.', targetFilter: null },
    { id: 'personal_reply', label: 'Direct Personal Replies', priority: 2, notify: 'if_urgent', enabled: true, quietHoursOverride: false, promptGuidance: 'Direct human messages, replies to threads you started, or time-sensitive personal requests.', targetFilter: null },
    { id: 'newsletter_noise', label: 'Newsletters, Promos & Routine Noise', priority: 0, notify: 'never', enabled: true, quietHoursOverride: false, promptGuidance: 'Promotions, newsletters, receipts, shipping alerts, social media pings, and routine automated digests.', targetFilter: null }
  ];

  let plainBoxModeActive = true;
  let profileWasBoxMode = false;
  let plainBoxesDirty = false;
  let advancedCategoriesEdited = false;

  const isCustomRawPromptActive = () => {
    const promptEl = el('urgencyPrompt');
    if (!promptEl) return false;
    const current = String(promptEl.value || '');
    const def = typeof metaState?.defaultUrgencyPrompt === 'string' ? metaState.defaultUrgencyPrompt : '';
    if (!current.trim()) return false;
    return def ? current !== def : true;
  };

  const updateBoxNotices = () => {
    const overrideWarn = el('customPromptOverrideWarning');
    const advNotice = el('advancedCategoriesNotice');
    const preferEl = el('preferPromptProfile');
    const customOverride = plainBoxModeActive && isCustomRawPromptActive() && !preferEl?.checked;
    if (overrideWarn) overrideWarn.classList.toggle('hidden', !customOverride);
    if (advNotice) advNotice.classList.toggle('hidden', plainBoxModeActive);
  };

  const setPriorityBoxVisible = (key, visible) => {
    const wrap = el('box' + key + 'Wrap');
    const btn = el('add' + key + 'BoxBtn');
    if (wrap) wrap.classList.toggle('hidden', !visible);
    if (btn) btn.classList.toggle('hidden', visible);
  };

  const syncPriorityModeVisibility = (priorityOn) => {
    el('plainTwoBoxWrap')?.classList.toggle('hidden', priorityOn);
    el('priorityBoxesWrap')?.classList.toggle('hidden', !priorityOn);
    if (priorityOn) {
      setPriorityBoxVisible('Critical', Boolean(el('boxCritical')?.value.trim()));
      setPriorityBoxVisible('Important', Boolean(el('boxImportant')?.value.trim()));
      setPriorityBoxVisible('Normal', Boolean(el('boxNormal')?.value.trim()));
    }
  };

  const combinePriorityTexts = () => (
    [el('boxCritical')?.value || '', el('boxImportant')?.value || '', el('boxNormal')?.value || '']
      .filter((text) => text.trim())
      .join('\\n\\n')
  );

  const createCategoryRow = (cat = {}) => {
    const row = document.createElement('div');
    row.className = 'profile-category';
    row.innerHTML = '<div class="notification-target-header"><strong class="catTitle"></strong><button type="button" class="danger removeCategory">Remove</button></div><div class="row"><div><label>Category ID</label><input type="text" class="catId" placeholder="critical_security"></div><div><label>Label</label><input type="text" class="catLabel" placeholder="Critical Alerts"></div><div><label>Priority (0-3)</label><input type="number" class="catPriority" min="0" max="3"></div><div><label>Notify Policy</label><select class="catNotify"><option value="always">always</option><option value="if_urgent">if_urgent</option><option value="never">never</option></select></div></div><div class="row"><label class="inline-check"><input type="checkbox" class="catEnabled"> Enabled</label><label class="inline-check"><input type="checkbox" class="catQuietOverride"> Override Quiet Hours</label></div><label>Target ID Filter (comma-separated, optional):</label><input type="text" class="catTargetIds" placeholder="target-1, ntfy"><label>Prompt Guidance:</label><textarea class="compact catGuidance" placeholder="Criteria and examples..."></textarea>';
    row.querySelector('.catId').value = cat.id || '';
    row.querySelector('.catLabel').value = cat.label || '';
    row.querySelector('.catTitle').textContent = cat.label || cat.id || 'New Category';
    row.querySelector('.catPriority').value = cat.priority ?? 2;
    row.querySelector('.catNotify').value = cat.notify || 'if_urgent';
    row.querySelector('.catEnabled').checked = cat.enabled !== false;
    row.querySelector('.catQuietOverride').checked = Boolean(cat.quietHoursOverride);
    row.querySelector('.catTargetIds').value = Array.isArray(cat.targetFilter?.targetIds) ? cat.targetFilter.targetIds.join(', ') : '';
    row.querySelector('.catGuidance').value = cat.promptGuidance || '';
    row.querySelector('.catLabel').oninput = () => {
      row.querySelector('.catTitle').textContent = row.querySelector('.catLabel').value.trim() || row.querySelector('.catId').value.trim() || 'New Category';
    };
    row.querySelector('.removeCategory').onclick = () => {
      plainBoxModeActive = false;
      advancedCategoriesEdited = true;
      row.remove();
      updateBoxNotices();
      if (typeof markDirty === 'function') markDirty();
    };
    return row;
  };

  const renderPlainBoxes = (profile) => {
    const notifyEl = el('boxNotifyMe');
    const dontEl = el('boxDontNotify');
    if (!notifyEl || !dontEl) return;
    const isBox = Boolean(profile && profile.mode === 'boxes');
    const priorityOn = Boolean(isBox && profile.priorityMode);
    const cats = isBox && Array.isArray(profile.categories) ? profile.categories : [];
    const byId = new Map(cats.filter((c) => c && typeof c === 'object').map((c) => [c.id, c]));
    const criticalCat = byId.get('critical');
    notifyEl.value = isBox ? String(byId.get('notify_me')?.promptGuidance ?? '') : '';
    dontEl.value = isBox ? String(byId.get('dont_notify')?.promptGuidance ?? '') : '';
    if (el('boxCritical')) el('boxCritical').value = isBox ? String(criticalCat?.promptGuidance ?? '') : '';
    if (el('boxImportant')) el('boxImportant').value = isBox ? String(byId.get('important')?.promptGuidance ?? '') : '';
    if (el('boxNormal')) el('boxNormal').value = isBox ? String(byId.get('normal')?.promptGuidance ?? '') : '';
    if (el('boxCriticalQuietOverride')) el('boxCriticalQuietOverride').checked = criticalCat ? Boolean(criticalCat.quietHoursOverride) : true;
    if (el('usePriorityBoxes')) el('usePriorityBoxes').checked = priorityOn;
    el('priorityCombineConfirm')?.classList.add('hidden');
    syncPriorityModeVisibility(priorityOn);
    plainBoxModeActive = isBox || !profile || !Array.isArray(profile.categories) || profile.categories.length === 0;
    profileWasBoxMode = isBox;
    plainBoxesDirty = false;
    advancedCategoriesEdited = false;
    updateBoxNotices();
  };

  const readPlainBoxesProfile = () => {
    const notifyEl = el('boxNotifyMe');
    const dontEl = el('boxDontNotify');
    if (!notifyEl || !dontEl) return null;
    const priorityOn = Boolean(el('usePriorityBoxes')?.checked);
    const categories = [];
    if (priorityOn) {
      const crit = String(el('boxCritical')?.value ?? '');
      const imp = String(el('boxImportant')?.value ?? '');
      const norm = String(el('boxNormal')?.value ?? '');
      const critQuiet = el('boxCriticalQuietOverride') ? Boolean(el('boxCriticalQuietOverride').checked) : true;
      if (crit.trim()) categories.push({ id: 'critical', label: 'Critical', priority: 3, notify: 'always', enabled: true, quietHoursOverride: critQuiet, promptGuidance: crit, targetFilter: null });
      if (imp.trim()) categories.push({ id: 'important', label: 'Important', priority: 2, notify: 'always', enabled: true, quietHoursOverride: false, promptGuidance: imp, targetFilter: null });
      if (norm.trim()) categories.push({ id: 'normal', label: 'Normal', priority: 1, notify: 'always', enabled: true, quietHoursOverride: false, promptGuidance: norm, targetFilter: null });
    } else {
      const notifyText = String(notifyEl.value ?? '');
      if (notifyText.trim()) {
        categories.push({
          id: 'notify_me',
          label: 'Notify me about',
          priority: 2,
          notify: 'always',
          enabled: true,
          quietHoursOverride: false,
          promptGuidance: notifyText,
          targetFilter: null
        });
      }
    }
    const dontText = String(dontEl.value ?? '');
    if (dontText.trim()) {
      categories.push({
        id: 'dont_notify',
        label: "Don't notify me about",
        priority: 0,
        notify: 'never',
        enabled: true,
        quietHoursOverride: false,
        promptGuidance: dontText,
        targetFilter: null
      });
    }
    return {
      id: priorityOn ? 'priority_boxes' : 'plain_boxes',
      name: priorityOn ? 'Priority Boxes' : 'Plain-Language Boxes',
      mode: 'boxes',
      priorityMode: priorityOn,
      categories
    };
  };

  const renderPromptProfile = (profile, preferProfile) => {
    el('preferPromptProfile').checked = Boolean(preferProfile);
    const container = el('profileCategoriesContainer');
    container.innerHTML = '';
    const cats = Array.isArray(profile?.categories) ? profile.categories : [];
    cats.forEach((cat) => container.appendChild(createCategoryRow(cat)));
    renderPlainBoxes(profile);
  };

  const readPromptProfile = () => {
    const rows = Array.from(el('profileCategoriesContainer').querySelectorAll('.profile-category'));
    if (rows.length === 0) return null;
    const categories = rows.map((row) => {
      const targetIds = row.querySelector('.catTargetIds').value.split(',').map((s) => s.trim()).filter(Boolean);
      return {
        id: row.querySelector('.catId').value.trim(),
        label: row.querySelector('.catLabel').value.trim(),
        priority: Number(row.querySelector('.catPriority').value),
        notify: row.querySelector('.catNotify').value,
        enabled: row.querySelector('.catEnabled').checked,
        quietHoursOverride: row.querySelector('.catQuietOverride').checked,
        promptGuidance: row.querySelector('.catGuidance').value.trim(),
        targetFilter: targetIds.length > 0 ? { targetIds } : null
      };
    }).filter((cat) => cat.id);
    return categories.length > 0 ? { id: 'custom', name: 'Custom Triage Profile', categories } : null;
  };

  const resolveProfileForSave = () => {
    if (!plainBoxModeActive || advancedCategoriesEdited) return readPromptProfile();
    const boxProfile = readPlainBoxesProfile();
    if (!boxProfile) return readPromptProfile();
    if (boxProfile.categories.length > 0 || profileWasBoxMode || plainBoxesDirty) return boxProfile;
    return null;
  };

  const resolvePreferPromptProfileForSave = () => {
    const checked = Boolean(el('preferPromptProfile')?.checked);
    if (checked) return true;
    if (plainBoxModeActive && !isCustomRawPromptActive()) {
      const boxProfile = readPlainBoxesProfile();
      if (boxProfile && boxProfile.categories.length > 0) return true;
    }
    return false;
  };

  const bindPlainBoxControls = () => {
    const onBoxInput = () => {
      if (isPopulating) return;
      if (!plainBoxModeActive) {
        updateBoxNotices();
        return;
      }
      plainBoxesDirty = true;
      if (!isCustomRawPromptActive() && el('preferPromptProfile')) {
        el('preferPromptProfile').checked = true;
      }
      updateBoxNotices();
    };
    ['boxNotifyMe', 'boxDontNotify', 'boxCritical', 'boxImportant', 'boxNormal'].forEach((id) => {
      const node = el(id);
      if (node) node.addEventListener('input', onBoxInput);
    });
    const critQuietEl = el('boxCriticalQuietOverride');
    if (critQuietEl) critQuietEl.addEventListener('change', onBoxInput);

    ['Critical', 'Important', 'Normal'].forEach((key) => {
      const btn = el('add' + key + 'BoxBtn');
      if (btn) {
        btn.onclick = () => {
          setPriorityBoxVisible(key, true);
          el('box' + key)?.focus?.();
        };
      }
    });

    const toggleEl = el('usePriorityBoxes');
    if (toggleEl) {
      toggleEl.addEventListener('change', () => {
        if (isPopulating) return;
        if (!plainBoxModeActive) {
          toggleEl.checked = false;
          updateBoxNotices();
          return;
        }
        if (toggleEl.checked) {
          const notifyEl = el('boxNotifyMe');
          const existing = String(notifyEl?.value ?? '');
          const normalEl = el('boxNormal');
          if (existing.trim() && normalEl) {
            const currentNormal = String(normalEl.value ?? '');
            if (!currentNormal.trim()) normalEl.value = existing;
            else if (currentNormal !== existing) normalEl.value = currentNormal + '\\n\\n' + existing;
          }
          if (notifyEl) notifyEl.value = '';
          if (el('boxCriticalQuietOverride') && !String(el('boxCritical')?.value ?? '').trim()) {
            el('boxCriticalQuietOverride').checked = true;
          }
          el('priorityCombineConfirm')?.classList.add('hidden');
          syncPriorityModeVisibility(true);
          onBoxInput();
          if (typeof markDirty === 'function') markDirty();
          return;
        }
        const combined = combinePriorityTexts();
        if (!combined.trim()) {
          if (el('boxCritical')) el('boxCritical').value = '';
          if (el('boxImportant')) el('boxImportant').value = '';
          if (el('boxNormal')) el('boxNormal').value = '';
          syncPriorityModeVisibility(false);
          onBoxInput();
          if (typeof markDirty === 'function') markDirty();
          return;
        }
        toggleEl.checked = true;
        if (el('priorityCombinePreview')) el('priorityCombinePreview').textContent = combined;
        el('priorityCombineConfirm')?.classList.remove('hidden');
      });
    }

    const confirmBtn = el('priorityCombineConfirmBtn');
    if (confirmBtn) {
      confirmBtn.onclick = () => {
        const combined = combinePriorityTexts();
        if (el('boxNotifyMe')) el('boxNotifyMe').value = combined;
        if (el('boxCritical')) el('boxCritical').value = '';
        if (el('boxImportant')) el('boxImportant').value = '';
        if (el('boxNormal')) el('boxNormal').value = '';
        if (el('usePriorityBoxes')) el('usePriorityBoxes').checked = false;
        el('priorityCombineConfirm')?.classList.add('hidden');
        syncPriorityModeVisibility(false);
        onBoxInput();
        if (typeof markDirty === 'function') markDirty();
      };
    }

    const cancelBtn = el('priorityCombineCancelBtn');
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        el('priorityCombineConfirm')?.classList.add('hidden');
      };
    }

    const useBoxesBtn = el('useBoxesOverCustomPrompt');
    if (useBoxesBtn) {
      useBoxesBtn.onclick = () => {
        if (el('preferPromptProfile')) el('preferPromptProfile').checked = true;
        plainBoxModeActive = true;
        plainBoxesDirty = true;
        updateBoxNotices();
        markDirty();
      };
    }
    const switchBtn = el('switchToPlainBoxes');
    if (switchBtn) {
      switchBtn.onclick = () => {
        plainBoxModeActive = true;
        advancedCategoriesEdited = false;
        plainBoxesDirty = true;
        if (el('preferPromptProfile')) el('preferPromptProfile').checked = true;
        updateBoxNotices();
        markDirty();
      };
    }
    const promptEl = el('urgencyPrompt');
    if (promptEl) promptEl.addEventListener('input', updateBoxNotices);
    const preferEl = el('preferPromptProfile');
    if (preferEl) preferEl.addEventListener('change', updateBoxNotices);
    const advContainer = el('profileCategoriesContainer');
    if (advContainer) {
      const markAdv = () => {
        if (isPopulating) return;
        plainBoxModeActive = false;
        advancedCategoriesEdited = true;
        updateBoxNotices();
      };
      advContainer.addEventListener('input', markAdv);
      advContainer.addEventListener('change', markAdv);
    }

    const previewSelect = el('previewSourceSelect');
    if (previewSelect) previewSelect.addEventListener('change', updatePreviewCallEstimate);
    const previewBtn = el('previewBoxesBtn');
    if (previewBtn) {
      previewBtn.onclick = () => runBoxPreview(previewBtn);
    }
    updatePreviewCallEstimate();
  };

  const updatePreviewSourceOptions = (sources) => {
    const select = el('previewSourceSelect');
    if (!select) return;
    const prev = select.value;
    select.innerHTML = '';
    const list = Array.isArray(sources) ? sources : [];
    list.forEach((src) => {
      const opt = document.createElement('option');
      opt.value = src.id;
      opt.textContent = 'Latest 3 from ' + (src.label || src.email || src.providerId);
      select.appendChild(opt);
    });
    const sampleOpt = document.createElement('option');
    sampleOpt.value = '';
    sampleOpt.textContent = 'Built-in sample emails (3)';
    select.appendChild(sampleOpt);
    if (prev && list.some((s) => s.id === prev)) select.value = prev;
    else select.value = list.length > 0 ? list[0].id : '';
    updatePreviewCallEstimate();
  };

  const estimateConfiguredModelCount = () => {
    const saved = String(metaState?.savedAiModels ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (saved.length > 0) return saved.length;
    const envRaw = String(metaState?.envAiModels || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (envRaw.length > 0) return envRaw.length;
    const providerId = metaState?.savedAiProvider || el('aiProvider')?.value || 'cloudflare';
    const selected = typeof providerCatalog !== 'undefined' && Array.isArray(providerCatalog) ? providerCatalog.find((p) => p.id === providerId) : null;
    const defaults = Array.isArray(selected?.defaultModels) ? selected.defaultModels.filter(Boolean) : [];
    return Math.max(1, defaults.length || 3);
  };

  const updatePreviewCallEstimate = () => {
    const est = el('previewAiCallEstimate');
    if (!est) return;
    const hasSource = Boolean(el('previewSourceSelect')?.value);
    const modelCount = estimateConfiguredModelCount();
    const savedStage1On = Boolean(metaState?.savedCascadeEnabled);
    const unsavedStage1Diff = Boolean(el('cascadeEnabled')) && Boolean(el('cascadeEnabled').checked) !== savedStage1On;
    const maxCalls = 3 * (modelCount + (savedStage1On ? 1 : 0));
    const unsavedNote = unsavedStage1Diff ? ' Save first to preview your unsaved Stage 1 switch change.' : '';
    if (savedStage1On) {
      const scope = hasSource ? '3 latest emails' : '3 built-in sample emails';
      const cursorNote = hasSource ? ', and the mailbox cursor does not move' : '';
      est.textContent = 'Up to ' + maxCalls + ' model attempts across ' + scope + ' (1 saved Stage 1 decision + up to ' + modelCount + ' fallback LLM call' + (modelCount > 1 ? 's' : '') + ' per email) using your unsaved text (nothing is saved, stored, or sent' + cursorNote + '; retries may add extra requests).' + unsavedNote;
      return;
    }
    const modelNote = modelCount > 1 ? ' (' + modelCount + ' fallback models)' : '';
    est.textContent = (hasSource
      ? 'Up to ' + maxCalls + ' model attempts across 3 latest emails' + modelNote + ' using your unsaved text (nothing is saved, stored, or sent, and the mailbox cursor does not move; retries or Stage 1 calls may add extra requests).'
      : 'Up to ' + maxCalls + ' model attempts across 3 built-in sample emails' + modelNote + ' using your unsaved text (nothing is saved, stored, or sent; retries or Stage 1 calls may add extra requests).') + unsavedNote;
  };

  const renderPreviewResults = (data) => {
    const out = el('previewBoxesResults');
    if (!out) return;
    out.innerHTML = '';
    if (data?.overriddenBySourceProfile) {
      const note = document.createElement('div');
      note.className = 'test-result warn';
      note.textContent = 'This mailbox has its own profile override, which replaced your unsaved boxes for this preview.';
      out.appendChild(note);
    }
    const items = Array.isArray(data?.emails) ? data.emails : [];
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'test-result info';
      empty.textContent = 'No recent emails found to preview.';
      out.appendChild(empty);
      return;
    }
    items.forEach((item) => {
      const row = document.createElement('div');
      if (!item.ok) {
        row.className = 'test-result fail';
        row.textContent = (item.subject || '(No Subject)') + ' — Error: ' + (item.error || 'Preview failed');
        out.appendChild(row);
        return;
      }
      row.className = 'test-result ' + (item.wouldAlert ? 'pass' : 'info');
      const alertLabel = item.wouldAlert
        ? 'Would alert'
        : (item.isUrgent && item.suppressedByQuietHours ? 'Suppressed by quiet hours' : 'No alert');
      const deciderLine = item.source === 'decision'
        ? 'Decided by: Decision model' + (item.model ? ' (' + item.model + ')' : '')
        : (item.escalated ? 'Decided by: LLM' + (item.model ? ' (' + item.model + ')' : '') + ' (escalated from decision model)' : '');
      const lines = [
        (item.subject || '(No Subject)') + (item.from ? ' (' + item.from + ')' : ''),
        'Box: ' + (item.box || "Don't notify me about") + ' | ' + alertLabel,
        ...(deciderLine ? [deciderLine] : []),
        'Reason: ' + (item.reason || '')
      ];
      row.textContent = lines.join('\\n');
      out.appendChild(row);
    });
  };

  const runBoxPreview = async (btn) => withButtonLoading(btn, 'Previewing...', async () => {
    const out = el('previewBoxesResults');
    const sourceId = el('previewSourceSelect')?.value || '';
    const profile = resolveProfileForSave();
    const preferPromptProfile = resolvePreferPromptProfileForSave();
    const urgencyPrompt = el('urgencyPrompt') ? String(el('urgencyPrompt').value ?? '') : undefined;
    const body = {
      ...(sourceId ? { sourceId } : {}),
      promptProfile: profile,
      preferPromptProfile,
      ...(urgencyPrompt !== undefined ? { urgencyPrompt } : {}),
      limit: 3
    };
    const res = await apiCall('/test/preview', { method: 'POST', body: JSON.stringify(body) });
    if (!res.ok) {
      if (out) {
        out.innerHTML = '';
        const err = document.createElement('div');
        err.className = 'test-result fail';
        err.textContent = 'Preview failed: ' + (res.data?.error || res.status);
        out.appendChild(err);
      }
      return;
    }
    renderPreviewResults(res.data);
  });
`;
