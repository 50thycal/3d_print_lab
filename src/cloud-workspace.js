async function workspaceRequest(query = '', body) {
  const response = await fetch('/api/workspace' + query, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : { cache: 'no-store' });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'Could not reach the PrintLab workspace.');
  return data;
}

export const modelFile = (asset, format) => `/api/workspace?asset=${asset}&format=${format}`;
export const cloudWorkspace = {
  status: async id => (await workspaceRequest('?id=' + encodeURIComponent(id))).chat,
  save: async chat => (await workspaceRequest('', { action: 'save', chat })).chat,
  start: async (id, chat, input, planning) => (await workspaceRequest('', { action: 'start', id, chat, input, planning })).chat,
  resume: async (chatId, id) => (await workspaceRequest('', { action: 'resume', chatId, id })).chat,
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
