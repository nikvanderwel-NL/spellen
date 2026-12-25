(function () {
  const KEY_STORAGE = 'fa_admin_key';
  const GAME_LABELS = { '30-seconds': '30 Seconds', 'fake-artist': 'Fake Artist' };
  const params = new URLSearchParams(window.location.search);

  let allItems = [];
  let currentStatus = '';
  let currentGame = GAME_LABELS[params.get('game')] ? params.get('game') : '';

  const $ = (id) => document.getElementById(id);

  function getAdminKey() {
    try {
      return sessionStorage.getItem(KEY_STORAGE) || '';
    } catch (_) {
      return '';
    }
  }

  function setAdminKey(value) {
    try {
      if (value) sessionStorage.setItem(KEY_STORAGE, value);
      else sessionStorage.removeItem(KEY_STORAGE);
    } catch (_) {}
  }

  // Het wachtwoord gaat mee als header (niet in de URL), zodat het niet in serverlogs of geschiedenis belandt
  function adminFetch(url, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    const key = getAdminKey();
    if (key) headers['X-Admin-Key'] = key;
    return fetch(url, Object.assign({}, options, { headers }));
  }

  async function readJson(res) {
    try {
      return await res.json();
    } catch (_) {
      return {};
    }
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  }

  function showError(id, msg) {
    const el = $(id);
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  function showLogin(message) {
    $('admin-main').classList.add('hidden');
    $('login-form').classList.remove('hidden');
    showError('login-error', message);
    $('login-password').value = '';
    $('login-password').focus();
  }

  function showMain() {
    $('login-form').classList.add('hidden');
    $('admin-main').classList.remove('hidden');
  }

  // Op http via wifi is navigator.clipboard niet beschikbaar; dan via een tijdelijk tekstveld
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {}
    ta.remove();
    return ok;
  }

  function gameOf(item) {
    return item.game === '30-seconds' ? '30-seconds' : 'fake-artist';
  }

  function contextParts(item) {
    const ctx = item.context || {};
    const parts = [];
    if (ctx.accessCode) parts.push(`Kamer: ${ctx.accessCode}`);
    if (ctx.category) parts.push(`Categorie: ${ctx.category}`);
    if (ctx.word) parts.push(`Woord: ${ctx.word}`);
    return parts;
  }

  function formatItem(item) {
    const head = [GAME_LABELS[gameOf(item)], item.type, new Date(item.createdAt).toLocaleString('nl-NL')];
    if (item.playerName) head.push(`door ${item.playerName}`);
    if (item.rating) head.push(`${item.rating}/5`);
    const lines = [`[${head.join(' | ')}]`, item.message];
    const ctx = contextParts(item);
    if (ctx.length) lines.push(`(${ctx.join(' | ')})`);
    return lines.join('\n');
  }

  function visibleItems() {
    return allItems.filter(
      (i) => (!currentGame || gameOf(i) === currentGame) && (!currentStatus || i.status === currentStatus)
    );
  }

  async function handleAuthFailure(res) {
    if (res.status !== 401 && res.status !== 429) return false;
    const data = await readJson(res);
    if (res.status === 401) {
      const hadKey = Boolean(getAdminKey());
      setAdminKey('');
      showLogin(hadKey ? data.error || 'Onjuist wachtwoord.' : null);
      return true;
    }
    showLogin(data.error || 'Te veel pogingen. Probeer het later opnieuw.');
    return true;
  }

  async function loadFeedback() {
    showError('admin-error', null);
    let res;
    try {
      res = await adminFetch('/api/admin/feedback');
    } catch (_) {
      showMain();
      showError('admin-error', 'Kon feedback niet ophalen. Controleer je verbinding.');
      return;
    }
    if (await handleAuthFailure(res)) return;
    const data = await readJson(res);
    showMain();
    if (!res.ok) {
      showError('admin-error', data.error || 'Kon feedback niet ophalen.');
      return;
    }
    allItems = data.items || [];
    render();
  }

  async function setStatus(item, status) {
    const previous = item.status;
    item.status = status;
    render();
    let res;
    try {
      res = await adminFetch(`/api/admin/feedback/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
    } catch (_) {
      res = null;
    }
    if (res && (await handleAuthFailure(res))) return;
    if (!res || !res.ok) {
      item.status = previous;
      render();
      showError('admin-error', 'Opslaan van de status is mislukt.');
      return;
    }
    const data = await readJson(res);
    if (data.item) Object.assign(item, data.item);
  }

  async function deleteItem(item) {
    if (!window.confirm('Dit feedback-item definitief verwijderen?')) return;
    const res = await adminFetch(`/api/admin/feedback/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    if (await handleAuthFailure(res)) return;
    if (!res.ok) {
      showError('admin-error', 'Verwijderen is mislukt.');
      return;
    }
    allItems = allItems.filter((i) => i.id !== item.id);
    render();
  }

  async function downloadCsv() {
    const res = await adminFetch('/api/admin/feedback.csv');
    if (await handleAuthFailure(res)) return;
    if (!res.ok) {
      showError('admin-error', 'Downloaden is mislukt.');
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'spellen-feedback.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function updateFilterButtons() {
    document.querySelectorAll('#game-filters button').forEach((b) => {
      b.classList.toggle('active', (b.dataset.game || '') === currentGame);
    });
    document.querySelectorAll('#status-filters button').forEach((b) => {
      b.classList.toggle('active', (b.dataset.filter || '') === currentStatus);
    });
  }

  function renderCard(item) {
    const card = document.createElement('div');
    card.className = `fb-card ${item.status}`;

    const meta = document.createElement('div');
    meta.className = 'fb-meta';

    const gamePill = document.createElement('span');
    gamePill.className = 'pill pill-type';
    gamePill.textContent = GAME_LABELS[gameOf(item)];

    const typePill = document.createElement('span');
    typePill.className = 'pill pill-type';
    typePill.textContent = item.type;

    const dateSpan = document.createElement('span');
    dateSpan.textContent = new Date(item.createdAt).toLocaleString('nl-NL');

    meta.append(gamePill, typePill, dateSpan);

    if (item.playerName) {
      const author = document.createElement('span');
      author.textContent = `• Door: ${item.playerName}`;
      meta.appendChild(author);
    }

    if (item.rating) {
      const stars = document.createElement('span');
      stars.style.color = '#f59e0b';
      stars.textContent = '★'.repeat(item.rating) + '☆'.repeat(5 - item.rating);
      meta.appendChild(stars);
    }

    const msg = document.createElement('div');
    msg.className = 'fb-msg';
    msg.textContent = item.message;

    card.append(meta, msg);

    const ctx = contextParts(item);
    if (ctx.length) {
      const ctxDiv = document.createElement('div');
      ctxDiv.className = 'fb-context';
      ctxDiv.textContent = ctx.join(' | ');
      card.appendChild(ctxDiv);
    }

    const actions = document.createElement('div');
    actions.className = 'fb-actions';

    const doneLabel = document.createElement('label');
    doneLabel.className = 'fb-done-check';
    const doneBox = document.createElement('input');
    doneBox.type = 'checkbox';
    doneBox.checked = item.status === 'verwerkt';
    doneBox.addEventListener('change', () => setStatus(item, doneBox.checked ? 'verwerkt' : 'nieuw'));
    doneLabel.append(doneBox, document.createTextNode('Verwerkt'));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-outline btn-xs';
    copyBtn.textContent = 'Kopiëren';
    copyBtn.addEventListener('click', async () => {
      showToast((await copyText(formatItem(item))) ? 'Gekopieerd' : 'Kopiëren is mislukt');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-outline btn-xs';
    delBtn.textContent = 'Verwijderen';
    delBtn.addEventListener('click', () => deleteItem(item));

    actions.append(doneLabel, copyBtn, delBtn);
    card.appendChild(actions);
    return card;
  }

  function render() {
    const inGame = currentGame ? allItems.filter((i) => gameOf(i) === currentGame) : allItems;
    $('count-thirty').textContent = allItems.filter((i) => gameOf(i) === '30-seconds').length;
    $('count-fa').textContent = allItems.filter((i) => gameOf(i) === 'fake-artist').length;
    $('count-all').textContent = inGame.length;
    $('count-new').textContent = inGame.filter((i) => i.status === 'nieuw').length;
    $('count-done').textContent = inGame.filter((i) => i.status === 'verwerkt').length;
    updateFilterButtons();

    const container = $('fb-list');
    container.innerHTML = '';
    const items = visibleItems();
    $('btn-copy-all').disabled = items.length === 0;

    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'fb-card';
      empty.textContent = 'Geen feedback gevonden voor dit filter.';
      container.appendChild(empty);
      return;
    }
    items.forEach((item) => container.appendChild(renderCard(item)));
  }

  const backLink = $('link-back');
  if (currentGame === 'fake-artist') {
    backLink.href = '/fake-artist';
  } else if (!currentGame) {
    backLink.href = '/';
    backLink.textContent = 'Naar spelkeuze';
  }

  $('login-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const password = $('login-password').value.trim();
    if (!password) return;
    $('btn-login').disabled = true;
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await readJson(res);
      if (!res.ok) {
        showError('login-error', data.error || 'Onjuist wachtwoord.');
        return;
      }
      setAdminKey(password);
      loadFeedback();
    } catch (_) {
      showError('login-error', 'Geen verbinding met de server.');
    } finally {
      $('btn-login').disabled = false;
    }
  });

  document.querySelectorAll('#game-filters button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentGame = btn.dataset.game || '';
      render();
    });
  });

  document.querySelectorAll('#status-filters button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentStatus = btn.dataset.filter || '';
      render();
    });
  });

  $('btn-copy-all').addEventListener('click', async () => {
    const items = visibleItems();
    if (!items.length) return;
    const text = items.map((item, idx) => `${idx + 1}. ${formatItem(item)}`).join('\n\n');
    showToast((await copyText(text)) ? `${items.length} bericht(en) gekopieerd` : 'Kopiëren is mislukt');
  });

  $('btn-refresh').addEventListener('click', loadFeedback);
  $('btn-download-csv').addEventListener('click', downloadCsv);
  $('btn-logout').addEventListener('click', () => {
    setAdminKey('');
    allItems = [];
    showLogin(null);
  });

  loadFeedback();
})();
