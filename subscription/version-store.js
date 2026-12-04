import { createHash } from 'node:crypto';
import { validateDesign } from '../src/spec.js';

export const isVersionId = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const versionPath = ref => `printlab/versions/${ref}.json`;

export async function readVersionDesign(store, ref, legacyStore) {
  if (!isVersionId(ref)) throw new Error('Invalid model version.');
  const path = versionPath(ref);
  const found = await store.read(path) ?? await legacyStore?.read(path, { immutable: true });
  if (!found) throw Object.assign(new Error('This saved model version is unavailable.'), { code: 'missing_version' });
  return found.data;
}

export async function saveVersion(store, version) {
  if (!version?.design) {
    if (!isVersionId(version?.ref)) throw new Error('Invalid model version.');
    return version;
  }
  const design = validateDesign(version.design);
  const ref = createHash('sha256').update(JSON.stringify(design)).digest('hex');
  const path = versionPath(ref);
  if (!await store.read(path)) await store.write(path, design);
  const { design: _design, ...metadata } = version;
  return { ...metadata, ref, name: design.name };
}

export async function compactChat(store, chat) {
  if (!chat?.versions.some(version => version.design)) return chat;
  const versions = [];
  // Bound concurrent Blob requests for old archives with many inline designs.
  for (let index = 0; index < chat.versions.length; index += 6) {
    versions.push(...await Promise.all(chat.versions.slice(index, index + 6).map(version => saveVersion(store, version))));
  }
  return { ...chat, versions };
}

export async function expandChat(store, chat, legacyStore) {
  if (!chat?.versions.some(version => version.ref)) return chat;
  const versions = await Promise.all(chat.versions.map(async ({ ref, name, ...version }) =>
    ref ? { ...version, design: await readVersionDesign(store, ref, legacyStore) } : version));
  return { ...chat, versions };
}
