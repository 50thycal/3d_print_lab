import wasmUrl from '@cad-wasm?url';
import './style.css';
import { axes, bracket, bracketDescription, checkPhotoScale, portablePrompt, readPlanComponents, readChatHistory, readDimensionChecks, replyChoices, validateDesign } from './spec.js';
import { buildModel, encodeSTL } from './geometry.js';
import { buildCadPreview, decodeFile, readCadMesh } from './cad-preview.js';
import { runDesignTurn } from './design-turn.js';
import { createViewer } from './viewer.js';
import { subscriptionUI } from './subscription.js';
import { addVersion, chatTitle, exportWorkspace, importWorkspace, loadWorkspace, newChat, prepareWorkspaceBackup, saveWorkspace } from './chat-history.js';

import { chatFolder, folderName, foldersFrom } from './folders.js';
import { cloudWorkspace, modelFile } from './cloud-workspace.js';

const $ = id => document.getElementById(id);
const description = $('description');
const measurement = $('measurement');
const formStatus = $('form-status');
const viewerMessage = $('viewer-message');
let viewer;
let model;
let mode = 'sample';
let image = null;
let photoRequest = 0;
let apiKey = '';
let busy = false;
let conversation = [];
let workspace = { active: null, chats: [], folders: [] };
let selectedFolder = null;
let archiveUrl;
let archiveFile;
let chat;
let comparison = null;
let compared = -1;
let owner = false;
let workspaceEnabled = false;
let cloudReady = false;
let cloudLoading = false;
let cloudTimer;
let pollTimer;
let submitting;
let cloudWrites = Promise.resolve();

let renderedChat;
let renderedTurns = [];

function turnText(turn) {
  return [turn.text, ...(Array.isArray(turn.issues) ? turn.issues.map(issue => '• ' + issue) : [])].join('\n');
}

async function copyText(text, button, label) {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
    await navigator.clipboard.writeText(text);
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
    field.readOnly = true;
    document.body.append(field);
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, field.value.length);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* Clipboard permission denied. */ }
    field.remove();
    button.focus({ preventScroll: true });
    if (!copied) {
      status($('copy-status'), 'Could not copy. Select the message text to copy it.');
      button.textContent = 'Try copy again';
      return;
    }
  }
  status($('copy-status'), label + ' copied.');
  button.textContent = 'Copied';
  setTimeout(() => { if (button.textContent === 'Copied') button.textContent = label; }, 1600);
}

function scrollToLatest() {
  const thread = $('chat-thread');
  thread.scrollTop = thread.scrollHeight;
}

function renderConversation({ latest = false } = {}) {
  const list = $('chat-messages');
  const signatures = conversation.map(turn => JSON.stringify(turn));
  const switched = renderedChat !== chat?.id;
  const canAppend = !switched && renderedTurns.every((turn, index) => signatures[index] === turn);
  if (!canAppend) list.replaceChildren();
  const items = conversation.slice(canAppend ? renderedTurns.length : 0).map(turn => {
    const item = document.createElement('li');
    item.className = 'chat-message ' + turn.role;
    const sender = document.createElement('strong');
    sender.textContent = turn.role === 'user' ? 'You' : 'PrintLab';
    const message = document.createElement('p');
    message.textContent = turn.text;
    const header = document.createElement('div');
    header.className = 'chat-message-heading';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'link-button chat-copy';
    copy.textContent = 'Copy';
    copy.setAttribute('aria-label', 'Copy ' + (turn.role === 'user' ? 'your message' : 'PrintLab message'));
    copy.addEventListener('click', () => void copyText(turnText(turn), copy, 'Copy'));
    header.append(sender, copy);
    item.append(header, message);
    if (Array.isArray(turn.issues) && turn.issues.length) {
      const issues = document.createElement('ul');
      for (const issue of turn.issues) {
        const line = document.createElement('li');
        line.textContent = issue;
        issues.append(line);
      }
      item.append(issues);
    }
    if (turn.role === 'assistant' && (turn.model || turn.planningModel)) {
      const tag = document.createElement('small');
      tag.className = 'chat-model';
      tag.textContent = turn.planningModel ? `Plan: ${turn.planningModel} · Build: ${turn.model ?? 'unknown'}` : turn.model;
      item.append(tag);
    }
    if (turn.role === 'assistant' && Number.isInteger(turn.version) && chat?.versions[turn.version]) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-button chat-version-link';
      link.dataset.version = turn.version;
      link.setAttribute('aria-controls', 'viewport');
      link.textContent = 'Open ' + versionLabel(turn.version);
      item.append(link);
    }
    return item;
  });
  list.append(...items);
  renderedChat = chat?.id;
  renderedTurns = signatures;
  $('chat-empty').hidden = conversation.length > 0;
  $('conversation-heading').hidden = !conversation.length;
  const last = conversation.at(-1);
  const suggestions = $('quick-replies');
  const choices = last?.role === 'assistant' ? replyChoices(last.choices, Number.isInteger(last.version)) : [];
  suggestions.hidden = !choices.length;
  suggestions.replaceChildren(...choices.map(choice => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button outline compact';
    button.textContent = choice;
    button.disabled = busy;
    button.addEventListener('click', () => {
      const draft = description.value.trim();
      description.value = (draft && draft !== choice ? draft + '\n' + choice : choice).slice(0, description.maxLength);
      persist();
      description.focus({ preventScroll: true });
    });
    return button;
  }));
  if (latest || switched) scrollToLatest();
}

$('latest-message').addEventListener('click', scrollToLatest);
$('copy-conversation').addEventListener('click', event => {
  const transcript = conversation.map(turn => (turn.role === 'user' ? 'You' : 'PrintLab') + ':\n' + turnText(turn)).join('\n\n');
  void copyText(transcript, event.currentTarget, 'Copy chat');
});

function saveConversation(next) {
  conversation = next;
  chat.messages = next;
  persist(true, true);
  renderConversation();
  refreshControls();
}

function userMessage(input) {
  return {
    role: 'user',
    text: [
      input.description,
      input.measurement && 'Measurements: ' + input.measurement,
      input.image && (input.photoGridMm ? `Reference photo on a ${input.photoGridMm} mm square grid attached.` : 'Reference photo attached.'),
    ].filter(Boolean).join('\n'),
  };
}

