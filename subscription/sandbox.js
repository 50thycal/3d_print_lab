import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { readModelId, referencePhotos } from '../src/spec.js';
import { sandboxSuffix } from './workspace-store.js';
import { accountSuffix } from './people.js';

// Each account signs in to ChatGPT in a sandbox of its own.
const sandboxName = account => 'printlab-chatgpt' + sandboxSuffix + accountSuffix(account);
let sourceFiles;
function sources() {
  sourceFiles ??= Promise.all([
    readFile(join(process.cwd(), 'subscription/worker.mjs'), 'utf8'),
    readFile(join(process.cwd(), 'subscription/codex.mjs'), 'utf8'),
    readFile(join(process.cwd(), 'src/spec.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/design-input.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/cad-spec.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/import-spec.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/marks.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/parts.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/guided.js'), 'utf8'),
  ]).then(([worker, codex, ...shared]) => {
    // The worker runs these as modules without a package file, so they need their other extension.
    const [spec, input, cad, imported, marks, parts, guided] = shared.map(source => source.replace(/from '\.\/([\w-]+)\.js'/g, "from './$1.mjs'"));
    return { 'worker.mjs': worker, 'codex.mjs': codex, 'spec.mjs': spec, 'cad-spec.mjs': cad, 'import-spec.mjs': imported, 'design-input.mjs': input, 'marks.mjs': marks, 'parts.mjs': parts, 'guided.mjs': guided };
  });
  return sourceFiles;
}

const installAndRun = `set -eu
umask 077
if [ ! -x "$1/node_modules/.bin/codex" ]; then
  npm install --prefix "$1" --no-audit --no-fund --no-progress @openai/codex@0.163.0 >/dev/null
fi
exec node "$2" serve "$1"
`;

// A worker left over from an earlier release would answer with old rules. Stop it once it is idle.
const retireOldWorkers = `
busy=
old=
for entry in /proc/[0-9]*; do
  line=$(tr '\\0' ' ' < "$entry/cmdline" 2>/dev/null) || continue
  case "$line" in
    "node "*"worker.mjs send "*) busy=1 ;;
    "node $1/worker.mjs serve "*) ;;
    "node "*"worker.mjs serve "*) old="$old \${entry#/proc/}" ;;
  esac
done
[ -n "$old" ] || exit 0
[ -z "$busy" ] || exit 0
kill $old
for wait in 1 2 3 4 5 6; do kill -0 $old 2>/dev/null || exit 0; sleep 0.5; done
`;

async function atStage(stage, callback) {
  try { return await callback(); }
  catch (error) {
    throw Object.assign(new Error('The ChatGPT worker could not start.'), {
      stage,
      detail: error?.code === 'ERR_REQUIRE_ESM' ? error.message.split('\n')[0] : undefined,
      code: error?.code ?? error?.name,
      status: error?.status ?? error?.response?.status,
    });
  }
}

async function openWorker(account, deadline, extendFor) {
  const name = sandboxName(account);
  const files = await atStage('read-source', sources);
  const sandbox = await atStage('open-sandbox', () => Sandbox.getOrCreate({
    name, persistent: true, resources: { vcpus: 1 },
    timeout: 10 * 60_000, signal: deadline, keepLastSnapshots: { count: 1 },
  }));
  if (extendFor && sandbox.expiresAt && sandbox.expiresAt.getTime() - Date.now() < extendFor) {
    await sandbox.extendTimeout(extendFor, { signal: deadline }).catch(() => {});
  }
  const root = posix.join(sandbox.cwd, '.printlab-codex');
  const version = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 18);
  const sourceDir = posix.join(root, version);
  const script = posix.join(sourceDir, 'worker.mjs');
  const initialized = await sandbox.runCommand('mkdir', ['-p', sourceDir], { signal: deadline });
  if (initialized.exitCode !== 0) throw new Error('Could not prepare the ChatGPT worker.');
  const start = async (requestPath, request) => {
    await sandbox.writeFiles([
      ...Object.entries(files).map(([name, content]) => ({
        path: posix.join(sourceDir, name), content: Buffer.from(content), mode: 0o600,
      })),
      { path: requestPath, content: Buffer.from(JSON.stringify(request)), mode: 0o600 },
    ], { signal: deadline });
    await sandbox.runCommand('bash', ['-c', retireOldWorkers, 'printlab', sourceDir], { signal: deadline });
    // Starting again is safe. A single OS lock protects the worker and its account.
    await sandbox.runCommand({
      cmd: 'flock', args: ['-n', '-F', posix.join(root, 'worker.lock'), 'bash', '-c', installAndRun, 'printlab', root, script],
      detached: true, signal: deadline,
    });
  };
  return { sandbox, root, script, start };
}

