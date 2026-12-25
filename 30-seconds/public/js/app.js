(function () {
  'use strict';

  const BASE = '/30-seconds';
  const STORAGE_TOKEN_KEY = 'ts_player_token';
  const STORAGE_NAME_KEY = 'ts_player_name';
  const TAB_CHANNEL_NAME = 'ts_active_tab_tokens';

  const $ = (id) => document.getElementById(id);

  function generateToken() {
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ---------- sessie per tabblad ----------
  let hadInitialToken = false;
  function loadToken() {
    try {
      const tok = sessionStorage.getItem(STORAGE_TOKEN_KEY);
      if (tok && tok.length >= 16) {
        hadInitialToken = true;
        return tok;
      }
      const fresh = generateToken();
      sessionStorage.setItem(STORAGE_TOKEN_KEY, fresh);
      return fresh;
    } catch (_) {
      return generateToken();
    }
  }

  const state = {
    token: loadToken(),
    config: { lanOrigin: null, targetScores: [15, 20, 30, 40, 50], turnSeconds: [30, 45, 60] },
    view: 'start',
    room: null,
    clockOffset: 0,
    ws: null,
    reconnectTimer: null,
    reconnectDelay: 1000,
    activeResume: null,
    pendingReclaim: null,
    timerHandle: null,
    lastBeepSecond: null,
    seenRunningTurn: null,
    timeUp: null,
    diceHandle: null,
    wakeLock: null,
    audioCtx: null,
    busy: false
  };

  // "Tabblad dupliceren" kopieert sessionStorage; zorg dat het kopie-tabblad een eigen speler wordt
  function ensureUniqueTabToken() {
    return new Promise((resolve) => {
      if (typeof BroadcastChannel === 'undefined') return resolve();
      let channel;
      try {
        channel = new BroadcastChannel(TAB_CHANNEL_NAME);
      } catch (_) {
        return resolve();
      }
      const tabId = generateToken();
      const answer = () => {
        channel.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.type === 'whois' && msg.token === state.token && msg.from !== tabId) {
            channel.postMessage({ type: 'claimed', token: state.token, to: msg.from });
          }
        };
      };
      if (!hadInitialToken) {
        answer();
        return resolve();
      }
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        answer();
        resolve();
      }, 60);
      channel.onmessage = (ev) => {
        const msg = ev.data || {};
        if (!settled && msg.type === 'claimed' && msg.token === state.token && msg.to === tabId) {
          settled = true;
          clearTimeout(timer);
          state.token = generateToken();
          try {
            sessionStorage.setItem(STORAGE_TOKEN_KEY, state.token);
          } catch (_) {}
          answer();
          resolve();
        }
      };
      channel.postMessage({ type: 'whois', token: state.token, from: tabId });
    });
  }

  function savedName() {
    try {
      return sessionStorage.getItem(STORAGE_NAME_KEY) || localStorage.getItem(STORAGE_NAME_KEY) || '';
    } catch (_) {
      return '';
    }
  }
  function saveName(name) {
    try {
      sessionStorage.setItem(STORAGE_NAME_KEY, name);
      localStorage.setItem(STORAGE_NAME_KEY, name);
    } catch (_) {}
  }

  // ---------- UI-hulpjes ----------
  let toastTimer = null;
  function showToast(msg, ms = 3000) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
  }

  function setError(id, msg) {
    const el = $(id);
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  }

  function show(el, visible) {
    (typeof el === 'string' ? $(el) : el).classList.toggle('hidden', !visible);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function showView(name) {
    state.view = name;
    for (const v of ['start', 'create', 'join', 'lobby', 'game']) show(`view-${v}`, v === name);
    document.body.classList.toggle('in-game', name === 'game');
  }

  async function api(path, body) {
    const opts = body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    try {
      const res = await fetch(BASE + path, opts);
      let data = {};
      try {
        data = await res.json();
      } catch (_) {}
      return { ok: res.ok, status: res.status, data };
    } catch (_) {
      return { ok: false, status: 0, data: { error: 'Geen verbinding met de server. Controleer je internet.' } };
    }
  }

  async function roomAction(action, extra = {}) {
    if (!state.room) return null;
    const { ok, status, data } = await api(`/api/rooms/${action}`, {
      accessCode: state.room.accessCode,
      token: state.token,
      ...extra
    });
    if (!ok) {
      if (status !== 409) showToast(data.error || 'Er ging iets mis.');
      return null;
    }
    if (data.room) applyRoom(data.room);
    return data;
  }

  function setUrl(code) {
    const target = code ? `${BASE}/${code}` : BASE;
    if (window.location.pathname !== target) window.history.replaceState(null, '', target);
  }

  function shareUrl(code) {
    const host = window.location.hostname;
    const local = host === 'localhost' || host === '127.0.0.1';
    const origin = local && state.config.lanOrigin ? state.config.lanOrigin : window.location.origin;
    return `${origin}${BASE}/${code}`;
  }

  // ---------- realtime ----------
  function connectRealtime() {
    disconnectRealtime();
    if (!state.room) return;
    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${proto}://${window.location.host}${BASE}/api/ws?accessCode=${encodeURIComponent(
      state.room.accessCode
    )}&token=${encodeURIComponent(state.token)}`;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (_) {
      scheduleReconnect();
      return;
    }
    state.ws = ws;
    ws.onopen = () => {
      state.reconnectDelay = 1000;
      setBadge('online');
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch (_) {
        return;
      }
      if (msg.event === 'state' && msg.data && msg.data.room) applyRoom(msg.data.room);
      else if (msg.event === 'kicked' || msg.event === 'replaced') leftRoom(msg.data && msg.data.message);
      else if (msg.event === 'roomClosed') leftRoom('Deze kamer bestaat niet meer.');
      else if (msg.event === 'left') leftRoom();
    };
    ws.onclose = () => {
      if (state.ws !== ws) return;
      state.ws = null;
      if (state.room) {
        setBadge('reconnecting');
        scheduleReconnect();
      }
    };
    ws.onerror = () => {};
  }

  function disconnectRealtime() {
    clearTimeout(state.reconnectTimer);
    if (state.ws) {
      const ws = state.ws;
      state.ws = null;
      try {
        ws.close();
      } catch (_) {}
    }
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(async () => {
      if (!state.room) return;
      const ok = await refreshSession(state.room.accessCode);
      if (ok) connectRealtime();
      else if (state.room) scheduleReconnect();
    }, state.reconnectDelay);
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 10000);
  }

  function setBadge(mode) {
    const badge = $('connection-badge');
    if (!state.room || mode === 'hidden') {
      badge.classList.add('hidden');
      return;
    }
    badge.classList.remove('hidden');
    badge.classList.toggle('reconnecting', mode === 'reconnecting');
    $('connection-text').textContent = mode === 'reconnecting' ? 'Opnieuw verbinden…' : 'Verbonden';
  }

  /** Haalt de kamer opnieuw op. Geeft false terug als de verbinding faalt, maar laat de kamer staan. */
  async function refreshSession(code) {
    const { ok, data } = await api(
      `/api/session?token=${encodeURIComponent(state.token)}&accessCode=${encodeURIComponent(code)}`
    );
    if (!ok) return false;
    if (data.foundInUrlRoom && data.room) {
      applyRoom(data.room);
      return true;
    }
    leftRoom(data.urlRoomExists ? 'Je zit niet meer in deze kamer.' : 'Deze kamer bestaat niet meer.');
    return false;
  }

  function enterRoom(room) {
    applyRoom(room);
    connectRealtime();
  }

  function leftRoom(message) {
    disconnectRealtime();
    state.room = null;
    stopTimerLoop();
    hideTimeUp();
    releaseWakeLock();
    setBadge('hidden');
    setUrl(null);
    showView('start');
    show('resume-banner', false);
    if (message) showToast(message, 4000);
  }

  // ---------- weergave ----------
  function applyRoom(room) {
    if (!room) return;
    state.room = room;
    state.clockOffset = (room.serverNow || Date.now()) - Date.now();
    setUrl(room.accessCode);
    updateTimeUpDice(room);
    if (room.state === 'lobby' || (room.turn && room.turn.phase === 'running' && !isTimeUpFor(room, room.turn))) {
      hideTimeUp();
    }
    if (room.state === 'lobby') {
      showView('lobby');
      renderLobby(room);
      releaseWakeLock();
    } else {
      showView('game');
      renderGame(room);
      requestWakeLock();
    }
  }

  function teamById(room, id) {
    return room.teams.find((t) => t.id === id) || null;
  }
  function playerById(room, id) {
    return room.players.find((p) => p.id === id) || null;
  }

  function renderLobby(room) {
    const me = room.me || {};
    $('lobby-access-code').textContent = room.accessCode;
    const link = shareUrl(room.accessCode);
    $('qr-direct-link').textContent = link;
    $('qr-direct-link').href = link;

    const grid = $('lobby-teams');
    grid.innerHTML = '';
    for (const team of room.teams) {
      const members = room.players.filter((p) => p.teamId === team.id);
      const card = el('button', 'team-card');
      card.type = 'button';
      card.style.setProperty('--team', team.color);
      if (me.teamId === team.id) card.classList.add('is-mine');
      card.appendChild(el('div', 'team-card-title', `${team.name} (${members.length})`));
      const list = el('ul', 'team-members');
      if (members.length === 0) list.appendChild(el('li', 'team-empty', 'Nog niemand'));
      for (const p of members) {
        const li = el('li', p.connected ? '' : 'is-offline');
        li.appendChild(el('span', 'member-name', p.name));
        if (p.id === me.id) li.appendChild(el('span', 'badge-me', 'jij'));
        if (p.isHost) li.appendChild(el('span', 'badge-host', 'host'));
        if (me.isHost && p.id !== me.id) {
          const kick = el('span', 'member-kick', '×');
          kick.setAttribute('role', 'button');
          kick.setAttribute('aria-label', `${p.name} verwijderen`);
          kick.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (window.confirm(`${p.name} uit de kamer verwijderen?`)) roomAction('kick', { targetPlayerId: p.id });
          });
          li.appendChild(kick);
        }
        list.appendChild(li);
      }
      card.appendChild(list);
      card.addEventListener('click', () => {
        if (me.teamId !== team.id) roomAction('team', { teamId: team.id });
      });
      grid.appendChild(card);
    }

    show('btn-shuffle-teams', me.isHost);
    show('settings-host', me.isHost);
    show('btn-start-game', me.isHost);
    if (me.isHost) fillSettingsForm(room.settings);
    renderSettingsSummary(room.settings, !me.isHost);

    const empty = room.teams.filter((t) => !room.players.some((p) => p.teamId === t.id));
    const host = room.players.find((p) => p.isHost);
    $('lobby-wait-text').textContent = me.isHost
      ? empty.length
        ? `Nog leeg: ${empty.map((t) => t.name).join(', ')}. Elk team heeft minstens één speler nodig.`
        : 'Iedereen klaar? Start het spel!'
      : `Wachten tot ${host ? host.name : 'de host'} het spel start…`;
    $('btn-start-game').disabled = empty.length > 0;
  }

  function deckLabel(mode) {
    return { standaard: 'Standaardkaarten', mix: 'Standaard + kinderkaarten', kinderen: 'Alleen kinderkaarten' }[mode] || mode;
  }

  function renderSettingsSummary(s, visible) {
    const ul = $('settings-summary');
    ul.innerHTML = '';
    show(ul, visible);
    if (!visible) return;
    const items = [
      `${s.teamCount} teams`,
      `Winnen bij ${s.targetScore} punten`,
      `${s.turnSeconds} seconden per beurt`,
      deckLabel(s.deckMode),
      s.dice ? 'Met dobbelsteen' : 'Zonder dobbelsteen',
      s.opponentsSee ? 'Tegenstanders kijken mee' : 'Tegenstanders kijken niet mee'
    ];
    for (const item of items) ul.appendChild(el('li', '', item));
  }

  function fillSelect(select, values, suffix) {
    if (select.options.length === values.length) return;
    select.innerHTML = '';
    for (const v of values) {
      const opt = el('option', '', `${v}${suffix}`);
      opt.value = String(v);
      select.appendChild(opt);
    }
  }

  function fillSettingsForm(s) {
    fillSelect($('set-target-score'), state.config.targetScores, ' punten');
    fillSelect($('set-turn-seconds'), state.config.turnSeconds, ' seconden');
    const active = document.activeElement;
    const setVal = (id, v) => {
      if ($(id) !== active) $(id).value = String(v);
    };
    setVal('set-team-count', s.teamCount);
    setVal('set-target-score', s.targetScore);
    setVal('set-turn-seconds', s.turnSeconds);
    setVal('set-deck-mode', s.deckMode);
    $('set-dice').checked = Boolean(s.dice);
    $('set-opponents-see').checked = Boolean(s.opponentsSee);
  }

  function readSettingsForm() {
    return {
      teamCount: Number($('set-team-count').value),
      targetScore: Number($('set-target-score').value),
      turnSeconds: Number($('set-turn-seconds').value),
      deckMode: $('set-deck-mode').value,
      dice: $('set-dice').checked,
      opponentsSee: $('set-opponents-see').checked
    };
  }

  function renderScoreboard(room) {
    const board = $('scoreboard');
    board.innerHTML = '';
    const target = room.settings.targetScore;
    const activeTeam = room.turn ? room.turn.teamId : null;
    for (const team of room.teams) {
      const item = el('div', 'score-item');
      item.style.setProperty('--team', team.color);
      if (team.id === activeTeam) item.classList.add('is-active');
      if (room.me && room.me.teamId === team.id) item.classList.add('is-mine');
      const top = el('div', 'score-top');
      top.appendChild(el('span', 'score-name', team.name.replace(/^Team /, '')));
      top.appendChild(el('span', 'score-points', String(team.score)));
      item.appendChild(top);
      const bar = el('div', 'score-bar');
      const fill = el('div', 'score-fill');
      fill.style.width = `${Math.min(100, (team.score / target) * 100)}%`;
      bar.appendChild(fill);
      item.appendChild(bar);
      board.appendChild(item);
    }
    const goal = el('div', 'score-goal', `Eerste team met ${target} punten wint`);
    board.appendChild(goal);
  }

  function renderLastTurn(container, room) {
    const last = room.lastTurn;
    show(container, Boolean(last));
    container.innerHTML = '';
    if (!last) return;
    const team = teamById(room, last.teamId);
    const head = el('div', 'last-turn-head');
    head.textContent = `Vorige beurt: ${team ? team.name : ''}${last.explainerName ? ` (${last.explainerName})` : ''} +${last.points}`;
    if (last.dice) head.textContent += ` (dobbelsteen −${last.dice})`;
    container.appendChild(head);
    const list = el('ul', 'last-turn-terms');
    (last.card || []).forEach((term, i) => {
      list.appendChild(el('li', last.guessed && last.guessed[i] ? 'is-guessed' : '', term.text));
    });
    container.appendChild(list);
  }

  function renderGame(room) {
    const me = room.me || {};
    $('game-access-code').textContent = room.accessCode;
    renderScoreboard(room);
    show('btn-end-game', me.isHost && room.state === 'playing');

    if (room.state === 'finished') {
      stopTimerLoop();
      show('turn-ready', false);
      show('turn-live', false);
      show('game-finished', true);
      const winner = teamById(room, room.winnerTeamId);
      $('winner-title').textContent = winner ? `${winner.name} wint!` : 'Einde spel';
      $('winner-title').style.color = winner ? winner.color : '';
      $('winner-text').textContent = winner
        ? me.teamId === winner.id
          ? 'Gefeliciteerd, jullie hebben gewonnen!'
          : `Met ${winner.score} punten.`
        : '';
      renderLastTurn($('last-turn-finished'), room);
      show('btn-play-again', me.isHost);
      show('btn-back-lobby', me.isHost);
      const host = room.players.find((p) => p.isHost);
      $('finished-wait-text').textContent = me.isHost ? '' : `Wachten op ${host ? host.name : 'de host'}…`;
      return;
    }
    show('game-finished', false);

    const turn = room.turn;
    if (!turn) return;
    const team = teamById(room, turn.teamId);
    const explainer = playerById(room, turn.explainerId);
    const isExplainer = me.id === turn.explainerId;
    const myTeam = me.teamId === turn.teamId;
    const teamLabel = (node) => {
      node.textContent = team ? team.name : '';
      node.style.setProperty('--team', team ? team.color : '#6d28d9');
    };

    if (turn.phase === 'ready') {
      stopTimerLoop();
      show('turn-ready', true);
      show('turn-live', false);
      teamLabel($('turn-ready-team'));
      const name = explainer ? explainer.name : 'iemand';
      if (isExplainer) {
        $('turn-ready-text').textContent = 'Jij legt uit!';
        $('turn-ready-hint').textContent = 'Houd je telefoon zo dat je team het scherm niet ziet. Klaar? Tik op Start.';
      } else if (myTeam) {
        $('turn-ready-text').textContent = `${name} legt uit, jij raadt mee!`;
        $('turn-ready-hint').textContent = explainer && !explainer.connected
          ? `${name} is offline. Tik op "Ik leg uit" om het over te nemen.`
          : 'Wil iemand anders uitleggen? Tik op "Ik leg uit".';
      } else {
        $('turn-ready-text').textContent = `${name} gaat uitleggen`;
        $('turn-ready-hint').textContent = room.settings.opponentsSee
          ? 'Jij kijkt mee op de kaart zodra de tijd loopt.'
          : 'Even wachten tot de beurt start.';
      }
      $('btn-turn-start').textContent = `Start! ⏱ ${room.settings.turnSeconds} sec`;
      show('btn-turn-start', isExplainer);
      show('btn-turn-claim', myTeam && !isExplainer);
      show('btn-turn-skip', me.isHost);
      renderLastTurn($('last-turn'), room);
      return;
    }

    show('turn-ready', false);
    show('turn-live', true);
    teamLabel($('turn-live-team'));
    const review = turn.phase === 'review';
    const canEdit = (turn.phase === 'running' && isExplainer) || (review && (isExplainer || me.isHost));

    show('dice-info', room.settings.dice);
    if (room.settings.dice) {
      $('dice-info').textContent = !review
        ? '🎲 De dobbelsteen rolt na afloop'
        : `🎲 Dobbelsteen: ${turn.dice}${turn.dice ? ` (er gaat ${turn.dice} af)` : ' (niets eraf)'}`;
    }

    const list = $('term-list');
    list.innerHTML = '';
    if (turn.card) {
      turn.card.forEach((term, i) => {
        const li = el('li');
        const btn = el('button', 'term-btn');
        btn.type = 'button';
        if (turn.guessed[i]) btn.classList.add('is-guessed');
        btn.disabled = !canEdit;
        btn.setAttribute('aria-pressed', turn.guessed[i] ? 'true' : 'false');
        btn.appendChild(el('span', 'term-check', turn.guessed[i] ? '✓' : ''));
        btn.appendChild(el('span', 'term-text', term.text));
        btn.appendChild(el('span', 'term-cat', term.category));
        btn.addEventListener('click', () => toggleTerm(i));
        li.appendChild(btn);
        list.appendChild(li);
      });
    }
    show(list, Boolean(turn.card));

    const name = explainer ? explainer.name : 'De uitlegger';
    if (review) {
      $('turn-live-text').textContent = `Tijd is om! ${turn.guessedCount} geraden → ${turn.points} punt${turn.points === 1 ? '' : 'en'}`;
      $('turn-live-hint').textContent = canEdit
        ? 'Klopt het? Pas eventueel aan en bevestig de punten.'
        : `Wachten tot ${name} de punten bevestigt…`;
    } else if (isExplainer) {
      $('turn-live-text').textContent = '';
      $('turn-live-hint').textContent = 'Tik een begrip aan zodra je team het raadt.';
    } else if (myTeam) {
      $('turn-live-text').textContent = `Raden maar! ${turn.guessedCount}/5 geraden`;
      $('turn-live-hint').textContent = `${name} legt uit.`;
    } else {
      $('turn-live-text').textContent = turn.card ? `${turn.guessedCount}/5 geraden` : `${team ? team.name : ''} is aan het raden… ${turn.guessedCount}/5`;
      $('turn-live-hint').textContent = turn.card ? 'Let op: zegt de uitlegger een woord van de kaart?' : '';
    }
    show('btn-turn-finish', turn.phase === 'running' && isExplainer);
    show('btn-turn-confirm', review && (isExplainer || me.isHost));
    if (review) $('btn-turn-confirm').textContent = `Bevestig ${turn.points} punt${turn.points === 1 ? '' : 'en'}`;

    if (turn.phase === 'running') startTimerLoop();
    else {
      stopTimerLoop();
      paintTimer(0, room.settings.turnSeconds);
      announceTimeUp(room, turn);
    }
  }

  // ---------- timer & geluid ----------
  function remainingMs() {
    const turn = state.room && state.room.turn;
    if (!turn || !turn.endsAt) return 0;
    return Math.max(0, turn.endsAt - (Date.now() + state.clockOffset));
  }

  function paintTimer(ms, totalSeconds) {
    const secs = Math.ceil(ms / 1000);
    $('timer-value').textContent = String(secs);
    $('timer-value').classList.toggle('is-low', secs <= 5);
    $('timer-fill').style.width = `${Math.max(0, Math.min(100, (ms / (totalSeconds * 1000)) * 100))}%`;
  }

  function startTimerLoop() {
    if (state.timerHandle) return;
    const tick = () => {
      const room = state.room;
      if (!room || !room.turn || room.turn.phase !== 'running') {
        stopTimerLoop();
        return;
      }
      const ms = remainingMs();
      paintTimer(ms, room.settings.turnSeconds);
      if (ms > 0) state.seenRunningTurn = turnKey(room, room.turn);
      else announceTimeUp(room, room.turn);
      const secs = Math.ceil(ms / 1000);
      if (secs <= 3 && secs > 0 && state.lastBeepSecond !== secs) {
        state.lastBeepSecond = secs;
        beep(660, 0.08);
      }
    };
    tick();
    state.timerHandle = setInterval(tick, 200);
  }

  function stopTimerLoop() {
    clearInterval(state.timerHandle);
    state.timerHandle = null;
    state.lastBeepSecond = null;
  }

  function unlockAudio() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!state.audioCtx) state.audioCtx = new Ctx();
      if (state.audioCtx.state === 'suspended') state.audioCtx.resume();
    } catch (_) {}
  }

  function beep(freq, seconds) {
    const ctx = state.audioCtx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.type = 'square';
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + seconds);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + seconds);
    } catch (_) {}
  }

  // ---------- tijd om & dobbelsteen ----------
  function turnKey(room, turn) {
    return `${room.accessCode}:${turn.number}`;
  }

  function isTimeUpFor(room, turn) {
    return Boolean(state.timeUp && state.timeUp.key === turnKey(room, turn));
  }

  function announceTimeUp(room, turn) {
    if (isTimeUpFor(room, turn)) return;
    const key = turnKey(room, turn);
    // Niet alsnog tonen als je de pagina pas lang na de beurt opent
    if (state.seenRunningTurn !== key && Date.now() + state.clockOffset - turn.endsAt > 5000) return;
    hideTimeUp();
    state.timeUp = { key, code: room.accessCode, number: turn.number, dice: null, face: 0, openedAt: Date.now() };

    const me = room.me || {};
    const team = teamById(room, turn.teamId);
    const stoppedEarly = turn.phase === 'review' && turn.endsAt - turn.startedAt < room.settings.turnSeconds * 1000;
    $('timeup-title').textContent = stoppedEarly ? 'Beurt gestopt!' : 'Tijd is om!';
    $('timeup-text').textContent =
      me.id === turn.explainerId
        ? 'Stop met uitleggen!'
        : me.teamId === turn.teamId
          ? 'Stop met raden!'
          : `${team ? team.name : 'Het andere team'} mag niet meer raden.`;
    show('timeup-dice', room.settings.dice);
    $('btn-timeup-ok').disabled = room.settings.dice;
    show('modal-timeup', true);
    beep(440, 0.6);
    if (navigator.vibrate) navigator.vibrate([300, 100, 300]);

    if (room.settings.dice) {
      $('timeup-die').className = 'die is-rolling';
      $('timeup-dice-result').textContent = 'De dobbelsteen rolt…';
      updateTimeUpDice(room);
      rollDie();
    } else {
      $('btn-timeup-ok').focus();
    }
  }

  function updateTimeUpDice(room) {
    const t = state.timeUp;
    if (!t || t.dice !== null || t.code !== room.accessCode) return;
    if (room.turn && room.turn.number === t.number && room.turn.phase === 'review') t.dice = room.turn.dice;
    else if (room.lastTurn && room.lastTurn.number === t.number) t.dice = room.lastTurn.dice;
  }

  function rollDie() {
    const t = state.timeUp;
    const elapsed = Date.now() - t.openedAt;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (t.dice !== null && elapsed >= (calm ? 0 : 2000)) return landDie(t.dice);
    // Zonder verbinding blijft de uitslag uit; de knop mag dan niet op slot blijven
    if (elapsed > 5000) $('btn-timeup-ok').disabled = false;
    t.face = (t.face + 1) % 3;
    $('timeup-die').textContent = t.face ? `−${t.face}` : '0';
    beep(300 + t.face * 90, 0.03);
    state.diceHandle = setTimeout(rollDie, 80 + Math.min(elapsed, 2000) / 10);
  }

  function landDie(dice) {
    const die = $('timeup-die');
    die.textContent = dice ? `−${dice}` : '0';
    die.className = `die is-landed ${dice ? 'is-bad' : 'is-good'}`;
    $('timeup-dice-result').textContent = dice
      ? `Er ${dice === 1 ? 'gaat 1 punt' : `gaan ${dice} punten`} af.`
      : 'Geluk! Er gaat niets af.';
    $('btn-timeup-ok').disabled = false;
    $('btn-timeup-ok').focus();
    beep(dice ? 220 : 880, 0.35);
    if (navigator.vibrate) navigator.vibrate(120);
  }

  function hideTimeUp() {
    clearTimeout(state.diceHandle);
    show('modal-timeup', false);
  }

  async function requestWakeLock() {
    if (state.wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        state.wakeLock = null;
      });
    } catch (_) {}
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try {
        state.wakeLock.release();
      } catch (_) {}
      state.wakeLock = null;
    }
  }

  // ---------- acties ----------
  async function toggleTerm(index) {
    const turn = state.room && state.room.turn;
    if (!turn || !turn.guessed) return;
    // Direct tonen voor een vlotte ervaring; de server stuurt daarna de echte stand
    turn.guessed[index] = !turn.guessed[index];
    turn.guessedCount = turn.guessed.filter(Boolean).length;
    if (turn.phase === 'review') turn.points = Math.max(0, turn.guessedCount - (turn.dice || 0));
    renderGame(state.room);
    if (navigator.vibrate) navigator.vibrate(30);
    await roomAction('turn-toggle', { index, turnNumber: turn.number });
  }

  function turnNumber() {
    return state.room && state.room.turn ? state.room.turn.number : null;
  }

  async function guarded(fn) {
    if (state.busy) return;
    state.busy = true;
    try {
      await fn();
    } finally {
      state.busy = false;
    }
  }

  // ---------- start / hervatten ----------
  async function checkResume() {
    const { ok, data } = await api(`/api/session?token=${encodeURIComponent(state.token)}`);
    if (ok && data.activeRoom) {
      state.activeResume = data.activeRoom;
      $('resume-details').textContent = `Kamer ${data.activeRoom.accessCode} als ${data.activeRoom.playerName}`;
      show('resume-banner', true);
    } else {
      show('resume-banner', false);
    }
  }

  async function init() {
    await ensureUniqueTabToken();
    const name = savedName();
    $('create-player-name').value = name;
    $('join-player-name').value = name;
    $('fb-name').value = name;

    const cfg = await api('/api/config');
    if (cfg.ok) state.config = Object.assign(state.config, cfg.data);
    for (const node of document.querySelectorAll('.deck-count')) {
      const count = state.config.modeSizes && state.config.modeSizes[node.dataset.mode];
      if (count) node.textContent = `${count} woorden`;
    }

    const match = window.location.pathname.match(/^\/30-seconds\/(\d{5})\/?$/);
    if (match) {
      const code = match[1];
      const { ok, data } = await api(
        `/api/session?token=${encodeURIComponent(state.token)}&accessCode=${encodeURIComponent(code)}`
      );
      if (ok && data.foundInUrlRoom && data.room) {
        enterRoom(data.room);
        return;
      }
      if (ok && data.urlRoomExists) {
        $('join-access-code').value = code;
        show('join-code-group', false);
        showView('join');
        if (!$('join-player-name').value) $('join-player-name').focus();
        return;
      }
      showToast('Deze kamer bestaat niet (meer).', 4000);
      setUrl(null);
    }
    showView('start');
    checkResume();
  }

  // ---------- events ----------
  document.addEventListener('click', unlockAudio, { capture: true });

  $('btn-go-create').addEventListener('click', () => {
    setError('create-error', null);
    showView('create');
    $('create-player-name').focus();
  });
  $('btn-go-join').addEventListener('click', () => {
    setError('join-error', null);
    show('join-code-group', true);
    showView('join');
    $('join-access-code').focus();
  });
  document.querySelectorAll('.btn-back-start').forEach((btn) =>
    btn.addEventListener('click', () => {
      setUrl(null);
      showView('start');
      checkResume();
    })
  );

  $('form-create').addEventListener('submit', (ev) => {
    ev.preventDefault();
    guarded(async () => {
      const name = $('create-player-name').value.trim();
      const deck = document.querySelector('input[name="create-deck"]:checked');
      const { ok, data } = await api('/api/rooms/create', {
        playerName: name,
        token: state.token,
        deckMode: deck ? deck.value : 'standaard'
      });
      if (!ok) return setError('create-error', data.error || 'Kon geen kamer aanmaken.');
      saveName(name);
      enterRoom(data.room);
    });
  });

  async function submitJoin(forceReclaim) {
    const code = $('join-access-code').value.trim();
    const name = $('join-player-name').value.trim();
    setError('join-error', null);
    const { ok, status, data } = await api('/api/rooms/join', {
      accessCode: code,
      playerName: name,
      token: state.token,
      forceReclaim
    });
    if (status === 409 && data.code === 'NAME_EXISTS') {
      $('reclaim-message').textContent = `"${data.existingName}" zit al in deze kamer. Ben jij dat (bijvoorbeeld op een nieuwe telefoon)?`;
      show('reclaim-prompt', true);
      show('join-submit-row', false);
      return;
    }
    if (!ok) return setError('join-error', data.error || 'Deelnemen mislukt.');
    show('reclaim-prompt', false);
    show('join-submit-row', true);
    saveName(name);
    enterRoom(data.room);
  }

  $('form-join').addEventListener('submit', (ev) => {
    ev.preventDefault();
    guarded(() => submitJoin(false));
  });
  $('btn-confirm-reclaim').addEventListener('click', () => guarded(() => submitJoin(true)));
  $('btn-cancel-reclaim').addEventListener('click', () => {
    show('reclaim-prompt', false);
    show('join-submit-row', true);
    $('join-player-name').focus();
  });

  $('btn-resume-room').addEventListener('click', () =>
    guarded(async () => {
      if (!state.activeResume) return;
      const code = state.activeResume.accessCode;
      const { ok, data } = await api(
        `/api/session?token=${encodeURIComponent(state.token)}&accessCode=${encodeURIComponent(code)}`
      );
      if (ok && data.foundInUrlRoom) enterRoom(data.room);
      else {
        show('resume-banner', false);
        showToast('Die kamer bestaat niet meer.');
      }
    })
  );
  $('btn-abandon-room').addEventListener('click', () =>
    guarded(async () => {
      if (!state.activeResume) return;
      await api('/api/rooms/leave', { accessCode: state.activeResume.accessCode, token: state.token });
      state.activeResume = null;
      show('resume-banner', false);
    })
  );

  document.querySelectorAll('.btn-leave').forEach((btn) =>
    btn.addEventListener('click', () => {
      if (!state.room || !window.confirm('Weet je zeker dat je de kamer wilt verlaten?')) return;
      guarded(async () => {
        await api('/api/rooms/leave', { accessCode: state.room.accessCode, token: state.token });
        leftRoom();
      });
    })
  );

  async function shareRoom() {
    if (!state.room) return;
    const link = shareUrl(state.room.accessCode);
    try {
      if (navigator.share && /Mobi|Android/i.test(navigator.userAgent)) {
        await navigator.share({ title: '30 Seconds', text: 'Doe mee met 30 Seconds!', url: link });
        return;
      }
      await navigator.clipboard.writeText(link);
      showToast('Link gekopieerd!');
    } catch (_) {
      showToast(link, 6000);
    }
  }
  $('btn-copy-link').addEventListener('click', shareRoom);
  $('btn-game-code').addEventListener('click', shareRoom);
  $('btn-timeup-ok').addEventListener('click', hideTimeUp);

  $('btn-toggle-qr').addEventListener('click', async () => {
    const panel = $('qr-panel');
    const willShow = panel.classList.contains('hidden');
    show(panel, willShow);
    if (!willShow || !state.room) return;
    const link = shareUrl(state.room.accessCode);
    try {
      const res = await fetch(`${BASE}/api/qrcode?text=${encodeURIComponent(link)}`);
      if (!res.ok) throw new Error();
      const svgText = await res.text();
      const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
      const holder = $('qr-svg-holder');
      holder.innerHTML = '';
      holder.appendChild(document.importNode(doc.documentElement, true));
    } catch (_) {
      showToast('QR-code kon niet geladen worden.');
    }
  });

  $('btn-shuffle-teams').addEventListener('click', () => roomAction('shuffle'));
  for (const id of ['set-team-count', 'set-target-score', 'set-turn-seconds', 'set-deck-mode', 'set-dice', 'set-opponents-see']) {
    $(id).addEventListener('change', () => roomAction('settings', { settings: readSettingsForm() }));
  }
  $('btn-start-game').addEventListener('click', () =>
    guarded(async () => {
      setError('lobby-error', null);
      const { ok, data } = await api('/api/rooms/start', { accessCode: state.room.accessCode, token: state.token });
      if (!ok) return setError('lobby-error', data.error || 'Starten mislukt.');
      if (data.room) applyRoom(data.room);
    })
  );

  $('btn-turn-start').addEventListener('click', () => {
    unlockAudio();
    guarded(() => roomAction('turn-start', { turnNumber: turnNumber() }));
  });
  $('btn-turn-claim').addEventListener('click', () => guarded(() => roomAction('turn-claim')));
  $('btn-turn-skip').addEventListener('click', () => {
    if (window.confirm('Deze beurt overslaan? Het team krijgt geen punten.')) {
      guarded(() => roomAction('turn-skip', { turnNumber: turnNumber() }));
    }
  });
  $('btn-turn-finish').addEventListener('click', () => guarded(() => roomAction('turn-finish', { turnNumber: turnNumber() })));
  $('btn-turn-confirm').addEventListener('click', () =>
    guarded(() => roomAction('turn-confirm', { turnNumber: turnNumber() }))
  );
  $('btn-play-again').addEventListener('click', () => guarded(() => roomAction('start')));
  $('btn-back-lobby').addEventListener('click', () => guarded(() => roomAction('lobby')));
  $('btn-end-game').addEventListener('click', () => {
    if (window.confirm('Spel stoppen en terug naar de wachtkamer? De punten gaan verloren.')) {
      guarded(() => roomAction('lobby'));
    }
  });

  // Modals
  function openModal(id) {
    show(id, true);
  }
  function closeModal(id) {
    show(id, false);
  }
  $('btn-open-rules').addEventListener('click', () => openModal('modal-rules'));
  $('btn-close-rules').addEventListener('click', () => closeModal('modal-rules'));
  $('btn-open-feedback').addEventListener('click', () => {
    setError('fb-error', null);
    show('fb-success', false);
    openModal('modal-feedback');
  });
  $('btn-close-feedback').addEventListener('click', () => closeModal('modal-feedback'));
  $('btn-cancel-feedback').addEventListener('click', () => closeModal('modal-feedback'));
  for (const id of ['modal-rules', 'modal-feedback', 'modal-admin']) {
    $(id).addEventListener('click', (ev) => {
      if (ev.target === $(id)) closeModal(id);
    });
  }
  $('form-feedback').addEventListener('submit', (ev) => {
    ev.preventDefault();
    guarded(async () => {
      setError('fb-error', null);
      const { ok, data } = await api('/api/feedback', {
        type: $('fb-type').value,
        message: $('fb-message').value,
        playerName: $('fb-name').value,
        accessCode: state.room ? state.room.accessCode : null,
        view: state.view
      });
      if (!ok) return setError('fb-error', data.error || 'Versturen mislukt.');
      $('fb-message').value = '';
      show('fb-success', true);
    });
  });

  // Feedbackbeheer: wachtwoord controleren en doorsturen naar de gedeelde beheerpagina
  const ADMIN_KEY_STORAGE = 'fa_admin_key';
  $('btn-open-admin').addEventListener('click', () => {
    setError('admin-error', null);
    $('admin-password').value = '';
    openModal('modal-admin');
    $('admin-password').focus();
  });
  $('btn-close-admin').addEventListener('click', () => closeModal('modal-admin'));
  $('btn-cancel-admin').addEventListener('click', () => closeModal('modal-admin'));
  $('form-admin').addEventListener('submit', (ev) => {
    ev.preventDefault();
    guarded(async () => {
      setError('admin-error', null);
      const password = $('admin-password').value.trim();
      if (!password) return setError('admin-error', 'Vul het wachtwoord in.');
      let res;
      try {
        res = await fetch('/api/admin/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password })
        });
      } catch (_) {
        return setError('admin-error', 'Geen verbinding met de server.');
      }
      if (!res.ok) {
        let data = {};
        try {
          data = await res.json();
        } catch (_) {}
        return setError('admin-error', data.error || 'Onjuist wachtwoord.');
      }
      try {
        sessionStorage.setItem(ADMIN_KEY_STORAGE, password);
      } catch (_) {}
      window.location.href = '/feedback?game=30-seconds';
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !state.room) return;
    refreshSession(state.room.accessCode).then((ok) => {
      if (ok && !state.ws) connectRealtime();
    });
    if (state.room && state.room.state !== 'lobby') requestWakeLock();
  });

  init();
})();