function status(element, message = '', error = false) {
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
  element.classList.toggle('error', error);
}
function showConnection(connected) {
  $('open-settings').classList.toggle('connected', Boolean(connected || apiKey));
}
const subscription = subscriptionUI({ onChange: state => {
  showConnection(state.connected);
  if (owner === Boolean(state.owner) && workspaceEnabled === Boolean(state.cloud)) return;
  owner = Boolean(state.owner);
  workspaceEnabled = Boolean(state.cloud);
  cloudReady = false;
  $('workspace-sign-in').hidden = owner;
  if (owner && workspaceEnabled) void syncWorkspace();
  else {
    clearTimeout(pollTimer);
    status($('save-status'));
    refreshControls();
  }
} });

function refreshControls() {
  const revising = mode === 'design';
  description.placeholder = conversation.length || revising ? 'Reply or ask for a change…' : 'I want to make connectors for a modular shelf…';
  const pending = Boolean(chat?.pending || submitting?.chatId === chat?.id);
  for (const field of [description, measurement]) field.disabled = pending;
  $('generate-label').textContent = busy ? 'Working…' : $('prototype-mode').checked ? 'Build concept' : 'Design part';
  $('load-sample').hidden = revising || Boolean(conversation.length);
  $('preview-jump').hidden = !revising;
  for (const id of ['generate', 'discuss', 'prototype-mode', 'apply-edits', 'load-sample', 'new-design', 'import-json', 'chat-select', 'folder-select', 'new-folder', 'version-select', 'compare-version', 'compare-source']) $(id).disabled = busy;
  for (const id of ['generate', 'discuss', 'prototype-mode', 'apply-edits', 'load-sample', 'import-json']) $(id).disabled ||= pending;
  $('import-chats').disabled = busy;
  $('export-chats').disabled = busy || !workspace.chats.length;
  $('move-folder').disabled = busy || pending;
  for (const button of document.querySelectorAll('#chat-messages .chat-version-link, #quick-replies button')) button.disabled = busy;
  $('undo').disabled = busy || (chat?.versions[chat.selected]?.parent ?? -1) < 0;
  $('reset-view').disabled = !model || !viewer;
  const mayExport = !busy && model && !model.design.concept && (!model.design.needsReview || $('confirm-dimensions').checked);
  $('export-stl').disabled = !mayExport || Boolean(model?.previewUnavailable && !model?.asset);
  $('export-step').disabled = !mayExport;
  $('export-step').hidden = !model?.step && !model?.asset;
  const exportNote = model?.design.concept ? 'Concept preview. Build with Prototype mode off to enable model downloads.'
    : model?.design.needsReview && !$('confirm-dimensions').checked ? 'Confirm the dimensions below to enable downloads.' : '';
  status($('model-export-note'), exportNote);
}

let highlightTurn = 0;
let selectedFeature = null;
const highlightCache = new WeakMap();

async function selectFeature(feature, index) {
  const request = ++highlightTurn;
  selectedFeature = index;
  viewer?.setHighlight(null);
  const badge = $('feature-selection');
  badge.hidden = !feature;
  if (!feature) return;
  const name = feature.label + (feature.action === 'cut' ? ' · Removed material' : '');
  badge.textContent = name + ' · Highlighting…';
  const selectedModel = model;
  if (!highlightCache.has(selectedModel)) highlightCache.set(selectedModel, new Map());
  const cache = highlightCache.get(selectedModel);
  try {
    if (!cache.has(index)) {
      const shape = selectedModel.design.engine === 'cadquery'
        ? subscription.compile(selectedModel.design, index).then(result => readCadMesh(result.stl))
        : buildModel(selectedModel.design, wasmUrl, [], index);
      cache.set(index, shape.catch(error => { cache.delete(index); throw error; }));
    }
    const highlight = await cache.get(index);
    if (request !== highlightTurn || model !== selectedModel) return;
    viewer?.setHighlight(highlight);
    badge.textContent = highlight.positions.length ? name : name + ' · No visible material';
  } catch {
    if (request === highlightTurn) badge.textContent = name + ' · Highlight unavailable';
  }
}

function renderFeatures() {
  const advanced = model.design.engine === 'cadquery';
  const features = advanced ? model.design.operations : model.design.features;
  $('apply-edits').hidden = advanced;
  $('feature-count').textContent = String(features.length);
  $('feature-list').replaceChildren(...features.map((feature, index) => {
    const item = document.createElement('details');
    item.name = 'model-features';
    const summary = document.createElement('summary');
    summary.textContent = feature.label + (feature.action === 'cut' ? ' · Cut' : '');
    item.append(summary);
    item.addEventListener('toggle', () => {
      if (!item.isConnected) return;
      if (item.open) void selectFeature(feature, index);
      else if (selectedFeature === index) void selectFeature(null, null);
    });
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'link-button';
    jump.textContent = 'View in 3D preview';
    jump.addEventListener('click', () => $('viewport').scrollIntoView({ block: 'center' }));
    item.append(jump);
    if (advanced) {
      const kind = document.createElement('p');
      kind.textContent = feature.kind;
      item.append(kind);
      return item;
    }
    const inputs = document.createElement('div');
    inputs.className = 'feature-grid';
    for (const group of ['size', 'center', 'rotation']) {
      for (const axis of axes) {
        if (group === 'size' && (feature.kind !== 'box' && axis === 'y' || feature.kind === 'sphere' && axis === 'z')) continue;
        const label = document.createElement('label');
        if (group === 'size' && feature.kind !== 'box') {
          label.textContent = axis === 'x' ? 'Diameter (mm)' : 'Height (mm)';
        } else {
          const names = { size: 'Size', center: 'Position', rotation: 'Angle' };
          label.textContent = `${names[group]} ${axis.toUpperCase()} (${group === 'rotation' ? '°' : 'mm'})`;
        }
        const input = document.createElement('input');
        input.type = 'number';
        input.step = 'any';
        input.value = feature[group][axis];
        Object.assign(input.dataset, { index, group, axis });
        label.append(input);
        inputs.append(label);
      }
    }
    item.append(inputs);
    return item;
  }));
}

