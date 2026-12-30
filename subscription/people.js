// People the owner lets in. Each has a name and password of their own, and a library and a ChatGPT sign-in of their own.
// The owner stays what they always were: one code, and the files at the paths they were always at.

import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { updateRecord } from './private-store.js';

export const owner = 'owner';
const derive = promisify(scrypt);
const cookieName = '__Host-printlab-person';
const day = 24 * 60 * 60;
const signedInFor = 30 * day;
const inviteFor = 7 * day;
const maxTries = 8;
const lockedFor = 15 * 60;
export const leastPassword = 10;

export const isPersonId = value => typeof value === 'string' && /^p[a-z0-9]{12}$/.test(value);
const recordPath = id => `printlab/members/${id}.json`;
const hash = value => createHash('sha256').update(value).digest('base64url');
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const newId = () => 'p' + Array.from(randomBytes(12), byte => 'abcdefghijklmnopqrstuvwxyz0123456789'[byte % 36]).join('');
const refuse = (message, status = 400) => { throw Object.assign(new Error(message), { status, plain: true }); };

export function personName(value) {
  const name = typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/g, ' ') : '';
  return name.length >= 2 && name.length <= 40 && /^[\p{L}\p{N}][\p{L}\p{N} .'’-]*$/u.test(name) ? name : '';
}
const nameKey = name => personName(name).toLowerCase();

/**
 * The saved work of one account. The owner has the store itself. Everyone else has a folder of their own in it,
 * and no path they ask for can lead out of that folder.
 */
export function accountStore(store, account) {
  if (account === owner || !store) return store;
  if (!isPersonId(account)) throw new Error('Unknown PrintLab account.');
  const own = `printlab/people/${account}/`;
  const inside = path => {
    if (typeof path !== 'string' || !path.startsWith('printlab/') || path.split('/').includes('..')) throw new Error('Invalid workspace path.');
    return own + path.slice('printlab/'.length);
  };
  return {
    read: (path, options) => store.read(inside(path), options),
    write: (path, data, etag) => store.write(inside(path), data, etag),
    remove: path => store.remove(inside(path)),
    asset: path => store.asset(inside(path)),
    writeAsset: (path, bytes, type) => store.writeAsset(inside(path), bytes, type),
    async paths(prefix, cursor) {
      const page = await store.paths(inside(prefix), cursor);
      return { ...page, paths: page.paths.map(path => 'printlab/' + path.slice(own.length)) };
    },
  };
}

/** Workers of one account. Without an account nothing runs, so nobody can end up on another person's sign-in. */
export function accountSuffix(account) {
  if (account === owner) return '';
  if (!isPersonId(account)) throw new Error('Unknown PrintLab account.');
  return '-' + account;
}

const stateOf = (record, now) => record.paused ? 'paused' : record.password ? 'joined' : record.invite?.expires > now ? 'invited' : 'expired';
const shown = (record, now) => ({ id: record.id, name: record.name, state: stateOf(record, now), ...(record.joined && { joined: record.joined }) });

async function everyone(store) {
  const records = [];
  let cursor;
  do {
    const page = await store.paths('printlab/members/', cursor);
    records.push(...(await Promise.all(page.paths.map(path => store.read(path)))).flatMap(found => found?.data ? [found.data] : []));
    cursor = page.cursor;
  } while (cursor);
  return records;
}

export async function listPeople(store, now) {
  return (await everyone(store)).map(record => shown(record, now)).sort((a, b) => a.name.localeCompare(b.name));
}

function newInvite(id, now) {
  const secret = randomBytes(24).toString('base64url');
  return { token: `${id}.${secret}`, invite: { hash: hash(secret), expires: now + inviteFor } };
}

/** Make room for someone. The link is shown once and works once. */
export async function invitePerson(store, value, now) {
  const name = personName(value);
  if (!name) refuse('Enter a first name of 2 to 40 letters.');
  if ((await everyone(store)).some(record => nameKey(record.name) === nameKey(name))) refuse(`${name} is already on your list. Use “New link” there.`, 409);
  const id = newId();
  const { token, invite } = newInvite(id, now);
  const record = { id, name, created: now, session: 0, invite };
  if (!await store.write(recordPath(id), record)) refuse('That did not work. Try again.', 503);
  return { token, person: shown(record, now) };
}

const change = async (store, id, modify) => {
  if (!isPersonId(id)) refuse('This person is not on your list.', 404);
  const record = await updateRecord(store, recordPath(id), current => current ? modify(current) : refuse('This person is not on your list.', 404));
  remembered.delete(id);
  return record;
};

