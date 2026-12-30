// A part from the first message to the print file, the way somebody goes through it who has never used CAD.
import assert from 'node:assert/strict';
import { readOptions } from '../src/guided.js';
import { finishChatTurn } from '../src/spec.js';
import { hoseHook, hoseIdeas, hoseRequest } from './guided-fixtures.mjs';
import { openLab } from './harness.mjs';

const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAABlBMVEUAAAD///+l2Z/dAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==', 'base64');
const calls = [];
const lab = await openLab({
  pictures: 'pictures/guided',
  call: async (action, input) => {
    if (action === 'status') return { status: 200, payload: { connected: true, models: [] } };
    calls.push(input);
    const answers = {
      options: () => readOptions(hoseIdeas),
      plan: () => ({ plan: 'A plate with two hooks.', components: ['Back plate', 'Hooks'], checks: [], requirements: ['A plate with two screw holes', 'A wide double hook'] }),
      build: () => finishChatTurn({ reply: 'Your hose hook is ready to print.', design: hoseHook, choices: [], checks: [] }, input),
      review: () => ({ review: ['A plate with two screw holes', 'A wide double hook'].map(requirement => ({ requirement, status: 'met', evidence: 'Visible.', fix: '' })), unlisted: [] }),
    };
    return { status: 200, payload: { ...answers[input.stage](), model: 'stand-in' } };
  },
});
try {
  const page = await lab.device();
  await lab.ownerSignsIn(page);
  await page.locator('[data-close="settings"]').click();
  await lab.picture(page, '1-a-new-project');
  await page.locator('#attach-tools').click();
  await page.locator('#photo').setInputFiles({ name: 'garage.png', mimeType: 'image/png', buffer: photo });
  await page.getByRole('button', { name: 'Remove photo 1' }).waitFor();
  await page.locator('#attachment-dialog [data-close]').click();
  await page.locator('#description').fill(hoseRequest);
  await page.getByRole('button', { name: 'Show me ideas' }).click();
  await page.locator('#pending-reply').getByText(/Thinking up|Drawing/).waitFor();
  await page.locator('.idea').nth(2).waitFor({ timeout: 90_000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.idea img')].every(image => image.complete && image.naturalWidth > 0));
  assert.equal(await page.locator('.idea').count(), 3);
  await lab.picture(page, '2-three-ideas');
  assert.equal(calls.length, 1);
  await page.locator('.idea').first().click();
  await page.locator('#idea-dialog').waitFor();
  await lab.picture(page, '3-one-idea-up-close');
  await page.locator('#idea-dialog [data-close]').click();
  assert.equal(calls.length, 1, 'Looking at an idea builds nothing.');
  await page.reload();
  await page.locator('.idea').first().click();
  await page.locator('#idea-change').fill('Make it a little wider.');
  await page.getByRole('button', { name: 'Yes, build this one' }).click();
  await page.getByText('Your hose hook is ready to print.').waitFor({ timeout: 90_000 });
  assert.deepEqual(calls.slice(1).map(call => call.stage), ['plan', 'build', 'review']);
  assert.equal(calls[1].approved.change, 'Make it a little wider.');
  assert.ok(calls.every(call => call.images.length === 1), 'The photo stays with the project.');
  assert.equal(await page.locator('.ideas-none').isVisible(), false);
  await lab.picture(page, '4-the-finished-part');
  assert.deepEqual(lab.errors, []);
  console.log('PASS: three ideas, a yes, and the part that was chosen.');
} finally { await lab.close(); }
