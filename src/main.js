import wasmUrl from '@cad-wasm?url';
import './style.css';
import { axes, bracket, bracketDescription, checkPhotoScale, maxPhotoPayload, maxReferencePhotos, portablePrompt, readPlanComponents, readChatHistory, readDimensionChecks, replyChoices, validateDesign } from './spec.js';
import { checksHeading } from './dimension-checks.js';
import { buildModel, encodeSTL } from './geometry.js';
import { buildCadPreview, decodeFile, readCadMesh } from './cad-preview.js';
import { runDesignTurn } from './design-turn.js';
import { createMarking } from './marking.js';
import { createViewer } from './viewer.js';
import { subscriptionUI } from './subscription.js';
import { addVersion, chatTitle, exportWorkspace, importWorkspace, loadWorkspace, newChat, prepareWorkspaceBackup, saveWorkspace } from './chat-history.js';

import { userMessage } from './chat-message.js';
import { defaultModelColor, readModelColor } from './model-color.js';
import { bambuFile, printer, singlePart } from './bambu-file.js';
import { crowdedNote, placeTowers } from './plate-room.js';
import { isColored, writePalette } from './parts.js';
import { chatFolder, folderName, foldersFrom } from './folders.js';
import { cloudWorkspace, modelFile } from './cloud-workspace.js';
import { describeImportStep, isImported, placedOperations, uploadQuery } from './import-spec.js';
import { account, accountOf, workspaceKey, rememberAccount } from './account.js';
import { peopleUI } from './people.js';
import { createIdeas } from './ideas.js';
import { createMeasuring } from './measure.js';
import { createFitting } from './fit.js';
import { describeTime, inches } from './guided.js';
import { checkFile, importDesign, introduce, partChoices, chosenSize, scaleChoices, uploadModel } from './model-upload.js';

const $ = id => document.getElementById(id);
const description = $('description');
const measurement = $('measurement');
const formStatus = $('form-status');
const viewerMessage = $('viewer-message');
let viewer;
let marking = null;
let model;
let mode = 'sample';
let photos = [];
let addingPhotos = false;
let photoRequest = 0;
let apiKey = '';
let busy = false;
let afterBusy = null; // The last tap made while something else was finishing.
let loading = null; // The model being fetched for the open project.
let conversation = [];
let workspace = { active: null, chats: [], folders: [] };
let selectedFolder = null;
let managedProject;
let librarySignature;
let chatScroll = 0;
let showLatestOnChat = false;
const libraryStatus = $('library-status');
const pages = [...document.querySelectorAll('[data-page]')];
const pageLinks = [...document.querySelectorAll('[data-page-link]')];

function renderPage() {
  const requested = location.hash === '#preview-title' ? 'preview' : location.hash.slice(1);
  const current = pages.some(page => page.dataset.page === requested) ? requested : 'chat';
  const chatPage = pages.find(page => page.dataset.page === 'chat');
  if (current !== 'chat' && !chatPage.hidden) chatScroll = $('chat-thread').scrollTop;
  const returningToChat = current === 'chat' && chatPage.hidden;
  for (const page of pages) page.hidden = page.dataset.page !== current;
  if (returningToChat) {
    if (showLatestOnChat) scrollToLatest();
    else $('chat-thread').scrollTop = chatScroll;
  }
  for (const link of pageLinks) {
    if (link.dataset.pageLink === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function goTo(page) {
  if (location.hash !== '#' + page) history.pushState(null, '', '#' + page);
  renderPage();
}

// Safari shows a pressed button only on pages that listen for touches.
document.addEventListener('touchstart', () => {}, { passive: true });
window.addEventListener('hashchange', renderPage);
window.addEventListener('popstate', renderPage);
for (const link of pageLinks) link.addEventListener('click', event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  goTo(link.dataset.pageLink);
  document.querySelector('[data-page="' + link.dataset.pageLink + '"] h1').focus({ preventScroll: true });
});
for (const page of pages) page.querySelector('h1').tabIndex = -1;
renderPage();
let archiveUrl;
let archiveFile;
let chat;
let comparison = null;
let compared = -1;
let signedIn = false;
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
    (button.closest('dialog[open]') ?? document.body).append(field);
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
  showLatestOnChat = !thread.getClientRects().length;
  if (!showLatestOnChat) thread.scrollTop = thread.scrollHeight;
}

function photoReceiptText(receipt, count) {
  const plural = count > 1;
  const subject = plural ? `${count} photos` : 'Photo';
  const labels = {
    waiting: `${subject} saved · waiting for the model`,
    planning: `${subject} received by the planner`,
    building: `${subject} received by the builder`,
    discussion: `${subject} received by the chat model`,
    unavailable: plural ? 'Reference photos unavailable · attach them again to retry' : 'Photo unavailable · attach it again to retry',
  };
  return Object.hasOwn(labels, receipt) ? labels[receipt] : '';
}

const checkMarks = { met: ['✓', 'Matches'], partly: ['~', 'Partly'], wrong: ['✕', 'Not right'], missing: ['✕', 'Missing'], unseen: ['•', 'Set when printing'] };

// Only one password box at a time, so a password manager offers the owner code to the right one.
$('api-key').closest('details')?.addEventListener('toggle', event => { $('api-key').type = event.target.open ? 'password' : 'text'; });

// The reply stays short. What was compared, corrected or left out is one tap away.
function checkDetails(check) {
  const details = document.createElement('details');
  details.className = 'check-details';
  const summary = document.createElement('summary');
  const missing = check.missing ?? [];
  const judged = (check.items ?? []).filter(item => item.status !== 'unseen');
  const met = judged.filter(item => item.status === 'met').length;
  summary.textContent = missing.length ? 'See what’s missing and why'
    : judged.length ? `${met} of ${judged.length} requests checked` : 'What I checked';
  details.classList.toggle('has-missing', missing.length > 0);
  const list = document.createElement('ul');
  const add = (kind, label, note) => {
    const [mark, spoken] = checkMarks[kind];
    const row = document.createElement('li');
    row.className = 'check-' + kind;
    const icon = document.createElement('span');
    icon.textContent = mark;
    icon.setAttribute('role', 'img');
    icon.setAttribute('aria-label', spoken);
    const text = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = label;
    text.append(name);
    if (note && kind !== 'met') {
      const reason = document.createElement('small');
      reason.textContent = note;
      text.append(reason);
    }
    row.append(icon, text);
    list.append(row);
  };
  for (const item of missing) add('missing', item.label, item.reason);
  for (const item of check.items ?? []) if (!missing.some(entry => entry.label === item.requirement)) add(item.status, item.requirement, item.evidence);
  const notes = [
    check.why,
    check.about,
    check.kept > 0 && `${check.kept > 0.999 ? 'More than 99.9' : Math.floor(check.kept * 1000) / 10}% of your file’s own surface is untouched.`,
    check.rounds > 1 && `Took ${check.rounds} rounds.`,
    check.adjusted?.length && `Moved into contact with the surface: ${check.adjusted.join(', ')}.`,
    !check.pictured && 'The solid was checked, but the finished shape was not compared with your request.',
  ].filter(Boolean);
  if (/^[a-f0-9]{64}$/.test(check.picture)) {
    const link = document.createElement('a');
    link.className = 'check-picture';
    link.href = modelFile(check.picture, 'png');
    link.target = '_blank';
    link.rel = 'noopener';
    const image = document.createElement('img');
    image.alt = 'The finished model from several sides, with one view cut in half';
    // Load it on the first tap.
    link.classList.add('is-loading');
    details.addEventListener('toggle', () => { image.src ||= link.href; }, { once: true });
    image.addEventListener('load', () => link.classList.remove('is-loading'));
    image.addEventListener('error', () => link.remove());
    link.append(image);
    details.append(summary, link);
  } else details.append(summary);
  if (check.unasked?.length) {
    const heading = document.createElement('p');
    heading.textContent = 'In your photo, but not in the model:';
    const extra = document.createElement('ul');
    extra.append(...check.unasked.map(({ detail }) => Object.assign(document.createElement('li'), { textContent: detail })));
    extra.className = 'check-unasked';
    details.append(list, heading, extra);
  } else details.append(list);
  details.append(...notes.map(note => {
    const line = document.createElement('p');
    line.textContent = note;
    return line;
  }));
  return details;
}

function fileDetails(lines) {
  const details = document.createElement('details');
  details.className = 'check-details';
  const summary = document.createElement('summary');
  summary.textContent = 'About this file';
  details.append(summary, ...lines.map(text => {
    const line = document.createElement('p');
    line.textContent = text;
    return line;
  }));
  return details;
}

function renderConversation({ latest = false } = {}) {
  const list = $('chat-messages');
  const pendingTurn = submitting?.chatId === chat?.id ? submitting?.turn : null;
  const turns = pendingTurn && !conversation.some(turn => turn.buildId === pendingTurn.buildId)
    ? [...conversation, pendingTurn] : conversation;
  const signatures = turns.map(turn => JSON.stringify(turn));
  const switched = renderedChat !== chat?.id;
  const canAppend = !switched && renderedTurns.every((turn, index) => signatures[index] === turn);
  if (!canAppend) list.replaceChildren();
  const items = turns.slice(canAppend ? renderedTurns.length : 0).map(turn => {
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
    if (turn.role === 'assistant' && turn.options?.length) item.append(ideas.cards(turn.options));
    if (turn.role === 'assistant' && turn.measuring) item.append(measuring.card());
    if (turn.role === 'assistant' && turn.check) item.append(checkDetails(turn.check));
    if (turn.role === 'assistant' && Array.isArray(turn.about) && turn.about.length) item.append(fileDetails(turn.about));
    const receiptText = turn.role === 'assistant' && !turn.options && !turn.measuring && photoReceiptText(turn.photoReceipt, turn.photoCount);
    if (receiptText) {
      const receipt = document.createElement('small');
      receipt.className = 'chat-model';
      receipt.textContent = receiptText;
      item.append(receipt);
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
      link.className = (turn.print ? 'button primary' : 'link-button') + ' chat-version-link';
      link.dataset.version = turn.version;
      link.setAttribute('aria-controls', 'viewport');
      link.textContent = turn.fit ? 'Open the test print' : 'Open ' + versionLabel(turn.version);
      if (turn.print) {
        const cost = document.createElement('small');
        cost.className = 'print-cost';
        cost.textContent = `Prints in about ${describeTime(turn.print.minutes)}, ${turn.print.grams} g. Bambu Studio shows the exact time.`;
        item.append(cost);
      }
      item.append(link);
      if (turn.fit) item.append(fitting.card());
    }
    return item;
  });
  list.append(...items);
  renderedChat = chat?.id;
  renderedTurns = signatures;
  $('chat-empty').hidden = turns.length > 0;
  const last = conversation.at(-1);
  const suggestions = $('quick-replies');
  const choices = last?.role === 'assistant' ? replyChoices(last.choices, Number.isInteger(last.version)) : [];
  showKeepGoing();
  $('suggestion-tools').classList.toggle('has-value', Boolean(choices.length));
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
      $('suggestion-dialog').close();
      description.focus({ preventScroll: true });
    });
    return button;
  }));
  if (latest || switched) scrollToLatest();
}

