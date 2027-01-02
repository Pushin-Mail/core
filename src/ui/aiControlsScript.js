export const settingsAiControlsScript = `
  const getAiModelList = () => el('aiModels').value.split(',').map((m) => m.trim()).filter(Boolean);

  const setAiModelList = (models) => {
    const unique = Array.from(new Set((models || []).map((m) => String(m || '').trim()).filter(Boolean)));
    el('aiModels').value = unique.join(',');
    aiModelsDirty = true;
    renderOrderedModels();
    updateModelsHint();
    updateRetiredNote();
    markDirty();
  };

  const renderOrderedModels = () => {
    const container = el('aiModelList');
    if (!container) return;
    const models = getAiModelList();
    container.innerHTML = '';
    if (models.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'hint';
      empty.textContent = 'Using recommended models (add one below to customize order).';
      container.appendChild(empty);
      return;
    }
    models.forEach((model, index) => {
      const row = document.createElement('div');
      row.className = 'model-item';
      const rank = document.createElement('span');
      rank.className = 'badge';
      rank.textContent = String(index + 1);
      const name = document.createElement('span');
      name.className = 'model-item-name';
      name.textContent = model;
      const actions = document.createElement('span');
      actions.className = 'model-item-actions';
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'secondary small';
      upBtn.textContent = '↑';
      upBtn.title = 'Move up';
      upBtn.disabled = index === 0;
      upBtn.onclick = () => {
        const next = getAiModelList();
        const prev = next[index - 1];
        next[index - 1] = next[index];
        next[index] = prev;
        setAiModelList(next);
      };
      const downBtn = document.createElement('button');
      downBtn.type = 'button';
      downBtn.className = 'secondary small';
      downBtn.textContent = '↓';
      downBtn.title = 'Move down';
      downBtn.disabled = index === models.length - 1;
      downBtn.onclick = () => {
        const next = getAiModelList();
        const after = next[index + 1];
        next[index + 1] = next[index];
        next[index] = after;
        setAiModelList(next);
      };
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'danger small';
      rmBtn.textContent = '×';
      rmBtn.title = 'Remove model';
      rmBtn.onclick = () => {
        setAiModelList(getAiModelList().filter((_m, i) => i !== index));
      };
      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
      actions.appendChild(rmBtn);
      row.appendChild(rank);
      row.appendChild(name);
      row.appendChild(actions);
      container.appendChild(row);
    });
  };

  const renderModelDatalist = (models) => {
    const list = el('aiModelSuggestions');
    if (!list) return;
    list.innerHTML = '';
    (models || []).forEach((item) => {
      const opt = document.createElement('option');
      opt.value = item.id || item;
      if (item.label && item.label !== item.id) opt.label = item.label;
      list.appendChild(opt);
    });
  };

  const buildUnsavedAiPayload = () => {
    const selectedModels = getAiModelList();
    return {
      aiProvider: el('aiProvider').value,
      aiBaseUrl: el('aiBaseUrl').value.trim(),
      aiApiKey: el('aiApiKey').value.trim(),
      aiApiKeyProvider: aiKeyOwner,
      aiModels: selectedModels.join(','),
      aiGatewayId: el('aiGatewayId').value.trim(),
      aiTemperature: Number(el('aiTemperature').value)
    };
  };

  const showAiControlError = (containerId, label, data, fallbackMsg) => {
    const container = el(containerId);
    if (!container) return;
    if (data?.aiError && typeof renderAiErrorBox === 'function') {
      renderAiErrorBox(container, data.aiError, fallbackMsg || data.error || 'Request failed.', {
        label,
        replace: true,
        onFix: (fieldId) => {
          const target = fieldId ? el(fieldId) : null;
          if (el('aiConfigSection')) el('aiConfigSection').open = true;
          target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          target?.focus?.();
        }
      });
      return;
    }
    container.innerHTML = '';
    showResult(containerId, label + ': ' + (fallbackMsg || data?.error || 'Request failed.'), false);
  };

  const bindAiControls = () => {
    const addBtn = el('addAiModelBtn');
    const picker = el('aiModelPickerInput');
    const addFromPicker = () => {
      if (!picker) return;
      const value = picker.value.trim();
      if (!value) return;
      setAiModelList([...getAiModelList(), value]);
      picker.value = '';
    };
    if (addBtn) addBtn.onclick = addFromPicker;
    if (picker) {
      picker.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          addFromPicker();
        }
      });
    }

    const loadBtn = el('loadAiModelsBtn');
    if (loadBtn) {
      loadBtn.onclick = () => withButtonLoading(loadBtn, 'Loading...', async () => {
        const resBox = el('aiModelListResult');
        const startedVersion = aiResultsVersion;
        const res = await apiCall('/test/ai/models', { method: 'POST', body: JSON.stringify(buildUnsavedAiPayload()) });
        if (startedVersion !== aiResultsVersion) return;
        if (!res.ok || !res.data?.ok) {
          showAiControlError('aiModelListResult', 'Model list', res.data, res.data?.error || String(res.status));
          return;
        }
        const items = Array.isArray(res.data.models) ? res.data.models : [];
        renderModelDatalist(items.length > 0 ? items : (res.data.fallbackModels || []).map((id) => ({ id, label: id })));
        if (!resBox) return;
        resBox.innerHTML = '';
        if (res.data.supported === false) {
          showResult('aiModelListResult', res.data.message || 'No live model list available. Enter a model name manually.', true);
        } else if (items.length === 0) {
          showResult('aiModelListResult', 'No models were returned by the provider. Enter a model name manually.', true);
        } else {
          showResult('aiModelListResult', 'Loaded ' + items.length + ' model(s). Search and click Add model.', true);
          if (el('aiProvider').value === 'ollama') {
            const installed = new Set(items.map((m) => String(m.id || '').toLowerCase()));
            const chosen = getAiModelList();
            const missing = chosen.filter((m) => {
              const lower = m.toLowerCase();
              return !installed.has(lower) && !installed.has(lower + ':latest');
            });
            missing.forEach((modelName) => {
              if (!/^[A-Za-z0-9._:/-]+$/.test(modelName) || typeof renderAiErrorBox !== 'function') return;
              renderAiErrorBox(resBox, {
                summary: 'Model "' + modelName + '" is not installed on your Ollama server.',
                command: 'ollama pull ' + modelName,
                hint: 'Run this command where Ollama is running, then reload models.'
              }, '', {});
            });
          }
        }
      });
    }

    const testBtn = el('testAiConnectionBtn');
    if (testBtn) {
      testBtn.onclick = () => withButtonLoading(testBtn, 'Testing...', async () => {
        const resBox = el('aiConnectionResult');
        const startedVersion = aiResultsVersion;
        const res = await apiCall('/test/ai/connection', { method: 'POST', body: JSON.stringify(buildUnsavedAiPayload()) });
        if (startedVersion !== aiResultsVersion) return;
        if (!res.ok || !res.data?.ok) {
          showAiControlError('aiConnectionResult', 'Connection test', res.data, res.data?.error || String(res.status));
          return;
        }
        if (!resBox) return;
        resBox.innerHTML = '';
        const ms = res.data.durationMs ?? 0;
        const jsonStatus = res.data.validTriageJson ? 'valid triage JSON returned' : 'invalid triage JSON';
        showResult('aiConnectionResult', 'Connected to ' + (res.data.model || res.data.provider) + ' in ' + ms + 'ms (' + jsonStatus + '). Nothing was saved.', true);
      });
    }
  };
`;
