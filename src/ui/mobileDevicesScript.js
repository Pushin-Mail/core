import { PAIRING_TTL_MS } from "../core/mobile-devices.js";

export const settingsMobileDevicesScript = `
  const PAIRING_TTL_MS = ${PAIRING_TTL_MS};
  const PAIRING_TICK_MS = 1000;
  const PAIRING_POLL_TICKS = 3;
  const LATE_CLAIM_WINDOW_MS = 90000;
  const QR_QUIET_ZONE = 4;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const PHONE_CHANNELS = [['unifiedpush', 'Add with UnifiedPush'], ['mobile-e2ee', 'Add with built-in connection']];
  const CONNECTION_LABELS = { unifiedpush: 'a UnifiedPush app', 'mobile-e2ee': 'its built-in connection' };

  let canManagePhones = false;
  let phoneListFailed = false;
  let activePairing = null;
  let pairingRun = 0;
  let phoneListRequests = 0;
  let phoneListApplied = 0;
  const removedPhoneIds = new Set();

  const setPhoneStatus = (message, kind = 'info') => {
    const box = el('phoneStatus');
    box.innerHTML = '';
    if (!message) return;
    const item = document.createElement('div');
    item.className = 'test-result ' + kind;
    item.textContent = message;
    box.appendChild(item);
  };

  const requestPhones = async (path, options) => {
    try {
      const res = await apiCall(path, options);
      return { ok: res.ok, status: res.status, data: Object(res.data) };
    } catch {
      return { ok: false, status: 0, data: {} };
    }
  };

  const phoneChannelCards = (deviceId) => Array.from(el('targetsContainer').querySelectorAll('.notification-target')).filter((card) => (
    PHONE_CHANNELS.some(([type]) => type === card.querySelector('.targetType')?.value)
    && card.querySelector('[data-field-key="deviceId"]')?.value === deviceId
  ));

  const updatePhoneChannelHints = () => {
    Array.from(el('phoneList').children).forEach((row) => {
      const hint = row.querySelector('.phone-channel-hint');
      const cards = phoneChannelCards(row.dataset.phoneId);
      if (hint) hint.classList.toggle('hidden', cards.length > 0);
      const note = row.querySelector('.phone-switched-note');
      if (note) note.classList.toggle('hidden', !cards.some((card) => card.querySelector('.targetType').value !== row.dataset.connectionType));
    });
  };

  const appendPhoneButton = (parent, label, className, key, onclick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
    btn.dataset.phoneAction = key;
    btn.onclick = () => onclick(btn);
    parent.appendChild(btn);
    return btn;
  };

  const addPhoneChannel = async (shown, chosenType) => {
    await refreshPhones();
    const device = mobileDevices.find((entry) => entry.deviceId === shown.deviceId);
    if (!device) {
      setPhoneStatus(phoneLabel(shown) + ' is no longer paired.', 'fail');
      return;
    }
    if (phoneChannelCards(device.deviceId).length > 0) return;
    const card = addQuickTarget(device.connectionType || chosenType, { deviceId: device.deviceId, name: phoneLabel(device) });
    showCardResult(card, 'Not saved yet. Click Save All Settings, then Test to check that the phone gets alerts.', true);
  };

  const describePhone = (device) => {
    if (device.status !== 'claimed') return 'The code works once and expires at ' + new Date(device.expiresAt).toLocaleTimeString() + '.';
    return 'Paired ' + new Date(device.claimedAt).toLocaleString() + (device.pushHost ? '. Push server: ' + device.pushHost + '.' : '.')
      + (device.connectionType ? ' Connects through ' + CONNECTION_LABELS[device.connectionType] + '.' : '');
  };

  const createPhoneRow = (device) => {
    const claimed = device.status === 'claimed';
    const row = document.createElement('li');
    row.className = 'phone-row';
    row.dataset.phoneId = device.deviceId;
    const header = document.createElement('div');
    header.className = 'phone-row-header';
    const title = document.createElement('strong');
    title.textContent = phoneLabel(device);
    header.appendChild(title);
    const badge = document.createElement('span');
    badge.className = 'badge ' + (claimed ? 'ok' : 'warn');
    badge.textContent = claimed ? 'Paired' : 'Waiting for the phone';
    header.appendChild(badge);
    if (canManagePhones) {
      const removeBtn = appendPhoneButton(header, claimed ? 'Remove' : 'Cancel', 'danger small', device.deviceId + ':remove', (btn) => removePhone(device, btn));
      removeBtn.setAttribute('aria-label', (claimed ? 'Remove ' : 'Cancel pairing ') + phoneLabel(device));
    }
    row.appendChild(header);
    const detail = document.createElement('div');
    detail.className = 'hint';
    detail.textContent = describePhone(device);
    row.appendChild(detail);
    if (claimed) {
      const hint = document.createElement('div');
      hint.className = 'phone-channel-hint test-result warn';
      const text = document.createElement('div');
      text.textContent = 'This phone gets no alerts yet. Add it as a notification channel.'
        + (device.connectionType ? '' : ' Choose UnifiedPush if the phone uses a UnifiedPush app, or the built-in connection if it does not.');
      hint.appendChild(text);
      const bar = document.createElement('div');
      bar.className = 'btn-bar';
      const choices = device.connectionType ? [[device.connectionType, 'Add as notification channel']] : PHONE_CHANNELS;
      choices.forEach(([type, label]) => appendPhoneButton(bar, label, 'small', device.deviceId + ':' + type, (btn) => (
        withButtonLoading(btn, 'Adding...', () => addPhoneChannel(device, type))
      )));
      hint.appendChild(bar);
      row.appendChild(hint);
    }
    if (claimed && device.connectionType) {
      row.dataset.connectionType = device.connectionType;
      const note = document.createElement('div');
      note.className = 'phone-switched-note hint hidden';
      note.textContent = 'This channel was added for a different connection. Alerts follow the connection the phone uses now, so you do not need to change it.';
      row.appendChild(note);
    }
    return row;
  };

  const renderPhones = () => {
    const list = el('phoneList');
    const secure = window.location.protocol === 'https:';
    const focusedAction = list.contains(document.activeElement) ? document.activeElement.dataset.phoneAction : '';
    list.innerHTML = '';
    mobileDevices.forEach((device) => list.appendChild(createPhoneRow(device)));
    const focusTarget = focusedAction && Array.from(list.querySelectorAll('button')).find((btn) => btn.dataset.phoneAction === focusedAction);
    if (focusTarget) focusTarget.focus();
    el('phoneListEmpty').textContent = phoneListFailed ? 'Could not load your paired phones. Reload the page to try again.' : 'No paired phones yet.';
    el('phoneListEmpty').classList.toggle('hidden', mobileDevices.length > 0);
    el('phoneMemberNote').classList.toggle('hidden', canManagePhones || phoneListFailed);
    el('phoneHttpsNote').classList.toggle('hidden', !canManagePhones || secure);
    el('pairPhoneBtn').classList.toggle('hidden', !canManagePhones || !secure || Boolean(activePairing?.visible));
    updatePhoneChannelHints();
  };

  const setPhones = (devices) => {
    mobileDevices = devices.filter((device) => !removedPhoneIds.has(device.deviceId));
    el('targetsContainer').querySelectorAll('select[data-field-key="deviceId"]').forEach((select) => fillDeviceSelect(select, select.value));
    renderPhones();
  };

  const applyPhoneList = (res) => {
    if (!res.ok || !Array.isArray(res.data?.devices)) return false;
    const before = JSON.stringify([mobileDevices, canManagePhones, phoneListFailed]);
    const next = res.data.devices.filter((device) => !removedPhoneIds.has(device.deviceId));
    canManagePhones = res.data.canManage === true;
    phoneListFailed = false;
    if (JSON.stringify([next, canManagePhones, phoneListFailed]) !== before) setPhones(next);
    return true;
  };

  const refreshPhones = async () => {
    phoneListRequests += 1;
    const requestNumber = phoneListRequests;
    const res = await requestPhones('/mobile/devices');
    if (requestNumber < phoneListApplied) return !phoneListFailed;
    const applied = applyPhoneList(res);
    if (applied) phoneListApplied = requestNumber;
    return applied;
  };

  const loadPhones = (res) => {
    endPairing();
    phoneListRequests += 1;
    phoneListApplied = phoneListRequests;
    setPhoneStatus('');
    el('phoneVaultNotice').classList.add('hidden');
    mobileDevices = [];
    canManagePhones = false;
    phoneListFailed = !applyPhoneList(res);
    renderPhones();
  };

  const explainPhoneError = async (res, action) => {
    if (res.status === 0) return 'Could not reach the server. Check your connection and try again.';
    if (res.status === 401) return 'Your sign-in has expired. Reload the page and sign in again.';
    if (res.status === 403) {
      if (!await refreshPhones()) return 'The server refused this request. Reload the page and sign in again.';
      return canManagePhones
        ? 'The server refused this request. If it runs on Node.js or Docker behind an HTTPS proxy, set PUBLIC_URL to ' + window.location.origin + ' on the server and restart it.'
        : 'Only an organization admin can pair or remove phones.';
    }
    if (res.data.code === 'store_required') return 'This server has no storage set up, so it cannot remember phones.';
    return 'Could not ' + action + '. Try again.';
  };

  const drawQr = (text) => {
    const { size, modules } = encodeQr(text);
    const full = size + QR_QUIET_ZONE * 2;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + full + ' ' + full);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code for pairing a phone. Scan it with the Pushin Mail app.');
    const background = document.createElementNS(SVG_NS, 'rect');
    background.setAttribute('width', String(full));
    background.setAttribute('height', String(full));
    background.setAttribute('fill', '#ffffff');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('fill', '#000000');
    path.setAttribute('d', modules.flatMap((row, y) => row.flatMap((dark, x) => (
      dark ? ['M' + (x + QR_QUIET_ZONE) + ' ' + (y + QR_QUIET_ZONE) + 'h1v1h-1z'] : []
    ))).join(''));
    svg.appendChild(background);
    svg.appendChild(path);
    el('pairingQr').innerHTML = '';
    el('pairingQr').appendChild(svg);
  };

  const hidePairingCode = () => {
    const panel = el('pairingPanel');
    const hadFocus = panel.contains(document.activeElement);
    el('pairingQr').innerHTML = '';
    el('pairingCountdown').textContent = '';
    panel.classList.add('hidden');
    if (activePairing) activePairing.visible = false;
    el('pairPhoneBtn').classList.toggle('hidden', !canManagePhones || window.location.protocol !== 'https:');
    if (hadFocus) el('phonesHeading').focus();
  };

  const endPairing = () => {
    pairingRun += 1;
    hidePairingCode();
    if (activePairing) clearInterval(activePairing.timer);
    activePairing = null;
  };

  const checkForClaim = async (pairing) => {
    if (pairing.checking) return;
    pairing.checking = true;
    await refreshPhones();
    pairing.checking = false;
    if (activePairing !== pairing) return;
    const phone = mobileDevices.find((device) => device.deviceId === pairing.deviceId && device.status === 'claimed');
    if (!phone) return;
    endPairing();
    setPhoneStatus(phoneLabel(phone) + ' is paired. One step left: add it as a notification channel below, or it gets no alerts.', 'pass');
  };

  const tickPairing = () => {
    const pairing = activePairing;
    if (!pairing) return;
    const secondsLeft = Math.ceil((pairing.expiresAt - Date.now()) / 1000);
    if (secondsLeft <= 0 && pairing.visible) {
      hidePairingCode();
      setPhoneStatus('The code expired. Click Pair a Phone to show a new one. If you just scanned it, wait a minute for the phone to appear here.', 'warn');
    }
    if (pairing.visible) {
      el('pairingCountdown').textContent = 'Expires in ' + Math.floor(secondsLeft / 60) + ':' + String(secondsLeft % 60).padStart(2, '0');
    }
    if (Date.now() >= pairing.expiresAt + LATE_CLAIM_WINDOW_MS) {
      endPairing();
      return;
    }
    pairing.ticks += 1;
    if (pairing.ticks % PAIRING_POLL_TICKS === 0) checkForClaim(pairing);
  };

  const isPairingPayload = (data) => data.type === 'pairing' && [data.serverUrl, data.deviceId, data.apiToken, data.e2eeKey].every((value) => typeof value === 'string' && value);

  const startPairing = () => withButtonLoading(el('pairPhoneBtn'), 'Preparing...', async () => {
    endPairing();
    setPhoneStatus('');
    el('phoneVaultNotice').classList.add('hidden');
    const run = pairingRun;
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    const res = await requestPhones('/mobile/pair', { method: 'POST', body: JSON.stringify({ serverUrl: window.location.origin }) });
    if (run !== pairingRun) return;
    if (res.data.code === 'vault_required') {
      el('phoneVaultNotice').classList.remove('hidden');
      el('phoneVaultBtn').focus();
      return;
    }
    if (!res.ok || !isPairingPayload(res.data) || Date.now() >= expiresAt) {
      setPhoneStatus(await explainPhoneError(res, 'create a pairing code'), 'fail');
      refreshPhones();
      return;
    }
    drawQr(JSON.stringify(res.data));
    activePairing = { deviceId: res.data.deviceId, expiresAt, visible: true, checking: false, ticks: 0, timer: setInterval(tickPairing, PAIRING_TICK_MS) };
    el('pairingPanel').classList.remove('hidden');
    el('pairPhoneBtn').classList.add('hidden');
    tickPairing();
    el('hidePairingBtn').focus();
    refreshPhones();
  });

  const removePhone = async (device, btn) => {
    const name = phoneLabel(device);
    const claimed = device.status === 'claimed';
    const question = claimed
      ? 'Remove ' + name + '? It stops getting alerts and loses access to this server. To use it again, you need to pair it again.'
      : 'Cancel this pairing? Its code stops working.';
    if (!window.confirm(question)) return;
    await withButtonLoading(btn, claimed ? 'Removing...' : 'Cancelling...', async () => {
      const res = await requestPhones('/mobile/devices/' + encodeURIComponent(device.deviceId), { method: 'DELETE' });
      const cutOff = res.status >= 500 && await refreshPhones() && !mobileDevices.some((entry) => entry.deviceId === device.deviceId);
      if (!res.ok && res.status !== 404 && !cutOff) {
        setPhoneStatus(await explainPhoneError(res, claimed ? 'remove ' + name : 'cancel the pairing'), 'fail');
        return;
      }
      removedPhoneIds.add(device.deviceId);
      if (activePairing?.deviceId === device.deviceId) endPairing();
      setPhones(mobileDevices);
      const channelNote = phoneChannelCards(device.deviceId).length > 0 ? ' Its notification channel is still listed under Notification Targets. Remove it there and save.' : '';
      setPhoneStatus(claimed
        ? name + ' was removed. The app on the phone is not told. On Cloudflare, it can take about a minute for alerts and access to stop everywhere.' + channelNote
        : 'Pairing cancelled.', 'pass');
      el('phonesHeading').focus();
    });
  };

  const openVaultSetup = async () => {
    setPhoneStatus('');
    const res = await requestPhones('/sources');
    if (!res.ok) {
      setPhoneStatus(await explainPhoneError(res, 'check the encryption key'), 'fail');
      return;
    }
    await loadEmailSources().catch(() => {});
    if (res.data.vaultReady) {
      el('phoneVaultNotice').classList.add('hidden');
      setPhoneStatus('The encryption key is set. Click Pair a Phone.', 'pass');
      el('pairPhoneBtn').focus();
      return;
    }
    const banner = el('sourceVaultBanner');
    if (banner.classList.contains('hidden')) {
      setPhoneStatus('Could not load the setup steps. Reload the page and try again.', 'fail');
      return;
    }
    document.querySelector('[data-guide-tab="signin"]')?.click();
    banner.scrollIntoView({ behavior: 'smooth', block: 'start' });
    banner.focus({ preventScroll: true });
  };

  const bindMobileDeviceControls = () => {
    el('pairPhoneBtn').onclick = startPairing;
    el('hidePairingBtn').onclick = () => {
      hidePairingCode();
      setPhoneStatus('The code is hidden but still works until it expires. To stop it now, click Cancel next to the waiting phone.');
    };
    el('phoneVaultBtn').onclick = () => withButtonLoading(el('phoneVaultBtn'), 'Checking...', openVaultSetup);
    window.addEventListener('pagehide', endPairing);
    document.addEventListener('visibilitychange', tickPairing);
  };
`;
