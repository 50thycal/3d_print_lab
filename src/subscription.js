const $ = id => document.getElementById(id);

async function readGeneration(response, onProgress) {
  if (!response.body || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'The ChatGPT worker did not respond.');
    return data;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let lineEnd;
      while ((lineEnd = pending.indexOf('\n')) >= 0) {
        const event = JSON.parse(pending.slice(0, lineEnd));
        pending = pending.slice(lineEnd + 1);
        if (event.phase) onProgress(event.phase, event.model);
        if (event.result) {
          const { status, payload } = event.result;
          if (status !== 200) throw new Error(payload?.error || 'ChatGPT could not complete the request.');
          return payload;
        }
      }
    }
    throw new Error('The ChatGPT connection ended before a reply arrived. Try again.');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function subscriptionUI({ onChange }) {
  let state = {};
  let revision = 0;
  let busy = false;
  let poll;
  const feedback = $('subscription-status');
  const panel = $('settings');
  const modelSelect = $('subscription-model');
  const modelKey = 'printlab-subscription-model';
  let preferredModel = '';
  try { preferredModel = localStorage.getItem(modelKey) || ''; } catch { /* Storage is optional. */ }

  function status(message, error = false) {
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.classList.toggle('error', error);
  }

  function draw() {
    $('owner-form').hidden = !state.available || state.owner;
    $('subscription-actions').hidden = !state.owner;
    $('subscription-connect').hidden = Boolean(state.connected || state.login);
    $('subscription-disconnect').hidden = !state.connected;
    $('device-login').hidden = !state.login;
    $('device-code').textContent = state.login?.code || '';
    for (const button of document.querySelectorAll('.subscription-settings button')) button.disabled = busy;
    const catalog = state.models ?? [];
    $('subscription-model-settings').hidden = !state.connected;
    modelSelect.replaceChildren(
      new Option('Automatic (Codex default)', ''),
      ...catalog.map(model => new Option(model.label + (model.acceptsPhoto ? '' : ' · Text only'), model.id)),
    );
    modelSelect.value = catalog.some(model => model.id === preferredModel) ? preferredModel : '';
    $('subscription-model-note').textContent = preferredModel && !modelSelect.value
      ? 'Your saved model is unavailable. Using the Codex default.'
      : catalog.length ? 'Applies to your next message.' : 'Model choices are temporarily unavailable. Using the Codex default.';
    modelSelect.disabled = busy;
    clearTimeout(poll);
    if (state.login && panel.open && !busy) poll = setTimeout(() => refresh(true), 4500);
    onChange(state);
  }

  async function api(action, payload, onProgress) {
    const options = action ? {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...payload }),
    } : { credentials: 'same-origin', cache: 'no-store' };
    if (onProgress) options.headers.Accept = 'application/x-ndjson';
    const response = await fetch('/api/subscription', options);
    if (onProgress) return readGeneration(response, onProgress);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'ChatGPT sign-in is temporarily unavailable.');
    return data;
  }

  function report() {
    if (state.connected) return status('ChatGPT connected' + (state.plan ? ' · ' + state.plan : ''));
    if (state.login) return status('Waiting for approval on OpenAI.');
    if (state.loginFailed) return status('Sign-in expired or was declined. Start a new sign-in.', true);
    if (!state.available) return status('ChatGPT subscription sign-in is unavailable on this deployment.');
    return status('');
  }

  async function refresh(background = false) {
    if (busy) return;
    const attempt = ++revision;
    try {
      const next = await api();
      if (attempt !== revision) return;
      state = next;
      report();
    } catch (error) {
      if (attempt === revision && !background) status(error.message, true);
    } finally {
      if (attempt === revision) draw();
    }
  }

  async function perform(action, payload) {
    if (busy) return;
    const attempt = ++revision;
    busy = true;
    draw();
    status({
      unlock: 'Checking owner access…', connect: 'Starting OpenAI sign-in…',
      cancel: 'Canceling sign-in…', disconnect: 'Disconnecting ChatGPT…', lock: 'Locking browser…',
    }[action]);
    try {
      state = await api(action, payload);
      report();
    } catch (error) {
      status(error.message, true);
    } finally {
      busy = false;
      draw();
      if ((action === 'unlock' && state.owner || state.connected && !state.models) && attempt === revision) void refresh();
    }
  }

  modelSelect.addEventListener('change', () => {
    preferredModel = modelSelect.value;
    try { localStorage.setItem(modelKey, preferredModel); } catch { /* Storage is optional. */ }
    draw();
  });
  $('owner-form').addEventListener('submit', event => {
    event.preventDefault();
    const field = $('owner-code');
    const code = field.value.trim();
    field.value = '';
    if (code) void perform('unlock', { code });
  });
  $('subscription-connect').addEventListener('click', () => perform('connect'));
  $('cancel-device-login').addEventListener('click', () => perform('cancel'));
  $('subscription-disconnect').addEventListener('click', () => perform('disconnect'));
  $('subscription-lock').addEventListener('click', () => perform('lock'));
  $('copy-device-code').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.login.code);
      status('Code copied. Open OpenAI sign-in to enter it.');
    } catch {
      status('Select and copy the code shown above.');
    }
  });
  panel.addEventListener('close', () => clearTimeout(poll));
  document.addEventListener('visibilitychange', () => {
    if (panel.open && !document.hidden && state.login) void refresh(true);
  });
  void refresh();

  return {
    open: () => refresh(),
    connected: () => Boolean(state.connected),
    generate: async (input, onProgress) => {
      const model = modelSelect.value || null;
      if (input.image && state.models?.some(entry => entry.id === model && !entry.acceptsPhoto)) {
        throw new Error('Choose Automatic or a photo-capable model in AI settings to send this photo.');
      }
      try {
        return await api('generate', { input: { ...input, model } }, onProgress);
      } catch (error) {
        void refresh(true);
        throw error;
      }
    },
  };
}
