import { randomUUID } from 'node:crypto';
import { accountMismatch, mismatchAnswer, whoIs } from '../subscription/access.js';
import { accountStore } from '../subscription/people.js';
import { openCad } from '../subscription/cad.js';
import { inspectUpload, uploadPath } from '../subscription/imported.js';
import { workspaceStore } from '../subscription/workspace-store.js';

// A server function accepts about 4.5 MB at a time, so the browser sends a file in parts.
export const maxParts = 30;
const maxPart = 4_200_000;

async function readBody(request) {
  if (Buffer.isBuffer(request.body)) return request.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxPart) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function handleSource(request, response, {
  store: allWork = workspaceStore, secret = process.env.PRINTLAB_OWNER_CODE, inspect = inspectUpload,
} = {}) {
  response.setHeader('Cache-Control', 'private, no-store');
  const json = (status, data) => response.status(status).json(data);
  const who = await whoIs(request.headers, { secret, store: allWork }).catch(() => null);
  if (!who) return json(401, { error: 'Sign in to your PrintLab workspace first.' });
  if (!allWork) return json(503, { error: 'Uploading needs the PrintLab workspace, which is unavailable here.' });
  if (request.method !== 'POST') return json(405, { error: 'Method unavailable.' });
  if (request.headers.origin !== 'https://' + request.headers.host) return json(403, { error: 'Open PrintLab directly and retry.' });
  if (accountMismatch(who, request.headers)) return json(mismatchAnswer.status, mismatchAnswer.payload);
  const store = accountStore(allWork, who.account);
  const started = Date.now();
  try {
    const params = new URL(request.url, 'https://localhost').searchParams;
    if (params.has('part')) {
      const [id, part] = [params.get('id'), Number(params.get('part'))];
      if (!/^[a-f0-9]{64}$/.test(id) || !Number.isInteger(part) || part < 0 || part >= maxParts || !request.headers['content-type']?.startsWith('application/octet-stream')) return json(400, { error: 'This upload could not be read.' });
      const bytes = await readBody(request);
      if (!bytes?.length || bytes.length > maxPart) return json(413, { error: 'This part of the file is too large.' });
      await store.writeAsset(uploadPath(id, 'part-' + part), bytes, 'application/octet-stream');
      return json(200, { received: part });
    }
    if (!request.headers['content-type']?.startsWith('application/json')) return json(400, { error: 'This upload could not be read.' });
    const { id, name, parts = 0 } = request.body ?? {};
    if (!/^[a-f0-9]{64}$/.test(id) || typeof name !== 'string' || !name || name.length > 300 || !Number.isInteger(parts) || parts < 0 || parts > maxParts) return json(400, { error: 'This upload could not be read.' });
    const { status, payload } = await inspect({ id, name, parts }, { openCad: () => openCad(who.account), task: randomUUID(), store });
    console.info(JSON.stringify({ event: 'printlab.upload.inspected', status, code: payload.code, format: payload.format, triangles: payload.triangles, objects: payload.objects?.length, durationMs: Date.now() - started }));
    return json(status, payload);
  } catch (error) {
    console.warn(JSON.stringify({ event: 'printlab.upload.failed', kind: error?.name, code: error?.code, message: String(error?.message).slice(0, 200) }));
    return json(503, { error: 'PrintLab could not open this file just now. Try again.' });
  }
}

export default (request, response) => handleSource(request, response);
