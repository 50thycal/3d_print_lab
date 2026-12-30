import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readMeasures, readOptions } from './guided.mjs';
import { designPrompt, finishChatTurn, turnSchema, readReview, readUnlisted, readRequirements, readPlanComponents, readDimensionChecks, readModelId, referencePhotos, turnInstructions } from './spec.mjs';

const settings = {
  'features.shell_tool': false, 'features.shell_snapshot': false,
  'features.apps': false, 'features.multi_agent': false,
  'features.computer_use': false, 'features.browser_use': false,
  'features.browser_use_external': false, 'features.code_mode': false,
  'features.code_mode_host': false, 'features.view_image': false,
  'features.tool_suggest': false, 'features.skill_search': false,
  'features.workspace_dependencies': false,
  'web_search': 'disabled', 'project_doc_max_bytes': 0,
  'cli_auth_credentials_store': 'file', 'forced_login_method': 'chatgpt',
  'analytics.enabled': false,
};

export const deviceURL = 'https://auth.openai.com/codex/device';

function codexFailure(error) {
  const category = typeof error?.codexErrorInfo === 'string' ? error.codexErrorInfo : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  const code = category === 'usageLimitExceeded' || error?.code === 429 ||
    /usage limit|rate limit|quota exceeded|credits exhausted/i.test(message) ? 'usage_limit' : 'model_failed';
  return Object.assign(new Error('Codex did not complete the request.'), { code });
}

export class Codex {
  constructor(root, binary) {
    this.home = join(root, 'codex-home');
    this.workspace = join(root, 'workspace');
    this.binary = binary;
    this.events = new EventEmitter();
    this.pending = new Map();
    this.requestId = 0;
    this.login = null;
    this.loginFailed = false;
  }

  async start() {
    if (!this.starting) {
      this.starting = this.open().catch(error => {
        this.stop();
        throw error;
      });
    }
    return this.starting;
  }

