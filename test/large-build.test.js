import assert from 'node:assert/strict';
import test from 'node:test';
import { birthdayMug, detailed, patterned } from '../e2e/detailed-fixtures.mjs';
import { saveChat, startBuild } from '../subscription/workspace.js';
import { expandChat, readVersionDesign, versionPath } from '../subscription/version-store.js';
import { finishChatTurn, validateDesign } from '../src/spec.js';
import { buildCadPreview } from '../src/cad-preview.js';

const patch = edits => ({
  reply: 'The revised model is ready.',
  design: { engine: 'cad-patch', summary: 'Added detail.', layout: null, needsReview: false, assumptions: [], edits },
});

test('CAD patches preserve unrelated operations and use original one-based positions', () => {
  const base = validateDesign(patterned);
  const input = { advanced: true, stage: 'build', previous: base };
  const operation = { ...base.operations[1], label: 'New trim' };
  const edits = [
    { action: 'remove', operationIndex: 2 },
    { action: 'replace', operationIndex: 3, operation },
    { action: 'append', operation: { ...operation, label: 'More trim' } },
  ];
  const { design } = finishChatTurn(patch(edits), input);
  assert.deepEqual(design.operations.slice(2, -1), base.operations.slice(3));
  assert.deepEqual(design.operations[0], base.operations[0]);
  assert.equal(design.operations[1].label, 'New trim');
  assert.equal(design.operations.at(-1).label, 'More trim');
  assert.throws(() => finishChatTurn(patch([...edits, edits[0]]), input), /duplicate operation/);
  assert.throws(() => finishChatTurn(patch([{ action: 'remove', operationIndex: 999 }]), input), /invalid/);
  assert.equal(base.operations[1].label, 'Rib row 1');
});

test('a change retires the notes it made untrue and never drops its own', () => {
  const notes = Array.from({ length: 10 }, (_, index) => `Note ${index + 1}.`);
  const base = validateDesign({ ...patterned, assumptions: notes });
  const change = patch([{ action: 'remove', operationIndex: 2 }]);
  Object.assign(change.design, { assumptions: ['The rib is gone.'], outdatedAssumptions: [2, 5, 99] });
  const { design } = finishChatTurn(change, { advanced: true, stage: 'build', previous: base });
  assert.deepEqual(design.assumptions, ['Note 1.', 'Note 3.', 'Note 4.', 'Note 6.', 'Note 7.', 'Note 8.', 'Note 9.', 'Note 10.', 'The rib is gone.']);
  delete change.design.outdatedAssumptions;
  assert.equal(finishChatTurn(change, { advanced: true, stage: 'build', previous: base }).design.assumptions.at(-1), 'The rib is gone.');
});

test('a valid solid keeps dimensions and its export reference when the preview is too dense', async () => {
  const payload = { previewUnavailable: true, dimensions: [60, 45, 7], volume: 100, asset: 'a'.repeat(64) };
  const result = await buildCadPreview(patterned, [], async () => payload);
  assert.equal(result.previewUnavailable, true);
  assert.equal(result.positions.length, 0);
  assert.deepEqual(result.dimensions, [60, 45, 7]);
  assert.equal(result.asset, payload.asset);
});

test('legacy chats larger than the old limit compact into independent portable versions', async () => {
  const rows = new Map();
  const store = {
    async read(path) { return rows.get(path) ?? null; },
    async write(path, data, etag) {
      if (rows.get(path)?.etag !== etag) return false;
      rows.set(path, { data, etag: crypto.randomUUID() });
      return true;
    },
  };
  const versions = Array.from({ length: 100 }, (_, index) => ({
    design: { ...detailed, name: index === 99 ? 'Latest' : detailed.name }, parent: index - 1,
  }));
  const chat = { id: 'long-chat', updated: 1, messages: [], versions, selected: 99 };
  assert.ok(JSON.stringify(chat).length > 1_500_000);
  const compact = await saveChat(store, chat);
  assert.equal(compact.versions.length, 100);
  assert.ok(JSON.stringify(compact).length < 30_000);
  assert.equal([...rows.keys()].filter(key => key.startsWith('printlab/versions/')).length, 2);
  assert.equal((await expandChat(store, compact)).versions[98].design.operations.length, 121);
  let queued = false;
  await startBuild(store, async () => { queued = true; }, {
    id: 'next-job', chat: compact, input: { description: 'Add detail.' },
  });
  assert.ok(queued);
  assert.equal(rows.get('printlab/jobs/next-job.json').data.input.previous.name, 'Latest');
});

test('CAD lettering preserves literal words and rejects unsupported or excessive input', () => {
  const design = validateDesign(birthdayMug);
  assert.equal(design.operations.at(-2).text, 'I don’t know');
  assert.equal(design.operations.at(-1).text, 'happy birthday');
  const invalid = text => ({ ...birthdayMug, operations: [
    birthdayMug.operations[0], { ...birthdayMug.operations.at(-1), text, optional: true },
  ] });
  assert.throws(() => validateDesign(invalid('Happy\nbirthday')), /one line/);
  assert.throws(() => validateDesign(invalid('Happy 🎉')), /one line/);
  assert.throws(() => validateDesign(invalid('x'.repeat(49))), /Operation 2/);
  assert.equal(validateDesign(invalid('Happy birthday')).operations[1].optional, undefined);
});

test('missing current CAD versions can be recovered from the private legacy store', async () => {
  const ref = 'a'.repeat(64);
  const legacyReads = [];
  const primary = { read: async () => null };
  const legacy = { read: async path => {
    legacyReads.push(path);
    return path === versionPath(ref) ? { data: patterned } : null;
  } };
  const chat = { versions: [{ ref, parent: -1 }] };
  assert.deepEqual((await expandChat(primary, chat, legacy)).versions, [{ parent: -1, design: patterned }]);
  assert.deepEqual(legacyReads, [versionPath(ref)]);
  await assert.rejects(readVersionDesign(primary, 'b'.repeat(64), legacy), { code: 'missing_version' });
  const current = { read: async () => ({ data: detailed }) };
  assert.deepEqual(await readVersionDesign(current, ref, legacy), detailed);
  assert.equal(legacyReads.length, 2);
});