async function followLogs(command, signal, report) {
  for await (const log of command.logs({ signal })) {
    if (log.stream !== 'stdout') continue;
    for (const line of log.data.split('\n').map(part => part.trim()).filter(Boolean)) {
      let event;
      try { event = JSON.parse(line); }
      catch { event = { phase: line }; }
      if (['model', 'reasoning', 'replying', 'photoReceived', 'queued'].includes(event?.phase)) report(event.phase, readModelId(event.model));
    }
  }
}

/**
 * One long AI turn, shared by as many server functions as it takes.
 * The ticket names the turn. The first call starts it and later calls pick it up again.
 * Returns status 202 while the model is still working.
 */
export async function backgroundRequest(input, onProgress, { account, ticket, seconds = 200 }) {
  const deadline = AbortSignal.timeout((seconds + 50) * 1000);
  const { sandbox, root, script, start } = await openWorker(account, deadline, (seconds + 180) * 1000);
  const folder = posix.join(root, 'turns', ticket.replace(/[^\w-]/g, '_'));
  const [requestPath, responsePath, notesPath] = ['request', 'response', 'notes'].map(name => posix.join(folder, name));
  await sandbox.runCommand('bash', ['-c', 'mkdir -p "$1" && find "$1" -mindepth 1 -maxdepth 1 -mmin +180 -exec rm -rf {} +', 'printlab', posix.dirname(folder)], { signal: deadline });
  let photoReported = false;
  const report = (phase, model) => {
    if (phase === 'photoReceived' && photoReported) return;
    photoReported ||= phase === 'photoReceived';
    onProgress?.(phase, model);
  };
  for (let launch = 0; launch < 2; launch++) {
    const claimed = await sandbox.runCommand('mkdir', [folder], { signal: deadline });
    if (claimed.exitCode === 0) {
      onProgress?.('waiting');
      const { images, image: _image, ...rest } = input;
      await start(requestPath, { action: 'generate', background: true, input: { ...rest, ...(referencePhotos(input).length && { images: referencePhotos(input) }) } });
      await sandbox.runCommand({ cmd: 'node', args: [script, 'send', root, requestPath, responsePath, notesPath], detached: true, signal: deadline });
    }
    const watcher = await sandbox.runCommand({ cmd: 'node', args: [script, 'watch', root, responsePath, notesPath, String(seconds)], detached: true, signal: deadline });
    const logs = new AbortController();
    void followLogs(watcher, logs.signal, report).catch(() => { /* The answer does not depend on progress. */ });
    const { exitCode } = await watcher.wait({ signal: deadline }).finally(() => logs.abort());
    if (exitCode === 3) return { status: 202 };
    if (exitCode === 0) {
      const saved = await sandbox.readFileToBuffer({ path: responsePath }, { signal: deadline });
      const result = JSON.parse(saved.toString('utf8'));
      if (result.photoReceived === true) report('photoReceived');
      return result;
    }
    // The sandbox restarted and the turn is gone. Clear it and start once more.
    await sandbox.runCommand('rm', ['-rf', folder], { signal: deadline });
  }
  return { status: 502, payload: { code: 'model_failed', error: 'The ChatGPT worker stopped before it answered.' } };
}

