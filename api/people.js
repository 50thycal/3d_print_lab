import { noOwnerCookie, describeAccount, whoIs } from '../subscription/access.js';
import { invitePerson, joinWith, listPeople, owner, pausePerson, personCookie, readInvite, renewInvite, signInWith } from '../subscription/people.js';
import { workspaceStore } from '../subscription/workspace-store.js';

/** Signing in with a name, joining with a link, and the owner's list of people. */
export async function handlePeople(request, response, {
  store = workspaceStore, secret = process.env.PRINTLAB_OWNER_CODE, now = Math.floor(Date.now() / 1000),
} = {}) {
  response.setHeader('Cache-Control', 'private, no-store');
  const json = (status, data) => response.status(status).json(data);
  if (request.method !== 'POST') return json(405, { error: 'Method unavailable.' });
  if (request.headers.origin !== 'https://' + request.headers.host || !request.headers['content-type']?.startsWith('application/json')) return json(403, { error: 'Open PrintLab directly and retry.' });
  if (!secret || secret.length < 24 || !store) return json(503, { error: 'Sign-in is unavailable on this deployment.' });
  const { action, name, password, token, id } = request.body ?? {};
  const enter = record => {
    // One browser, one account.
    response.setHeader('Set-Cookie', [personCookie(record, secret, now), noOwnerCookie]);
    const person = { id: record.id, name: record.name };
    return json(200, { available: true, cloud: true, ...describeAccount({ account: record.id, person }) });
  };
  try {
    if (action === 'invited') return json(200, await readInvite(store, token, now));
    if (action === 'join') return enter(await joinWith(store, token, password, now));
    if (action === 'sign-in') return enter(await signInWith(store, name, password, now));
    const who = await whoIs(request.headers, { secret, store, now });
    if (who?.account !== owner) return json(who ? 403 : 401, { error: 'Only the owner of this PrintLab can do that.' });
    if (action === 'list') return json(200, { people: await listPeople(store, now) });
    if (action === 'invite') return json(200, await invitePerson(store, name, now));
    if (action === 'renew') return json(200, await renewInvite(store, id, now));
    if (action === 'pause' || action === 'resume') return json(200, { person: await pausePerson(store, id, action === 'pause', now) });
    return json(400, { error: 'Unknown action.' });
  } catch (error) {
    if (error.plain) return json(error.status, { error: error.message });
    console.warn(JSON.stringify({ event: 'printlab.people.failed', action, kind: error?.name, code: error?.code }));
    return json(503, { error: 'PrintLab could not do that just now. Try again.' });
  }
}

export default (request, response) => handlePeople(request, response);
