export function folderName(value) {
  if (typeof value !== 'string') return '';
  const name = value.trim().replace(/\s+/g, ' ');
  return name.length <= 40 ? name : '';
}

export function chatFolder(chat) {
  return chat?.folder === undefined ? 'test' : folderName(chat.folder);
}

export function foldersFrom(...groups) {
  const names = new Map([['test', 'test']]);
  for (const name of groups.flat().map(folderName).filter(Boolean)) {
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}