$('keep-going').addEventListener('click', () => {
  const missing = conversation.at(-1)?.check?.missing ?? [];
  if (!missing.length || busy || chat?.pending) return;
  description.value = ('Keep working on this. Still to fix:\n' + missing.map(item => '- ' + item.label).join('\n')).slice(0, description.maxLength);
  $('design-form').requestSubmit();
});

$('add-unasked').addEventListener('click', () => {
  const extra = conversation.at(-1)?.check?.unasked ?? [];
  if (!extra.length || busy || chat?.pending) return;
  description.value = ('Add these details from my photo:\n' + extra.map(({ detail, where }) => `- ${detail}${where ? ` (${where})` : ''}`).join('\n')).slice(0, description.maxLength);
  $('design-form').requestSubmit();
});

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

function status(element, message = '', error = false) {
  if (element.textContent !== message) element.textContent = message;
  element.hidden = !message;
  element.classList.toggle('error', error);
}
function showConnection(connected) {
  $('open-settings').classList.toggle('connected', Boolean(connected || apiKey));
}

/** Another person's library starts from a clean page. Nothing of the one before it stays in memory. */
function switchAccount(state, { first = false } = {}) {
  try {
    rememberAccount(localStorage, state.person);
    if (first) sessionStorage.setItem('printlab-welcome', 'yes');
  } catch {
    return status($('save-status'), 'This browser does not let PrintLab save anything, so signing in with a name is not possible here.', true);
  }
  history.replaceState(null, '', location.pathname + '#chat');
  location.reload();
}
const people = peopleUI({ state: () => subscription.state(), entered: switchAccount });
const subscription = subscriptionUI({ onSignOut: () => switchAccount({}), onChange: state => {
  people.draw(state);
  if (state.signedIn && accountOf(state) !== account().id) return switchAccount(state);
  $('account-name').textContent = state.person?.name ?? '';
  $('account-name').hidden = !state.person;
  showLibraryLoading();
  showConnection(state.connected);
  if (signedIn === Boolean(state.signedIn) && workspaceEnabled === Boolean(state.cloud)) return;
  signedIn = Boolean(state.signedIn);
  workspaceEnabled = Boolean(state.cloud);
  cloudReady = false;
  $('workspace-sign-in').hidden = signedIn;
  if (signedIn && workspaceEnabled) void syncWorkspace();
  else {
    clearTimeout(pollTimer);
    status($('save-status'));
    refreshControls();
  }
} });

