async function workspaceRequest(query = '', body) {
  const headers = { 'X-PrintLab-Versions': 'refs' };
  const response = await fetch('/api/workspace' + query, body ? {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache: 'no-store', headers });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Could not reach the PrintLab workspace.');
  return data;
}

const storedDesigns = new WeakMap();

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
    versions.push({ ...metadata, ref, name });
  }
  return { ...chat, versions };
}

export const modelFile = (asset, format) => `/api/workspace?asset=${asset}&format=${format}`;
export const cloudWorkspace = {
  status: async id => (await workspaceRequest('?id=' + encodeURIComponent(id))).chat,
  save: async chat => (await workspaceRequest('', { action: 'save', chat: await prepareChat(chat) })).chat,
  start: async (id, chat, input, planning) => (await workspaceRequest('', { action: 'start', id, chat: await prepareChat(chat), input: { ...input, previous: null }, planning })).chat,
  stop: async (chatId, id) => (await workspaceRequest('', { action: 'stop', chatId, id })).chat,
  resume: async (chatId, id) => (await workspaceRequest('', { action: 'resume', chatId, id })).chat,
  version: async ref => (await workspaceRequest('?version=' + encodeURIComponent(ref))).design,
  preview: asset => workspaceRequest('?asset=' + asset + '&format=preview.json'),
  async list() {
    let cursor;
    const chats = [];
    do {
      const page = await workspaceRequest(cursor ? '?cursor=' + encodeURIComponent(cursor) : '');
      for (let index = 0; index < page.ids.length; index += 8) {
        chats.push(...await Promise.all(page.ids.slice(index, index + 8).map(cloudWorkspace.status)));
      }
      cursor = page.cursor;
    } while (cursor);
    return chats.filter(Boolean);
  },
};
