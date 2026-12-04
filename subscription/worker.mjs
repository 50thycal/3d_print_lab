import { createServer, request } from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { Codex } from './codex.mjs';
import { readDesignInput } from './design-input.mjs';

const [mode, root, inputPath, outputPath] = process.argv.slice(2);
const socketPath = join(root, 'worker.sock');

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function serve() {
  await rm(socketPath, { force: true });
  const codex = new Codex(root, join(root, 'node_modules/.bin/codex'));
  let active = false;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return json(res, 405, { error: 'Method unavailable.' });
    let payload;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 3_100_000) return json(res, 413, { error: 'The request is too large.' });
        chunks.push(chunk);
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return json(res, 400, { error: 'Invalid request.' });
    }
    const { action, input } = payload || {};
    if (action === 'status') {
      try { return json(res, 200, await codex.status({ includeModels: true })); }
      catch { return json(res, 503, { error: 'The ChatGPT connection could not start. Try again.' }); }
    }
    if (!['connect', 'cancel', 'disconnect', 'generate'].includes(action)) {
      return json(res, 400, { error: 'Unknown ChatGPT action.' });
    }
    if (active) return json(res, 409, { error: 'Another ChatGPT action is in progress. Try again in a moment.' });
    active = true;
    try {
      if (action === 'generate') {
        let normalized;
        try { normalized = readDesignInput(input); }
        catch (error) { return json(res, 400, { error: error.message }); }
        const stream = req.headers.accept === 'application/x-ndjson';
        const report = stream ? (phase, model) => {
          if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(JSON.stringify({ phase, model }) + '\n');
        } : undefined;
        const [status, data] = await codex.design(normalized, report);
        if (res.headersSent) return res.end(JSON.stringify({ result: { status, payload: data } }) + '\n');
        return json(res, status, data);
      }
      return json(res, 200, await codex[action]());
    } catch (failure) {
      const code = failure?.code;
      const error = {
        connect: 'Could not start device sign-in. Check that device code authorization is enabled in ChatGPT Security settings.',
        generate: ({
          model_timeout: 'ChatGPT timed out while preparing the design.',
          usage_limit: 'ChatGPT reported a usage or rate limit.',
        }[code] ?? 'ChatGPT could not return a complete design.'),
      }[action] ?? 'The ChatGPT connection could not be updated. Try again.';
      const status = code === 'model_timeout' ? 504 : code === 'usage_limit' ? 429 : 502;
      const payload = { error, ...(action === 'generate' && { code: code === 'model_timeout' || code === 'usage_limit' ? code : 'model_failed' }) };
      if (res.headersSent) return res.end(JSON.stringify({ result: { status, payload } }) + '\n');
      return json(res, status, payload);
    } finally {
      active = false;
    }
  });
  server.listen(socketPath);
  process.once('SIGTERM', () => {
    codex.stop();
    server.close();
  });
}

function call(payload) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: '/', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, Accept: 'application/x-ndjson' },
    }, async res => {
      try {
        if (res.headers['content-type'] === 'application/x-ndjson') {
          let photoReceived = false;
          for await (const line of createInterface({ input: res })) {
            const event = JSON.parse(line);
            if (['model', 'reasoning', 'replying', 'photoReceived'].includes(event.phase)) console.log(JSON.stringify({ phase: event.phase, model: event.model }));
            photoReceived ||= event.phase === 'photoReceived';
            if (event.result) return resolve({ ...event.result, ...(photoReceived && { photoReceived }) });
          }
          return reject(new Error('Worker response ended early.'));
        }
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, payload: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.setTimeout(205_000, () => req.destroy(new Error('Worker timed out.')));
    req.end(payload);
  });
}

async function send() {
  let payload;
  try { payload = await readFile(inputPath); }
  finally { await rm(inputPath, { force: true }); }
  const until = Date.now() + 42_000;
  while (true) {
    try {
      const result = await call(payload);
      await writeFile(outputPath, JSON.stringify(result), { mode: 0o600 });
      return;
    } catch (error) {
      if (!['ECONNREFUSED', 'ENOENT'].includes(error.code) || Date.now() > until) throw error;
      await delay(350);
    }
  }
}

try {
  if (mode === 'serve') await serve();
  else if (mode === 'send') await send();
  else process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