function refreshControls() {
  const revising = mode === 'design' || Boolean(loading && chat.versions.length);
  description.placeholder = conversation.length || revising ? 'Reply or ask for a change…' : 'e.g. A hook for my garden hose, on this wall';
  const pending = Boolean(chat && (chat.pending || submitting?.chatId === chat.id));
  for (const field of [description, measurement]) field.disabled = pending;
  const building = Boolean(chat?.pending);
  showKeepGoing();
  const thread = $('chat-thread');
  const atEnd = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
  status($('pending-reply'), building ? pendingSummary(chat.pending) : pending ? 'Sending…' : '');
  if (pending && atEnd) thread.scrollTop = thread.scrollHeight;
  $('ideas-toggle').hidden = !ideas.possible();
  $('ideas-first').disabled = busy || pending;
  const action = ideas.wanted() ? 'Show me ideas' : $('prototype-mode').checked ? 'Build concept' : 'Build model';
  $('generate').setAttribute('aria-label', action);
  $('generate').title = action;
  $('copy-conversation').disabled = !conversation.length;
  $('model-color').disabled = !model || busy || pending;
  const kept = chat?.brief?.photos?.length ?? 0;
  $('kept-photos').hidden = !kept;
  $('kept-photos-count').textContent = `${plural(kept, 'photo')} kept with this project`;
  $('attach-tools').classList.toggle('has-value', Boolean(photos.length || kept));
  $('measure-tools').classList.toggle('has-value', Boolean(measurement.value.trim() || $('photo-on-grid').checked));
  for (const id of ['attach-tools', 'measure-tools']) $(id).disabled = busy || pending;
  $('load-sample').hidden = mode === 'unavailable' || revising || Boolean(conversation.length);
  for (const id of ['generate', 'discuss', 'prototype-mode', 'apply-edits', 'load-sample', 'new-design', 'library-new-project', 'library-open-model', 'open-model', 'import-json', 'new-folder', 'version-select', 'compare-version', 'compare-source']) $(id).disabled = busy;
  for (const id of ['generate', 'discuss', 'prototype-mode', 'apply-edits', 'load-sample', 'import-json']) $(id).disabled ||= pending;
  for (const id of ['generate', 'discuss']) $(id).disabled ||= addingPhotos;
  for (const id of ['photo', 'camera', 'take-photo']) $(id).disabled = addingPhotos || pending || photos.length >= maxReferencePhotos;
  $('import-chats').disabled = busy;
  $('export-chats').disabled = busy || !workspace.chats.length;
  $('save-project').disabled = busy || Boolean(workspace.chats.find(item => item.id === managedProject)?.pending);
  for (const button of document.querySelectorAll('#chat-messages .chat-version-link, #quick-replies button')) button.disabled = busy;
  $('undo').disabled = busy || (chat?.versions[chat.selected]?.parent ?? -1) < 0;
  for (const id of ['turn-over', 'reset-view']) $(id).disabled = !model || !viewer;
  const unconfirmed = model?.design.needsReview && !stepByStep() && !$('confirm-dimensions').checked;
  const mayExport = !busy && model && !model.design.concept && !unconfirmed;
  const crowded = Boolean(model) && model.printing !== 'same' && noRoomForTower(model);
  $('export-3mf').disabled = !mayExport || crowded || Boolean(model?.previewUnavailable && !model?.asset);
  for (const field of document.querySelectorAll('#color-list input')) field.disabled = busy || pending;
  $('export-stl').disabled = !mayExport || Boolean(model?.previewUnavailable && !model?.asset);
  $('export-step').disabled = !mayExport;
  $('compare-version').disabled ||= !model;
  $('compare-source').disabled ||= !model;
  $('apply-edits').disabled ||= !model;
  for (const control of document.querySelectorAll('[data-assembly-edit]')) control.disabled = busy || pending;
  $('export-step').hidden = !model?.step && !model?.asset || model.exact === false;
  const exportNote = model?.design.concept ? 'Concept preview. Build with Prototype mode off to enable model downloads.'
    : unconfirmed ? 'Confirm the dimensions below to enable downloads.'
      : model && model.printing !== 'same' && piecesOf(model).some(tooBig) ? `${piecesOf(model).length > 1 ? 'A part' : 'This model'} is bigger than the ${printer.bed} mm bed. Ask me to split it into parts that fit.` : crowded ? crowdedNote : '';
  status($('model-export-note'), exportNote);
  marking?.draw();
  ideas.refresh();
  measuring.refresh();
  fitting.refresh();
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
  const name = feature.label + ({ cut: ' · Removed material', paint: ' · Color only' }[feature.action] ?? '');
  badge.textContent = name + ' · Highlighting…';
  const selectedModel = model;
  if (!highlightCache.has(selectedModel)) highlightCache.set(selectedModel, new Map());
  const cache = highlightCache.get(selectedModel);
  try {
    if (!cache.has(index)) {
      const shape = selectedModel.design.engine === 'cadquery'
        ? subscription.compile(selectedModel.design, index).then(result => ({ ...readCadMesh(result.stl), part: result.part }))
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

/** The named sizes of a shape that was written as code. Changing one makes the shape again, without asking the AI. */
function sizeControls(feature, index) {
  const controls = document.createElement('div');
  controls.className = 'feature-sizes';
  const fields = feature.sizes.map(({ label: title, value }) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    Object.assign(input, { type: 'number', step: 'any', value });
    input.dataset.assemblyEdit = '';
    const other = document.createElement('small');
    const convert = () => { other.textContent = input.valueAsNumber > 0 ? inches(input.valueAsNumber) : ''; };
    input.addEventListener('input', convert);
    convert();
    label.append(document.createTextNode(title), input, other);
    controls.append(label);
    return input;
  });
  const update = document.createElement('button');
  Object.assign(update, { type: 'button', className: 'button outline compact', textContent: 'Use these sizes' });
  update.dataset.assemblyEdit = '';
  const original = model;
  update.addEventListener('click', () => {
    if (model !== original || !chat || chat.pending || submitting?.chatId === chat.id) return;
    void runAction($('feature-status'), async () => {
      const design = structuredClone(original.design);
      design.operations[index].sizes.forEach((size, place) => { size.value = fields[place].valueAsNumber; });
      await setModel(validateDesign(design));
    });
  });
  return [controls, update];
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
    summary.textContent = feature.label + ({ cut: ' · Cut', paint: ' · Color' }[feature.action] ?? '');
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
    const change = document.createElement('button');
    change.type = 'button';
    change.className = 'link-button feature-change';
    change.textContent = 'Change this';
    change.addEventListener('click', () => marking.feature(feature));
    item.append(jump, ...(isImported(model.design) && !placedOperations(model.design).includes(feature) ? [] : [change]));
    if (advanced) {
      const kind = document.createElement('p');
      kind.textContent = isImported(model.design) && describeImportStep(feature) ? describeImportStep(feature)
        : feature.kind === 'text' ? `Lettering · “${feature.text}”`
        : feature.kind === 'code' ? 'A shape of its own, made for this part'
        : feature.kind === 'assemblyPattern' ? `${feature.count} copies · ${feature.pitch} mm pitch · ${feature.lengthScale}× length`
        : feature.kind;
      if (feature.kind === 'code') kind.className = 'feature-code';
      item.append(kind);
      if (feature.kind === 'assemblyPattern') {
        const controls = document.createElement('div');
        controls.className = 'feature-grid';
        const fields = new Map();
        for (const [key, title, step] of [
          ['count', 'Copies', '1'], ['pitch', 'Pitch (mm)', 'any'], ['lengthScale', 'Length scale', 'any'],
        ]) {
          const label = document.createElement('label');
          label.textContent = title;
          const input = document.createElement('input');
          input.type = 'number';
          input.step = step;
          input.value = feature[key];
          input.dataset.assemblyEdit = '';
          label.append(input);
          controls.append(label);
          fields.set(key, input);
        }
        const update = document.createElement('button');
        update.type = 'button';
        update.className = 'button outline compact';
        update.dataset.assemblyEdit = '';
        update.textContent = 'Apply to all copies';
        const original = model;
        update.addEventListener('click', () => {
          if (model !== original || !chat || chat.pending || submitting?.chatId === chat.id) return;
          void runAction($('feature-status'), async () => {
            const design = structuredClone(original.design);
            for (const [key, input] of fields) design.operations[index][key] = input.valueAsNumber;
            await setModel(validateDesign(design));
          });
        });
        item.append(controls, update);
      }
      if (feature.kind === 'code' && feature.sizes.length) item.append(...sizeControls(feature, index));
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

// A new browser starts with an empty list, so say that the projects are on their way.
function showLibraryLoading() {
  const empty = !$('project-list').childElementCount;
  const waiting = empty && !$('project-search').value.trim() && !cloudReady && (cloudLoading || subscription.checking());
  $('folder-empty').hidden = !empty;
  $('folder-empty').textContent = waiting ? 'Loading your projects…' : $('project-search').value.trim() ? 'No matching projects.' : 'No projects here yet.';
  $('folder-empty').classList.toggle('is-loading', waiting);
}

function renderSavedChats() {
  const folders = ['', ...foldersFrom(workspace.folders ?? [], workspace.chats.map(chatFolder))];
  const folderLabel = folder => folder || 'Unfiled';
  const lower = value => value.toLowerCase();
  const folderCount = folder => workspace.chats.filter(item => lower(chatFolder(item)) === lower(folder)).length;
  const query = $('project-search').value.trim().toLowerCase();
  const visible = workspace.chats.filter(item =>
    (selectedFolder === null || lower(chatFolder(item)) === lower(selectedFolder)) &&
    (!query || [chatTitle(item), chatFolder(item), ...item.versions.map(version => version.design?.name ?? version.name ?? '')].some(value => lower(value).includes(query))));
  const context = chat && (chat.messages.length || chat.versions.length || chat.title) ? chatTitle(chat) : 'New project';
  if ($('chat-project').textContent !== context) {
    $('chat-project').textContent = context;
    $('preview-project').textContent = context;
    $('preview-name').hidden = $('preview-name').textContent === context;
  }
  const signature = JSON.stringify([selectedFolder, query, chat?.id, folders.map(folder => [folder, folderCount(folder)]),
    visible.map(item => [item.id, chatTitle(item), item.versions.length, Boolean(item.pending), chatFolder(item)])]);
  if (librarySignature === signature) return;
  librarySignature = signature;
  const sortedFolders = [...folders].sort((a, b) => a.localeCompare(b));
  const folderChoices = [[null, 'All projects', workspace.chats.length],
    ...sortedFolders.map(folder => [folder, folderLabel(folder).split('/').at(-1), folderCount(folder)])];
  $('folder-list').replaceChildren(...folderChoices.map(([folder, name, count]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'folder-row';
    button.dataset.folder = folder === null ? 'all' : 'folder:' + folder;
    button.textContent = name;
    const pieces = folder?.split('/') ?? [];
    const parent = pieces.slice(0, -1).join('/');
    if (pieces.length > 1) button.style.setProperty('--folder-depth', pieces.length - 1);
    const showOnMobile = selectedFolder === null ? !parent : folder !== null && folder !== '' && lower(parent) === lower(selectedFolder);
    button.classList.toggle('folder-mobile-hidden', !showOnMobile);
    button.setAttribute('aria-pressed', String(folder === selectedFolder));
    const total = document.createElement('span');
    total.textContent = count;
    button.append(total);
    return button;
  }));
  document.querySelector('.library-page').classList.toggle('inside-folder', selectedFolder !== null);
  $('folder-back').hidden = selectedFolder === null;
  $('folder-back').textContent = selectedFolder?.includes('/') ? '‹ Parent folder' : '‹ All projects';
  $('folder-heading').textContent = selectedFolder === null ? 'Recent projects' : folderLabel(selectedFolder);
  $('project-list').replaceChildren(...visible.map(item => {
    const row = document.createElement('li');
    row.className = 'project-row';
    row.classList.toggle('current-project', item.id === chat?.id);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'project-open';
    open.dataset.project = item.id;
    const name = document.createElement('strong');
    name.textContent = chatTitle(item);
    const info = document.createElement('small');
    info.textContent = [folderLabel(chatFolder(item)), item.versions.length ? `${item.versions.length} ${item.versions.length === 1 ? 'version' : 'versions'}` : 'No model', item.pending && 'Building'].filter(Boolean).join(' · ');
    open.append(name, info);
    const actions = document.createElement('button');
    actions.type = 'button';
    actions.className = 'project-menu link-button';
    actions.dataset.manage = item.id;
    actions.textContent = '⋯';
    actions.setAttribute('aria-label', 'Options for ' + name.textContent);
    row.append(open, actions);
    return row;
  }));
  showLibraryLoading();
  $('export-chats').disabled = busy || !workspace.chats.length;
}

function versionLabel(index) {
  return 'Version ' + (index + 1);
}

function renderDimensionComparison() {
  $('dimension-comparison').hidden = !comparison || !model;
  if (!comparison || !model) return;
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
  $('new-version').hidden = !model || selected >= versions.length - 1;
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
  $('overlay-legend').hidden = !comparison || !model || !viewer;
  $('overlay-active').textContent = versionLabel(selected);
  $('overlay-other').textContent = versionLabel(compared);
  $('undo').title = 'View the version this one was based on';
}

const piecesOf = value => value.parts ?? [{ name: value.design.name, dimensions: value.dimensions }];
const tooBig = ({ dimensions: [width, depth, height] }) => Math.max(width, depth) > printer.bed || height > printer.height;
const noRoomForTower = ({ parts, regions = [] }) => Boolean(parts?.every(part => part.bed)) && placeTowers(parts.map((part, index) => ({
  plate: part.plate, bed: part.bed, size: part.dimensions, colors: regions.filter(region => region.part === index + 1).map(region => region.color),
}))).some(plate => plate.crowded);
/** Whoever chose an idea from pictures and measured already gets plain words here, and nothing to confirm. */
const stepByStep = () => Boolean(chat?.brief?.approved);
const millimeters = sizes => sizes.map(n => Number(n.toFixed(2))).join(' × ') + ' mm';
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The parts and colors of the model, one tap behind a single line. */
function renderPieces() {
  const parts = model?.parts ?? [];
  const colors = model?.design.colors ?? [];
  $('pieces').hidden = parts.length < 2 && !colors.length;
  $('model-color-field').hidden = colors.length > 0;
  if ($('pieces').hidden) return;
  $('piece-summary').textContent = [parts.length > 1 && plural(parts.length, 'part'), colors.length && plural(colors.length, 'color')].filter(Boolean).join(' · ');
  $('piece-swatches').replaceChildren(...colors.map(({ hex }) => Object.assign(document.createElement('i'), { style: `background:${hex}` })));
  $('color-list').replaceChildren(...colors.map(({ name, hex }, index) => {
    const row = document.createElement('li');
    const label = document.createElement('label');
    const field = Object.assign(document.createElement('input'), { type: 'color', value: hex });
    field.setAttribute('aria-label', 'Color of ' + name);
    field.addEventListener('input', () => viewer?.setPalette(colors.map((color, other) => other === index ? field.value : color.hex)));
    field.addEventListener('change', () => recolor(index, field.value));
    const users = model.design.parts.filter((_, part) => (model.regions ?? []).some(region => region.part === part + 1 && region.color === index + 1)).map(part => part.name);
    const text = document.createElement('span');
    text.textContent = name;
    if (parts.length > 1 && users.length) text.append(Object.assign(document.createElement('small'), { textContent: users.join(', ') }));
    label.append(field, text);
    row.append(label);
    return row;
  }));
  const plates = Math.max(0, ...parts.map(part => part.plate ?? 0)) + 1;
  $('part-list').hidden = parts.length < 2;
  $('part-list').replaceChildren(...parts.map(part => {
    const row = document.createElement('li');
    const name = Object.assign(document.createElement('strong'), { textContent: part.name });
    const size = Object.assign(document.createElement('small'), { textContent: [millimeters(part.dimensions), plates > 1 && `plate ${part.plate + 1}`, tooBig(part) && 'too big for the bed'].filter(Boolean).join(' · ') });
    row.classList.toggle('too-big', tooBig(part));
    row.append(name, size);
    return row;
  }));
}

/** Another color is the same shape, so nothing is rebuilt. Trying a few in a row stays one version. */
function recolor(index, hex) {
  if (!model || busy || chat.pending || model.design.colors[index].hex === hex) return;
  const design = structuredClone(model.design);
  design.colors[index].hex = hex;
  const current = chat.versions[chat.selected];
  const candidate = { ...model, design: validateDesign(design) };
  const trying = current?.recolored && chat.selected === chat.versions.length - 1 && !conversation.some(turn => turn.version === chat.selected);
  if (trying) {
    const { ref: _ref, name: _name, ...kept } = current;
    chat.versions[chat.selected] = { ...kept, design: candidate.design };
    model = candidate;
    chat.updated = Math.max(Date.now(), chat.updated + 1);
    showModel(true);
  } else chat.versions[installModel(candidate)].recolored = true;
  $('pieces').open = true;
  persist(true, true);
}

function showModelColor(color = readModelColor(chat?.modelColor) ?? defaultModelColor) {
  if ($('model-color').value !== color) $('model-color').value = color;
  $('viewport').style.setProperty('--current-model-color', color);
  const rgb = Number.parseInt(color.slice(1), 16);
  const nearBlue = Math.hypot((rgb >> 16) - 101, ((rgb >> 8) & 255) - 216, (rgb & 255) - 255) < 105;
  const comparisonColor = nearBlue ? '#ffb36b' : '#65d8ff';
  $('viewport').style.setProperty('--comparison-color', comparisonColor);
  viewer?.setColors(model?.design.colors?.[0]?.hex ?? color, comparisonColor);
  viewer?.setPalette((model?.design.colors ?? []).map(({ hex }) => hex));
}

// Without a 3D view, show the pictures taken when the model was checked.
const still = $('viewer-still');
still.addEventListener('load', () => { still.hidden = false; status(viewerMessage); });
function showStill() {
  still.hidden = true;
  $('view-instructions').hidden = !viewer;
  if ((!viewer || model?.previewUnavailable) && model?.asset) still.src = modelFile(model.asset, 'png');
  else still.removeAttribute('src');
}

function showModel(preserveView = false) {
  showModelColor();
  showStill();
  const canvas = $('viewport').querySelector('canvas');
  if (canvas) canvas.hidden = !model;
  $('viewport').classList.remove('loading-model');
  $('retry-model').hidden = true;
  if (!model) {
    $('preview-name').textContent = loading ? '' : 'Model unavailable';
    $('preview-name').hidden = Boolean(loading);
    $('model-dimensions').textContent = '—';
    $('model-check').textContent = '';
    for (const id of ['review', 'features', 'dimension-report', 'pieces']) $(id).hidden = true;
    renderVersions();
    refreshControls();
    return;
  }
  const { design, dimensions, triangles } = model;
  $('preview-name').textContent = mode === 'sample' ? design.name + ' · Sample' : design.name;
  $('preview-name').hidden = $('preview-name').textContent === $('preview-project').textContent;
  const several = model.parts?.length > 1;
  const simple = stepByStep();
  const pieces = model.solidCount ?? 1;
  const plates = several && Math.max(...model.parts.map(part => part.plate ?? 0)) + 1;
  $('model-dimensions').textContent = several ? plural(model.parts.length, 'part') + ' to print' : simple ? dimensions.map(value => inches(value).slice(0, -3)).join(' × ') + ' in' : millimeters(dimensions);
  $('model-check').textContent = [
    several ? `On ${plural(plates, 'plate')}` : pieces > 1 ? pieces + ' separate solids' : simple ? 'One piece' : 'One connected solid',
    simple && !several && millimeters(dimensions.map(Math.round)),
    model.previewUnavailable ? 'Preview unavailable' : !simple && triangles.toLocaleString() + (model.reducedPreview ? ' triangles shown, all of them in the download' : ' triangles'),
  ].filter(Boolean).join(' · ');
  $('model-summary').textContent = design.summary;
  $('model-summary').hidden = simple;
  $('model-check').title = design.summary;
  $('dimension-report-note').textContent = design.engine === 'cadquery'
    ? 'CadQuery checks overall dimensions. Verify mating features separately.'
    : 'Socket dimensions are opening width × height × depth. Check fit on the physical part.';
  const report = chat?.versions[chat.selected]?.dimensionReport ?? [];
  $('dimension-report').hidden = !report.length || simple && report.every(row => !row.issue);
  $('dimension-report-heading').textContent = checksHeading(report);
  $('dimension-report-rows').replaceChildren(...report.map(({ label, target, actual, issue }) => {
    const row = document.createElement('tr');
    row.classList.toggle('missed', Boolean(issue));
    for (const value of [label, target, actual]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));
  $('review').hidden = !design.needsReview && !design.concept || simple && !design.assumptions.length;
  $('review-title').textContent = design.concept ? 'Concept preview' : simple ? 'What I guessed' : 'Check the measurements';
  $('confirm-dimensions').closest('label').hidden = simple || Boolean(design.concept);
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
  renderPieces();
  if (viewer) {
    viewer.setModel(model, comparison, preserveView);
    status(viewerMessage, model.previewUnavailable ? 'This model is saved. Its mesh is too detailed for the interactive preview.' : '');
  } else status(viewerMessage, '3D preview requires WebGL. You can still inspect dimensions and download the model.');
  renderVersions();
  refreshControls();
}

function persist(captureDraft = true, sync = false) {
  if (captureDraft && !chat.pending && submitting?.chatId !== chat.id) {
    const changed = chat.draft !== description.value || chat.measurement !== measurement.value || Boolean(chat.prototype) !== $('prototype-mode').checked;
    if (changed) chat.updated = Date.now();
    sync ||= changed;
    chat.draft = description.value;
    chat.measurement = measurement.value;
    chat.prototype = $('prototype-mode').checked;
  }
  try {
    saveWorkspace(localStorage, workspace, chat);
    if (!signedIn) status($('save-status'));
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
    if (!signedIn) return;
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
      const thread = $('chat-thread');
      const followReply = Boolean(chat.pending && thread.clientHeight &&
        thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40);
      const keepViewing = (model || loading) && chat.selected >= 0 && next.versions.length > chat.versions.length &&
        (comparison || chat.selected < chat.versions.length - 1 && next.versions.at(-1).parent !== chat.selected);
      if (keepViewing) next.selected = chat.selected;
      const reload = !keepViewing && next.versions[next.selected] &&
        !(next.selected === chat.selected && sameModel(next.versions[next.selected], chat.versions[chat.selected]));
      const fallback = { selected: chat.selected, model, mode };
      chat = next;
      if (submitting?.chatId !== next.id || next.lastJob === submitting.id) description.value = next.draft;
      measurement.value = next.measurement;
      $('prototype-mode').checked = next.prototype;
      conversation = next.messages;
      if (next.lastJob) status(formStatus);
      renderConversation({ latest: followReply });
      if (reload) void openModel({ preserveView: true, fallback });
      else {
        showModelColor();
        renderVersions();
      }
    } else {
      chat.pending = next.pending;
      if (next.updated === chat.updated) chat.versions = next.versions;
      if (next.brief) chat.brief = next.brief;
      if (next.pending) {
        description.value = '';
        chat.messages = next.messages;
        conversation = next.messages;
        renderConversation();
      }
    }
    persist(false);
  } else {
    try { localStorage.setItem(workspaceKey(), JSON.stringify(workspace)); } catch { /* Cloud copy is intact. */ }
    renderSavedChats();
  }
  showBuildStatus();
}

function showKeepGoing() {
  const last = conversation.at(-1);
  const unfinished = last?.role === 'assistant' && last.check?.missing?.length && Number.isInteger(last.version);
  const button = $('keep-going');
  const thread = $('chat-thread');
  const shown = unfinished && !chat?.pending && !submitting && !busy;
  const atEnd = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
  if (shown && button.hidden && atEnd) requestAnimationFrame(() => { thread.scrollTop = thread.scrollHeight; });
  button.hidden = !shown;
  const extra = last?.role === 'assistant' && Number.isInteger(last.version) ? last.check?.unasked?.length ?? 0 : 0;
  $('add-unasked').hidden = !extra || Boolean(chat?.pending || submitting || busy);
  $('add-unasked').textContent = `Add ${extra} more ${extra === 1 ? 'detail' : 'details'} from the photo`;
}

function pendingSummary({ phase, label, round, testing }) {
  if (round && phase === 'repair' && label) return label.replace(/…?$/, '…');
  return { measure: 'Looking at what has to fit…', options: 'Thinking up three ideas…', sketch: 'Drawing the ideas…', plan: 'Planning the shape…', compile: 'Checking the solid…', recompile: 'Checking the fixes…', review: 'Comparing the model with your request…', ...(testing && { build: 'Making a small test print…' }) }[phase] ?? 'Building model…';
}

function showBuildStatus() {
  const pending = chat?.pending;
  const count = workspace.chats.filter(item => item.pending).length;
  const phases = {
    measure: 'Looking at what has to fit',
    options: 'Thinking up three ideas',
    sketch: 'Drawing the ideas',
    plan: 'Planning the shape',
    build: 'Building the CAD model',
    compile: 'Checking the solid',
    review: 'Comparing it with your request',
    repair: 'Fixing details',
    recompile: 'Checking the fixes',
  };
  const stage = pending ? phases[pending.phase] ?? 'Queued for a background build'
    : chat?.buildError ? 'Build interrupted' : count ? 'Background builds' : '';
  const heading = $('build-stage');
  if (heading.textContent !== stage) heading.textContent = stage;
  $('build-card').hidden = !stage;
  for (const id of ['chat-build-details', 'preview-build-details']) {
    $(id).hidden = !stage;
    if (!pending) $(id).textContent = 'Build status';
  }
  if (!stage && $('build-dialog').open) $('build-dialog').close();
  $('build-background').hidden = !pending;
  $('build-progress').hidden = !pending;
  if (pending) {
    const steps = pending.phase === 'measure' ? [] : ['options', 'sketch'].includes(pending.phase) ? ['options', 'sketch'] : pending.planned === false ? ['build', 'compile', 'review'] :
      pending.planned || pending.phase === 'plan' ? ['plan', 'build', 'compile', 'review'] : [];
    // Later rounds have no fixed length, so the bar shows activity instead of a percentage.
    const step = pending.round ? -1 : steps.indexOf(pending.phase);
    const bar = $('build-progress-bar');
    let label = pending.round ? `It keeps going until the model matches or stops improving.` : 'In progress';
    if (step >= 0) {
      const percent = Math.round(100 * step / steps.length);
      if (bar.value !== percent || !bar.hasAttribute('value')) bar.value = percent;
      label = `${percent}% of steps complete`;
    } else if (bar.hasAttribute('value')) {
      bar.removeAttribute('value');
    }
    const progressText = $('build-progress-text');
    if (progressText.textContent !== label) progressText.textContent = label;
    const summary = pending.round ? 'Fixing · round ' + (pending.round + 1) : bar.hasAttribute('value') ? 'Building · ' + bar.value + '%' : 'Building';
    for (const id of ['chat-build-details', 'preview-build-details']) {
      if ($(id).textContent !== summary) $(id).textContent = summary;
    }
  }
  status($('build-photo-receipt'), photoReceiptText(pending?.photoReceipt, pending?.photoCount));
  const parts = readPlanComponents(pending?.components);
  const focus = parts.length ? 'Planned parts · ' + parts.join(' · ') : '';
  const focusLine = $('build-focus');
  if (focusLine.textContent !== focus) focusLine.textContent = focus;
  status($('build-status'), pending
    ? [pending.label, pending.model].filter(Boolean).join(' · ')
    : chat?.buildError ?? (count ? `${count} ${count === 1 ? 'chat has a build' : 'chats have builds'} running in the background.` : ''),
    Boolean(!pending && chat?.buildError));
  $('build-card').classList.toggle('building', Boolean(pending));
  $('stop-build').hidden = !pending || !signedIn;
  $('stop-build').textContent = pending?.round ? 'Stop and keep the best' : 'Cancel build';
  refreshControls();
}

let buildPollFailures = 0;
function scheduleBuildPoll() {
  clearTimeout(pollTimer);
  if (!signedIn || document.hidden || !workspace.chats.some(item => item.pending)) return;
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
  if (!signedIn || !workspaceEnabled || cloudLoading || !chat) return;
  if (busy) {
    clearTimeout(cloudTimer);
    cloudTimer = setTimeout(syncWorkspace, 300);
    return;
  }
  cloudLoading = true;
  showLibraryLoading();
  try {
    const local = [...workspace.chats];
    const [listing, cloudFolders] = await Promise.all([cloudWorkspace.list(), cloudWorkspace.folders().catch(() => null)]);
    const { chats: remote, storage, unavailable } = listing;
    if (!signedIn) return;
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
      whenFree(() => openChat(recent));
    }
    status($('save-status'), unavailable ? 'Some saved chats could not be loaded. Checking again when you reconnect.' :
      storage === 'sandbox' ? 'New builds are saved to the backup workspace. Older cloud models may be unavailable.' :
      'Chats and model versions sync to your PrintLab workspace.', Boolean(unavailable));
  } catch (error) {
    status($('save-status'), error.message, true);
  } finally {
    cloudLoading = false;
    showLibraryLoading();
    scheduleBuildPoll();
  }
}

// Recently opened models stay in memory, so going back to one is immediate.
const openedModels = new Map();
// Versions that differ only in color share one file, so the file alone does not name a model.
const modelKey = version => [version?.asset, version?.ref || JSON.stringify(version?.design?.colors)].filter(Boolean).join(':') || null;
const differ = (a, b) => Boolean(a && b) && JSON.stringify(a) !== JSON.stringify(b);
const sameModel = (a, b) => Boolean(a && b) && (Boolean(a.asset) && a.asset === b.asset && !differ(a.ref, b.ref) && !(a.design && b.design && differ(a.design.colors ?? [], b.design.colors ?? [])) || JSON.stringify(a) === JSON.stringify(b));

function rememberModel(version, value) {
  for (const key of new Set([modelKey(version), !isColored(value.design) && value.asset])) {
    if (!key) continue;
    openedModels.delete(key);
    openedModels.set(key, value);
  }
  while (openedModels.size > 10) openedModels.delete(openedModels.keys().next().value);
  return value;
}

/** Point a version at its rebuilt file, so it is only rebuilt once. */
function keepRebuiltFile(version, asset) {
  if (!asset || version.asset === asset) return;
  for (const item of workspace.chats) {
    const matches = item.versions.filter(entry => entry === version || entry.ref && entry.ref === version.ref);
    if (!matches.length) continue;
    for (const entry of matches) entry.asset = asset;
    if (cloudReady && !item.pending) queueCloudSave(item);
  }
  try { saveWorkspace(localStorage, workspace, chat); } catch { /* The next visit rebuilds it again. */ }
}

async function buildVersion(version, onRebuild) {
  if (!version) return buildPreview(bracket);
  const known = openedModels.get(modelKey(version));
  if (known) return rememberModel(version, known);
  const saved = version.asset && (async () => {
    try { return await cloudWorkspace.preview(version.asset); }
    catch (error) {
      // A missing file has to be rebuilt. Anything else is worth one more try before that.
      if (error.status === 404) return null;
      if (error.status === 401) throw error;
      return cloudWorkspace.preview(version.asset).catch(again => { if (again.status === 404) return null; throw again; });
    }
  })();
  if (saved) saved.catch(() => {});
  const design = version.design ?? await cloudWorkspace.version(version.ref);
  const files = await saved;
  if (files) return rememberModel(version, await buildCadPreview(design, [], async () => ({ ...files, asset: version.asset, omittedOperations: [] })));
  if (design.engine === 'cadquery') onRebuild?.();
  const rebuilt = await buildPreview(design);
  keepRebuiltFile(version, rebuilt.asset);
  return rememberModel(version, rebuilt);
}

/**
 * Show the selected version of the open project. The screen changes at once and the model follows.
 * With a fallback, a version that cannot be loaded puts the earlier one back.
 */
async function openModel({ preserveView = false, fallback, save = false } = {}) {
  const version = chat.versions[chat.selected];
  const target = { chatId: chat.id };
  loading = target;
  const finish = (value, nextMode) => {
    loading = null;
    model = value;
    mode = nextMode;
    status($('version-status'));
    showModel(preserveView);
    if (save) persist(true, true);
  };
  const known = version && openedModels.get(modelKey(version));
  if (known) return finish(known, 'design');
  model = null;
  mode = 'loading';
  status($('version-status'));
  showLoading();
  try {
    const value = await buildVersion(version, () => { if (loading === target) showLoading(true); });
    if (loading === target) finish(value, version ? 'design' : 'sample');
  } catch (error) {
    if (loading !== target) return; // Another project or version was opened meanwhile.
    loading = null;
    if (fallback?.model && chat.versions[fallback.selected]) {
      chat.selected = fallback.selected;
      model = fallback.model;
      mode = fallback.mode;
      showModel(preserveView);
      status($('version-status'), error.message, true);
      return;
    }
    mode = 'unavailable';
    showModel();
    if (version) {
      const missing = error.code === 'missing_upload' ? error.message : error.status === 404 ? 'This model version could not be loaded. Choose another version or start a new project.'
        : 'This model could not be loaded. Try again, or choose another version.';
      status($('version-status'), missing, true);
      status(viewerMessage, missing);
      $('retry-model').hidden = error.status === 404 || error.code === 'missing_upload';
    } else status(viewerMessage, 'The geometry engine could not load.');
  }
}

function showLoading(rebuilding = false) {
  showModel();
  const label = chat.versions.length > 1 ? versionLabel(chat.selected) : 'the model';
  $('viewport').classList.add('loading-model');
  status(viewerMessage, rebuilding
    ? `Rebuilding ${label} from its design. This can take up to a minute, and only happens once.`
    : `Loading ${label}…`);
}

function openChat(next) {
  if (chat && chat.id !== next.id) persist();
  chat = next;
  compared = -1;
  comparison = null;
  conversation = chat.messages;
  description.value = chat.pending ? '' : chat.draft || '';
  measurement.value = chat.measurement || '';
  $('prototype-mode').checked = Boolean(chat.prototype);
  $('ideas-first').checked = true;
  clearPhoto();
  status(formStatus);
  void openModel();
  persist(false);
  renderConversation();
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
  loading = null;
  model = candidate;
  mode = 'design';
  chat.updated = Date.now();
  showModel(Boolean(previousIndex >= 0));
  return next;
}

async function buildPreview(design, checks = [], options) {
  return design.engine === 'cadquery'
    ? buildCadPreview(design, checks, value => subscription.compile(value, null, options))
    : buildModel(design, wasmUrl, checks);
}

async function setModel(design) {
  installModel(await buildPreview(design));
  persist(true, true);
}

function chooseVersion(index) {
  if (!chat.versions[index] || index === chat.selected && (model || loading)) return;
  const fallback = { selected: chat.selected, model, mode };
  if (compared === index) {
    compared = model ? chat.selected : -1;
    comparison = model;
  }
  chat.selected = index;
  chat.updated = Date.now();
  status(formStatus);
  void openModel({ preserveView: true, fallback, save: true });
}

// A tap is never dropped. One made while something else is finishing runs right after it.
function whenFree(callback) {
  if (busy) afterBusy = callback;
  else callback();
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
    const next = afterBusy;
    afterBusy = null;
    next?.();
  }
}

async function resizePhoto(file, budget) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    for (const [longEdge, quality] of [[1600, 0.86], [1600, 0.72], [1200, 0.7], [900, 0.65]]) {
      const scale = Math.min(1, longEdge / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(img, 0, 0, canvas.width, canvas.height);
      const result = canvas.toDataURL('image/jpeg', quality);
      if (result.length <= budget) return result;
    }
    throw new Error('Photo exceeds the attachment budget.');
  } finally {
    URL.revokeObjectURL(url);
  }
}

function resetPhotoGrid() {
  $('photo-on-grid').checked = false;
  $('grid-spacing').hidden = true;
}

function renderPhotos() {
  const preview = $('photo-preview');
  preview.hidden = !photos.length;
  $('photo-count').textContent = photos.length ? `${photos.length} of ${maxReferencePhotos}` : `Up to ${maxReferencePhotos}`;
  $('photo-drop').hidden = photos.length >= maxReferencePhotos;
  preview.replaceChildren(...photos.map((photo, index) => {
    const item = document.createElement('li');
    const image = document.createElement('img');
    image.src = photo;
    image.alt = `Reference photo ${index + 1}`;
    const caption = document.createElement('div');
    caption.className = 'photo-preview-caption';
    const label = document.createElement('span');
    label.textContent = `Photo ${index + 1}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'link-button';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove photo ${index + 1}`);
    remove.addEventListener('click', () => {
      photos.splice(index, 1);
      if (index === 0) resetPhotoGrid();
      renderPhotos();
      refreshControls();
      (preview.querySelectorAll('button')[index] ?? preview.lastElementChild?.querySelector('button') ?? $('take-photo')).focus();
    });
    caption.append(label, remove);
    item.append(image, caption);
    return item;
  }));
}

async function addPhotos(files) {
  const selected = [...files];
  if (!selected.length || addingPhotos || chat?.pending) return;
  const request = ++photoRequest;
  const slots = maxReferencePhotos - photos.length;
  addingPhotos = true;
  refreshControls();
  status($('attachment-status'), 'Preparing photos…');
  let failed = 0;
  try {
    for (const file of selected) {
      if (photos.length >= maxReferencePhotos) break;
      try {
        const photo = await resizePhoto(file, Math.floor(maxPhotoPayload / maxReferencePhotos));
        if (request !== photoRequest) return;
        photos.push(photo);
      } catch {
        failed++;
      }
    }
    if (request !== photoRequest) return;
    renderPhotos();
    const note = [
      failed && `${failed} ${failed === 1 ? 'photo' : 'photos'} could not be added. Try a smaller JPEG, PNG, or WebP.`,
      selected.length > slots && `A prompt can have up to ${maxReferencePhotos} reference photos.`,
    ].filter(Boolean).join(' ');
    status($('attachment-status'), note, Boolean(note));
  } finally {
    if (request === photoRequest) {
      addingPhotos = false;
      refreshControls();
    }
  }
}

function clearPhoto() {
  photoRequest++;
  addingPhotos = false;
  photos = [];
  resetPhotoGrid();
  renderPhotos();
}

function currentInput() {
  return {
    description: description.value.trim(), measurement: measurement.value.trim(), ...(marking?.request(photos) ?? { images: [...photos], marks: [] }),
    photoGridMm: photos.length && $('photo-on-grid').checked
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
for (const id of ['photo', 'camera']) $(id).addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';
  void addPhotos(files);
});
for (const [button, dialog] of [['attach-tools', 'attachment-dialog'], ['measure-tools', 'measurement-dialog'], ['suggestion-tools', 'suggestion-dialog']]) {
  $(button).addEventListener('click', () => $(dialog).showModal());
}
// --- Opening an existing 3D file ---

let upload = null;
const uploadDialog = $('upload-dialog');

function chooseModel() {
  if ($('attachment-dialog').open) $('attachment-dialog').close();
  // Uploaded files are kept in the workspace, so this needs a sign-in.
  if (!signedIn || !workspaceEnabled) {
    if (subscription.checking()) return void subscription.settled().then(chooseModel);
    return $('open-settings').click();
  }
  $('model-source').value = '';
  $('model-source').click();
}

function uploadStep(text, share) {
  $('upload-progress').hidden = false;
  $('upload-choices').hidden = true;
  if (Number.isFinite(share)) $('upload-bar').value = Math.round(share * 100);
  else $('upload-bar').removeAttribute('value');
  $('upload-step').textContent = text;
}

function showUploadProblem(error) {
  $('upload-progress').hidden = true;
  $('upload-choices').hidden = true;
  $('retry-upload').hidden = false;
  status($('upload-status'), error.message || 'The file could not be opened.', true);
}

function askAboutUpload(job, parts, sizes) {
  $('upload-progress').hidden = true;
  $('upload-part-field').hidden = !parts.choices.length;
  setOptions($('upload-part'), parts.choices.map(({ value, label }) => new Option(label, value)), parts.choices[0]?.value ?? 'all');
  const showScales = () => {
    const part = $('upload-part').value;
    const known = part && part !== 'all' ? scaleChoices(chosenSize(job.info, part)) : sizes;
    setOptions($('upload-scale'), known.choices.map(({ scale, label }) => new Option(label, scale)), String(known.suggested));
    $('upload-scale-field').hidden = known.choices.length < 2 || !known.unsure;
    $('upload-scale-note').textContent = Math.max(...(part && part !== 'all' ? chosenSize(job.info, part) : job.info.size)) > 500 ? 'This is larger than PrintLab can build.' : 'Surface files don’t say which unit they use, and this one would be tiny in millimetres.';
  };
  $('upload-part').onchange = showScales;
  showScales();
  $('upload-choices').hidden = false;
}

async function receiveModel(file) {
  const job = { file, stop: new AbortController() };
  upload?.stop.abort();
  upload = job;
  status($('upload-status'));
  $('retry-upload').hidden = true;
  $('upload-name').textContent = file.name;
  if (!uploadDialog.open) uploadDialog.showModal();
  try {
    checkFile(file);
    uploadStep('Preparing…');
    job.info = await uploadModel(file, { signal: job.stop.signal, onProgress: share => { if (upload === job) uploadStep(share === null ? 'Reading the model…' : `Sending · ${Math.round(share * 100)}%`, share); } });
    if (upload !== job) return;
    const parts = partChoices(job.info);
    const sizes = scaleChoices(job.info.size);
    if (parts.unsure || sizes.unsure) askAboutUpload(job, parts, sizes);
    else await openUpload(job, { part: 'all', scale: 1 });
  } catch (error) {
    if (upload === job) showUploadProblem(error);
  }
}

async function openUpload(job, choice) {
  uploadStep('Opening the model…');
  const design = validateDesign(importDesign(job.info, job.file.name, choice));
  const candidate = await buildPreview(design);
  if (upload !== job) return;
  whenFree(() => {
    if (upload !== job) return;
    upload = null;
    uploadDialog.close();
    if (chat.messages.length || chat.versions.length || chat.pending) openChat(newChat(selectedFolder ?? ''));
    else if (selectedFolder) chat.folder = selectedFolder;
    const version = installModel(candidate);
    saveConversation([...conversation, { ...introduce(job.info, candidate, job.file.name), version }]);
    goTo('preview');
  });
}

for (const id of ['open-model', 'library-open-model', 'retry-upload']) $(id).addEventListener('click', chooseModel);
$('model-source').addEventListener('change', event => {
  const [file] = event.target.files;
  if (file) void receiveModel(file);
});
$('confirm-upload').addEventListener('click', () => {
  const job = upload;
  if (!job?.info) return;
  openUpload(job, { part: $('upload-part-field').hidden ? 'all' : $('upload-part').value, scale: $('upload-scale-field').hidden ? 1 : Number($('upload-scale').value) }).catch(error => { if (upload === job) showUploadProblem(error); });
});
$('cancel-upload').addEventListener('click', () => uploadDialog.close());
uploadDialog.addEventListener('close', () => { upload?.stop.abort(); upload = null; });

$('choose-model-file').addEventListener('click', () => $('model-file').click());
$('model-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  void runAction($('attachment-status'), async () => {
    let design;
    try { design = validateDesign(JSON.parse(await file.text())); }
    catch { throw new Error('Choose a PrintLab model JSON file.'); }
    await setModel(checkPhotoScale(design, currentInput()));
    $('attachment-dialog').close();
    goTo('preview');
  });
});
for (const name of ['dragover', 'dragleave', 'drop']) {
  $('photo-drop').addEventListener(name, event => {
    event.preventDefault();
    $('photo-drop').classList.toggle('dragging', name === 'dragover');
    if (name === 'drop') void addPhotos(event.dataTransfer.files);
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
  submitDesign('build');
});
$('discuss').addEventListener('click', () => {
  $('suggestion-dialog').close();
  submitDesign('discuss');
});

// Ideas come before a new part. The choice is made from pictures, and only then something is built.
const ideas = createIdeas({
  state: () => ({ chat, conversation, busy, submitting, signedIn: signedIn && workspaceEnabled }),
  picture: asset => modelFile(asset, 'png'),
  choose(idea, change) {
    chat.brief = { ...chat.brief, approved: { ...idea, ...(change && { change }) } };
    description.value = `Build “${idea.title}”.${change ? ' ' + change : ''}`;
    submitDesign('build', { approved: chat.brief.approved, step: 'fit' });
  },
  another() {
    description.placeholder = 'What should be different?';
    description.focus();
  },
});

const measuring = createMeasuring({
  state: () => ({ chat, conversation, busy, submitting, signedIn: signedIn && workspaceEnabled }),
  photo: name => '/api/workspace?photo=' + encodeURIComponent(name),
  save() {
    chat.updated = Date.now();
    persist(false, true);
  },
  send(words) {
    $('ideas-first').checked = true;
    description.value = words;
    submitDesign('build');
  },
});

const fitting = createFitting({
  state: () => ({ chat, busy, submitting, signedIn: signedIn && workspaceEnabled }),
  send(words, how) {
    description.value = words;
    submitDesign('build', how);
  },
});

let waitingToSend = null;
function submitDesign(stage, { approved, step: chosen, fit } = {}) {
  if (addingPhotos) return;
  if (stage === 'build' && !chosen && fitting.waiting() && fitting.ask(description.value.trim())) return;
  const input = currentInput();
  if (input.photoGridMm !== null && !(input.photoGridMm >= 0.1 && input.photoGridMm <= 500)) {
    status(formStatus, 'Enter the width of one grid square and choose its unit.', true);
    $('measurement-dialog').showModal();
    $('grid-size').focus();
    return;
  }
  input.stage = stage;
  if (input.stage === 'build' && mode === 'unavailable') {
    status(formStatus, 'Choose a saved model in Preview before revising, or start a new project to build from scratch.', true);
    return;
  }
  input.prototype = $('prototype-mode').checked;
  if (input.marks.length && !input.description) input.description = 'Make the changes I marked on the model.';
  if (!input.description && !input.measurement && !input.images.length) {
    status(formStatus, 'Write a message or add measurements or a reference photo.', true);
    return;
  }
  const withSubscription = subscription.connected();
  if (!apiKey && !withSubscription) {
    if (!subscription.checking()) return $('open-settings').click();
    if (waitingToSend) return;
    waitingToSend = chat?.id;
    status(formStatus, 'Connecting to ChatGPT…');
    void subscription.settled().then(() => {
      const same = waitingToSend === chat?.id;
      waitingToSend = null;
      status(formStatus);
      if (same) submitDesign(stage, { approved, step: chosen, fit });
    });
    return;
  }
  if (!chat || busy || chat.pending) return;
  if (withSubscription && workspaceEnabled && input.stage === 'build') {
    void runAction(formStatus, async () => {
      persist();
      const id = crypto.randomUUID();
      const step = chosen ?? (ideas.wanted() ? 'options' : undefined);
      if (approved) input.images = [];
      const job = { id, chatId: chat.id, turn: userMessage({ ...input, approved }, id) };
      submitting = job;
      marking.sent();
      description.value = '';
      refreshControls();
      renderConversation({ latest: true });
      try {
        if (step === 'options' && !chat.brief && input.images.length) input.ruled = await measuring.ruled(input.images);
        await cloudWrites;
        if (chat.pending) return;
        const next = await cloudWorkspace.start(job.id, chat, { ...input, ...subscription.preferences('build') },
          subscription.planningEnabled() ? subscription.preferences('plan') : null, step, fit);
        await acceptCloudChat(next);
        // They are kept with the project now.
        if (next.brief?.photos) clearPhoto();
      } catch (error) {
        const cached = await cloudWorkspace.status(job.chatId).catch(() => null);
        if (cached?.pending?.id) {
          const resumed = await cloudWorkspace.resume(job.chatId, cached.pending.id).catch(() => cached);
          await acceptCloudChat(resumed);
        } else if (cached?.lastJob === job.id) await acceptCloudChat(cached);
        else {
          description.value = chat.draft;
          throw error;
        }
      } finally {
        submitting = null;
        showBuildStatus();
        renderConversation();
        scheduleBuildPoll();
      }
    });
    return;
  }
  void runAction(formStatus, async () => {
    const turn = userMessage(input);
    const earlier = conversation;
    const sentDraft = description.value;
    persist();
    submitting = { chatId: chat.id };
    marking.sent();
    description.value = '';
    conversation = [...earlier, turn];
    refreshControls();
    renderConversation({ latest: true });
    if (loading) {
      // This path sends the design from the browser, so wait for the model that is still on its way.
      status(formStatus, 'Loading the model first…');
      while (loading) await new Promise(resolve => setTimeout(resolve, 100));
      input.previous = mode === 'design' ? model.design : null;
    }
    let activeModel = null;
    let photoReceipt;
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
          if (phase === 'photoReceived') photoReceipt = request.stage === 'plan' ? 'planning' : request.stage === 'discuss' ? 'discussion' : 'building';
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
          return buildPreview(design, checks, { tolerant: true });
        },
      });
      const reply = { role: 'assistant', text: result.reply.reply, choices: result.reply.choices };
      if (result.check) reply.check = result.check;
      if (photoReceipt) {
        reply.photoReceipt = photoReceipt;
        reply.photoCount = input.images.length;
      }
      if (result.modelId) reply.model = result.modelId;
      if (planningModel) reply.planningModel = planningModel;
      if (result.issues) reply.issues = result.issues;
      if (result.candidate) {
        const omitted = result.candidate.omittedLabels;
        if (omitted?.length) reply.text += '\n\nThe concept preview leaves out these optional details that could not join the CAD solid: ' + omitted.join(', ') + '.';
        reply.version = installModel(result.candidate);
      }
      chat.updated = Date.now();
      submitting = null;
      saveConversation([...earlier, turn, reply]);
      status(formStatus);
    } catch (error) {
      submitting = null;
      conversation = earlier;
      if (!description.value) description.value = sentDraft;
      renderConversation();
      throw error;
    }
  });
}

