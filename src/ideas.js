// Three ideas as pictures. A tap shows one up close, and only a yes there starts a build.
import { describeTime, inches } from './guided.js';

const $ = id => document.getElementById(id);
const element = (tag, fields = {}, ...children) => { const made = Object.assign(document.createElement(tag), fields); made.append(...children); return made; };
const cost = idea => idea.minutes ? `about ${describeTime(idea.minutes)} · ${idea.grams} g` : '';
const sizeText = size => size.map(value => inches(value).replace(' in', '')).join(' × ') + ' in';

export function createIdeas({ state, picture, choose, another }) {
  let open = null;

  /** Only the newest ideas can be picked, and only until one of them has been. */
  const current = () => {
    const { chat, conversation, busy, submitting } = state();
    const last = conversation.findLast?.(turn => turn.options?.length);
    const after = last ? conversation.slice(conversation.indexOf(last) + 1) : [];
    return !busy && !submitting && !chat?.pending && !after.some(turn => Number.isInteger(turn.version)) ? last?.options : null;
  };

  function show(idea, number) {
    open = idea;
    $('idea-title').textContent = `${number}. ${idea.title}`;
    const image = $('idea-picture');
    image.src = picture(idea.asset);
    image.alt = `${idea.title}: ${idea.how}`;
    $('idea-how').textContent = idea.how;
    $('idea-points').replaceChildren(...[['＋', idea.better, 'Good'], ['－', idea.cost, 'Less good']].filter(([, words]) => words).map(([mark, words, label]) =>
      element('li', {}, element('b', { textContent: mark, ariaLabel: label }), words)));
    $('idea-size').textContent = [idea.size && `${sizeText(idea.size)} (${idea.size.map(value => Math.round(value)).join(' × ')} mm)`, cost(idea) && cost(idea) + ', estimated'].filter(Boolean).join(' · ');
    $('idea-guesses').hidden = !idea.guesses?.length;
    $('idea-guesses').open = false;
    $('idea-guesses').querySelector('ul').replaceChildren(...(idea.guesses ?? []).map(textContent => element('li', { textContent })));
    $('idea-form').hidden = !current()?.some(item => item.asset === idea.asset);
    $('idea-change').value = '';
    $('idea-dialog').showModal();
    $('idea-dialog').scrollTop = 0;
  }
  $('idea-form').addEventListener('submit', event => {
    event.preventDefault();
    const idea = open;
    if (!idea || !current()?.some(item => item.asset === idea.asset)) return;
    $('idea-dialog').close();
    choose(idea, $('idea-change').value.trim());
  });

  return {
    /** A new part with nothing built yet. */
    possible() {
      const { chat, signedIn } = state();
      return Boolean(chat && signedIn && !chat.versions.length);
    },
    wanted() { return this.possible() && $('ideas-first').checked; },
    cards(options) {
      const list = element('ol', { className: 'ideas' }, ...options.map((idea, index) => {
        const image = element('img', { src: picture(idea.asset), alt: '', loading: 'lazy' });
        image.addEventListener('error', () => image.remove());
        const card = element('button', { type: 'button', className: 'idea' }, image,
          element('span', {}, element('strong', { textContent: `${index + 1}. ${idea.title}` }), element('small', { textContent: cost(idea) })));
        card.addEventListener('click', () => show(idea, index + 1));
        return element('li', {}, card);
      }));
      const none = element('button', { type: 'button', className: 'link-button ideas-none', textContent: options.length > 1 ? 'None of these' : 'That’s not it' });
      none.dataset.options = options.map(idea => idea.asset).join();
      none.addEventListener('click', another);
      return element('div', {}, list, none);
    },
    refresh() {
      const active = current()?.map(idea => idea.asset).join();
      for (const button of document.querySelectorAll('.ideas-none')) button.hidden = button.dataset.options !== active;
    },
  };
}