function setOptions(select, options, value) {
  if (options.length !== select.options.length ||
      options.some((option, index) => option.value !== select.options[index].value || option.text !== select.options[index].text)) {
    select.replaceChildren(...options);
  }
  if (select.value !== value) select.value = value;
}

function renderSavedChats() {
  const folders = ['', ...foldersFrom(workspace.folders ?? [], workspace.chats.map(chatFolder))];
  const key = name => 'folder:' + name;
  const nameFor = folder => folder || 'Unfiled';
  const sameFolder = (a, b) => a.toLowerCase() === b.toLowerCase();
  const count = folder => workspace.chats.filter(item => sameFolder(chatFolder(item), folder)).length;
  setOptions($('folder-select'), [
    new Option(`All folders (${workspace.chats.length})`, 'all'),
    ...folders.map(folder => new Option(`${nameFor(folder)} (${count(folder)})`, key(folder))),
  ], selectedFolder === null ? 'all' : key(folders.find(folder => sameFolder(folder, selectedFolder)) ?? selectedFolder));
  const visible = workspace.chats.filter(item => selectedFolder === null || sameFolder(chatFolder(item), selectedFolder));
  const items = visible.map(item => new Option(chatTitle(item) + (item.pending ? ' · Building' : ''), item.id));
  const active = visible.some(item => item.id === chat?.id);
  if (!active) items.unshift(new Option('Choose a saved chat…', ''));
  setOptions($('chat-select'), items, active ? chat.id : '');
  $('folder-chats').hidden = visible.length === 0;
  $('folder-empty').hidden = visible.length > 0;
  $('move-chat').hidden = !workspace.chats.some(item => item.id === chat?.id);
  setOptions($('move-folder'), [
    new Option(`Move from ${nameFor(chatFolder(chat))}…`, ''),
    ...folders.filter(folder => !sameFolder(chatFolder(chat), folder)).map(folder => new Option(nameFor(folder), key(folder))),
  ], '');
  $('move-folder').disabled = Boolean(chat?.pending || busy);
  $('export-chats').disabled = busy || !workspace.chats.length;
}

function versionLabel(index) {
  return 'Version ' + (index + 1);
}

