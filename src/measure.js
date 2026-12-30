// What to measure, one size at a time, with the place shown on the photo.
import { bothUnits, inches, knownSizes, measuresDone, readLength, sizeLines } from './guided.js';

const $ = id => document.getElementById(id);
const element = (tag, fields = {}, ...children) => { const made = Object.assign(document.createElement(tag), fields); made.append(...children); return made; };
const unitKey = 'printlab-unit';
const orange = '#ff5a1f';

function readUnit() {
  try { return localStorage.getItem(unitKey) === 'mm' ? 'mm' : 'in'; } catch { return 'in'; }
}

const opened = new Map();
async function openPicture(source) {
  if (!opened.has(source)) {
    const image = new Image();
    image.src = source;
    opened.set(source, image.decode().then(() => image));
    opened.get(source).catch(() => opened.delete(source));
  }
  return opened.get(source);
}

/** A copy of a photo with numbered lines from 0 to 100, so the AI can say exactly where something is. */
export async function ruledCopy(source, longEdge = 1000) {
  const image = await openPicture(source);
  const scale = Math.min(1, longEdge / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = element('canvas', { width: Math.round(image.naturalWidth * scale), height: Math.round(image.naturalHeight * scale) });
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const label = (text, x, y) => {
    const width = context.measureText(text).width + 6;
    context.fillStyle = '#000b';
    context.fillRect(x - width / 2, y - 8, width, 16);
    context.fillStyle = '#fff';
    context.fillText(text, x, y);
  };
  Object.assign(context, { font: '600 13px sans-serif', textAlign: 'center', textBaseline: 'middle' });
  for (let at = 5; at < 100; at += 5) {
    const [x, y] = [Math.round(canvas.width * at / 100) + 0.5, Math.round(canvas.height * at / 100) + 0.5];
    for (const [color, shift] of [['#0008', 1], ['#fffb', 0]]) {
      Object.assign(context, { strokeStyle: color, lineWidth: at % 10 ? 0.6 : 1.3 });
      context.beginPath();
      context.moveTo(x + shift, 0); context.lineTo(x + shift, canvas.height);
      context.moveTo(0, y + shift); context.lineTo(canvas.width, y + shift);
      context.stroke();
    }
  }
  for (let at = 10; at < 100; at += 10) {
    for (const side of [10, canvas.height / 2]) label(String(at), canvas.width * at / 100, side);
    for (const side of [14, canvas.width / 2]) label(String(at), side, canvas.height * at / 100);
  }
  for (const quality of [0.72, 0.5, 0.3]) {
    const copy = canvas.toDataURL('image/jpeg', quality);
    if (copy.length < 230_000) return copy;
  }
  throw new Error('This photo is too large to rule.');
}

/** The part of the photo around the line, so that a small thing is still easy to see. All in percent of the photo. */
export function closeUp({ from, to }, shape = 1) {
  const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  // Room for the line and for what is around it, and never closer than a third of the photo.
  const size = Math.min(100, Math.max(34, 2.1 * Math.abs(to.x - from.x), 2.1 * Math.abs(to.y - from.y)));
  const left = Math.min(100 - size, Math.max(0, middle.x - size / 2));
  const top = Math.min(100 - size, Math.max(0, middle.y - size / 2));
  return { left, top, size, shape };
}

async function drawPlace(canvas, source, item, whole) {
  const image = await openPicture(source);
  const place = item.sure && item.from ? item : null;
  const view = place && !whole ? closeUp(place) : { left: 0, top: 0, size: 100 };
  const [fullWidth, fullHeight] = [image.naturalWidth, image.naturalHeight];
  const scale = 1100 / Math.max(fullWidth, fullHeight);
  canvas.width = Math.round(fullWidth * scale);
  canvas.height = Math.round(fullHeight * scale);
  const context = canvas.getContext('2d');
  context.drawImage(image, fullWidth * view.left / 100, fullHeight * view.top / 100, fullWidth * view.size / 100, fullHeight * view.size / 100, 0, 0, canvas.width, canvas.height);
  if (!place) return;
  const at = ({ x, y }) => [(x - view.left) / view.size * canvas.width, (y - view.top) / view.size * canvas.height];
  const [[ax, ay], [bx, by]] = [at(place.from), at(place.to)];
  const length = Math.hypot(bx - ax, by - ay) || 1;
  const [ux, uy] = [(bx - ax) / length, (by - ay) / length];
  const width = canvas.width / 150;
  const tick = width * 6;
  const head = Math.min(width * 5, length / 3);
  // The white outline keeps the line visible on any photo.
  for (const [color, extra] of [['#fff', width * 1.3], [orange, 0]]) {
    Object.assign(context, { strokeStyle: color, lineWidth: width + extra, lineCap: 'round', lineJoin: 'round' });
    context.beginPath();
    context.moveTo(ax, ay); context.lineTo(bx, by);
    for (const [x, y, way] of [[ax, ay, 1], [bx, by, -1]]) {
      context.moveTo(x - uy * tick, y + ux * tick); context.lineTo(x + uy * tick, y - ux * tick);
      context.moveTo(x + way * ux * head - uy * head * 0.55, y + way * uy * head + ux * head * 0.55);
      context.lineTo(x, y);
      context.lineTo(x + way * ux * head + uy * head * 0.55, y + way * uy * head - ux * head * 0.55);
    }
    context.stroke();
  }
}

/** state() gives { chat, conversation, busy, submitting, signedIn }. photo(name) gives the address of a kept photo. */
export function createMeasuring({ state, photo, save, send }) {
  const dialog = $('size-dialog');
  const field = $('size-value');
  let index = 0;
  let unit = readUnit();
  let doubted = null;
  let whole = false;

  const measures = () => state().chat?.brief?.measures ?? [];
  const open = () => {
    const { chat, conversation, busy, submitting, signedIn } = state();
    return Boolean(signedIn && chat && !chat.pending && !chat.versions.length && !busy && !submitting && measures().length && conversation.some(turn => turn.measuring));
  };
  const amount = mm => unit === 'mm' ? `${Math.round(mm * 10) / 10} mm` : inches(mm);

  function hint(text = '', warn = false) {
    $('size-hint').textContent = text;
    $('size-hint').classList.toggle('warn', warn);
  }
  function readField() {
    const mm = readLength(field.value, unit);
    hint(mm ? '= ' + bothUnits(mm) : '');
    return mm;
  }
  function showUnit() {
    for (const button of $('size-units').children) button.setAttribute('aria-pressed', String(button.value === unit));
    field.placeholder = unit === 'mm' ? 'e.g. 89' : 'e.g. 3 1/2';
  }

  async function picture(item) {
    const figure = $('size-figure');
    const canvas = $('size-photo');
    const name = item.photo ? state().chat.brief.photos?.[item.photo - 1] : null;
    figure.hidden = !name;
    if (!name) return;
    canvas.setAttribute('aria-label', item.sure ? `Your photo with an orange line where to measure: ${item.name}` : 'Your photo');
    $('size-whole').hidden = !item.sure || closeUp(item).size >= 100;
    $('size-whole').textContent = whole ? 'Closer' : 'Whole photo';
    try { await drawPlace(canvas, photo(name), item, whole); } catch { figure.hidden = true; }
  }

  function show(next) {
    index = next;
    doubted = null;
    const list = measures();
    const summary = index >= list.length;
    $('size-question').hidden = summary;
    $('size-summary').hidden = !summary;
    $('size-back').hidden = index === 0;
    if (summary) {
      $('size-title').textContent = 'Your sizes';
      $('size-list').replaceChildren(...list.map((item, number) => {
        const row = element('button', { type: 'button' }, element('span', { textContent: item.name }),
          element('strong', { textContent: item.mm ? amount(item.mm) : item.guessMm ? `about ${amount(item.guessMm)}` : 'not measured' }));
        if (!item.mm) row.classList.add('guess');
        row.addEventListener('click', () => show(number));
        return element('li', {}, row);
      }));
      $('size-guess-note').hidden = list.every(item => item.mm);
      $('size-done').focus({ preventScroll: true });
      dialog.scrollTop = 0;
      return;
    }
    const item = list[index];
    whole = false;
    $('size-title').textContent = `Size ${index + 1} of ${list.length}`;
    $('size-ask').textContent = item.ask;
    $('size-how').textContent = item.how;
    $('size-how').hidden = !item.how;
    field.value = item.mm ? amount(item.mm).replace(/ (in|mm)$/, '') : '';
    $('size-skip').textContent = item.guessMm ? `I can’t measure this, use about ${amount(item.guessMm)}` : 'I can’t measure this';
    showUnit();
    readField();
    void picture(item);
    dialog.scrollTop = 0;
    // On a phone the keyboard would hide the photo that shows where to measure.
    if (matchMedia('(hover: hover)').matches) field.focus({ preventScroll: true });
  }

  function keep(change) {
    const { chat } = state();
    const { mm, skipped, ...item } = chat.brief.measures[index];
    chat.brief.measures[index] = { ...item, ...change };
    save();
    show(measuresDone(measures()) ? measures().length : index + 1);
  }

  $('size-question').addEventListener('submit', event => {
    event.preventDefault();
    if (!open()) return;
    const mm = readField();
    if (!mm) {
      hint(unit === 'mm' ? 'Type a number, such as 89.' : 'Type a size, such as 3 1/2 or 3.5.', true);
      return field.focus();
    }
    const { guessMm } = measures()[index];
    // A slip of the unit is the usual mistake: 3 in where 3 mm was meant.
    if (guessMm && doubted !== mm && (mm > guessMm * 3 || mm < guessMm / 3)) {
      doubted = mm;
      hint(`${bothUnits(mm)} is far from what the photo looks like, about ${amount(guessMm)}. If it is right, press Next again.`, true);
      return;
    }
    keep({ mm });
  });
  field.addEventListener('input', () => { doubted = null; readField(); });
  $('size-units').addEventListener('click', event => {
    const chosen = event.target.closest('button')?.value;
    if (!chosen || chosen === unit) return;
    unit = chosen;
    doubted = null;
    try { localStorage.setItem(unitKey, unit); } catch { /* It is only a convenience. */ }
    showUnit();
    readField();
    const { guessMm } = measures()[index] ?? {};
    if (guessMm) $('size-skip').textContent = `I can’t measure this, use about ${amount(guessMm)}`;
  });
  $('size-skip').addEventListener('click', () => { if (open()) keep({ skipped: true }); });
  $('size-back').addEventListener('click', () => show(index - 1));
  $('size-whole').addEventListener('click', () => { whole = !whole; void picture(measures()[index]); });
  $('size-done').addEventListener('click', () => {
    if (!open()) return;
    dialog.close();
    send(sizeLines(measures()).join('\n'));
  });

  return {
    /** What goes with the first message: a ruled copy of every photo. Without them the words alone still work. */
    async ruled(photos) {
      try { return await Promise.all(photos.map(source => ruledCopy(source))); } catch { return undefined; }
    },
    card() {
      const start = element('button', { type: 'button', className: 'button primary measure-start' });
      start.addEventListener('click', () => {
        if (!open()) return;
        const first = measures().findIndex(item => !item.mm && !item.skipped);
        show(first < 0 ? measures().length : first);
        dialog.showModal();
      });
      const skip = element('button', { type: 'button', className: 'link-button measure-skip', textContent: 'I can’t measure right now' });
      skip.addEventListener('click', () => {
        if (!open()) return;
        for (const item of measures()) if (!item.mm) item.skipped = true;
        send('I can’t measure right now. Use your best guess for the sizes.');
      });
      return element('div', { className: 'measure-card' }, start, skip);
    },
    refresh() {
      const list = measures();
      const done = list.filter(item => item.mm || item.skipped).length;
      const answered = state().conversation.findLast?.(turn => turn.measuring || turn.options?.length)?.options;
      for (const card of document.querySelectorAll('.measure-card')) {
        card.hidden = !list.length || Boolean(state().chat?.versions.length);
        card.querySelector('.measure-start').textContent = answered || done === list.length ? 'See or change the sizes' : done ? `Go on measuring (${done} of ${list.length} done)` : `Start: ${list.length} ${list.length === 1 ? 'size' : 'sizes'} to measure`;
        card.querySelector('.measure-start').disabled = !open();
        card.querySelector('.measure-skip').hidden = Boolean(answered) || done === list.length || !open();
      }
    },
    known: () => knownSizes(measures()).length,
  };
}