/** A new link lets the same person pick a new password. Their library stays. The old password works until then. */
export async function renewInvite(store, id, now) {
  const { token, invite } = newInvite(id, now);
  const record = await change(store, id, current => ({ ...current, invite }));
  return { token, person: shown(record, now) };
}

/** Nothing is deleted. A paused person is signed out everywhere and gets back in when the pause ends. */
export async function pausePerson(store, id, paused, now) {
  return shown(await change(store, id, ({ paused: _paused, ...current }) => paused ? { ...current, paused: true, session: current.session + 1 } : current), now);
}

async function invited(store, token, now) {
  const [id, secret, more] = typeof token === 'string' ? token.split('.') : [];
  const record = isPersonId(id) && secret && more === undefined ? (await store.read(recordPath(id)))?.data : null;
  if (!record?.invite || !same(record.invite.hash, hash(secret)) || record.invite.expires <= now) refuse('This link has been used or has run out. Ask for a new one.', 410);
  if (record.paused) refuse('This sign-in is paused.', 403);
  return record;
}

export async function readInvite(store, token, now) {
  return { name: (await invited(store, token, now)).name };
}

async function passwordRecord(password) {
  if (typeof password !== 'string' || password.length < leastPassword || password.length > 200) refuse(`Pick a password of at least ${leastPassword} characters.`);
  const salt = randomBytes(16).toString('base64url');
  return { salt, key: (await derive(password.normalize('NFC'), salt, 32)).toString('base64url') };
}
const samePassword = async (record, password) => same(record.key, (await derive(password.normalize('NFC'), record.salt, 32)).toString('base64url'));

export async function joinWith(store, token, password, now) {
  const { id, invite } = await invited(store, token, now);
  const made = await passwordRecord(password);
  // Two people with the same link: only the first one gets in.
  return change(store, id, current => {
    if (current.invite?.hash !== invite.hash || current.paused) refuse('This link has been used or has run out. Ask for a new one.', 410);
    const { invite: _invite, tries: _tries, ...kept } = current;
    return { ...kept, password: made, joined: current.joined ?? now, session: current.session + 1 };
  });
}

const nobody = { salt: 'nobody', key: '' };
export async function signInWith(store, name, password, now) {
  const wrong = () => refuse('That name and password don’t match.', 401);
  if (typeof password !== 'string' || !password || password.length > 200) wrong();
  const record = (await everyone(store)).find(item => item.password && nameKey(item.name) === nameKey(name));
  if (!record) {
    await samePassword(nobody, password);
    wrong();
  }
  if (record.tries?.until > now) refuse('Too many tries. Wait 15 minutes, or ask for a new link.', 429);
  if (!await samePassword(record.password, password)) {
    await change(store, record.id, current => {
      const count = (current.tries?.until ? 0 : current.tries?.count ?? 0) + 1;
      return { ...current, tries: { count, ...(count >= maxTries && { until: now + lockedFor }) } };
    });
    wrong();
  }
  if (record.paused) refuse('This sign-in is paused.', 403);
  if (!record.tries) return record;
  return change(store, record.id, ({ tries: _tries, ...current }) => current);
}

// --- The signed-in browser ------------------------------------------------------------------

const cookie = (value, age) => `${cookieName}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Strict`;
const signature = (body, secret) => createHmac('sha256', secret).update('printlab-person:' + body).digest('base64url');
export const personCookie = (record, secret, now) => {
  const body = `${record.id}.${record.session}.${now + signedInFor}.${randomBytes(12).toString('base64url')}`;
  return cookie(`${body}.${signature(body, secret)}`, signedInFor);
};
export const noPersonCookie = cookie('', 0);

// A page load asks many things at once. One look at the record serves them all.
const remembered = new Map();
const rememberFor = 15;

export async function personSession(header, { secret, store, now }) {
  const token = typeof header === 'string' && header.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const match = token && /^((p[a-z0-9]{12})\.(\d{1,9})\.(\d{1,12})\.[\w-]{16})\.([\w-]{43})$/.exec(token);
  if (!match || !store || Number(match[4]) <= now || !same(match[5], signature(match[1], secret))) return null;
  const id = match[2];
  let known = remembered.get(id);
  if (!known || known.store !== store || Math.abs(now - known.at) >= rememberFor) {
    known = { store, at: now, record: (await store.read(recordPath(id)))?.data };
    remembered.set(id, known);
  }
  const { record } = known;
  return record?.password && !record.paused && record.session === Number(match[3]) ? { id, name: record.name } : null;
}