  async open() {
    await mkdir(this.home, { recursive: true, mode: 0o700 });
    await chmod(this.home, 0o700);
    await mkdir(this.workspace, { recursive: true, mode: 0o700 });
    const args = ['app-server', '--listen', 'stdio://'];
    for (const [key, value] of Object.entries(settings)) args.push('-c', key + '=' + JSON.stringify(value));
    const child = spawn(this.binary, args, {
      cwd: this.workspace,
      env: { PATH: process.env.PATH, HOME: this.home, CODEX_HOME: this.home, LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.child = child;
    const close = () => { if (this.child === child) this.stop(); };
    child.once('error', close);
    child.once('exit', close);
    child.stdin.on('error', close);
    createInterface({ input: child.stdout }).on('line', line => {
      if (this.child !== child) return;
      if (line.length > 5_000_000) return this.stop();
      try { this.message(JSON.parse(line)); } catch { /* Never log provider messages. */ }
    });
    await this.rpc('initialize', { clientInfo: { name: 'printlab_ai', title: 'PrintLab AI', version: '0.2.0' } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  }

  stop() {
    const child = this.child;
    this.child = null;
    this.starting = null;
    this.modelCatalog = null;
    this.login = null;
    child?.kill('SIGKILL');
    for (const { settle } of this.pending.values()) settle(new Error('Codex disconnected.'));
    this.events.emit('stopped');
  }

  rpc(method, params, timeout = 12_000) {
    const child = this.child;
    if (!child?.stdin.writable) return Promise.reject(new Error('Codex disconnected.'));
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const settle = (error, value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = setTimeout(() => settle(new Error('Codex did not respond.')), timeout);
      this.pending.set(id, { settle });
      child.stdin.write(JSON.stringify({ method, id, params }) + '\n', error => {
        if (error) settle(new Error('Codex disconnected.'));
      });
    });
  }

  message(message) {
    if (message.method && Object.hasOwn(message, 'id')) {
      this.child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Tool unavailable.' } }) + '\n');
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      const error = message.error ? codexFailure(message.error) : null;
      this.pending.get(message.id)?.settle(error, message.result);
      return;
    }
    const { method, params } = message;
    if (method === 'account/login/completed' && this.login?.id === params?.loginId) {
      this.login = null;
      this.loginFailed = !params.success;
    }
    this.events.emit(method, params);
  }

  async models() {
    if (this.modelCatalog?.expires > Date.now()) return this.modelCatalog.promise;
    const promise = this.rpc('model/list', { limit: 100, includeHidden: false }).then(({ data }) =>
      (data ?? []).filter(entry => !entry.hidden && /^[A-Za-z0-9._-]{1,100}$/.test(entry.model ?? ''))
        .map(entry => ({
          id: entry.model,
          label: String(entry.displayName || entry.model).slice(0, 100),
          acceptsPhoto: !Array.isArray(entry.inputModalities) || entry.inputModalities.includes('image'),
          efforts: (entry.supportedReasoningEfforts ?? []).map(option => option.reasoningEffort),
          defaultEffort: entry.defaultReasoningEffort,
        }))).catch(() => {
      if (this.modelCatalog?.promise === promise) this.modelCatalog = null;
      return [];
    });
    this.modelCatalog = { expires: Date.now() + 60_000, promise };
    return promise;
  }

  async status({ includeModels = false } = {}) {
    await this.start();
    const { account } = await this.rpc('account/read', { refreshToken: false });
    if (account?.type === 'chatgpt') {
      this.login = null;
      return {
        connected: true, plan: account.planType ?? null,
        ...(includeModels && { models: (await this.models()).map(({ id, label, acceptsPhoto, efforts }) => ({ id, label, acceptsPhoto, efforts })) }),
      };
    }
    const login = this.login && this.login.expiresAt > Date.now() ? this.login.public : null;
    return { connected: false, login, loginFailed: this.loginFailed };
  }

  async connect() {
    const status = await this.status();
    if (status.connected || status.login) return status;
    if (this.login) await this.cancel();
    this.loginFailed = false;
    const result = await this.rpc('account/login/start', { type: 'chatgptDeviceCode' }, 25_000);
    if (result.type !== 'chatgptDeviceCode' || result.verificationUrl !== deviceURL ||
        typeof result.loginId !== 'string' || !/^[A-Z0-9-]{6,20}$/i.test(result.userCode)) {
      throw new Error('Unexpected device approval response.');
    }
    this.login = {
      id: result.loginId, expiresAt: Date.now() + 8 * 60_000,
      public: { code: result.userCode, url: deviceURL },
    };
    return { connected: false, login: this.login.public };
  }

  async cancel() {
    await this.start();
    if (this.login) await this.rpc('account/login/cancel', { loginId: this.login.id });
    this.login = null;
    this.loginFailed = false;
    return this.status();
  }

  async disconnect() {
    await this.cancel();
    await this.rpc('account/logout');
    this.modelCatalog = null;
    return { connected: false };
  }

  // limits: longest time in milliseconds for one turn. The direct browser route needs shorter ones.
  async design(input, onProgress, { limits = { build: 160_000, other: 115_000 } } = {}) {
    if (!(await this.status()).connected) return [401, { error: 'Connect ChatGPT in Settings first.' }];
    const catalog = input.model || input.stage ? await this.models() : [];
    const preference = {
      discuss: ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.1-sol'],
      measure: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'],
      options: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'],
      plan: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'],
      build: ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6-astra'],
      review: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.2-sol', 'gpt-6.1-sol'],
    }[input.escalate && input.stage === 'build' ? 'plan' : input.stage] ?? [];
    const review = input.stage === 'review';
    const photos = [...(review ? [input.render] : []), ...(input.guide ? [input.guide.picture] : []), ...referencePhotos(input), ...(input.ruled ?? []), ...(input.approvedPicture ? [input.approvedPicture] : [])];
    const compatible = catalog.filter(model => !photos.length || model.acceptsPhoto);
    const selected = input.model ? catalog.find(model => model.id === input.model)
      : preference.map(id => compatible.find(model => model.id === id)).find(Boolean);
    const chosen = selected ?? (!input.model && input.stage ? compatible[0] : null);
    if (input.model && !selected) return [422, { error: 'This model is unavailable. Choose Automatic or another model in Settings.' }];
    if (photos.length && selected && !selected.acceptsPhoto) {
      return [422, { error: 'This model does not accept photos. Choose Automatic or a photo-capable model in Settings.' }];
    }
    // A detail that keeps failing gets the stronger planner model and more thought.
    const desiredEffort = input.effort ?? (input.escalate ? 'high' : null) ?? (input.repair && !input.repair.candidate ? 'low' : input.stage === 'plan' ? 'high' : ['build', 'measure', 'options'].includes(input.stage) || review ? 'medium' : 'low');
    if (input.effort && chosen?.efforts.length && !chosen.efforts.includes(input.effort)) {
      return [422, { error: 'The selected model does not support that reasoning effort. Use its Automatic effort or choose another.' }];
    }
    const effort = chosen?.efforts.includes(desiredEffort) ? desiredEffort
      : chosen?.defaultEffort ?? (!input.stage ? 'low' : undefined);
    const outputSchema = turnSchema(input);
    const cwd = await mkdtemp(join(this.workspace, 'design-'));
    let threadId;
    try {
      const message = [{ type: 'text', text: designPrompt(input) }];
      for (const [index, photo] of photos.entries()) {
        const [, format, bytes] = photo.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/i);
        const path = join(cwd, `reference-${index + 1}.${format.toLowerCase()}`);
        await writeFile(path, Buffer.from(bytes, 'base64'), { mode: 0o600 });
        message.push({ type: 'localImage', path });
      }
      const started = await this.rpc('thread/start', {
        ...(chosen && { model: chosen.id }),
        cwd, baseInstructions: turnInstructions(input), approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
      });
      threadId = started.thread.id;
      const threadModel = readModelId(started.model);
      onProgress?.('model', threadModel);
      const { text, reroutedModel, usage } = await this.runTurn(threadId, message, effort, onProgress, outputSchema, ['build', 'options'].includes(input.stage) ? limits.build : limits.other);
      let raw;
      try { raw = JSON.parse(text); }
      catch { return [502, { error: 'ChatGPT returned incomplete CAD data. Try a smaller group of parts.', code: 'invalid_design_output', usage }]; }
      const model = reroutedModel ?? threadModel;
      if (input.stage === 'measure') return [200, { reply: String(raw.reply ?? '').trim().slice(0, 1200), measures: readMeasures(raw.measures, referencePhotos(input).length), model, usage }];
      if (input.stage === 'options') return [200, { ...readOptions(raw), model, usage }];
      if (input.stage === 'plan') {
        if (typeof raw.plan !== 'string' || !raw.plan.trim() || raw.plan.length > 6000) {
          return [422, { error: 'The planner did not return a usable CAD plan.', usage }];
        }
        return [200, { plan: raw.plan.trim().slice(0, 2000), components: readPlanComponents(raw.components), checks: readDimensionChecks(raw.checks), requirements: readRequirements(raw.requirements), model, usage }];
      }
      if (review) return [200, { review: readReview(raw), unlisted: readUnlisted(raw), model, usage }];
      try { return [200, { ...finishChatTurn(raw, input, { salvage: true }), model, usage }]; }
      catch (error) {
        return [422, { error: String(error.message).slice(0, 300), model, code: 'invalid_design_output', usage }];
      }
    } finally {
      if (threadId && this.child) await this.rpc('thread/unsubscribe', { threadId }, 1500).catch(() => {});
      await rm(cwd, { recursive: true, force: true });
    }
  }

  async runTurn(threadId, input, effort, onProgress, outputSchema, timeout) {
    const messages = [];
    const completions = new Map();
    const reroutes = new Map();
    const rerouted = value => {
      const model = readModelId(value?.toModel);
      if (value?.threadId === threadId && model) {
        reroutes.set(value.turnId, model);
        onProgress?.('model', model);
      }
    };
    let settle;
    const completed = new Promise((resolve, reject) => {
      settle = (error, value) => error ? reject(error) : resolve(value);
    });
    completed.catch(() => {});
    let expected;
    const timer = setTimeout(() => settle(Object.assign(new Error('ChatGPT took too long.'), { code: 'model_timeout' })), timeout);
    const item = value => {
      if (value?.threadId === threadId && value.item?.type === 'agentMessage') messages.push(value);
    };
    const finish = value => {
      if (value?.threadId !== threadId || !value.turn?.id) return;
      completions.set(value.turn.id, value.turn);
      if (value.turn.id === expected) settle(null, value.turn);
    };
    const stopped = () => settle(new Error('Codex disconnected.'));
    let usage;
    const counted = value => {
      if (value?.threadId !== threadId) return;
      const total = value.tokenUsage?.total ?? value.tokenUsage?.last;
      const count = key => Number.isFinite(total?.[key]) ? total[key] : 0;
      if (total) usage = { input: count('inputTokens'), cached: count('cachedInputTokens'), output: count('outputTokens'), reasoning: count('reasoningOutputTokens') };
    };
    let activity = 0;
    const activityStarted = value => {
      if (value?.threadId !== threadId) return;
      if (activity === 0 && value.item?.type === 'reasoning') {
        activity = 1;
        onProgress?.('reasoning');
      }
      if (activity < 2 && value.item?.type === 'agentMessage' && value.item.phase !== 'commentary') {
        activity = 2;
        onProgress?.('replying');
      }
    };
    this.events.on('model/rerouted', rerouted);
    this.events.on('thread/tokenUsage/updated', counted);
    this.events.on('item/started', activityStarted);
    this.events.on('item/completed', item);
    this.events.on('turn/completed', finish);
    this.events.on('stopped', stopped);
    try {
      const started = await this.rpc('turn/start', {
        threadId, input, outputSchema, effort,
      });
      expected = started.turn.id;
      if (input.some(item => item.type === 'localImage')) onProgress?.('photoReceived');
      if (completions.has(expected)) settle(null, completions.get(expected));
      const final = await completed;
      if (final.status !== 'completed') throw codexFailure(final.error);
      const candidates = [...(final.items ?? []), ...messages.filter(v => v.turnId === expected).map(v => v.item)]
        .filter(value => value.type === 'agentMessage' && value.phase !== 'commentary' && value.text);
      const output = candidates.findLast(value => value.phase === 'final_answer') ?? candidates.at(-1);
      if (!output) throw new Error('ChatGPT returned no model.');
      return { text: output.text, reroutedModel: reroutes.get(expected), usage };
    } catch (error) {
      this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      this.events.off('model/rerouted', rerouted);
      this.events.off('thread/tokenUsage/updated', counted);
      this.events.off('item/started', activityStarted);
      this.events.off('item/completed', item);
      this.events.off('turn/completed', finish);
      this.events.off('stopped', stopped);
    }
  }
}
