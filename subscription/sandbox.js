import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { readModelId, referencePhotos } from '../src/spec.js';

const sandboxName = 'printlab-chatgpt';
let sourceFiles;
function sources() {
  sourceFiles ??= Promise.all([
    readFile(join(process.cwd(), 'subscription/worker.mjs'), 'utf8'),
    readFile(join(process.cwd(), 'subscription/codex.mjs'), 'utf8'),
    readFile(join(process.cwd(), 'src/spec.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/design-input.js'), 'utf8'),
    readFile(join(process.cwd(), 'src/cad-spec.js'), 'utf8'),
  ]).then(([worker, codex, spec, input, cad]) => ({
    'worker.mjs': worker, 'codex.mjs': codex, 'spec.mjs': spec.replace("'./cad-spec.js'", "'./cad-spec.mjs'"), 'cad-spec.mjs': cad,
    'design-input.mjs': input.replace("'./spec.js'", "'./spec.mjs'"),
  }));
  return sourceFiles;
}

const installAndRun = `set -eu
umask 077
if [ ! -x "$1/node_modules/.bin/codex" ]; then
  npm install --prefix "$1" --no-audit --no-fund --no-progress @openai/codex@0.163.0 >/dev/null
fi
exec node "$2" serve "$1"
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

export async function sandboxRequest(action, input, onProgress) {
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
  const files = await atStage('read-source', sources);
  const sandbox = await atStage('open-sandbox', () => Sandbox.getOrCreate({
    name: sandboxName, persistent: true, resources: { vcpus: 1 },
    timeout: 10 * 60_000, signal: deadline, keepLastSnapshots: { count: 1 },
  }));
  const shouldExtend = action === 'generate' && sandbox.expiresAt && sandbox.expiresAt.getTime() - Date.now() < 250_000;
  if (shouldExtend && photos.length <= 1) await sandbox.extendTimeout(270_000, { signal: deadline }).catch(() => {});
  const root = posix.join(sandbox.cwd, '.printlab-codex');
  const version = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 18);
  const sourceDir = posix.join(root, version);
  const script = posix.join(sourceDir, 'worker.mjs');
  const id = randomUUID();
  const requestPath = posix.join(root, id + '.request');
  const responsePath = posix.join(root, id + '.response');
  const initialized = await sandbox.runCommand('mkdir', ['-p', sourceDir], { signal: deadline });
  if (initialized.exitCode !== 0) throw new Error('Could not prepare the ChatGPT worker.');
  try {
    await sandbox.writeFiles([
      ...Object.entries(files).map(([name, content]) => ({
        path: posix.join(sourceDir, name), content: Buffer.from(content), mode: 0o600,
      })),
      { path: requestPath, content: Buffer.from(JSON.stringify({ action, input: wireInput })), mode: 0o600 },
    ], { signal: deadline });
    // Starting again is safe. A single OS lock protects the worker and its account.
    await sandbox.runCommand({
      cmd: 'flock', args: ['-n', '-F', posix.join(root, 'worker.lock'), 'bash', '-c', installAndRun, 'printlab', root, script],
      detached: true, signal: deadline,
    });
    if (action === 'generate') onProgress?.('waiting');
    const command = await sandbox.runCommand({
      cmd: 'node', args: [script, 'send', root, requestPath, responsePath], detached: true, signal: deadline,
    });
    const logsAbort = new AbortController();
    let extendOnReceipt = shouldExtend && photos.length > 1;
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
