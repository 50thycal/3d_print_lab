import { validateCadDesign } from '../src/cad-spec.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readDesignInput } from '../src/design-input.js';
import { noPersonCookie, owner as ownerAccount, personSession } from './people.js';

const cookieName = '__Host-printlab-owner';
const maxAge = 30 * 24 * 60 * 60;
const cookie = (value, age) => `${cookieName}=${value}; Max-Age=${age}; Path=/; Secure; HttpOnly; SameSite=Strict`;
const signature = (body, secret) => createHmac('sha256', secret).update('printlab-owner:' + body).digest('base64url');

function matches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const digest = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function ownerSession(header, secret, now) {
  const token = typeof header === 'string' && header.split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const match = token && /^(\d{1,12}\.[\w-]{22})\.([\w-]{43})$/.exec(token);
  if (!match) return false;
  return Number(match[1].split('.')[0]) > now && matches(match[2], signature(match[1], secret));
}

/** Who this browser is signed in as: the account their work belongs to, or null for a guest. */
export async function whoIs(headers, { secret, store, now = Math.floor(Date.now() / 1000) }) {
  if (!secret || secret.length < 24) return null;
  if (ownerSession(headers.cookie, secret, now)) return { account: ownerAccount };
  const person = await personSession(headers.cookie, { secret, store, now });
  return person && { account: person.id, person };
}

/** What the page is told about the account. */
export const describeAccount = who => ({ owner: who?.account === ownerAccount, signedIn: Boolean(who), ...(who?.person && { person: who.person }) });

// A page that was opened by one person must not save into the library of the next one to sign in on the same browser.
export const accountMismatch = (who, headers) => (headers['x-printlab-account'] ?? ownerAccount) !== who.account;
export const mismatchAnswer = { status: 409, payload: { code: 'other_account', error: 'Someone else signed in on this browser. Reload the page.' } };

export async function handleSubscription(request, { secret, store, now = Math.floor(Date.now() / 1000), call, compile, onProgress } = {}) {
  const { method, body, headers } = request;
  if (!['GET', 'POST'].includes(method)) return { status: 405, payload: { error: 'Method unavailable.' } };
  const who = await whoIs(headers, { secret, store, now });
  if (method === 'GET' && !who) {
    return { status: 200, payload: { available: Boolean(secret), ...describeAccount(null) } };
  }
  if (!secret) return { status: 503, payload: { error: 'ChatGPT subscription sign-in is unavailable on this deployment.' } };
  if (method === 'POST' && (headers.origin !== 'https://' + headers.host ||
      !headers['content-type']?.startsWith('application/json'))) {
    return { status: 403, payload: { error: 'Open PrintLab directly and retry.' } };
  }
  const action = method === 'GET' ? 'status' : body?.action;
  if (action === 'unlock') {
    if (!matches(body.code, secret)) return { status: 401, payload: { error: 'The PrintLab owner code is incorrect.' } };
    const record = `${now + maxAge}.${randomBytes(16).toString('base64url')}`;
    return {
      status: 200, payload: { available: true, ...describeAccount({ account: ownerAccount }), connected: false },
      setCookie: [cookie(record + '.' + signature(record, secret), maxAge), noPersonCookie],
    };
  }
  if (!who) return { status: 401, payload: { error: 'Sign in under Settings first.' } };
  if (action === 'lock') {
    return { status: 200, payload: { available: true, ...describeAccount(null) }, setCookie: [cookie('', 0), noPersonCookie] };
  }
  if (method === 'POST' && accountMismatch(who, headers)) return mismatchAnswer;
  const allowed = method === 'GET' ? ['status'] : ['connect', 'cancel', 'disconnect', 'generate', 'compile'];
  if (!allowed.includes(action)) return { status: 400, payload: { error: 'Unknown ChatGPT action.' } };
  let input;
  if (action === 'generate') {
    try { input = readDesignInput(body.input); }
    catch (error) { return { status: 400, payload: { error: error.message } }; }
  }
  if (action === 'compile') {
    let design;
    try { design = validateCadDesign(body.design); }
    catch (error) { return { status: 400, payload: { error: error.message } }; }
    const selected = body.featureIndex ?? null;
    if (selected !== null && (!Number.isInteger(selected) || selected < 0 || selected >= design.operations.length)) {
      return { status: 400, payload: { error: 'Choose a valid CAD feature.' } };
    }
    try {
      if (body.tolerant !== true) return await compile(design, selected, { account: who.account, lastPass: body.lastPass === true });
      const { status, payload: { render: _render, ...payload } } = await compile(design, null, { account: who.account, tolerant: true, lastPass: body.lastPass === true });
      return { status, payload };
    }
    catch (error) {
      console.warn('PrintLab CAD worker unavailable', { kind: error?.code ?? error?.name, message: error?.message });
      return { status: 503, payload: { error: 'The CadQuery worker is temporarily unavailable. Try again.' } };
    }
  }
  try {
    const result = await call(action, input, onProgress, { account: who.account });
    return {
      status: result.status,
      payload: result.status === 200 && action !== 'generate'
        ? { ...result.payload, available: true, ...describeAccount(who) } : result.payload,
    };
  } catch (error) {
    console.warn('PrintLab subscription worker unavailable', { action, stage: error?.stage, kind: error?.code ?? error?.name, status: error?.status, detail: error?.detail, message: error?.message?.startsWith('The ChatGPT worker') ? error.message : undefined });
    return { status: 503, payload: { error: 'The ChatGPT worker is temporarily unavailable. Try again in a moment.' } };
  }
}


export const noOwnerCookie = cookie('', 0);
