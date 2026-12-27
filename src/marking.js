import { featuresNear, maxMarks, maxNote, middleOf, noteStarters, readMarks, sizeStarter } from './marks.js';

const storageKey = 'printlab-marks-v1';

/** Pointing at the model in Preview, and the list of changes that goes with the next message. */
export function createMarking({ viewer, state, send, photoSlots, preparePhoto, status }) {
  const $ = id => document.getElementById(id);
  const saved = (() => { try { return JSON.parse(localStorage.getItem(storageKey)) ?? {}; } catch { return {}; } })();
  let marking = false;
  let editing = null; // { mark, index } while the note is open. A new mark has no index.
  let shown = '';

  function store() {
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); }
    catch {
      // Notes matter more than their close-ups when the browser is out of room.
      const light = Object.fromEntries(Object.entries(saved).map(([id, entry]) => [id, { ...entry, marks: entry.marks.map(({ image, ...mark }) => mark) }]));
      try { localStorage.setItem(storageKey, JSON.stringify(light)); } catch { /* They still last until the page closes. */ }
    }
  }

  // Marks belong to the version they were made on. Once a new model answers them they are done.
  function entry() {
    const { chat, submitting } = state();
    const found = chat && saved[chat.id];
    if (!found) return null;
    if (Number.isInteger(found.sent) && !chat.pending && !submitting) {
      if (chat.messages.slice(found.sent).some(turn => turn.role === 'assistant' && Number.isInteger(turn.version))) {
        delete saved[chat.id];
        store();
        return null;
      }
      delete found.sent;
      store();
    }
    return found.version === chat.selected && !Number.isInteger(found.sent) ? found : null;
  }
  const marks = () => entry()?.marks ?? [];

  function save(next) {
    const { chat } = state();
    if (next.length) saved[chat.id] = { version: chat.selected, marks: next };
    else delete saved[chat.id];
    store();
    draw();
  }

  function setMarking(on) {
    if (marking === on) return;
    marking = on;
    viewer?.setMarking(on);
    draw();
  }

  function placePins() {
    if (!viewer) return;
    for (const pin of $('mark-pins').children) {
      const { x, y } = viewer.project(JSON.parse(pin.dataset.at), Number(pin.dataset.part));
      pin.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    }
  }

  function draw() {
    const { chat, model, mode, busy } = state();
    const ready = Boolean(model && chat && mode !== 'unavailable' && !chat.pending && chat.versions.length);
    if (!ready && marking) { marking = false; viewer?.setMarking(false); }
    const list = ready ? marks() : [];
    const signature = JSON.stringify([ready, marking, busy, chat?.id, chat?.selected, list.map(({ image, ...mark }) => [mark, Boolean(image)])]);
    if (signature === shown) return;
    shown = signature;
    $('mark-bar').hidden = !ready || !viewer && !list.length;
    $('mark-start').hidden = !viewer || model?.previewUnavailable === true;
    $('mark-start').textContent = marking ? 'Done marking' : list.length ? 'Mark another' : 'Mark a change';
    $('mark-start').setAttribute('aria-pressed', String(marking));
    $('mark-start').disabled = !marking && list.length >= maxMarks;
    $('viewport').classList.toggle('marking', marking);
    $('mark-hint').hidden = !marking;
    $('mark-send').hidden = !list.length;
    $('mark-send').disabled = busy;
    $('mark-send').textContent = list.length === 1 ? 'Send 1 change' : `Send ${list.length} changes`;
    $('marks-chip').hidden = !list.length;
    $('marks-chip').textContent = `${list.length} marked ${list.length === 1 ? 'change goes' : 'changes go'} with this message ›`;
    $('mark-list').hidden = !list.length;
    $('mark-list').replaceChildren(...list.map((mark, index) => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'mark-row';
      const number = document.createElement('b');
      number.textContent = index + 1;
      const text = document.createElement('span');
      text.textContent = mark.note;
      const place = document.createElement('small');
      place.textContent = [mark.near?.[0], mark.image && 'close-up attached'].filter(Boolean).join(' · ');
      text.append(place);
      button.append(number, text);
      button.addEventListener('click', () => open(mark, index));
      row.append(button);
      return row;
    }));
    $('mark-pins').hidden = !viewer;
    $('mark-pins').replaceChildren(...list.map((mark, index) => {
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'mark-pin';
      pin.dataset.at = JSON.stringify(mark.at);
      pin.dataset.part = mark.part ?? 1;
      pin.textContent = index + 1;
      pin.setAttribute('aria-label', `Change ${index + 1}: ${mark.note}`);
      pin.addEventListener('click', () => open(mark, index));
      return pin;
    }));
    viewer?.showAreas(list.flatMap(mark => mark.area ? [{ ...mark.area, part: mark.part }] : []));
    placePins();
  }

  function drawPhoto() {
    const image = editing?.mark.image;
    $('mark-photo-preview').hidden = !image;
    if (image) $('mark-photo-preview').src = image;
    $('mark-photo-button').textContent = image ? 'Remove close-up' : 'Add a close-up photo';
    $('mark-photo-button').disabled = !image && photoSlots() <= marks().filter((mark, index) => mark.image && index !== editing?.index).length;
  }

  function open(mark, index, feature) {
    editing = { mark: { ...mark }, index };
    const { model } = state();
    const near = featuresNear(model?.design, mark.at, mark.area, mark.part);
    if (!mark.near?.length) editing.mark.near = near.map(item => item.label);
    $('mark-title').textContent = index === undefined ? 'What should change here?' : `Change ${index + 1}`;
    $('mark-place').textContent = editing.mark.near[0] ? `${mark.area ? 'Area around' : 'Near'} “${editing.mark.near[0]}”` : '';
    $('mark-note').value = mark.note ?? '';
    $('mark-delete').hidden = index === undefined;
    status($('mark-status'));
    const starters = mark.note ? [] : noteStarters(feature ?? near[0]?.op);
    $('mark-starters').hidden = !starters.length;
    $('mark-starters').replaceChildren(...starters.map(starter => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button outline compact';
      button.textContent = starter === sizeStarter ? 'Must fit a piece…' : starter.endsWith(' ') ? starter.replace(/:? $/, '…') : starter;
      button.addEventListener('click', () => {
        const field = $('mark-note');
        const written = starter === sizeStarter && field.value.trim();
        field.value = (written ? written.replace(/([^.!?:])$/, '$1.') + ' ' : '') + starter;
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      });
      return button;
    }));
    drawPhoto();
    $('mark-dialog').showModal();
    // On a phone the keyboard would cover the starters, so it waits for a tap.
    if (!mark.note && !matchMedia('(pointer: coarse)').matches) $('mark-note').focus();
  }

  $('mark-note').maxLength = maxNote;
  $('mark-start').addEventListener('click', () => setMarking(!marking));
  $('mark-form').addEventListener('submit', event => {
    event.preventDefault();
    const note = $('mark-note').value.trim();
    if (!note) return status($('mark-status'), 'Say what should change here.', true);
    const next = [...marks()];
    const mark = { ...editing.mark, note };
    if (editing.index === undefined) next.push(mark);
    else next[editing.index] = mark;
    $('mark-dialog').close();
    save(next);
  });
  $('mark-delete').addEventListener('click', () => {
    const { index } = editing;
    $('mark-dialog').close();
    save(marks().filter((_, position) => position !== index));
  });
  $('mark-dialog').addEventListener('close', () => { editing = null; });
  $('mark-photo-button').addEventListener('click', () => {
    if (!editing.mark.image) return $('mark-photo').click();
    delete editing.mark.image;
    drawPhoto();
  });
  $('mark-photo').addEventListener('change', async event => {
    const [file] = event.target.files;
    event.target.value = '';
    const target = editing;
    if (!file || !target) return;
    status($('mark-status'), 'Preparing the photo…');
    try {
      const image = await preparePhoto(file);
      if (editing !== target) return;
      target.mark.image = image;
      status($('mark-status'));
      drawPhoto();
    } catch { status($('mark-status'), 'This photo could not be added. Try a smaller JPEG, PNG, or WebP.', true); }
  });
  $('mark-send').addEventListener('click', () => { setMarking(false); send(); });
  $('marks-chip').addEventListener('click', () => { location.hash = 'preview'; });

  if (viewer) {
    viewer.onRender(placePins);
    const box = $('mark-box');
    let start = null;
    const at = event => {
      const frame = viewer.canvas.getBoundingClientRect();
      return { x: event.clientX - frame.left, y: event.clientY - frame.top };
    };
    let tapped = null;
    const cancel = () => { start = null; box.hidden = true; };
    const found = place => {
      $('mark-hint').textContent = place ? 'Tap a spot, or drag a box around an area. Two fingers turn the model.' : 'That missed the model. Tap on the model itself.';
      if (place) open(place);
    };
    viewer.canvas.addEventListener('pointerdown', event => {
      tapped = null;
      if (!marking || event.button !== 0) return;
      if (!event.isPrimary) return cancel(); // A second finger turns the model.
      start = { ...at(event), id: event.pointerId };
    });
    viewer.canvas.addEventListener('pointermove', event => {
      if (!start || event.pointerId !== start.id) return;
      const point = at(event);
      if (box.hidden && Math.hypot(point.x - start.x, point.y - start.y) < 12) return;
      box.hidden = false;
      Object.assign(box.style, { left: Math.min(start.x, point.x) + 'px', top: Math.min(start.y, point.y) + 'px', width: Math.abs(point.x - start.x) + 'px', height: Math.abs(point.y - start.y) + 'px' });
    });
    viewer.canvas.addEventListener('pointerup', event => {
      if (!start || event.pointerId !== start.id) return;
      const from = start;
      const to = at(event);
      const drawn = !box.hidden;
      cancel();
      if (marks().length >= maxMarks) return setMarking(false);
      if (drawn) found(viewer.pickArea(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x), Math.max(from.y, to.y)));
      else tapped = to;
    });
    // A phone sends its click after the finger lifts. Opening the note any earlier would let that click press a button in it.
    viewer.canvas.addEventListener('click', () => {
      if (!tapped) return;
      const { x, y } = tapped;
      tapped = null;
      found(viewer.pickPoint(x, y));
    });
    viewer.canvas.addEventListener('pointercancel', cancel);
  }

  return {
    draw,
    stop: () => setMarking(false),
    any: () => marks().length > 0,
    /** What goes with the message. Close-ups follow the photos already attached. */
    request(photos) {
      const images = [...photos];
      const list = marks().map(({ image, ...mark }) => image ? { ...mark, photo: images.push(image) } : mark);
      return { images, marks: readMarks(list, images.length) };
    },
    sent() {
      const { chat } = state();
      if (!marks().length) return;
      saved[chat.id].sent = chat.messages.length;
      store();
      shown = '';
      draw();
    },
    /** The same thing from the list of features, without touching the model. */
    feature(op) { if (marks().length < maxMarks) open({ at: middleOf(op), near: [op.label], ...(op.part && { part: op.part }) }, undefined, op); },
  };
}