for (const id of ['chat-build-details', 'preview-build-details']) $(id).addEventListener('click', () => $('build-dialog').showModal());
$('stop-build').addEventListener('click', () => runAction($('build-status'), async () => {
  const pending = chat?.pending;
  if (!pending) return;
  status($('build-status'), 'Stopping…');
  await acceptCloudChat(await cloudWorkspace.stop(chat.id, pending.id));
  scheduleBuildPoll();
}));

$('load-sample').addEventListener('click', () => runAction($('attachment-status'), async () => {
  measurement.value = '64 mm overall width, 5 mm hole diameter';
  await setModel(bracket);
  $('attachment-dialog').close();
  afterGeneration();
  goTo('preview');
}));
for (const id of ['new-design', 'library-new-project']) $(id).addEventListener('click', () => runAction(libraryStatus, async () => {
  openChat(newChat(selectedFolder ?? ''));
  goTo('chat');
  description.focus();
}));

$('folder-list').addEventListener('click', event => {
  const button = event.target.closest('[data-folder]');
  if (!button) return;
  selectedFolder = button.dataset.folder === 'all' ? null : button.dataset.folder.slice(7);
  $('project-search').value = '';
  renderSavedChats();
});
$('folder-back').addEventListener('click', () => {
  selectedFolder = selectedFolder?.split('/').slice(0, -1).join('/') || null;
  $('project-search').value = '';
  renderSavedChats();
});
$('project-search').addEventListener('input', renderSavedChats);
$('project-list').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const item = workspace.chats.find(candidate => candidate.id === (button.dataset.project || button.dataset.manage));
  if (!item) return;
  if (button.dataset.manage) {
    managedProject = item.id;
    $('project-title').value = chatTitle(item);
    setOptions($('move-folder'), ['', ...foldersFrom(workspace.folders ?? [], workspace.chats.map(chatFolder))]
      .map(folder => new Option(folder || 'Unfiled', folder)), chatFolder(item));
    $('project-title').disabled = $('move-folder').disabled = Boolean(item.pending);
    refreshControls();
    status($('project-status'), item.pending ? 'Project changes can be saved after the build finishes.' : '');
    $('project-dialog').showModal();
    return;
  }
  const row = button.closest('.project-row');
  if (busy) row.classList.add('opening');
  whenFree(() => {
    row.classList.remove('opening');
    const current = workspace.chats.find(candidate => candidate.id === item.id);
    if (!current) return;
    if (chat?.id !== current.id) openChat(current);
    else if (mode === 'unavailable') void openModel();
    goTo('chat');
  });
});
$('project-form').addEventListener('submit', event => {
  event.preventDefault();
  void runAction($('project-status'), async () => {
    const target = workspace.chats.find(item => item.id === managedProject);
    if (!target || target.pending) return;
    const title = $('project-title').value.trim();
    if (!title) throw new Error('Enter a project name.');
    const updated = { ...target, title, folder: $('move-folder').value, updated: Math.max(Date.now(), target.updated + 1) };
    if (chat.id === updated.id) {
      chat = updated;
      persist(true, true);
    } else {
      workspace.chats = workspace.chats.map(item => item.id === updated.id ? updated : item);
      persist(false);
      if (cloudReady) queueCloudSave(updated);
    }
    $('project-dialog').close();
  });
});

