// Signing in with a name, joining with a link, and the owner's list of people.

const $ = id => document.getElementById(id);

async function ask(body) {
  let response;
  try { response = await fetch('/api/people', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { throw new Error('The connection to PrintLab dropped. Try again.'); }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error || 'PrintLab could not do that just now. Try again.');
  return data;
}

function say(element, text = '', error = false) {
  element.textContent = text;
  element.hidden = !text;
  element.classList.toggle('error', error);
}

/** The link someone was sent. It is taken out of the address at once, so it is not left in the history. */
function takeInvite() {
  const token = /^#join=([\w.-]{20,100})$/.exec(location.hash)?.[1];
  if (token) history.replaceState(null, '', location.pathname + '#chat');
  return token;
}
export const inviteToken = typeof location === 'undefined' ? undefined : takeInvite();

export function peopleUI({ state, entered }) {
  async function working(form, note, callback) {
    const buttons = [...form.querySelectorAll('button')];
    for (const button of buttons) button.disabled = true;
    say(note);
    try { await callback(); }
    catch (error) { say(note, error.message, true); }
    finally { for (const button of buttons) button.disabled = false; }
  }

  // --- Signing in ---
  function chooseForm(kind) {
    $('person-form').hidden = kind !== 'person';
    $('owner-form').hidden = kind !== 'owner';
  }
  $('use-owner-code').addEventListener('click', () => { chooseForm('owner'); $('owner-code').focus(); });
  $('use-name').addEventListener('click', () => { chooseForm('person'); $('person-name').focus(); });
  $('person-form').addEventListener('submit', event => {
    event.preventDefault();
    const password = $('person-password').value;
    void working(event.target, $('person-status'), async () => {
      const next = await ask({ action: 'sign-in', name: $('person-name').value, password });
      $('person-password').value = '';
      entered(next);
    });
  });

  // --- Joining ---
  async function welcome(token) {
    const dialog = $('join-dialog');
    dialog.showModal();
    say($('join-status'), 'Checking your link…');
    try {
      const { name } = await ask({ action: 'invited', token });
      $('join-title').textContent = `Welcome, ${name}`;
      $('join-name').value = name;
      say($('join-status'));
      $('join-form').hidden = false;
      if (state().owner) say($('join-status'), `This browser is signed in as the owner. This link is for ${name}, so open it on their device.`, true);
      $('join-form').querySelector('button[type=submit]').disabled = Boolean(state().owner);
      $('join-password').focus();
    } catch (error) { say($('join-status'), error.message, true); }
    $('join-form').onsubmit = event => {
      event.preventDefault();
      void working(event.target, $('join-status'), async () => {
        const next = await ask({ action: 'join', token, password: $('join-password').value });
        $('join-password').value = '';
        entered(next, { first: true });
      });
    };
  }
  $('show-join-password').addEventListener('change', event => { $('join-password').type = event.target.checked ? 'text' : 'password'; });

  // --- The owner's list ---
  const states = { joined: 'Has joined', invited: 'Link sent, not opened yet', expired: 'Link ran out', paused: 'Paused' };
  function showLink({ token, person }) {
    const link = `${location.origin}/#join=${token}`;
    const words = `Hi ${person.name}, here is your own PrintLab for designing 3D prints: ${link}\nOpen it, pick a password, then connect your ChatGPT. The link works once, for 7 days.`;
    $('invite-ready').hidden = false;
    $('invite-ready-title').textContent = `Send this to ${person.name}`;
    $('invite-text').value = words;
    $('share-invite').hidden = !navigator.share;
    $('share-invite').onclick = () => navigator.share({ text: words }).catch(() => {});
    $('copy-invite').onclick = async () => {
      try { await navigator.clipboard.writeText(words); $('copy-invite').textContent = 'Copied'; }
      catch { $('invite-text').select(); $('copy-invite').textContent = 'Copy the marked text'; }
      setTimeout(() => { $('copy-invite').textContent = 'Copy message'; }, 1800);
    };
  }
  function drawPeople(people) {
    $('people-list').replaceChildren(...people.map(person => {
      const row = document.createElement('li');
      const text = document.createElement('div');
      text.append(Object.assign(document.createElement('strong'), { textContent: person.name }), Object.assign(document.createElement('small'), { textContent: states[person.state] }));
      const act = (label, callback) => {
        const button = Object.assign(document.createElement('button'), { type: 'button', className: 'link-button', textContent: label });
        button.setAttribute('aria-label', `${label} for ${person.name}`);
        button.addEventListener('click', () => void working($('people'), $('people-status'), callback));
        return button;
      };
      const paused = person.state === 'paused';
      row.append(text,
        ...(paused ? [] : [act('New link', async () => { showLink(await ask({ action: 'renew', id: person.id })); await load(); })]),
        act(paused ? 'Let back in' : 'Pause', async () => { await ask({ action: paused ? 'resume' : 'pause', id: person.id }); await load(); }));
      return row;
    }));
  }
  async function load() {
    const { people } = await ask({ action: 'list' });
    drawPeople(people);
  }
  $('people').addEventListener('toggle', event => {
    $('invite-ready').hidden = true;
    if (event.target.open) void working($('people'), $('people-status'), load);
  });
  $('invite-form').addEventListener('submit', event => {
    event.preventDefault();
    void working($('people'), $('people-status'), async () => {
      const made = await ask({ action: 'invite', name: $('invite-name').value });
      $('invite-name').value = '';
      showLink(made);
      await load();
    });
  });

  let ownerBrowser = false;
  try { ownerBrowser = localStorage.getItem('printlab-owner-browser') === 'yes'; } catch { /* Ask for a name. */ }
  let drawn;
  return {
    /** Show what fits who is signed in. */
    draw(next) {
      if (next.owner) try { localStorage.setItem('printlab-owner-browser', 'yes'); } catch { /* The code is one tap further away. */ }
      const signature = [next.available, next.signedIn, next.owner].join();
      if (drawn === signature) return;
      drawn = signature;
      $('people').hidden = !next.owner || !next.cloud;
      $('sign-in').hidden = !next.available || Boolean(next.signedIn);
      chooseForm(ownerBrowser || next.owner ? 'owner' : 'person');
    },
    async start(settled) {
      if (!inviteToken) return;
      await settled;
      await welcome(inviteToken);
    },
  };
}
