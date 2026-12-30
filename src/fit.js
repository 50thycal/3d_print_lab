// The small test print: what to try, how it went, and what happens next.
const $ = id => document.getElementById(id);
const element = (tag, fields = {}, ...children) => { const made = Object.assign(document.createElement(tag), fields); made.append(...children); return made; };

const next = pick => pick === 'other' ? 'Change the test' : ['tight', 'loose'].includes(pick) ? 'Make another test' : 'Make the full part';
const words = (pick, { variants }) => ({ tight: 'All of them are too tight.', loose: 'All of them are too loose.' }[pick]
  ?? `Number ${pick} fits${variants.find(item => item.number === pick)?.name ? ` (${variants.find(item => item.number === pick).name.toLowerCase()})` : ''}. Make the full part.`);

export function createFitting({ state, send }) {
  const dialog = $('fit-dialog');
  const test = () => {
    const { chat, busy, submitting, signedIn } = state();
    return signedIn && !busy && !submitting && !chat?.pending && chat?.versions[chat.selected]?.test ? chat.brief?.fit ?? null : null;
  };
  const picked = () => {
    const value = dialog.querySelector('input[name="fit"]:checked')?.value;
    return value && (/^\d$/.test(value) ? Number(value) : value);
  };
  function refreshDialog() {
    const pick = picked();
    $('fit-send').disabled = !pick;
    $('fit-send').textContent = pick ? next(pick) : 'Pick one first';
    $('fit-note').placeholder = pick === 'other' ? 'What should be different about the test?' : 'e.g. It holds, but it scratches';
  }

  function ask(note = '') {
    const fit = test();
    if (!fit) return false;
    $('fit-check').textContent = fit.check;
    $('fit-check').hidden = !fit.check;
    const answers = [...fit.variants.map(({ number, name }) => [number, `Number ${number} fits`, name]), ['tight', 'All too tight'], ['loose', 'All too loose'], ['other', 'Something else is wrong']];
    $('fit-answers').replaceChildren(...answers.map(([value, title, detail]) =>
      element('label', {}, element('input', { type: 'radio', name: 'fit', value: String(value) }), element('strong', { textContent: title }), ...(detail ? [element('span', { textContent: detail })] : []))));
    $('fit-note').value = note.slice(0, 600);
    refreshDialog();
    dialog.showModal();
    dialog.scrollTop = 0;
    return true;
  }
  $('fit-answers').addEventListener('change', refreshDialog);
  $('fit-form').addEventListener('submit', event => {
    event.preventDefault();
    const [fit, pick, note] = [test(), picked(), $('fit-note').value.trim()];
    if (!fit || !pick) return;
    if (pick === 'other' && !note) return $('fit-note').focus();
    dialog.close();
    if (pick === 'other') send(note, { step: 'retest' });
    else send([words(pick, fit), note].filter(Boolean).join(' '), { step: 'fitted', fit: { pick, note } });
  });

  return {
    /** A message typed while a test print waits for its answer is most likely that answer. */
    ask,
    waiting: () => Boolean(test()),
    card() {
      const done = element('button', { type: 'button', className: 'button outline fit-result', textContent: 'It’s printed. How did it fit?' });
      done.addEventListener('click', () => ask());
      const skip = element('button', { type: 'button', className: 'link-button fit-skip', textContent: 'Skip the test' });
      skip.addEventListener('click', () => { if (test()) send('Skip the test and make the full part.', { step: 'full' }); });
      return element('div', { className: 'fit-card' }, done, skip);
    },
    refresh() {
      const cards = [...document.querySelectorAll('.fit-card')];
      for (const [index, card] of cards.entries()) card.hidden = index < cards.length - 1 || !test();
    },
  };
}
