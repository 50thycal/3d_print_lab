import assert from 'node:assert/strict';
import test from 'node:test';
import { addVersion, chatTitle, exportWorkspace, importWorkspace, loadWorkspace, newChat, prepareWorkspaceBackup, saveWorkspace } from '../src/chat-history.js';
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
  assert.equal(chatTitle(first), 'Mounting Bracket');
  assert.equal(chatTitle({ versions: [], messages: [{ role: 'user', text: 'Make a small chapel desk organizer about 120 mm wide' }] }), 'Small Chapel Desk Organizer');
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
  shelf.modelColor = '#9f2150';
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
  assert.equal(saved.title, 'Mounting Bracket');
  assert.equal(saved.draft, shelf.draft);
  assert.equal(importWorkspace(JSON.stringify(archive)).chats.find(item => item.id === shelf.id).modelColor, shelf.modelColor);
  assert.deepEqual(saved.messages, shelf.messages);
  assert.deepEqual(saved.versions, shelf.versions);
  assert.equal(saved.selected, 1);
  assert.equal(Object.hasOwn(saved, 'apiKey'), false);
});

test('exports all conversations when cloud versions fail and restores a partial chat as a copy', async () => {
  const chat = newChat('test');
  const missing = 'a'.repeat(64);
  const available = 'b'.repeat(64);
  chat.versions = [
    { design: bracket, parent: -1 },
    { ref: missing, name: 'Unavailable version', parent: 0 },
    { ref: available, name: 'Cloud bracket', parent: 1 },
  ];
  chat.selected = 1;
  chat.messages = [
    { role: 'user', text: 'Make a bracket' },
    { role: 'assistant', text: 'Here is the requested change.', version: 1 },
    { role: 'assistant', text: 'Here is another change.', version: 2 },
  ];
  const other = { ...newChat(), versions: [{ ref: missing, parent: -1 }], selected: 0,
    messages: [{ role: 'user', text: 'Another chat' }] };
  const requests = [];
  const workspace = { active: chat.id, chats: [chat, other] };
  const backup = await prepareWorkspaceBackup(workspace, async ref => {
    requests.push(ref);
    if (ref === missing) throw new Error('Cloud version unavailable');
    return { ...bracket, name: 'Cloud bracket' };
  });
  assert.deepEqual(requests, [missing, available]);
  assert.equal(chat.versions.length, 3);
  assert.deepEqual(backup.unavailableVersions.map(item => [item.chatId, item.version]), [[chat.id, 2], [other.id, 1]]);
  const restored = importWorkspace(exportWorkspace(backup)).chats;
  assert.notEqual(restored[0].id, chat.id);
  assert.equal(restored[0].selected, 0);
  assert.deepEqual(restored[0].versions.map(item => item.parent), [-1, 0]);
  assert.deepEqual(restored[0].messages.map(item => item.version), [undefined, undefined, 1]);
  assert.equal(restored[1].messages[0].text, 'Another chat');
  assert.equal(restored[1].selected, -1);
});

test('names projects from the first model and keeps user-set titles', () => {
  const chat = newChat();
  chat.messages.push({ role: 'user', text: 'Okay, make a worm from this photo, please.' });
  assert.equal(chatTitle(chat), 'Worm');
  chat.versions = [{ name: 'Christmas trees prototype' }, { name: 'Decorated evergreens' }];
  assert.equal(chatTitle(chat), 'Christmas Trees');
  chat.title = 'Holiday project';
  assert.equal(chatTitle(chat), 'Holiday project');
});
