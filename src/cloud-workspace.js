import { accountHeader } from './account.js';

async function workspaceRequest(query = '', body, signal = AbortSignal.timeout(body ? 60_000 : 25_000), cache = 'no-store') {
  const headers = { 'X-PrintLab-Versions': 'refs', ...accountHeader() };
  const response = await fetch('/api/workspace' + query, body ? {
    method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache, headers, signal });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw Object.assign(new Error(data?.error || 'Could not reach the PrintLab workspace.'), { status: response.status });
  return data;
}

const storedDesigns = new WeakMap();
const recentVersions = new Map();

function rememberVersion(ref, design) {
  recentVersions.delete(ref);
  recentVersions.set(ref, design);
  if (recentVersions.size > 24) recentVersions.delete(recentVersions.keys().next().value);
  return design;
}

async function prepareChat(chat) {
  const versions = [];
  for (const version of chat.versions) {
    if (!version.design) {
      versions.push(version);
      continue;
    }
    if (!storedDesigns.has(version.design)) {
      const saved = workspaceRequest('', { action: 'version', version }).then(data => data.version);
      storedDesigns.set(version.design, saved);
      saved.catch(() => storedDesigns.delete(version.design));
    }
    const { ref, name } = await storedDesigns.get(version.design);
    const { design, ...metadata } = version;
    rememberVersion(ref, design);
    versions.push({ ...metadata, ref, name });
  }
  return { ...chat, versions };
}

export const modelFile = (asset, format) => `/api/workspace?asset=${asset}&format=${format}`;
export const cloudWorkspace = {
  folders: async () => (await workspaceRequest('?folders')).folders,
  addFolder: async name => (await workspaceRequest('', { action: 'folder', name })).folders,
  status: async id => (await workspaceRequest('?id=' + encodeURIComponent(id))).chat,
  save: async chat => (await workspaceRequest('', { action: 'save', chat: await prepareChat(chat) })).chat,
  start: async (id, chat, input, planning, step, fit) => (await workspaceRequest('', { action: 'start', id, ...(step && { step }), ...(fit && { fit }), chat: await prepareChat(chat), input: { ...input, previous: null }, planning })).chat,
  forgetPhotos: async chatId => (await workspaceRequest('', { action: 'forget-photos', chatId })).chat,
  stop: async (chatId, id) => (await workspaceRequest('', { action: 'stop', chatId, id })).chat,
  resume: async (chatId, id) => (await workspaceRequest('', { action: 'resume', chatId, id })).chat,
  async version(ref, { signal, cachedOnly } = {}) {
    if (recentVersions.has(ref)) return rememberVersion(ref, recentVersions.get(ref));
    if (cachedOnly) throw new Error('Model version is not cached.');
    const { design } = await workspaceRequest('?version=' + encodeURIComponent(ref), undefined, signal, 'default');
    return rememberVersion(ref, design);
  },
  // Named by its contents, so the browser may keep it.
  preview: asset => workspaceRequest('?asset=' + asset + '&format=preview.json', undefined, undefined, 'default'),
  async list() {
    let cursor;
    let storage;
    let unavailable = 0;
    const chats = [];
    do {
      const page = await workspaceRequest('?chats' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), undefined, AbortSignal.timeout(45_000));
      storage = page.storage;
      chats.push(...page.chats);
      unavailable += page.unavailable;
      cursor = page.cursor;
    } while (cursor);
    return { chats, storage, unavailable };
  },
};
