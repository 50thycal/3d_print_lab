import assert from 'node:assert/strict';
import test from 'node:test';
import { addVersion, chatTitle, exportWorkspace, loadWorkspace, newChat, saveWorkspace } from '../src/chat-history.js';
import { buildModel, overlayOffset } from '../src/geometry.js';
import { bracket } from '../src/spec.js';

function fakeStorage(entries) {
  const items = new Map(entries);
  return { getItem: name => items.get(name) ?? null, setItem: (name, value) => items.set(name, value) };
}

test('migrates a legacy draft and keeps chats, messages, and model branches across reloads', () => {
  const messages = [{ role: 'user', text: 'Modular shelf\nFit a 38 mm board' }];
  const storage = fakeStorage([
    ['printlab-chat-v1', JSON.stringify(messages)],
    ['printlab-draft-v1', JSON.stringify(bracket)],
  ]);
  const workspace = loadWorkspace(storage);
  const [first] = workspace.chats;
  assert.equal(chatTitle(first), 'Modular shelf');
  assert.deepEqual(first.messages, messages);
  assert.equal(first.selected, 0);
  addVersion(first, { ...bracket, name: 'Second design' });
  first.selected = 0;
  addVersion(first, { ...bracket, name: 'Alternate second design' });
  assert.deepEqual(first.versions.map(version => version.parent), [-1, 0, 0]);
  saveWorkspace(storage, workspace, first);

  const next = newChat();
  saveWorkspace(storage, workspace, next);
  assert.equal(loadWorkspace(storage).active, next.id);
  next.messages = [{ role: 'user', text: 'Desk clamp' }];
  saveWorkspace(storage, workspace, next);
  const reloaded = loadWorkspace(storage);
  assert.equal(reloaded.chats.length, 2);
  assert.deepEqual(reloaded.chats.find(chat => chat.id === first.id), first);
  assert.equal(reloaded.chats.find(chat => chat.id === next.id).messages[0].text, 'Desk clamp');
});

test('keeps independent chats saved in different tabs', () => {
  const storage = fakeStorage();
  const firstTab = loadWorkspace(storage);
  const secondTab = loadWorkspace(storage);
  const first = newChat();
  const second = newChat();
  first.messages = [{ role: 'user', text: 'Shelf' }];
  second.messages = [{ role: 'user', text: 'Desk' }];
  saveWorkspace(storage, firstTab, first);
  saveWorkspace(storage, secondTab, second);
  assert.deepEqual(new Set(loadWorkspace(storage).chats.map(chatTitle)), new Set(['Shelf', 'Desk']));
});

test('aligns the overlay in original design coordinates after the parts are centered for export', async () => {
  const shifted = structuredClone(bracket);
  for (const feature of shifted.features) {
    feature.center.x += 8;
    feature.center.y -= 2;
    feature.center.z += 3;
  }
  const current = await buildModel(bracket);
  const comparison = await buildModel(shifted);
  assert.deepEqual(comparison.dimensions, current.dimensions);
  assert.deepEqual(comparison.positions, current.positions);
  assert.deepEqual(overlayOffset(current, comparison), [8, -2, 3]);
});

test('exports all chats with their drafts, model branches, and message links', () => {
  const storage = fakeStorage();
  const state = loadWorkspace(storage);
  const shelf = newChat();
  addVersion(shelf, bracket);
  addVersion(shelf, { ...bracket, name: 'Wider bracket' });
  shelf.messages = [{ role: 'user', text: 'Shelf joint' }, { role: 'assistant', text: 'Widened it.', version: 1 }];
  shelf.draft = 'Try another width';
  shelf.apiKey = 'not part of the archive';
  saveWorkspace(storage, state, shelf);
  const desk = newChat();
  desk.messages = [{ role: 'user', text: 'Desk bracket' }];
  saveWorkspace(storage, state, desk);

  const archive = JSON.parse(exportWorkspace(loadWorkspace(storage), new Date('2026-12-01Z')));
  assert.equal(archive.format, 'printlab-chat-archive');
  assert.equal(archive.activeChat, desk.id);
  assert.equal(archive.chats.length, 2);
  const saved = archive.chats.find(item => item.id === shelf.id);
  assert.equal(saved.title, 'Shelf joint');
  assert.equal(saved.draft, shelf.draft);
  assert.deepEqual(saved.messages, shelf.messages);
  assert.deepEqual(saved.versions, shelf.versions);
  assert.equal(saved.selected, 1);
  assert.equal(Object.hasOwn(saved, 'apiKey'), false);
});