function renderDimensionComparison() {
  $('dimension-comparison').hidden = !comparison;
  if (!comparison) return;
  $('dimension-current').textContent = versionLabel(chat.selected);
  $('dimension-reference').textContent = versionLabel(compared);
  const rows = model.dimensions.map((size, index) => {
    const reference = comparison.dimensions[index];
    const delta = Number((size - reference).toFixed(2));
    const row = document.createElement('tr');
    const axis = document.createElement('th');
    axis.scope = 'row';
    axis.textContent = axes[index].toUpperCase();
    row.append(axis);
    for (const value of [Number(size.toFixed(2)), Number(reference.toFixed(2)), delta > 0 ? '+' + delta : delta]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  });
  $('dimension-rows').replaceChildren(...rows);
}

function renderVersions() {
  const versions = chat?.versions ?? [];
  const selected = chat?.selected ?? -1;
  $('version-controls').hidden = !versions.length;
  $('overlay-controls').hidden = versions.length < 2 || !viewer;
  $('version-select').replaceChildren(...versions.map(({ design, name }, index) =>
    new Option(versionLabel(index) + ' · ' + (design?.name ?? name), index)));
  $('version-select').value = String(selected);
  $('compare-version').replaceChildren(
    new Option('Off', -1),
    ...versions.flatMap(({ design, name }, index) => index === selected ? [] :
      [new Option(versionLabel(index) + ' · ' + (design?.name ?? name), index)]),
  );
  $('compare-version').value = String(compared);
  const parent = versions[selected]?.parent ?? -1;
  $('compare-source').hidden = parent < 0 || compared === parent || !viewer;
  if (parent >= 0) $('compare-source').textContent = 'Compare with ' + versionLabel(parent);
  renderDimensionComparison();
  $('overlay-legend').hidden = !comparison || !viewer;
  $('overlay-active').textContent = versionLabel(selected);
  $('overlay-other').textContent = versionLabel(compared);
  $('undo').title = 'View the version this one was based on';
}

function showModel(preserveView = false) {
  const { design, dimensions, triangles } = model;
  $('preview-name').textContent = mode === 'sample' ? design.name + ' · Sample' : design.name;
  $('model-dimensions').textContent = dimensions.map(n => Number(n.toFixed(2))).join(' × ') + ' mm';
  $('model-check').textContent = ((model.solidCount ?? 1) > 1 ? model.solidCount + ' separate solids' : 'One connected solid') + (model.previewUnavailable ? ' · Preview unavailable' : ' · ' + triangles.toLocaleString() + ' triangles');
  $('model-summary').textContent = design.summary;
  $('model-check').title = design.summary;
  $('dimension-report-note').textContent = design.engine === 'cadquery'
    ? 'CadQuery checks overall dimensions. Verify mating features separately.'
    : 'Socket dimensions are opening width × height × depth. Check fit on the physical part.';
  const report = chat?.versions[chat.selected]?.dimensionReport ?? [];
  $('dimension-report').hidden = !report.length;
  $('dimension-report-rows').replaceChildren(...report.map(({ label, target, actual }) => {
    const row = document.createElement('tr');
    for (const value of [label, target, actual]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
  $('review').hidden = !design.needsReview && !design.concept;
  $('review-title').textContent = design.concept ? 'Concept preview' : 'Check the measurements';
  $('confirm-dimensions').closest('label').hidden = Boolean(design.concept);
  $('confirm-dimensions').checked = false;
  $('assumptions').replaceChildren(...design.assumptions.map(text => {
    const listItem = document.createElement('li');
    listItem.textContent = text;
    return listItem;
  }));
  void selectFeature(null, null);
  $('features').hidden = false;
  status($('feature-status'));
  renderFeatures();
  if (viewer) {
    viewer.setModel(model, comparison, preserveView);
    status(viewerMessage, model.previewUnavailable ? 'This model is saved. Its mesh is too detailed for the interactive preview.' : '');
  }
  renderVersions();
  refreshControls();
}

function persist(captureDraft = true, sync = false) {
  if (captureDraft) {
    const changed = chat.draft !== description.value || chat.measurement !== measurement.value || Boolean(chat.prototype) !== $('prototype-mode').checked;
    if (changed) chat.updated = Date.now();
    sync ||= changed;
    chat.draft = description.value;
    chat.measurement = measurement.value;
    chat.prototype = $('prototype-mode').checked;
  }
  try {
    saveWorkspace(localStorage, workspace, chat);
    if (!owner) status($('save-status'));
  } catch {
    status($('save-status'), 'This browser could not save your latest changes.', true);
  }
  renderSavedChats();
  if (sync && cloudReady && !chat.pending && !submitting) queueCloudSave(chat);
}

function queueCloudSave(value) {
  if (!value.messages.length && !value.versions.length && !value.draft && !value.measurement) return;
  const snapshot = structuredClone(value);
  cloudWrites = cloudWrites.then(async () => {
    if (!owner) return;
    const saved = await cloudWorkspace.save(snapshot);
    const current = workspace.chats.find(item => item.id === saved.id);
    if (saved.pending || saved.updated >= (current?.updated ?? snapshot.updated)) await acceptCloudChat(saved);
    status($('save-status'), 'Saved to your PrintLab workspace.');
  }).catch(error => status($('save-status'), error.message, true));
}

async function acceptCloudChat(next) {
  if (!next) return;
  const index = workspace.chats.findIndex(item => item.id === next.id);
  if (index >= 0) workspace.chats[index] = next;
  else workspace.chats.push(next);
  workspace.chats.sort((a, b) => b.updated - a.updated);
  if (chat?.id === next.id) {
    const changed = next.lastJob !== chat.lastJob || next.updated > chat.updated;
    if (changed && !next.pending) {
      const version = next.versions[next.selected];
      let modelChanged = false;
      if (version && (next.selected !== chat.selected || JSON.stringify(version) !== JSON.stringify(chat.versions[chat.selected]))) {
        try {
          const loaded = await buildVersion(version);
          if (chat?.id !== next.id) return;
          model = loaded;
          modelChanged = true;
          mode = 'design';
        } catch (error) {
          if (chat?.id !== next.id) return;
          status($('version-status'), error.message, true);
        }
      }
      chat = next;
      description.value = next.draft;
      measurement.value = next.measurement;
      $('prototype-mode').checked = next.prototype;
      conversation = next.messages;
      if (next.lastJob) status(formStatus);
      renderConversation();
      if (modelChanged) showModel(true);
      else renderVersions();
    } else {
      chat.pending = next.pending;
      if (next.updated === chat.updated) chat.versions = next.versions;
    }
    persist(false);
  } else {
    try { localStorage.setItem('printlab-workspace-v1', JSON.stringify(workspace)); } catch { /* Cloud copy is intact. */ }
    renderSavedChats();
  }
  showBuildStatus();
}

function showBuildStatus() {
  const pending = chat?.pending;
  const count = workspace.chats.filter(item => item.pending).length;
  const phases = {
    plan: 'Planning the shape',
    build: 'Building the CAD model',
    compile: 'Checking the solid',
    repair: 'Repairing failed geometry',
    recompile: 'Checking the repaired solid',
  };
  const stage = pending ? phases[pending.phase] ?? 'Queued for a background build'
    : chat?.buildError ? 'Build interrupted' : count ? 'Background builds' : '';
  const heading = $('build-stage');
  if (heading.textContent !== stage) heading.textContent = stage;
  $('build-card').hidden = !stage;
  $('build-background').hidden = !pending;
  $('build-progress').hidden = !pending;
  if (pending) {
    const steps = pending.planned === false ? ['build', 'compile'] :
      pending.planned || pending.phase === 'plan' ? ['plan', 'build', 'compile'] : [];
    const step = steps.indexOf(pending.phase);
    const bar = $('build-progress-bar');
    const extraCheck = pending.phase === 'repair' || pending.phase === 'recompile';
    let label = extraCheck ? 'Extra step' : 'In progress';
    if (step >= 0) {
      const percent = Math.round(100 * step / steps.length);
      if (bar.value !== percent || !bar.hasAttribute('value')) bar.value = percent;
      label = `${percent}% of steps complete`;
    } else if (bar.hasAttribute('value')) {
      bar.removeAttribute('value');
    }
    const progressText = $('build-progress-text');
    if (progressText.textContent !== label) progressText.textContent = label;
  }
  const parts = readPlanComponents(pending?.components);
  const focus = parts.length ? 'Planned parts · ' + parts.join(' · ') : '';
  const focusLine = $('build-focus');
  if (focusLine.textContent !== focus) focusLine.textContent = focus;
  status($('build-status'), pending
    ? [pending.label, pending.model].filter(Boolean).join(' · ')
    : chat?.buildError ?? (count ? `${count} ${count === 1 ? 'chat has a build' : 'chats have builds'} running in the background.` : ''),
    Boolean(!pending && chat?.buildError));
  $('build-card').classList.toggle('building', Boolean(pending));
  $('stop-build').hidden = !pending || !owner;
  refreshControls();
}

let buildPollFailures = 0;
function scheduleBuildPoll() {
  clearTimeout(pollTimer);
  if (!owner || document.hidden || !workspace.chats.some(item => item.pending)) return;
  pollTimer = setTimeout(async () => {
    try {
      if (!busy) {
        let unavailable = false;
        const pending = workspace.chats.filter(item => item.pending);
        for (const item of pending) {
          try { await acceptCloudChat(await cloudWorkspace.status(item.id)); }
          catch { unavailable = true; }
        }
        if (unavailable) {
          buildPollFailures++;
          status($('save-status'), 'Some build statuses are temporarily unavailable. Checking again…', true);
        } else if (buildPollFailures) {
          buildPollFailures = 0;
          status($('save-status'));
        }
      }
    } catch (error) {
      status($('save-status'), error.message, true);
    } finally {
      scheduleBuildPoll();
    }
  }, Math.min(30_000, 8_000 * (1 + buildPollFailures)));
}

async function syncWorkspace() {
  if (!owner || !workspaceEnabled || cloudLoading || !chat) return;
  if (busy) {
    clearTimeout(cloudTimer);
    cloudTimer = setTimeout(syncWorkspace, 300);
    return;
  }
  cloudLoading = true;
  try {
    const local = [...workspace.chats];
    const [listing, cloudFolders] = await Promise.all([cloudWorkspace.list(), cloudWorkspace.folders().catch(() => null)]);
    const { chats: remote, storage, unavailable } = listing;
    if (!owner) return;
    workspace.folders = foldersFrom(workspace.folders ?? [], cloudFolders ?? []);
    if (cloudFolders) {
      const known = foldersFrom(cloudFolders).map(name => name.toLowerCase());
      for (const folder of workspace.folders.filter(name => !known.includes(name.toLowerCase()))) {
        await cloudWorkspace.addFolder(folder);
      }
    }
    renderSavedChats();
    const remoteIds = new Map(remote.map(item => [item.id, item]));
    for (const item of remote) {
      const current = local.find(value => value.id === item.id);
      if (item.pending || !current || item.updated >= current.updated) await acceptCloudChat(item);
      if (item.pending && !item.pending.label) {
        const resumed = await cloudWorkspace.resume(item.id, item.pending.id).catch(() => null);
        if (resumed) await acceptCloudChat(resumed);
      }
    }
    cloudReady = true;
    for (const item of local) {
      if (storage === 'sandbox' && !unavailable && item.pending && !remoteIds.has(item.id)) {
        await acceptCloudChat({ ...item, pending: undefined, updated: Math.max(Date.now(), item.updated + 1),
          buildError: 'The previous cloud build is unavailable. Your draft is preserved. Reattach any reference photo to retry.' });
        continue;
      }
      if (storage === 'sandbox' && !remoteIds.has(item.id) && item.versions.some(version => !version.design)) continue;
      if (!item.pending && (!remoteIds.has(item.id) || !remoteIds.get(item.id).pending && item.updated > remoteIds.get(item.id).updated)) queueCloudSave(item);
    }
    const recent = workspace.chats.find(item => item.pending) ?? workspace.chats[0];
    if (!chat.messages.length && !chat.versions.length && !description.value && recent && recent.id !== chat.id) {
      await runAction(formStatus, () => openChat(recent));
    }
    status($('save-status'), unavailable ? 'Some saved chats could not be loaded. Checking again when you reconnect.' :
      storage === 'sandbox' ? 'New builds are saved to the backup workspace. Older cloud models may be unavailable.' :
      'Chats and model versions sync to your PrintLab workspace.', Boolean(unavailable));
  } catch (error) {
    status($('save-status'), error.message, true);
  } finally {
    cloudLoading = false;
    scheduleBuildPoll();
  }
}

async function buildVersion(version) {
  if (!version) return buildPreview(bracket);
  const design = version.design ?? await cloudWorkspace.version(version.ref);
  if (!version.asset) return buildPreview(design);
  try {
    return await buildCadPreview(design, [], async () => ({ ...await cloudWorkspace.preview(version.asset), omittedOperations: [] }));
  } catch {
    return buildPreview(design);
  }
}

async function openChat(next) {
  const hasVersion = Boolean(next.versions[next.selected]);
  const candidate = await buildVersion(next.versions[next.selected]);
  if (chat && chat.id !== next.id) persist();
  chat = next;
  model = candidate;
  mode = hasVersion ? 'design' : 'sample';
  compared = -1;
  comparison = null;
  conversation = chat.messages;
  description.value = chat.draft || '';
  measurement.value = chat.measurement || '';
  $('prototype-mode').checked = Boolean(chat.prototype);
  clearPhoto();
  $('chat-attachments').open = Boolean(measurement.value);
  status($('version-status'));
  persist(false);
  renderConversation();
  showModel();
  showBuildStatus();
}

function installModel(candidate) {
  const previous = model;
  const previousIndex = chat.selected;
  const next = addVersion(chat, candidate.design, candidate.dimensionReport);
  if (candidate.asset) chat.versions[next].asset = candidate.asset;
  if (previousIndex !== next) {
    compared = comparison && previousIndex >= 0 ? previousIndex : -1;
    comparison = compared >= 0 ? previous : null;
  }
  model = candidate;
  mode = 'design';
  chat.updated = Date.now();
  showModel(Boolean(previousIndex >= 0));
  return next;
}

async function buildPreview(design, checks = []) {
  return design.engine === 'cadquery'
    ? buildCadPreview(design, checks, subscription.compile)
    : buildModel(design, wasmUrl, checks);
}

async function setModel(design) {
  installModel(await buildPreview(design));
  persist(true, true);
}

async function chooseVersion(index) {
  const oldIndex = chat.selected;
  if (!chat.versions[index] || index === oldIndex) return;
  const next = await buildVersion(chat.versions[index]);
  if (compared === index) {
    compared = oldIndex;
    comparison = model;
  }
  chat.selected = index;
  chat.updated = Date.now();
  model = next;
  showModel(true);
  persist(true, true);
}

async function runAction(element, callback) {
  if (busy) return;
  busy = true;
  status(element);
  refreshControls();
  try {
    await callback();
  } catch (error) {
    status(element, error.message || 'The model could not be built.', true);
  } finally {
    busy = false;
    refreshControls();
  }
}

async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88);
  } finally {
    URL.revokeObjectURL(url);
  }
}
async function addPhoto(file) {
  if (!file) return;
  const request = ++photoRequest;
  try {
    const next = await resizePhoto(file);
    if (request !== photoRequest) return;
    image = next;
    $('photo-preview').src = image;
    $('photo-preview').hidden = false;
    $('photo-drop').hidden = true;
    $('remove-photo').hidden = false;
    status(formStatus);
  } catch {
    if (request === photoRequest) status(formStatus, 'This photo could not be opened. Try a JPEG, PNG, or WebP.', true);
  } finally {
    $('photo').value = '';
    $('camera').value = '';
  }
}
function clearPhoto() {
  photoRequest++;
  image = null;
  $('photo-on-grid').checked = false;
  $('grid-spacing').hidden = true;
  $('photo-preview').removeAttribute('src');
  $('photo-preview').hidden = true;
  $('photo-drop').hidden = false;
  $('remove-photo').hidden = true;
  $('photo').value = '';
  $('camera').value = '';
}
function currentInput() {
  return {
    description: description.value.trim(), measurement: measurement.value.trim(), image,
    photoGridMm: image && $('photo-on-grid').checked
      ? Math.round($('grid-size').valueAsNumber * { mm: 1, cm: 10, in: 25.4 }[$('grid-unit').value] * 100000) / 100000
      : null,
    previous: mode === 'design' ? model.design : null, conversation: readChatHistory(conversation),
  };
}
function afterGeneration() {
  description.value = '';
}
function saveFile(body, name, type) {
  const url = URL.createObjectURL(new Blob([body], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
function exportName() {
  const name = model.design.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'printlab-part';
  return chat?.versions.length > 1 ? name + '-v' + (chat.selected + 1) : name;
}

$('photo-on-grid').addEventListener('change', () => { $('grid-spacing').hidden = !$('photo-on-grid').checked; });
$('take-photo').addEventListener('click', () => $('camera').click());
for (const id of ['photo', 'camera']) $(id).addEventListener('change', event => addPhoto(event.target.files[0]));
$('remove-photo').addEventListener('click', clearPhoto);
for (const name of ['dragover', 'dragleave', 'drop']) {
  $('photo-drop').addEventListener(name, event => {
    event.preventDefault();
    $('photo-drop').classList.toggle('dragging', name === 'dragover');
    if (name === 'drop') addPhoto(event.dataTransfer.files[0]);
  });
}
$('open-settings').addEventListener('click', () => {
  $('api-key').value = '';
  status($('settings-error'), apiKey ? 'An API key is connected for this tab.' : '');
  $('settings').showModal();
  void subscription.open();
});
$('settings-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('api-key').value.trim();
  if (!/^sk-[\w-]{12,300}$/.test(value)) {
    status($('settings-error'), 'Enter a valid OpenAI API key.', true);
    return;
  }
  apiKey = value;
  $('api-key').value = '';
  showConnection(subscription.connected());
  $('settings').close();
  status(formStatus, 'AI connected. Send a message to start.');
});
$('disconnect').addEventListener('click', () => {
  apiKey = '';
  $('api-key').value = '';
  showConnection(subscription.connected());
  $('settings').close();
  status(formStatus, 'AI disconnected.');
});
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => $(button.dataset.close).close());
}
$('design-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = currentInput();
  if (input.photoGridMm !== null && !(input.photoGridMm >= 0.1 && input.photoGridMm <= 500)) {
    status(formStatus, 'Enter the width of one grid square and choose its unit.', true);
    $('grid-size').focus();
    return;
  }
  input.stage = event.submitter?.id === 'discuss' ? 'discuss' : 'build';
  input.prototype = $('prototype-mode').checked;
  if (!input.description && !input.measurement && !input.image) {
    status(formStatus, 'Write a message or add measurements or a reference photo.', true);
    return;
  }
  const withSubscription = subscription.connected();
  if (!apiKey && !withSubscription) {
    $('open-settings').click();
    return;
  }
  if (!chat || busy || chat.pending) return;
  if (withSubscription && workspaceEnabled && input.stage === 'build') {
    void runAction(formStatus, async () => {
      persist();
      await cloudWrites;
      if (chat.pending) return;
      const job = submitting?.chatId === chat.id ? submitting : { id: crypto.randomUUID(), chatId: chat.id };
      submitting = job;
      refreshControls();
      try {
        const next = await cloudWorkspace.start(job.id, chat, { ...input, ...subscription.preferences('build') },
          subscription.planningEnabled() ? subscription.preferences('plan') : null);
        await acceptCloudChat(next);
      } catch (error) {
        const cached = await cloudWorkspace.status(job.chatId).catch(() => null);
        if (cached?.pending?.id) {
          const resumed = await cloudWorkspace.resume(job.chatId, cached.pending.id).catch(() => cached);
          await acceptCloudChat(resumed);
        } else if (cached?.lastJob === job.id) await acceptCloudChat(cached);
        else throw error;
      } finally {
        submitting = null;
        showBuildStatus();
        scheduleBuildPoll();
      }
    });
    return;
  }
  void runAction(formStatus, async () => {
    const turn = userMessage(input);
    const earlier = conversation;
    conversation = [...earlier, turn];
    renderConversation({ latest: true });
    let activeModel = null;
    let plannedParts = [];
    const progress = (message, modelId) => {
      if (modelId) activeModel = modelId;
      status(formStatus, [message, activeModel, plannedParts.length && 'Planned parts · ' + plannedParts.join(' · ')].filter(Boolean).join(' · '));
    };
    const generate = async request => {
      const prefix = request.repair ? 'Repair pass · ' : ({
        plan: 'Planning · ', build: 'Designing · ', discuss: 'Discussing · ',
      }[request.stage] ?? '');
      activeModel = null;
      if (withSubscription) {
        let label = 'Connecting to ChatGPT…';
        progress(prefix + label);
        return subscription.generate(request, (phase, modelId) => {
          label = {
            waiting: 'Waiting for ChatGPT to respond…',
            reasoning: 'ChatGPT is reasoning through your request…',
            replying: 'ChatGPT is preparing its reply…',
          }[phase] ?? label;
          progress(prefix + label, phase === 'model' ? modelId : null);
        });
      }
      progress(prefix + 'Waiting for GPT-5.4 mini to reply…');
      const response = await fetch('/api/design', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(request),
      });
      let payload;
      try { payload = await response.json(); }
      catch { throw new Error('The design service did not respond. Try again.'); }
      if (!response.ok) throw Object.assign(new Error(payload.error || 'The design service could not complete the request.'), { code: payload.code });
      return payload;
    };
    try {
      let planningModel;
      let plannedChecks = [];
      if (withSubscription && input.stage === 'build') input.advanced = true;
      if (input.advanced && subscription.planningEnabled()) {
        let proposal;
        try { proposal = await generate({ ...input, stage: 'plan' }); }
        catch (error) {
          if (error.code !== 'model_timeout') throw error;
          progress('Planning timed out. Starting a direct CAD build…');
        }
        if (typeof proposal?.plan === 'string') {
          input.plan = proposal.plan;
          planningModel = proposal.model;
          plannedParts = readPlanComponents(proposal.components);
          plannedChecks = readDimensionChecks(proposal.checks);
        }
      }
      const result = await runDesignTurn({ ...input, plannedChecks }, {
        generate: async request => {
          const response = await generate(request);
          if (input.stage === 'discuss') return { ...response, design: null };
          return { ...response, checks: plannedChecks.length ? plannedChecks : response.checks };
        }, progress,
        build: async (design, checks) => {
          // Let the status paint before building geometry.
          await new Promise(resolve => setTimeout(resolve, 40));
          if (design.engine === 'cadquery') progress('Building the solid in CadQuery…');
          return buildPreview(design, checks);
        },
      });
      if (description.value.trim() === input.description) description.value = '';
      const reply = { role: 'assistant', text: result.reply.reply, choices: result.reply.choices };
      if (result.repaired) reply.text += '\n\nPrintLab corrected the geometry after the first check.';
      if (result.modelId) reply.model = result.modelId;
      if (planningModel) reply.planningModel = planningModel;
      if (result.issues) reply.issues = result.issues;
      if (result.candidate) {
        const omitted = result.candidate.omittedLabels;
        if (omitted?.length) reply.text += '\n\nThe concept preview leaves out these optional details that could not join the CAD solid: ' + omitted.join(', ') + '.';
        reply.version = installModel(result.candidate);
      }
      chat.updated = Date.now();
      saveConversation([...earlier, turn, reply]);
      status(formStatus);
    } catch (error) {
      conversation = earlier;
      renderConversation();
      throw error;
    }
  });
});

