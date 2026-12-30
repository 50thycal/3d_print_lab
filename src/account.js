// Whose library this browser shows. The owner's projects stay under the name they always had.
// Everyone else gets a place of their own, so one person's projects never end up in another person's library.

const key = 'printlab-account';
export const accountOf = state => state?.person?.id ?? 'owner';

export function readAccount(storage) {
  try {
    const saved = JSON.parse(storage.getItem(key));
    if (/^p[a-z0-9]{12}$/.test(saved?.id)) return { id: saved.id, name: String(saved.name ?? '').slice(0, 40) };
  } catch { /* No one else signed in here. */ }
  return { id: 'owner', name: '' };
}

export function rememberAccount(storage, person) {
  if (person) storage.setItem(key, JSON.stringify({ id: person.id, name: person.name }));
  else storage.removeItem(key);
}

let current = { id: 'owner', name: '' };
try { current = readAccount(localStorage); } catch { /* Not in a browser, or storage is off. */ }
export const account = () => current;
/** Every request says which library the page is showing. The server refuses it when someone else has signed in since. */
export const accountHeader = () => ({ 'X-PrintLab-Account': current.id });
export const workspaceKey = (id = current.id) => 'printlab-workspace-v1' + (id === 'owner' ? '' : ':' + id);
