import { accountHeader } from './account.js';

const $ = id => document.getElementById(id);

function generationError(data, fallback) {
  return Object.assign(new Error(data?.error || fallback), { code: data?.code });
}

async function readGeneration(response, onProgress) {
  if (!response.body || !response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw generationError(data, 'The ChatGPT worker did not respond.');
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
          if (status !== 200) throw generationError(payload, 'ChatGPT could not complete the request.');
          return payload;
        }
      }
    }
    throw new Error('The ChatGPT connection ended before a reply arrived. Try again.');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function subscriptionUI({ onChange, onSignOut }) {
  let state = {};
  let revision = 0;
  let busy = false;
  let checking = true;
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  let poll;
  const feedback = $('subscription-status');
  const panel = $('settings');
  const modelFields = {
    discuss: $('chat-model-select'), plan: $('plan-model-select'), build: $('subscription-model'),
  };
  const workflow = $('build-workflow');
  const effortFields = { plan: $('plan-effort'), build: $('build-effort') };
  function preference(field, value) {
    const key = field.id === 'subscription-model' ? 'printlab-subscription-model' : 'printlab-' + field.id;
    try {
      if (value !== undefined) localStorage.setItem(key, value);
      return localStorage.getItem(key) || '';
    } catch { return ''; }
  }

  function status(message, error = false) {
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.classList.toggle('error', error);
  }

  function draw() {
    $('subscription-actions').hidden = !state.signedIn;
    $('subscription-connect').hidden = $('connect-steps').hidden = Boolean(state.connected || state.login || checking || !state.signedIn);
    $('subscription-disconnect').hidden = !state.connected;
    $('device-login').hidden = !state.login;
    $('device-code').textContent = state.login?.code || '';
    for (const button of document.querySelectorAll('.subscription-settings button')) button.disabled = busy;
    const catalog = state.models ?? [];
    $('subscription-model-settings').hidden = !state.connected;
    workflow.value = preference(workflow) === 'single' ? 'single' : 'staged';
    workflow.disabled = busy;
    for (const [stage, field] of Object.entries(modelFields)) {
      const selected = preference(field);
      field.replaceChildren(
        new Option({ discuss: 'Automatic (prefer Terra)', plan: 'Automatic (prefer Astra)', build: 'Automatic (prefer Sol)' }[stage], ''),
        ...catalog.map(model => new Option(model.label + (model.acceptsPhoto ? '' : ' · Text only'), model.id)),
      );
      field.value = catalog.some(model => model.id === selected) ? selected : '';
      field.disabled = busy || (stage === 'plan' && workflow.value === 'single');
      const effort = effortFields[stage];
      if (!effort) continue;
      const available = catalog.find(model => model.id === field.value)?.efforts ?? [];
      effort.replaceChildren(new Option(stage === 'plan' ? 'Automatic (prefer high)' : 'Automatic (prefer medium)', ''),
        ...available.map(level => new Option(level, level)));
      effort.value = available.includes(preference(effort)) ? preference(effort) : '';
      effort.disabled = field.disabled || !available.length;
    }
    $('subscription-model-note').textContent = catalog.length
      ? 'Model and effort can vary by stage. PrintLab uses your ChatGPT plan.'
      : 'Model choices are temporarily unavailable. Automatic uses the Codex default.';
    clearTimeout(poll);
    if (state.login && panel.open && !busy) poll = setTimeout(() => refresh(true), 4500);
    onChange(state);
  }

  async function api(action, payload, onProgress) {
    const options = action ? {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...accountHeader() },
      body: JSON.stringify({ action, ...payload }),
    } : { credentials: 'same-origin', cache: 'no-store' };
    if (onProgress) options.headers.Accept = 'application/x-ndjson';
    if (onProgress) {
      try {
        return await readGeneration(await fetch('/api/subscription', options), onProgress);
      } catch (error) {
        if (error instanceof TypeError) throw new Error('The connection to PrintLab dropped before the reply arrived. Your draft is still here.');
        throw error;
      }
    }
    const response = await fetch('/api/subscription', options);
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new Error(data?.error || 'ChatGPT sign-in is temporarily unavailable.');
    return data;
  }

  function report() {
    if (checking && state.signedIn) return status('Checking your ChatGPT connection…');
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
      checking = false;
      state = next;
      report();
    } catch (error) {
      if (attempt === revision) {
        checking = false;
        if (!background) status(error.message, true);
      }
    } finally {
      if (attempt === revision) {
        draw();
        settle();
      }
    }
  }

  async function perform(action, payload) {
    if (busy) return;
    const attempt = ++revision;
    busy = true;
    checking = false;
    settle();
    draw();
    status({
      unlock: 'Checking your code…', connect: 'Starting OpenAI sign-in…',
      cancel: 'Canceling sign-in…', disconnect: 'Disconnecting ChatGPT…', lock: 'Signing out…',
    }[action]);
    try {
      state = await api(action, payload);
      if (action === 'lock') return onSignOut();
      report();
    } catch (error) {
      status(error.message, true);
    } finally {
      busy = false;
      draw();
      if ((action === 'unlock' && state.signedIn || state.connected && !state.models) && attempt === revision) void refresh();
    }
  }

  for (const field of [workflow, ...Object.values(modelFields), ...Object.values(effortFields)]) {
    field.addEventListener('change', () => {
      preference(field, field.value);
      draw();
    });
  }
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
  // Whose browser this is answers at once. Asking ChatGPT takes longer, and saved work does not need it.
  async function start() {
    const attempt = revision;
    try {
      const response = await fetch('/api/subscription?owner', { credentials: 'same-origin', cache: 'no-store' });
      const quick = response.ok ? await response.json() : null;
      if (quick && attempt === revision) {
        state = quick;
        if (!quick.signedIn) checking = false;
        report();
        draw();
        if (!quick.signedIn) return settle();
      }
    } catch { /* The full check reports the problem. */ }
    if (attempt === revision) await refresh(true);
  }
  void start();

  return {
    state: () => state,
    checking: () => checking,
    settled: () => settled,
    open: () => refresh(),
    connected: () => Boolean(state.connected),
    preferences: stage => ({ model: modelFields[stage]?.value || null, effort: effortFields[stage]?.value || null }),
    planningEnabled: () => workflow.value !== 'single',
    compile: async (design, featureIndex, options) => {
      // A large model takes several passes. Each one goes on where the last one ended.
      for (let pass = 1; ; pass++) {
        const built = await api('compile', { design, featureIndex, ...options, ...(pass > 5 && { lastPass: true }) });
        if (built.code !== 'unfinished') return built;
      }
    },
    generate: async (input, onProgress) => {
      const model = modelFields[input.stage ?? 'build']?.value || null;
      const effort = effortFields[input.stage]?.value || null;
      if ((input.images?.length || input.image) && state.models?.some(entry => entry.id === model && !entry.acceptsPhoto)) {
        throw new Error('Choose Automatic or a photo-capable model in Settings to send this photo.');
      }
      try {
        return await api('generate', { input: { ...input, model, effort } }, onProgress);
      } catch (error) {
        void refresh(true);
        throw error;
      }
    },
  };
}