export async function sandboxRequest(action, input, onProgress, { account }) {
  const photos = action === 'generate' ? referencePhotos(input) : [];
  // An older running daemon accepts one photo and explicitly rejects an array.
  const { images: _images, ...legacyInput } = input ?? {};
  const wireInput = photos.length ? { ...legacyInput, image: photos.length === 1 ? photos[0] : photos } : input;
  const deadline = AbortSignal.timeout(action === 'generate' ? 225_000 : 65_000);
  let photoReported = false;
  const report = (phase, model) => {
    if (phase === 'photoReceived') {
      if (photoReported) return;
      photoReported = true;
    }
    onProgress?.(phase, model);
  };
  const readResponse = bytes => {
    const result = JSON.parse(bytes.toString('utf8'));
    if (photos.length > 1 && result.status === 400 && result.payload?.error === 'Choose a JPEG, PNG, or WebP reference photo under 2 MB.') {
      return { status: 503, payload: { error: 'The photo worker is updating. Try again shortly.' } };
    }
    if (result.photoReceived === true) report('photoReceived');
    return result;
  };
  if (action === 'generate') onProgress?.('connecting');
  const { sandbox, root, script, start } = await openWorker(account, deadline, action === 'generate' && photos.length <= 1 ? 250_000 : 0);
  const shouldExtend = action === 'generate' && photos.length > 1 && sandbox.expiresAt && sandbox.expiresAt.getTime() - Date.now() < 250_000;
  const id = randomUUID();
  const requestPath = posix.join(root, id + '.request');
  const responsePath = posix.join(root, id + '.response');
  try {
    await start(requestPath, { action, input: wireInput });
    if (action === 'generate') onProgress?.('waiting');
    const command = await sandbox.runCommand({
      cmd: 'node', args: [script, 'send', root, requestPath, responsePath], detached: true, signal: deadline,
    });
    const logsAbort = new AbortController();
    let extendOnReceipt = shouldExtend;
    if (onProgress || extendOnReceipt) void (async () => {
      for await (const log of command.logs({ signal: logsAbort.signal })) {
        if (log.stream !== 'stdout') continue;
        const line = log.data.trim();
        let event;
        try { event = JSON.parse(line); }
        catch { event = { phase: line }; }
        // Do not prolong a stale daemon that cannot accept the new photo payload.
        if (extendOnReceipt && event?.phase === 'photoReceived') {
          extendOnReceipt = false;
          void sandbox.extendTimeout(270_000, { signal: deadline }).catch(() => {});
        }
        if (['model', 'reasoning', 'replying', 'photoReceived'].includes(event?.phase)) {
          report(event.phase, readModelId(event.model));
        }
      }
    })().catch(() => { /* Generation can still succeed if log streaming fails. */ });
    const call = await command.wait({ signal: deadline }).finally(() => logsAbort.abort());
    if (call.exitCode !== 0) throw new Error('The ChatGPT worker did not respond.');
    const result = await sandbox.readFileToBuffer({ path: responsePath }, { signal: deadline });
    if (!result) throw new Error('No response from the ChatGPT worker.');
    return readResponse(result);
  } catch (error) {
    if (action === 'generate' && deadline.aborted) {
      // The sandbox may have saved its response before the command monitor lost contact.
      const saved = await sandbox.readFileToBuffer({ path: responsePath }, { signal: AbortSignal.timeout(5000) }).catch(() => null);
      try { if (saved) return readResponse(saved); }
      catch { /* A partial response cannot be used. */ }
      return { status: 504, payload: { code: 'model_timeout', error: 'The ChatGPT worker did not return before its deadline.' } };
    }
    throw error;
  } finally {
    await sandbox.runCommand('rm', ['-f', requestPath, responsePath], { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
}
