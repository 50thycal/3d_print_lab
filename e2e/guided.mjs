// A part from the first message to the print file, the way somebody goes through it who has never used CAD.
import assert from 'node:assert/strict';
import { readMeasures, readOptions } from '../src/guided.js';
import { finishChatTurn } from '../src/spec.js';
import { hoseFitDesign, hoseFitTest, hoseHook, hoseIdeas, hoseMeasures, hoseRequest } from './guided-fixtures.mjs';
import { openLab } from './harness.mjs';

const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAABlBMVEUAAAD///+l2Z/dAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==', 'base64');
const calls = [];
const lab = await openLab({
  pictures: 'pictures/guided',
  call: async (action, input) => {
    if (action === 'status') return { status: 200, payload: { connected: true, models: [] } };
    calls.push(input);
    const answers = {
      measure: () => ({ reply: 'I need three sizes before I draw anything.', measures: readMeasures(hoseMeasures, input.images.length) }),
      options: () => readOptions(hoseIdeas),
      plan: () => ({ plan: 'A plate with two hooks.', components: ['Back plate', 'Hooks'], checks: [], requirements: ['A plate with two screw holes', 'A wide double hook'] }),
      build: () => finishChatTurn(input.fitting ? { reply: 'Print this small test of the clip first. It is quick.', design: hoseFitDesign, fitTest: hoseFitTest, choices: [], checks: [] } : { reply: 'Your hose hook is ready to print.', design: hoseHook, choices: [], checks: [] }, input),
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
  // First the sizes that matter, one at a time.
  await page.getByRole('button', { name: 'Start: 3 sizes to measure' }).click();
  assert.deepEqual([calls.length, calls[0].stage, calls[0].ruled.length], [1, 'measure', 1]);
  await page.getByText('How wide is the wood it screws into?').waitFor();
  await page.waitForFunction(() => document.getElementById('size-photo').width > 300);
  await lab.picture(page, '2-what-to-measure');
  await page.locator('#size-value').fill('about three');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Type a size, such as 3 1/2 or 3.5.').waitFor();
  await page.locator('#size-value').fill('38');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText(/is far from what the photo looks like/).waitFor();
  await page.locator('#size-value').fill('1 1/2');
  await page.getByText('= 1 1/2 in (38.1 mm)').waitFor();
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('Size 2 of 3').waitFor();
  // Leaving halfway loses nothing.
  await page.locator('[data-close="size-dialog"]').click();
  await page.waitForTimeout(900);
  await page.reload();
  await page.getByRole('button', { name: 'Go on measuring (1 of 3 done)' }).click();
  await page.locator('#size-units button[value=mm]').click();
  await page.locator('#size-value').fill('270');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByText('How thick is the hose itself?').waitFor();
  assert.equal(await page.locator('#size-figure').isVisible(), false);
  await page.getByRole('button', { name: /I can’t measure this, use about 19 mm/ }).click();
  await page.getByText('Your sizes').waitFor();
  await lab.picture(page, '3-the-sizes');
  await page.locator('#size-done').click();
  await page.locator('#pending-reply').getByText(/Thinking up|Drawing/).waitFor();
  await page.locator('.idea').nth(2).waitFor({ timeout: 90_000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.idea img')].every(image => image.complete && image.naturalWidth > 0));
  assert.equal(await page.locator('.idea').count(), 3);
  await lab.picture(page, '4-three-ideas');
  assert.deepEqual(calls[1].sizes.map(({ mm, measured }) => [mm, measured]), [[38.1, true], [270, true], [19, false]]);
  assert.equal(calls.length, 2);
  await page.locator('.idea').first().click();
  await page.locator('#idea-dialog').waitFor();
  await lab.picture(page, '5-one-idea-up-close');
  await page.locator('#idea-dialog [data-close]').click();
  assert.equal(calls.length, 2, 'Looking at an idea builds nothing.');
  await page.reload();
  await page.locator('.idea').first().click();
  await page.locator('#idea-change').fill('Make it a little wider.');
  await page.getByRole('button', { name: 'Yes, build this one' }).click();
  // The joint is tried first, in three widths.
  await page.getByText('Print this small test of the clip first.').waitFor({ timeout: 90_000 });
  assert.deepEqual(calls.slice(2).map(call => call.stage), ['build', 'review']);
  assert.equal(calls[2].approved.change, 'Make it a little wider.');
  await page.locator('.print-cost').getByText(/Prints in about \d+ min, \d+ g/).waitFor();
  await lab.picture(page, '6-the-test-print');
  await page.getByRole('button', { name: 'Open the test print' }).click();
  await page.waitForFunction(() => !document.getElementById('export-3mf').disabled);
  await lab.picture(page, '7-the-test-print-in-the-preview');
  await page.getByRole('link', { name: 'Chat' }).click();
  // Words typed now are most likely the answer to the test.
  await page.locator('#description').fill('It holds, but a bit stiff');
  await page.getByRole('button', { name: 'Build model' }).click();
  await page.getByText('How did it fit?', { exact: true }).waitFor();
  assert.equal(await page.locator('#fit-note').inputValue(), 'It holds, but a bit stiff');
  await page.getByText('Number 2 fits').click();
  await lab.picture(page, '8-how-did-it-fit');
  await page.getByRole('button', { name: 'Make the full part' }).click();
  await page.getByText('Your hose hook is ready to print.').waitFor({ timeout: 90_000 });
  assert.deepEqual(calls.slice(4).map(call => call.stage), ['plan', 'build', 'review']);
  assert.deepEqual([calls[5].fitResult.room, calls[5].fitResult.note, calls[5].previous], [0.25, 'It holds, but a bit stiff', null]);
  assert.ok(calls.every(call => call.images.length === 1), 'The photo stays with the project.');
  assert.equal(await page.locator('.ideas-none').isVisible(), false);
  assert.equal(await page.locator('.fit-card').isVisible(), false);
  await lab.picture(page, '9-the-finished-part');
  // Everything was measured and tried by now, so the print file is there without another question, in plain words.
  await page.getByRole('button', { name: /Open (Version|the)/ }).last().click();
  await page.waitForFunction(() => !document.getElementById('export-3mf').disabled);
  assert.match(await page.locator('#model-dimensions').textContent(), /^[\d/ ×]+ in$/);
  assert.match(await page.locator('#model-check').textContent(), /^One piece · \d+ × \d+ × \d+ mm$/);
  for (const id of ['#confirm-dimensions', '#model-summary', '#dimension-report']) assert.equal(await page.locator(id).isVisible(), false, id);
  assert.equal(await page.locator('#assumptions li').first().isVisible(), true);
  await lab.picture(page, '10-the-print-file');
  assert.deepEqual(lab.errors, []);
  console.log('PASS: the sizes, three ideas, a yes, a test print, and the part that was chosen.');
} finally { await lab.close(); }
