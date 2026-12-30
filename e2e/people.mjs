// Letting someone in, from the owner's settings to that person's first look at their own library.
import assert from 'node:assert/strict';
import { openLab } from './harness.mjs';

const connected = new Set(['owner']);
const lab = await openLab({
  pictures: 'pictures/people',
  call: async (action, input, progress, { account }) => {
    if (action === 'connect') return { status: 200, payload: { connected: false, login: { code: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' } } };
    if (action === 'status') return { status: 200, payload: { connected: connected.has(account), models: [] } };
    return { status: 200, payload: { reply: 'What should it hold?', design: null, choices: [], checks: [] } };
  },
});
try {
  const owner = await lab.device();
  await lab.ownerSignsIn(owner);
  await owner.locator('#people summary').click();
  await owner.locator('#invite-name').fill('Sam');
  await owner.getByRole('button', { name: 'Make a link' }).click();
  await owner.locator('#invite-ready').waitFor();
  await owner.getByText('Link sent, not opened yet').waitFor();
  await owner.locator('#invite-ready').scrollIntoViewIfNeeded();
  await lab.picture(owner, '1-owner-lets-sam-in');
  const link = /https:\S+/.exec(await owner.locator('#invite-text').inputValue())[0];
  await owner.locator('[data-close="settings"]').click();
  await owner.locator('#description').fill('A private draft of the owner');
  await owner.waitForTimeout(700);

  // The owner's own browser is not taken over by the link.
  const second = await owner.context().newPage();
  await second.goto(link);
  await second.getByText(/open it on their device/).waitFor();
  assert.equal(await second.getByRole('button', { name: 'Continue' }).isDisabled(), true);
  await second.close();

  const sam = await lab.device();
  await sam.goto(link);
  await sam.getByText('Welcome, Sam').waitFor();
  assert.equal(new URL(sam.url()).hash, '#chat');
  await lab.picture(sam, '2-sam-opens-the-link');
  await sam.locator('#join-password').fill('sam builds things');
  await sam.getByRole('button', { name: 'Continue' }).click();
  await sam.getByRole('button', { name: 'Connect ChatGPT' }).waitFor();
  await lab.picture(sam, '3-sam-connects-chatgpt');
  await sam.getByRole('button', { name: 'Connect ChatGPT' }).click();
  await sam.getByText('ABCD-1234').waitFor();
  await lab.picture(sam, '4-the-chatgpt-code');
  connected.add([...lab.store.files.keys()].find(path => path.startsWith('printlab/members/')).slice(17, -5));
  await sam.reload();
  await sam.waitForFunction(() => document.getElementById('open-settings').classList.contains('connected'));
  assert.equal(await sam.locator('#description').inputValue(), '');
  assert.equal(await sam.locator('#account-name').textContent(), 'Sam');
  await sam.locator('#open-settings').click();
  assert.equal(await sam.locator('#people').isVisible(), false);
  await lab.picture(sam, '5-sams-settings');
  await sam.locator('[data-close="settings"]').click();
  await sam.locator('#description').fill('A hook for my hose');
  await sam.waitForTimeout(900);
  const libraries = () => Object.fromEntries([...lab.store.files].filter(([path]) => path.includes('/chats/')).map(([path, { data }]) => [path.split('/').slice(1, -1).join('/').replace(/p[a-z0-9]{12}/, 'sam'), data.draft]));
  assert.deepEqual(libraries(), { chats: 'A private draft of the owner', 'people/sam/chats': 'A hook for my hose' });

  // Both people on one browser: each still sees only their own.
  await owner.locator('#open-settings').click();
  // Signing out opens the page afresh. The owner's own browser asks for the code first, and a name is one tap away.
  await Promise.all([owner.waitForEvent('load'), owner.getByRole('button', { name: 'Sign out' }).click()]);
  await owner.waitForFunction(() => !document.getElementById('open-settings').classList.contains('connected'));
  await owner.locator('#open-settings').click();
  await owner.locator('#use-name').click();
  await owner.locator('#person-name').waitFor();
  await lab.picture(owner, '6-signing-in-with-a-name');
  await owner.locator('#person-name').fill('sam');
  await owner.locator('#person-password').fill('not his password');
  await owner.locator('#person-form button[type=submit]').click();
  await owner.getByText('That name and password don’t match.').waitFor();
  await owner.locator('#person-password').fill('sam builds things');
  await owner.locator('#person-form button[type=submit]').click();
  await owner.waitForFunction(() => document.getElementById('account-name').textContent === 'Sam');
  await owner.waitForFunction(() => document.getElementById('description').value === 'A hook for my hose');
  assert.equal(await owner.getByText('A private draft').count(), 0);
  assert.deepEqual(libraries(), { chats: 'A private draft of the owner', 'people/sam/chats': 'A hook for my hose' });
  assert.deepEqual(lab.errors, []);
  console.log('PASS: letting someone in, joining, connecting, and two people on one browser.');
} finally { await lab.close(); }
