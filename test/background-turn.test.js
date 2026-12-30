import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mock } from 'node:test';

// A sandbox stand-in that runs the real worker scripts as local processes.
function localSandbox(cwd, children) {
  return {
    cwd, expiresAt: null, extended: 0,
    async extendTimeout() { this.extended++; },
    async writeFiles(files) {
      for (const file of files) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, file.content, { mode: file.mode }); }
    },
    async readFileToBuffer({ path }) { return readFile(path).catch(() => null); },
    async runCommand(command, args) {
      const { cmd, args: list, detached } = typeof command === 'string' ? { cmd: command, args } : command;
      const child = spawn(cmd, list, { stdio: ['ignore', 'pipe', 'ignore'] });
      children.add(child);
      const lines = [];
      let wake = () => {};
      child.stdout.on('data', data => { lines.push(data.toString()); wake(); });
      const ended = new Promise(resolve => child.once('close', code => { children.delete(child); wake(); resolve({ exitCode: code ?? 1 }); }));
      let over = false;
      void ended.then(() => { over = true; wake(); });
      const handle = {
        wait: () => ended,
        async *logs() {
          for (let index = 0; ; index++) {
            while (index >= lines.length) { if (over) return; await new Promise(resolve => { wake = resolve; }); }
            yield { stream: 'stdout', data: lines[index] };
          }
        },
      };
      return detached ? handle : ended;
    },
  };
}

const codex = `#!${process.execPath}
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const say = value => console.log(JSON.stringify(value));
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'account/read') return say({ id, result: { account: { type: 'chatgpt', planType: 'plus' } } });
  if (method === 'model/list') return say({ id, result: { data: [{ model: 'gpt-6.1-sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }] } });
  if (method === 'thread/start') return say({ id, result: { thread: { id: 't' }, model: params.model } });
  if (method === 'turn/start') {
    appendFileSync(process.env.HOME + '/turns', 'x');
    say({ id, result: { turn: { id: 'u' } } });
    say({ method: 'item/started', params: { threadId: 't', item: { type: 'reasoning' } } });
    return setTimeout(() => {
      say({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId: 'u', tokenUsage: { total: { inputTokens: 9000, cachedInputTokens: 4000, outputTokens: 3000, reasoningOutputTokens: 1000, totalTokens: 12000 } } } });
      say({ method: 'item/completed', params: { threadId: 't', turnId: 'u', item: { type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ reply: 'What size?', design: null, choices: [], checks: [] }) } } });
      say({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed', items: [] } } });
    }, 3500);
  }
  if (id) say({ id, result: {} });
});`;

test('one long AI turn outlives the function that started it, and is never paid for twice', { timeout: 40_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'printlab-turn-'));
  const children = new Set();
  t.after(async () => { for (const child of children) child.kill('SIGKILL'); await rm(cwd, { recursive: true, force: true }); });
  const root = join(cwd, '.printlab-codex');
  await mkdir(join(root, 'node_modules/.bin'), { recursive: true });
  await writeFile(join(root, 'node_modules/.bin/codex'), codex);
  await chmod(join(root, 'node_modules/.bin/codex'), 0o755);
  const { Sandbox } = await import('@vercel/sandbox');
  const sandbox = localSandbox(cwd, children);
  mock.method(Sandbox, 'getOrCreate', async () => sandbox);
  const { backgroundRequest } = await import('../subscription/sandbox.js');
  const input = { description: 'A shelf', stage: 'build', advanced: true };
  const phases = [];
  const ask = seconds => backgroundRequest(input, phase => phases.push(phase), { account: 'owner', ticket: 'job-0-1', seconds });

  assert.deepEqual(await ask(1), { status: 202 });
  const answer = await ask(20);
  assert.equal(answer.status, 200);
  assert.equal(answer.payload.reply, 'What size?');
  assert.deepEqual(answer.payload.usage, { input: 9000, cached: 4000, output: 3000, reasoning: 1000 });
  assert.ok(phases.includes('model') && phases.includes('reasoning'));
  // A repeated delivery reads the saved answer.
  assert.equal((await ask(20)).payload.reply, 'What size?');
  assert.equal((await readFile(join(root, 'codex-home/turns'), 'utf8')).length, 1);

  // A sandbox restart loses the turn. A silent progress file is how that shows.
  const folder = join(root, 'turns/job-0-2');
  await mkdir(folder);
  await writeFile(join(folder, 'notes'), '\n');
  await utimes(join(folder, 'notes'), new Date(Date.now() - 90_000), new Date(Date.now() - 90_000));
  const recovered = await backgroundRequest(input, () => {}, { account: 'owner', ticket: 'job-0-2', seconds: 20 });
  assert.equal(recovered.payload.reply, 'What size?');
  assert.deepEqual((await readdir(join(root, 'turns'))).sort(), ['job-0-1', 'job-0-2']);
});