$('stop-build').addEventListener('click', () => runAction(formStatus, async () => {
  const pending = chat?.pending;
  if (pending) await acceptCloudChat(await cloudWorkspace.stop(chat.id, pending.id));
  scheduleBuildPoll();
}));

$('load-sample').addEventListener('click', () => runAction(formStatus, async () => {
  measurement.value = '64 mm overall width, 5 mm hole diameter';
  await setModel(bracket);
  status(formStatus, 'Sample loaded. Edit its features or ask for a revision.');
  afterGeneration();
}));
$('new-design').addEventListener('click', () => runAction(formStatus, async () => {
  await openChat(newChat(selectedFolder ?? ''));
  description.focus();
}));
$('folder-select').addEventListener('change', event => {
  selectedFolder = event.target.value === 'all' ? null : event.target.value.slice(7);
  renderSavedChats();
});
$('new-folder').addEventListener('click', () => {
  const form = $('folder-form');
  form.hidden = !form.hidden;
  $('new-folder').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) $('folder-name').focus();
});
$('folder-form').addEventListener('submit', event => {
  event.preventDefault();
  void runAction(formStatus, async () => {
    const name = folderName($('folder-name').value);
    if (!name) throw new Error('Enter a folder name of up to 40 characters.');
    workspace.folders = foldersFrom(workspace.folders ?? [], name);
    selectedFolder = workspace.folders.find(folder => folder.toLowerCase() === name.toLowerCase());
    $('folder-name').value = '';
    $('folder-form').hidden = true;
    $('new-folder').setAttribute('aria-expanded', 'false');
    persist(false);
    if (cloudReady) {
      workspace.folders = foldersFrom(await cloudWorkspace.addFolder(name), workspace.folders);
      persist(false);
    }
  });
});
$('move-folder').addEventListener('change', event => {
  if (!event.target.value || !chat || chat.pending) return;
  chat.folder = event.target.value.slice(7);
  chat.updated = Math.max(Date.now(), chat.updated + 1);
  selectedFolder = chat.folder;
  persist(false, true);
});
$('export-chats').addEventListener('click', () => runAction($('archive-status'), async () => {
  if (!chat) return;
  $('archive-result').hidden = false;
  $('download-archive').hidden = true;
  $('share-archive').hidden = true;
  status($('archive-status'), 'Preparing your backup…');
  persist();
  const signal = AbortSignal.timeout(15_000);
  let signedOut = !owner;
  const snapshot = await prepareWorkspaceBackup(workspace, async ref => {
    const options = { signal, cachedOnly: signedOut || !navigator.onLine };
    try {
      return await cloudWorkspace.version(ref, options);
    } catch (error) {
      if (error.status === 401) signedOut = true;
      if (error.status >= 500 && !signal.aborted) return cloudWorkspace.version(ref, options);
      throw error;
    }
  });
  const exportedAt = new Date();
  const filename = 'printlab-chats-' + exportedAt.toISOString().slice(0, 10) + '.json';
  archiveFile = new File([exportWorkspace(snapshot, exportedAt)], filename, { type: 'application/json' });
  if (archiveUrl) URL.revokeObjectURL(archiveUrl);
  archiveUrl = URL.createObjectURL(archiveFile);
  $('download-archive').href = archiveUrl;
  $('download-archive').download = filename;
  $('download-archive').hidden = false;
  $('share-archive').hidden = !navigator.canShare?.({ files: [archiveFile] });
  const count = snapshot.chats.length;
  const missing = snapshot.unavailableVersions.length;
  const ready = `Backup ready for ${count} ${count === 1 ? 'chat' : 'chats'}.`;
  const skipped = missing ? ` ${missing} unavailable model ${missing === 1 ? 'version is' : 'versions are'} listed in the backup without geometry.` : '';
  const tip = missing && signedOut ? ' Sign in and export again to include any available cloud models.' : '';
  status($('archive-status'), ready + skipped + tip);
}));
$('share-archive').addEventListener('click', async () => {
  if (!archiveFile) return;
  try { await navigator.share({ files: [archiveFile] }); }
  catch (error) {
    if (error.name !== 'AbortError') status($('archive-status'), 'Sharing is unavailable. Use Save backup JSON.', true);
  }
});
$('chat-select').addEventListener('change', event => {
  const next = workspace.chats.find(item => item.id === event.target.value);
  if (next) void runAction(formStatus, async () => {
    try { await openChat(next); }
    finally { renderSavedChats(); }
  });
});
$('undo').addEventListener('click', () => runAction($('version-status'), async () => {
  await chooseVersion(chat.versions[chat.selected]?.parent);
}));
$('version-select').addEventListener('change', event => {
  const index = Number(event.target.value);
  void runAction($('version-status'), async () => {
    try { await chooseVersion(index); }
    finally { renderVersions(); }
  });
});
function compareWith(index) {
  return runAction($('version-status'), async () => {
    try {
      const reference = chat.versions[index];
      const candidate = reference ? await buildVersion(reference) : null;
      comparison = candidate;
      compared = candidate ? index : -1;
      viewer?.setModel(model, comparison, true);
    } finally {
      renderVersions();
    }
  });
}

