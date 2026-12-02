import { readChatHistory, validateDesign } from './spec.js';

const key = 'printlab-workspace-v1';

export function newChat() {
  return {
    id: crypto.randomUUID(),
    messages: [],
    versions: [],
    selected: -1,
    draft: '',
    measurement: '',
    updated: Date.now(),
  };
}

export function chatTitle(chat) {
  const firstMessage = chat.messages.find(message => message.role === 'user')?.text;
  const title = firstMessage?.split('\n')[0] || chat.versions[0]?.design.name || 'Untitled chat';
  return title.length > 58 ? title.slice(0, 57) + '…' : title;
}

export function addVersion(chat, design, dimensionReport) {
  const current = chat.versions[chat.selected];
  if (current && JSON.stringify(current.design) === JSON.stringify(design)) {
    if (dimensionReport?.length) current.dimensionReport = dimensionReport;
    return chat.selected;
  }
  chat.versions.push({ design, parent: chat.selected, ...(dimensionReport?.length && { dimensionReport }) });
  chat.selected = chat.versions.length - 1;
  return chat.selected;
}

function readJSON(storage, name) {
  try { return JSON.parse(storage.getItem(name)); }
  catch { return null; }
}

export function loadWorkspace(storage) {
  const saved = readJSON(storage, key);
  if (saved?.chats && Array.isArray(saved.chats)) {
    return {
      active: saved.active,
      chats: saved.chats.filter(chat => chat?.id && Array.isArray(chat.messages) && Array.isArray(chat.versions)),
    };
  }

  const chat = newChat();
  try { chat.messages = readChatHistory(readJSON(storage, 'printlab-chat-v1') || []); } catch { /* Recover the model independently. */ }
  try {
    const legacy = validateDesign(readJSON(storage, 'printlab-draft-v1'));
    if (legacy.features.length) addVersion(chat, legacy);
  } catch { /* No valid legacy model. */ }
  return { active: chat.id, chats: chat.messages.length || chat.versions.length ? [chat] : [] };
}

export function saveWorkspace(storage, workspace, chat) {
  const stored = readJSON(storage, key);
  // Retain independent chats saved in another tab since this tab opened.
  const chatsById = new Map(workspace.chats.map(item => [item.id, item]));
  if (Array.isArray(stored?.chats)) {
    for (const item of stored.chats) {
      if (item?.id && (!chatsById.has(item.id) || item.updated > chatsById.get(item.id).updated)) {
        chatsById.set(item.id, item);
      }
    }
  }
  chatsById.delete(chat.id);
  const chats = [...chatsById.values()];
  if (chat.messages.length || chat.versions.length || chat.draft || chat.measurement) chats.unshift(chat);
  workspace.chats = chats.sort((a, b) => b.updated - a.updated);
  workspace.active = chat.id;
  storage.setItem(key, JSON.stringify(workspace));
}

export function exportWorkspace(workspace, date = new Date()) {
  return JSON.stringify({
    format: 'printlab-chat-archive',
    version: 1,
    exportedAt: date.toISOString(),
    activeChat: workspace.active,
    chats: workspace.chats.map(chat => ({
      id: chat.id,
      title: chatTitle(chat),
      updated: chat.updated,
      messages: chat.messages,
      versions: chat.versions,
      selected: chat.selected,
      draft: chat.draft,
      measurement: chat.measurement,
      ...(chat.prototype && { prototype: true }),
    })),
  }, null, 2);
}
