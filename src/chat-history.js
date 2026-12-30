import { readChatHistory, validateDesign } from './spec.js';
import { readModelColor } from './model-color.js';

import { chatFolder, foldersFrom } from './folders.js';

import { workspaceKey } from './account.js';

export function newChat(folder = '') {
  return {
    id: crypto.randomUUID(),
    folder,
    messages: [],
    versions: [],
    selected: -1,
    draft: '',
    measurement: '',
    updated: Date.now(),
  };
}

export function chatTitle(chat) {
  if (typeof chat.title === 'string' && chat.title.trim()) return chat.title.trim().slice(0, 80);
  const named = chat.versions.filter(version => version.design?.name || version.name);
  // A test print is named after the part, so it only lends its name until there is one.
  const firstModel = named.find(version => !version.test);
  const firstMessage = chat.messages.find(message => message.role === 'user')?.text;
  const subject = (firstModel?.design?.name || firstModel?.name || firstMessage?.split('\n')[0] || '').trim()
    .replace(/^(?:(?:please|alright|all right|okay|ok)[, ]+)*(?:(?:can|could|would) you )?(?:(?:make|create|build|design|model|generate|print|give)(?: me)? |I (?:want|need)(?: to (?:make|create|build|design|model|print))? )/i, '')
    .replace(/^(?:a|an|the) /i, '')
    .split(/(?:[.!?;](?=\s|$)|,?\s+(?:using|for this|from (?:the|this) (?:photo|image))\b)/i)[0]
    .trim();
  const concise = subject.replace(/ (?:prototype|concept|test)$/i, '') || subject;
  const words = concise.split(/\s+/).slice(0, 5).join(' ').replace(/(?: (?:a|an|the|about|with|and|of|for|that|to|in|on|at))+$/i, '').split(' ');
  const title = words.map((word, index) => index && word !== word.toLowerCase() ? word : word.replace(/^\p{Ll}/u, ch => ch.toUpperCase())).join(' ');
  return title.slice(0, 48).trimEnd() || 'Untitled project';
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

export function loadWorkspace(storage, key = workspaceKey()) {
  const saved = readJSON(storage, key);
  if (saved?.chats && Array.isArray(saved.chats)) {
    return {
      active: saved.active,
      folders: foldersFrom(Array.isArray(saved.folders) ? saved.folders : []),
      chats: saved.chats.filter(chat => chat?.id && Array.isArray(chat.messages) && Array.isArray(chat.versions)),
    };
  }

  const chat = newChat('test');
  // The oldest format had one library per browser, which was the owner's.
  if (key !== workspaceKey('owner')) return { active: null, folders: foldersFrom(), chats: [] };
  try { chat.messages = readChatHistory(readJSON(storage, 'printlab-chat-v1') || []); } catch { /* Recover the model independently. */ }
  try {
    const legacy = validateDesign(readJSON(storage, 'printlab-draft-v1'));
    if (legacy.features.length) addVersion(chat, legacy);
  } catch { /* No valid legacy model. */ }
  return { active: chat.id, folders: foldersFrom(), chats: chat.messages.length || chat.versions.length ? [chat] : [] };
}

export function saveWorkspace(storage, workspace, chat, key = workspaceKey()) {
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
  if (chat.messages.length || chat.versions.length || chat.draft || chat.measurement || chat.pending || chat.prototype || chat.modelColor) chats.unshift(chat);
  workspace.chats = chats.sort((a, b) => b.updated - a.updated);
  workspace.active = chat.id;
  workspace.folders = foldersFrom(workspace.folders ?? [], Array.isArray(stored?.folders) ? stored.folders : []);
  storage.setItem(key, JSON.stringify(workspace));
}


// A backup remains importable when a cloud version cannot be read.
export async function prepareWorkspaceBackup(workspace, loadVersion) {
  const snapshot = structuredClone(workspace);
  const references = new Map();
  for (const chat of snapshot.chats) {
    for (const version of chat.versions) {
      if (!version.design && /^[a-f0-9]{64}$/.test(version.ref)) {
        if (!references.has(version.ref)) references.set(version.ref, []);
        references.get(version.ref).push(version);
      }
    }
  }
  const batches = [...references];
  for (let index = 0; index < batches.length; index += 4) {
    await Promise.all(batches.slice(index, index + 4).map(async ([ref, versions]) => {
      try {
        const design = validateDesign(await loadVersion(ref));
        for (const version of versions) version.design = design;
      } catch { /* Record each unresolved version with its original position below. */ }
    }));
  }

  const unavailableVersions = [];
  for (const chat of snapshot.chats) {
    const original = chat.versions;
    const surviving = new Map();
    chat.versions = [];
    function nearestAvailable(index) {
      while (Number.isInteger(index) && index >= 0 && index < original.length) {
        if (surviving.has(index)) return surviving.get(index);
        const parent = original[index]?.parent;
        if (!Number.isInteger(parent) || parent >= index) break;
        index = parent;
      }
      return -1;
    }
    for (const [index, version] of original.entries()) {
      if (!version.design) {
        unavailableVersions.push({ chatId: chat.id, title: chatTitle({ ...chat, versions: original }), version: index + 1, name: version.name });
        continue;
      }
      const { ref, name, ...portable } = version;
      surviving.set(index, chat.versions.length);
      chat.versions.push({ ...portable, parent: version.parent < index ? nearestAvailable(version.parent) : -1 });
    }
    const previousSelection = chat.selected;
    chat.selected = nearestAvailable(previousSelection);
    if (previousSelection >= 0 && chat.selected < 0 && chat.versions.length) chat.selected = chat.versions.length - 1;
    chat.messages = chat.messages.map(message => {
      if (!Number.isInteger(message.version)) return message;
      const { version, ...text } = message;
      return surviving.has(version) ? { ...text, version: surviving.get(version) } : text;
    });
  }
  return { ...snapshot, unavailableVersions };
}

export function exportWorkspace(workspace, date = new Date()) {
  return JSON.stringify({
    format: 'printlab-chat-archive',
    version: 1,
    exportedAt: date.toISOString(),
    activeChat: workspace.active,
    ...(workspace.unavailableVersions?.length && { unavailableVersions: workspace.unavailableVersions }),
    folders: foldersFrom(workspace.folders ?? []),
    chats: workspace.chats.map(chat => ({
      id: chat.id,
      title: chatTitle(chat),
      ...(chat.title && { customTitle: chat.title }),
      folder: chatFolder(chat),
      updated: chat.updated,
      messages: chat.messages,
      versions: chat.versions,
      selected: chat.selected,
      draft: chat.draft,
      measurement: chat.measurement,
      ...(chat.prototype && { prototype: true }),
      ...(readModelColor(chat.modelColor) && { modelColor: readModelColor(chat.modelColor) }),
    })),
  }, null, 2);
}

export function importWorkspace(raw) {
  const archive = JSON.parse(raw);
  if (archive?.format !== 'printlab-chat-archive' || archive.version !== 1 || !Array.isArray(archive.chats) ||
      !archive.chats.length) throw new Error('Choose a PrintLab chat backup JSON file.');
  // An incomplete backup restores as a copy so it cannot replace an intact original.
  const incomplete = new Set(Array.isArray(archive.unavailableVersions) ? archive.unavailableVersions.map(item => item?.chatId) : []);
  const chats = archive.chats.map(chat => {
    if (typeof chat?.id !== 'string' || !/^[\w-]{1,80}$/.test(chat.id) || !Array.isArray(chat.messages) ||
        !Array.isArray(chat.versions) || !Number.isInteger(chat.selected) ||
        chat.selected < -1 || chat.selected >= chat.versions.length) throw new Error('The backup contains an invalid chat.');
    return {
      id: incomplete.has(chat.id) ? crypto.randomUUID() : chat.id, updated: Number.isFinite(chat.updated) ? chat.updated : Date.now(),
      draft: typeof chat.draft === 'string' ? chat.draft.slice(0, 4000) : '',
      measurement: typeof chat.measurement === 'string' ? chat.measurement.slice(0, 500) : '',
      ...(typeof chat.customTitle === 'string' && { title: chat.customTitle.trim().slice(0, 80) }),
      ...(readModelColor(chat.modelColor) && { modelColor: readModelColor(chat.modelColor) }),
      prototype: chat.prototype === true, selected: chat.selected, folder: chatFolder(chat),
      messages: chat.messages.filter(item => ['assistant', 'user'].includes(item?.role) && typeof item.text === 'string'),
      versions: chat.versions.map((version, index) => ({
        design: validateDesign(version.design), parent: Number.isInteger(version.parent) && version.parent >= -1 && version.parent < index ? version.parent : -1,
        dimensionReport: Array.isArray(version.dimensionReport) ? version.dimensionReport : [],
        ...(/^[a-f0-9]{64}$/.test(version.asset) && { asset: version.asset }),
      })),
    };
  });
  return { chats, folders: foldersFrom(Array.isArray(archive.folders) ? archive.folders : []) };
}