$('new-folder').addEventListener('click', () => {
  const form = $('folder-form');
  form.hidden = !form.hidden;
  $('new-folder').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) $('folder-name').focus();
});
$('folder-form').addEventListener('submit', event => {
  event.preventDefault();
  void runAction(libraryStatus, async () => {
    const leaf = folderName($('folder-name').value);
    const name = folderName([selectedFolder, leaf].filter(Boolean).join('/'));
    if (!leaf || leaf.includes('/') || !name) throw new Error('Enter a folder name. The full folder path must be 40 characters or fewer.');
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
$('export-chats').addEventListener('click', () => exportChats());
$('export-project').addEventListener('click', () => {
  $('project-dialog').close();
  void exportChats(managedProject);
});

function exportChats(projectId) {
  return runAction($('archive-status'), async () => {
  if (!chat) return;
  $('archive-result').hidden = false;
  $('download-archive').hidden = true;
  $('share-archive').hidden = true;
  status($('archive-status'), 'Preparing your backup…');
  persist();
  const signal = AbortSignal.timeout(15_000);
  let signedOut = !signedIn;
  const source = projectId ? { ...workspace, active: projectId, chats: workspace.chats.filter(item => item.id === projectId) } : workspace;
  const snapshot = await prepareWorkspaceBackup(source, async ref => {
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
  });
}
$('share-archive').addEventListener('click', async () => {
  if (!archiveFile) return;
  try { await navigator.share({ files: [archiveFile] }); }
  catch (error) {
    if (error.name !== 'AbortError') status($('archive-status'), 'Sharing is unavailable. Use Save backup JSON.', true);
  }
});
$('view-latest-version').addEventListener('click', () => whenFree(() => chooseVersion(chat.versions.length - 1)));
$('undo').addEventListener('click', () => whenFree(() => chooseVersion(chat.versions[chat.selected]?.parent)));
$('version-select').addEventListener('change', event => {
  const index = Number(event.target.value);
  whenFree(() => chooseVersion(index));
});
$('retry-model').addEventListener('click', () => void openModel({ preserveView: true }));
function compareWith(index) {
  return runAction($('version-status'), async () => {
    try {
      const reference = chat.versions[index];
      if (reference) status($('version-status'), `Loading ${versionLabel(index)} to compare…`);
      const candidate = reference ? await buildVersion(reference) : null;
      comparison = candidate;
      compared = candidate ? index : -1;
      status($('version-status'));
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
  goTo('preview');
  whenFree(() => chooseVersion(Number(link.dataset.version)));
});
$('reset-view').addEventListener('click', () => viewer?.reset());
$('turn-over').addEventListener('click', () => viewer?.turnOver());
$('ideas-first').addEventListener('change', refreshControls);
$('forget-photos').addEventListener('click', () => runAction($('attachment-status'), async () => {
  await cloudWrites;
  await acceptCloudChat(await cloudWorkspace.forgetPhotos(chat.id));
  status($('attachment-status'), 'The photos are gone from this project.');
}));
$('prototype-mode').addEventListener('change', () => { persist(); refreshControls(); });
$('model-color').addEventListener('input', event => showModelColor(event.target.value));
$('model-color').addEventListener('change', event => {
  const color = readModelColor(event.target.value);
  if (!chat || !color || chat.modelColor === color) return;
  chat.modelColor = color;
  chat.updated = Math.max(Date.now(), chat.updated + 1);
  persist(false, true);
});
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

/** The parts as the preview has them, for a model that is not stored anywhere. */
function previewParts() {
  if (!model.parts) return singlePart(model.design.name, model.positions);
  let start = 0;
  const pieces = model.regions.map(({ part, color, triangles }) => {
    const { place } = model.parts[part - 1];
    const positions = model.positions.slice(start, start += triangles * 9).map((value, index) => value - place[index % 3]);
    return { part, color, positions };
  });
  return model.parts.map((part, index) => ({ name: part.name, size: part.dimensions, plate: part.plate, bed: part.bed ?? [printer.bed / 2, printer.bed / 2], regions: pieces.filter(piece => piece.part === index + 1) }));
}

async function download(format) {
  const chosenColor = readModelColor(chat?.modelColor);
  const colors = model.design.colors?.length ? model.design.colors : [{ name: 'Color', hex: chosenColor ?? defaultModelColor }];
  if (!model.asset && format === '3mf') {
    saveFile(await bambuFile({ name: model.design.name, colors, parts: previewParts() }), exportName() + '.3mf', 'model/3mf');
    return;
  }
  if (!model.asset) {
    saveFile(format === 'stl' ? encodeSTL(model) : decodeFile(model.step), exportName() + '.' + format, 'model/' + format);
    return;
  }
  const name = exportName().slice(0, 120);
  const link = document.createElement('a');
  link.href = modelFile(model.asset, format) + '&name=' + encodeURIComponent(name)
    + (format === '3mf' ? '&title=' + encodeURIComponent(model.design.name) + '&colors=' + encodeURIComponent(writePalette(colors)) + uploadQuery(model.design, Boolean(model.design.colors?.length || chosenColor)) : '');
  link.download = name + '.' + format;
  document.body.append(link);
  link.click();
  link.remove();
  // The file comes from the workspace, so the browser can take a moment to react.
  status($('model-export-note'), 'Starting your download…');
  setTimeout(() => refreshControls(), 5000);
}
for (const format of ['3mf', 'stl', 'step']) $('export-' + format).addEventListener('click', () => runAction($('version-status'), () => download(format)));
$('export-json').addEventListener('click', () => saveFile(JSON.stringify(model.design, null, 2), exportName() + '.json', 'application/json'));

$('open-bridge').addEventListener('click', () => {
  $('attachment-dialog').close();
  status($('bridge-status'));
  $('bridge').showModal();
});
$('copy-prompt').addEventListener('click', async () => {
  const input = currentInput();
  if (!input.description && !input.measurement && !input.images.length) {
    if (input.previous) {
      status($('bridge-status'), 'Enter the change you want in the design brief, then copy it here.', true);
      return;
    }
    input.description = bracketDescription;
  }
  const text = portablePrompt(input);
  try {
    await navigator.clipboard.writeText(text);
    status($('bridge-status'), input.images.length ? 'Design prompt copied. Attach the same photos in ChatGPT in order.' : 'Design prompt copied.');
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
  void runAction(libraryStatus, async () => {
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
    openChat(workspace.chats.find(item => item.id === recent.id));
    status(libraryStatus, 'Chat backup imported.');
  });
});
let draftTimer;
for (const field of [description, measurement]) field.addEventListener('input', () => {
  if (!chat || chat.pending) return;
  if (field === measurement) refreshControls();
  clearTimeout(draftTimer);
  const id = chat.id;
  draftTimer = setTimeout(() => { if (chat?.id === id) persist(); }, 450);
});
window.addEventListener('online', () => { if (signedIn) void syncWorkspace(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && chat && !chat.pending) persist();
  else if (!document.hidden && signedIn) void syncWorkspace();
});

try {
  viewer = createViewer($('viewport'));
} catch {
  status(viewerMessage, '3D preview requires WebGL. You can still inspect dimensions and download the model.');
}
marking = createMarking({
  viewer, status, state: () => ({ chat, model, mode, busy, submitting }),
  send: () => { goTo('chat'); submitDesign('build'); },
  photoSlots: () => maxReferencePhotos - photos.length,
  preparePhoto: file => resizePhoto(file, Math.floor(maxPhotoPayload / maxReferencePhotos)),
});
try { workspace = loadWorkspace(localStorage); }
catch { /* Storage may be unavailable in this browser. */ }
openChat(workspace.chats.find(item => item.id === workspace.active) ?? newChat());
if (signedIn) setTimeout(syncWorkspace, 0);
void people.start(subscription.settled());
// Right after joining, the one thing left is ChatGPT.
void subscription.settled().then(() => {
  let first = false;
  try { first = sessionStorage.getItem('printlab-welcome') === 'yes'; sessionStorage.removeItem('printlab-welcome'); } catch { /* Settings has it too. */ }
  if (first && signedIn && !subscription.connected()) $('open-settings').click();
});