$('compare-version').addEventListener('change', event => compareWith(Number(event.target.value)));
$('compare-source').addEventListener('click', () => compareWith(chat.versions[chat.selected].parent));
$('chat-messages').addEventListener('click', event => {
  const link = event.target.closest('button[data-version]');
  if (!link) return;
  void runAction(formStatus, async () => {
    await chooseVersion(Number(link.dataset.version));
    $('preview-title').scrollIntoView({ block: 'start' });
  });
});
$('reset-view').addEventListener('click', () => viewer?.reset());
$('prototype-mode').addEventListener('change', () => { persist(); refreshControls(); });
$('confirm-dimensions').addEventListener('change', refreshControls);
$('feature-list').addEventListener('keydown', event => {
  if (event.key === 'Enter' && event.target.matches('input')) $('apply-edits').click();
});
$('apply-edits').addEventListener('click', () => runAction($('feature-status'), async () => {
  const edited = structuredClone(model.design);
  for (const field of $('feature-list').querySelectorAll('input')) {
    const { index, group, axis } = field.dataset;
    edited.features[index][group][axis] = field.valueAsNumber;
  }
  if (JSON.stringify(validateDesign(edited)) === JSON.stringify(model.design)) {
    status($('feature-status'), 'No dimensions changed.');
    return;
  }
  await setModel(edited);
  status($('feature-status'), 'Changes applied.');
}));
async function download(format) {
  if (!model.asset) {
    saveFile(format === 'stl' ? encodeSTL(model) : decodeFile(model.step), exportName() + '.' + format, 'model/' + format);
    return;
  }
  const name = exportName().slice(0, 120);
  const link = document.createElement('a');
  link.href = modelFile(model.asset, format) + '&name=' + encodeURIComponent(name);
  link.download = name + '.' + format;
  document.body.append(link);
  link.click();
  link.remove();
}
for (const format of ['stl', 'step']) $('export-' + format).addEventListener('click', () => runAction($('version-status'), () => download(format)));
$('export-json').addEventListener('click', () => saveFile(JSON.stringify(model.design, null, 2), exportName() + '.json', 'application/json'));

