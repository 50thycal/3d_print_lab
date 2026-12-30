import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { compactChat, expandChat, isVersionId, readVersionDesign, saveVersion } from '../subscription/version-store.js';
import { loadPhotos } from '../subscription/guided-steps.js';
import { foldersFrom, folderName } from '../src/folders.js';
import { updateRecord } from '../subscription/private-store.js';
import { accountMismatch, mismatchAnswer, whoIs } from '../subscription/access.js';
import { accountStore, owner } from '../subscription/people.js';
import { legacyVersionStore, workspaceStore, usingSandboxStorage } from '../subscription/workspace-store.js';
import { enqueueBuild } from '../subscription/queue.js';
import { readPartsFile, readTriangles, singlePart } from '../src/bambu-file.js';
import { printLikeUpload } from '../subscription/print-copy.js';
import { readPalette } from '../src/parts.js';
import { chatPath, isId, readWorkspaceChat, removePhotos, saveChat, startBuild, resumeBuild, recoverBuild, stopBuild } from '../subscription/workspace.js';

export async function handleWorkspace(request, response, {
  store: allWork = workspaceStore, enqueue: enqueueFor = enqueueBuild, legacyStore: oldWork = legacyVersionStore,
  secret = process.env.PRINTLAB_OWNER_CODE,
} = {}) {
  response.setHeader('Cache-Control', 'private, no-store');
  let store;
  let legacyStore;
  let enqueue;
  const references = request.headers['x-printlab-versions'] === 'refs';
  const clientChat = async chat => references ? compactChat(store, chat) : expandChat(store, chat, legacyStore);
  const json = (status, data) => response.status(status).json(data);
  // Model files and saved versions are named by their contents, so they never change.
  const keep = () => response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  const loadChat = async id => {
    const path = chatPath(id);
    const record = await store.read(path);
    const chat = await recoverBuild(store, enqueue, record?.data ?? null);
    const presented = await clientChat(chat);
    if (references && record && chat === record.data && presented !== chat) await store.write(path, presented, record.etag);
    return presented;
  };
  try {
    const who = await whoIs(request.headers, { secret, store: allWork });
    if (!who) return json(401, { error: 'Sign in to your PrintLab workspace first.' });
    if (!allWork) return json(503, { error: 'Cloud history is unavailable.' });
    // Links to files carry no header. Everything the page itself asks for does.
    if ((request.method === 'POST' || request.headers['x-printlab-account'] !== undefined) && accountMismatch(who, request.headers)) return json(mismatchAnswer.status, mismatchAnswer.payload);
    store = accountStore(allWork, who.account);
    legacyStore = who.account === owner ? oldWork : null;
    enqueue = (id, phase, attempt = 0, step = 0, wait = 0) => enqueueFor(id, phase, attempt, step, wait, who.account);
    if (request.method === 'GET') {
      const params = new URL(request.url, 'https://localhost').searchParams;
      if (params.has('folders')) return json(200, { folders: foldersFrom((await store.read('printlab/folders.json'))?.data?.names ?? []) });
      const photo = params.get('photo');
      if (photo) {
        const [image] = /^[\w-]{1,120}$/.test(photo) ? await loadPhotos(store, [photo]) : [];
        const [, type, data] = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(image ?? '') ?? [];
        if (!data) return json(404, { error: 'This photo is no longer here.' });
        response.setHeader('Content-Type', type);
        keep();
        return await pipeline(Readable.from([Buffer.from(data, 'base64')]), response);
      }
      const asset = params.get('asset');
      if (asset) {
        if (!/^[a-f0-9]{64}$/.test(asset)) return json(400, { error: 'Invalid model file.' });
        const format = params.get('format');
        if (!['3mf', 'stl', 'step', 'png', 'preview.json'].includes(format)) return json(400, { error: 'Invalid file format.' });
        const name = params.get('name')?.match(/^[a-z0-9-]{1,120}$/)?.[0] ?? 'printlab-part';
        if (format === '3mf') {
          // Made on request, because its colors can change without a new shape.
          const colors = readPalette(params.get('colors'));
          const title = params.get('title')?.trim().slice(0, 80) || name;
          const read = async extension => {
            const file = await store.asset(`printlab/assets/${asset}.${extension}`);
            return file?.stream ? new Uint8Array(await new Response(file.stream).arrayBuffer()) : null;
          };
          const pieces = await read('mesh');
          const plain = pieces ? null : await read('stl');
          // A model in several colors is never handed over with its colors missing.
          if (!plain && !pieces || plain && colors.length > 1) return json(404, { error: 'This model file is unavailable.' });
          const parts = pieces ? readPartsFile(pieces) : singlePart(title, readTriangles(plain));
          const file = await printLikeUpload(store, params, { name: title, colors, parts });
          response.setHeader('Content-Type', 'model/3mf');
          response.setHeader('Content-Disposition', `attachment; filename="${name}.3mf"`);
          return await pipeline(Readable.from([Buffer.from(file.buffer)]), response);
        }
        const found = await store.asset(`printlab/assets/${asset}.${format}`);
        if (!found?.stream) return json(404, { error: 'This model file is unavailable.' });
        response.setHeader('Content-Type', format === 'preview.json' ? 'application/json' : format === 'png' ? 'image/png' : 'application/octet-stream');
        keep();
        if (!['png', 'preview.json'].includes(format)) response.setHeader('Content-Disposition', `attachment; filename="${name}.${format}"`);
        return await pipeline(Readable.fromWeb(found.stream), response);
      }
      const version = params.get('version');
      if (version) {
        if (!isVersionId(version)) return json(400, { error: 'Invalid model version.' });
        const design = await readVersionDesign(store, version, legacyStore);
        keep();
        return json(200, { design });
      }
      const id = params.get('id');
      if (id) {
        if (!isId(id)) return json(400, { error: 'Invalid chat.' });
        return json(200, { chat: await loadChat(id), ...(usingSandboxStorage && { storage: 'sandbox' }) });
      }
      const result = await store.paths('printlab/chats/', params.get('cursor') || undefined);
      const ids = result.paths.map(path => path.slice('printlab/chats/'.length, -5));
      if (params.has('chats')) {
        // One request for the whole library. A phone would otherwise wait for one round trip after another.
        const chats = [];
        let unavailable = 0;
        for (let index = 0; index < ids.length; index += 12) {
          for (const found of await Promise.allSettled(ids.slice(index, index + 12).map(loadChat))) {
            if (found.status === 'fulfilled' && found.value) chats.push(found.value);
            else unavailable++;
          }
        }
        return json(200, { chats, unavailable, cursor: result.cursor, ...(usingSandboxStorage && { storage: 'sandbox' }) });
      }
      return json(200, { ids, cursor: result.cursor, ...(usingSandboxStorage && { storage: 'sandbox' }) });
    }
    if (request.method !== 'POST') return json(405, { error: 'Method unavailable.' });
    if (request.headers.origin !== 'https://' + request.headers.host || !request.headers['content-type']?.startsWith('application/json')) return json(403, { error: 'Open PrintLab directly and retry.' });
    const { action } = request.body ?? {};
    if (action === 'folder') {
      const name = folderName(request.body.name);
      if (!name) return json(400, { error: 'Enter a folder name of up to 40 characters.' });
      const result = await updateRecord(store, 'printlab/folders.json', current => ({
        names: foldersFrom(current?.names ?? [], name),
      }));
      return json(200, { folders: result.names });
    }
    if (action === 'version') return json(200, { version: await saveVersion(store, request.body.version) });
    if (action === 'save') return json(200, { chat: await clientChat(await saveChat(store, readWorkspaceChat(request.body.chat))) });
    if (action === 'forget-photos') return json(200, { chat: await clientChat(await removePhotos(store, request.body.chatId)) });
    if (action === 'stop') return json(200, { chat: await clientChat(await stopBuild(store, request.body.chatId, request.body.id)) });
    if (action === 'resume') return json(200, { chat: await clientChat(await resumeBuild(store, enqueue, request.body.chatId, request.body.id)) });
    if (action === 'start') return json(202, { chat: await clientChat(await startBuild(store, enqueue, request.body, legacyStore)) });
    return json(400, { error: 'Unknown workspace action.' });
  } catch (error) {
    if (response.headersSent) return response.destroy(error);
    response.setHeader('Cache-Control', 'private, no-store');
    console.warn(JSON.stringify({ event: 'printlab.workspace.failed', action: request.body?.action, kind: error?.name, code: error?.code, resource: request.url?.includes('version=') ? 'version' : request.url?.includes('asset=') ? 'asset' : undefined }));
    if (request.method === 'GET' && error?.code === 'missing_version') return json(404, { error: error.message });
    if (error?.code === 'no_room_for_tower') return json(409, { error: error.message });
    const known = /^(This chat |Invalid build ID|Add a description|Choose |Grid spacing|The existing design)/.test(error?.message);
    return json(known ? 409 : 503, { error: known ? error.message : 'PrintLab could not save or load the cloud workspace. Please retry.' });
  }
}

export default handleWorkspace;