$('open-bridge').addEventListener('click', () => {
  status($('bridge-status'));
  $('bridge').showModal();
});
$('copy-prompt').addEventListener('click', async () => {
  const input = currentInput();
  if (!input.description && !input.measurement && !input.image) {
    if (input.previous) {
      status($('bridge-status'), 'Enter the change you want in the design brief, then copy it here.', true);
      return;
    }
    input.description = bracketDescription;
  }
  const text = portablePrompt(input);
  try {
    await navigator.clipboard.writeText(text);
    status($('bridge-status'), 'Design prompt copied.');
  } catch {
    $('import-text').value = text;
    $('import-text').select();
    status($('bridge-status'), 'Copy the selected prompt, then replace it with the design JSON.');
  }
});
$('import-json').addEventListener('click', () => runAction($('bridge-status'), async () => {
  const raw = $('import-text').value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('Paste the complete JSON design, then try again.'); }
  await setModel(checkPhotoScale(validateDesign(data), currentInput()));
  $('bridge').close();
  $('import-text').value = '';
  afterGeneration();
}));

$('workspace-sign-in').addEventListener('click', () => $('open-settings').click());
$('import-chats').addEventListener('click', () => $('chat-backup').click());
$('chat-backup').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  void runAction(formStatus, async () => {
    const { chats: items, folders } = importWorkspace(await file.text());
    workspace.folders = foldersFrom(workspace.folders ?? [], folders);
    if (cloudReady) {
      for (const folder of folders) if (folder !== 'test') await cloudWorkspace.addFolder(folder);
    }
    for (const item of items) {
      if (workspace.chats.some(existing => existing.id === item.id && (existing.pending || existing.updated >= item.updated))) continue;
      workspace.chats = workspace.chats.filter(existing => existing.id !== item.id);
      workspace.chats.push(item);
      if (cloudReady) queueCloudSave(item);
    }
    persist(false);
    const recent = [...items].sort((a, b) => b.updated - a.updated)[0];
    await openChat(workspace.chats.find(item => item.id === recent.id));
    status(formStatus, 'Chat backup imported.');
  });
});
let draftTimer;
for (const field of [description, measurement]) field.addEventListener('input', () => {
  if (!chat || chat.pending) return;
  clearTimeout(draftTimer);
  const id = chat.id;
  draftTimer = setTimeout(() => { if (chat?.id === id) persist(); }, 450);
});
window.addEventListener('online', () => { if (owner) void syncWorkspace(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && chat && !chat.pending) persist();
  else if (!document.hidden && owner) void syncWorkspace();
});

try {
  viewer = createViewer($('viewport'));
} catch {
  status(viewerMessage, '3D preview requires WebGL. You can still inspect dimensions and download the model.');
}
void runAction(formStatus, async () => {
  try { workspace = loadWorkspace(localStorage); }
  catch { /* Storage may be unavailable in this browser. */ }
  const initial = workspace.chats.find(item => item.id === workspace.active) ?? newChat();
  try {
    await openChat(initial);
    if (owner) setTimeout(syncWorkspace, 0);
  } catch (error) {
    if (!initial.versions.length) {
      status(viewerMessage, 'The geometry engine could not load.');
      throw error;
    }
    await openChat(newChat());
    status(formStatus, 'The saved model could not be opened. Your saved chat is still listed.', true);
  }
});
