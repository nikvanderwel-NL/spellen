const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { parseDeckText, loadDecks, DECK_MODES } = require('../lib/cards');
const { ThirtySecondsEngine } = require('../lib/gameEngine');
const { createThirtySecondsApp } = require('../server');

const TOKENS = {
  anna: 'token_anna_1234567890',
  bram: 'token_bram_1234567890',
  cor: 'token_cor_12345678901',
  dirk: 'token_dirk_1234567890'
};

function makeDecks() {
  const std = [];
  const kids = [];
  for (let c = 0; c < 6; c++) {
    for (let i = 0; i < 10; i++) {
      std.push({ text: `Std ${c}-${i}`, category: `Cat ${c}`, deck: 'standaard' });
      kids.push({ text: `Kind ${c}-${i}`, category: `KCat ${c}`, deck: 'kinderen' });
    }
  }
  return { standaard: std, kinderen: kids };
}

function setupGame(settings = {}) {
  const engine = new ThirtySecondsEngine({ decks: makeDecks() });
  const { room } = engine.createRoom({ playerName: 'Anna', token: TOKENS.anna, deckMode: settings.deckMode });
  const code = room.accessCode;
  engine.joinRoom({ accessCode: code, playerName: 'Bram', token: TOKENS.bram });
  engine.joinRoom({ accessCode: code, playerName: 'Cor', token: TOKENS.cor });
  engine.joinRoom({ accessCode: code, playerName: 'Dirk', token: TOKENS.dirk });
  if (Object.keys(settings).length) engine.updateSettings({ accessCode: code, token: TOKENS.anna, settings });
  return { engine, code, room: engine.getRoom(code) };
}

function tokenOf(room, playerId) {
  return room.players.find((p) => p.id === playerId).token;
}

test('Kaartenbestand: categorieën, commentaar en dubbele begrippen', () => {
  const terms = parseDeckText('# commentaar\n# Categorie: Dieren\nHond\n\nKat\nhond\n# Categorie: Eten\n  Pizza  \n', 'x');
  assert.deepEqual(
    terms.map((t) => `${t.category}:${t.text}`),
    ['Dieren:Hond', 'Dieren:Kat', 'Eten:Pizza']
  );
});

test('Meegeleverde stapels: standaard en kinderen zijn groot genoeg en uniek', () => {
  const decks = loadDecks();
  assert.ok(decks.standaard.length >= 1185, `standaard heeft ${decks.standaard.length} begrippen`);
  assert.ok(decks.kinderen.length >= 596, `kinderen heeft ${decks.kinderen.length} begrippen`);
  for (const id of Object.keys(decks)) {
    const keys = decks[id].map((t) => t.text.toLowerCase());
    assert.equal(new Set(keys).size, keys.length, `dubbele begrippen in ${id}`);
    assert.ok(new Set(decks[id].map((t) => t.category)).size >= 5, `${id} heeft te weinig categorieën`);
  }
  assert.deepEqual(DECK_MODES.mix, ['standaard', 'kinderen']);
});

test('Nieuwe spelers worden over de teams verdeeld en elk team moet spelers hebben om te starten', () => {
  const engine = new ThirtySecondsEngine({ decks: makeDecks() });
  const { room } = engine.createRoom({ playerName: 'Anna', token: TOKENS.anna });
  const code = room.accessCode;
  assert.ok(engine.startGame({ accessCode: code, token: TOKENS.anna }).error, 'team blauw is nog leeg');
  engine.joinRoom({ accessCode: code, playerName: 'Bram', token: TOKENS.bram });
  const r = engine.getRoom(code);
  assert.notEqual(r.players[0].teamId, r.players[1].teamId);
  assert.equal(engine.startGame({ accessCode: code, token: TOKENS.bram }).error, 'Alleen de spelleider (host) kan dit doen.');
  assert.equal(engine.startGame({ accessCode: code, token: TOKENS.anna }).status, 'ok');
});

test('Alleen de uitlegger (en meekijkende tegenstanders) zien de kaart tijdens de beurt', () => {
  const { engine, code, room } = setupGame({ opponentsSee: true });
  engine.startGame({ accessCode: code, token: TOKENS.anna });
  const turn = room.turn;
  const explainerToken = tokenOf(room, turn.explainerId);
  const teammate = room.players.find((p) => p.teamId === turn.teamId && p.id !== turn.explainerId);
  const opponent = room.players.find((p) => p.teamId !== turn.teamId);

  assert.ok(engine.startTurn({ accessCode: code, token: teammate.token, turnNumber: turn.number }).error);
  assert.equal(engine.startTurn({ accessCode: code, token: explainerToken, turnNumber: turn.number }).status, 'ok');
  assert.equal(room.turn.card.length, 5);
  assert.equal(new Set(room.turn.card.map((t) => t.category)).size, 5, 'begrippen komen uit verschillende categorieën');

  const view = (token) => engine.serializeRoomForPlayer(room, token).turn;
  assert.equal(view(explainerToken).card.length, 5);
  assert.equal(view(teammate.token).card, null, 'teamgenoot mag de kaart niet zien');
  assert.equal(view(opponent.token).card.length, 5);

  assert.ok(
    engine.updateSettings({ accessCode: code, token: TOKENS.anna, settings: { opponentsSee: false } }).error,
    'instellingen liggen vast tijdens het spel'
  );
  room.settings.opponentsSee = false;
  assert.equal(view(opponent.token).card, null);

  engine.expireTurnIfDue(code, room.turn.endsAt + 1);
  assert.equal(room.turn.phase, 'review');
  assert.equal(view(teammate.token).card.length, 5, 'na afloop ziet iedereen de kaart');
});

test('Timer, afvinken, dobbelsteen en punten; daarna is het volgende team aan de beurt', () => {
  const { engine, code, room } = setupGame({ dice: true, targetScore: 15 });
  engine.startGame({ accessCode: code, token: TOKENS.anna });
  const first = room.turn;
  const explainerToken = tokenOf(room, first.explainerId);
  const t0 = 1_000_000;
  engine.startTurn({ accessCode: code, token: explainerToken, turnNumber: first.number, now: t0 });
  assert.equal(room.turn.endsAt, t0 + 30_000);
  assert.ok([0, 1, 2].includes(room.turn.dice));
  const shownDice = () => engine.serializeRoomForPlayer(room, tokenOf(room, room.turn.explainerId)).turn.dice;
  assert.equal(shownDice(), null, 'dobbelsteen blijft geheim tijdens de beurt');

  for (const i of [0, 1, 3]) engine.toggleTerm({ accessCode: code, token: explainerToken, turnNumber: first.number, index: i });
  assert.ok(engine.confirmTurn({ accessCode: code, token: explainerToken, turnNumber: first.number }).error, 'pas bevestigen na de tijd');
  assert.equal(engine.expireTurnIfDue(code, t0 + 29_999), false);
  assert.equal(engine.expireTurnIfDue(code, t0 + 30_000), true);

  const dice = room.turn.dice;
  assert.equal(shownDice(), dice, 'dobbelsteen wordt na afloop onthuld');
  const result = engine.confirmTurn({ accessCode: code, token: explainerToken, turnNumber: first.number });
  assert.equal(result.points, Math.max(0, 3 - dice));
  assert.equal(room.teams.find((t) => t.id === first.teamId).score, 3 - dice);
  assert.notEqual(room.turn.teamId, first.teamId, 'beurt gaat naar het andere team');
  assert.equal(engine.confirmTurn({ accessCode: code, token: explainerToken, turnNumber: first.number }).stale, true);
});

test('Uitlegger rouleert binnen het team en het eerste team op de doelscore wint', () => {
  const { engine, code, room } = setupGame({ targetScore: 15 });
  engine.startGame({ accessCode: code, token: TOKENS.anna });
  const explainersByTeam = {};
  let now = 0;
  while (room.state === 'playing') {
    const turn = room.turn;
    (explainersByTeam[turn.teamId] = explainersByTeam[turn.teamId] || []).push(turn.explainerId);
    const tok = tokenOf(room, turn.explainerId);
    now += 100_000;
    engine.startTurn({ accessCode: code, token: tok, turnNumber: turn.number, now });
    for (let i = 0; i < 5; i++) engine.toggleTerm({ accessCode: code, token: tok, turnNumber: turn.number, index: i });
    engine.finishTurn({ accessCode: code, token: tok, turnNumber: turn.number, now: now + 1 });
    engine.confirmTurn({ accessCode: code, token: tok, turnNumber: turn.number });
  }
  assert.equal(room.state, 'finished');
  const winner = room.teams.find((t) => t.id === room.winnerTeamId);
  assert.equal(winner.score, 15);
  for (const ids of Object.values(explainersByTeam)) {
    if (ids.length >= 2) assert.notEqual(ids[0], ids[1], 'uitlegger wisselt per beurt');
  }
});

test('Alleen kinderkaarten trekt uitsluitend uit de kinderstapel en herhaalt geen begrippen', () => {
  const { engine, code, room } = setupGame({ deckMode: 'kinderen', targetScore: 50 });
  engine.startGame({ accessCode: code, token: TOKENS.anna });
  const seen = new Set();
  for (let n = 0; n < 12; n++) {
    const turn = room.turn;
    const tok = tokenOf(room, turn.explainerId);
    engine.startTurn({ accessCode: code, token: tok, turnNumber: turn.number, now: n * 100_000 });
    for (const term of room.turn.card) {
      assert.equal(term.deck, 'kinderen');
      assert.ok(!seen.has(term.text), `"${term.text}" komt dubbel voor`);
      seen.add(term.text);
    }
    engine.finishTurn({ accessCode: code, token: tok, turnNumber: turn.number, now: n * 100_000 + 1 });
    engine.confirmTurn({ accessCode: code, token: tok, turnNumber: turn.number });
  }
});

test('Aantal per kaartkeuze telt een woord uit beide stapels maar één keer', () => {
  const term = (text, deck) => ({ text, category: 'A', deck });
  const engine = new ThirtySecondsEngine({
    decks: {
      standaard: [term('Pizza', 'standaard'), term('Fiets', 'standaard')],
      kinderen: [term('pizza', 'kinderen'), term('Bal', 'kinderen')]
    }
  });
  assert.deepEqual(engine.getModeSizes(), { standaard: 2, mix: 3, kinderen: 2 });
});

test('Uitlegger die vertrekt voor de start wordt vervangen door een teamgenoot', () => {
  const { engine, code, room } = setupGame();
  engine.startGame({ accessCode: code, token: TOKENS.anna });
  const turn = room.turn;
  const leaving = room.players.find((p) => p.id === turn.explainerId);
  engine.leaveRoom({ accessCode: code, token: leaving.token });
  assert.equal(room.turn.teamId, turn.teamId);
  assert.notEqual(room.turn.explainerId, leaving.id);
  assert.ok(room.players.some((p) => p.id === room.hostId));
});

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path, headers: payload ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch (_) {}
          resolve({ status: res.statusCode, json, text: data });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function openWs(port, code, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/30-seconds/api/ws?accessCode=${code}&token=${token}`);
    const messages = [];
    const waiters = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
      for (const w of waiters.splice(0)) w();
    };
    ws.onopen = () =>
      resolve({
        ws,
        messages,
        async waitFor(pred, ms = 3000) {
          const start = Date.now();
          for (;;) {
            const hit = messages.find(pred);
            if (hit) return hit;
            if (Date.now() - start > ms) throw new Error('Geen passend WebSocket-bericht ontvangen');
            await new Promise((r) => {
              waiters.push(r);
              setTimeout(r, 50);
            });
          }
        }
      });
    ws.onerror = () => reject(new Error('WebSocket-fout'));
  });
}

test('API en WebSocket: kamer, teams, beurt starten en kaart alleen naar de uitlegger', async () => {
  const app = createThirtySecondsApp({ snapshotPath: null, decks: makeDecks(), exposeLanOrigin: false });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    app.handleRequest(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!app.handleUpgrade(req, socket, head, new URL(req.url, 'http://localhost'))) socket.destroy();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const sockets = [];
  try {
    const created = await request(port, 'POST', '/30-seconds/api/rooms/create', {
      playerName: 'Anna',
      token: TOKENS.anna,
      deckMode: 'mix'
    });
    assert.equal(created.status, 200);
    const code = created.json.room.accessCode;
    assert.equal(created.json.room.settings.deckMode, 'mix');

    const joined = await request(port, 'POST', '/30-seconds/api/rooms/join', {
      accessCode: code,
      playerName: 'Bram',
      token: TOKENS.bram
    });
    assert.equal(joined.status, 200);
    const dup = await request(port, 'POST', '/30-seconds/api/rooms/join', {
      accessCode: code,
      playerName: 'bram',
      token: TOKENS.cor
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, 'NAME_EXISTS');

    const a = await openWs(port, code, TOKENS.anna);
    const b = await openWs(port, code, TOKENS.bram);
    sockets.push(a.ws, b.ws);
    await a.waitFor((m) => m.event === 'state' && m.data.room.players.length === 2);

    const notHost = await request(port, 'POST', '/30-seconds/api/rooms/start', { accessCode: code, token: TOKENS.bram });
    assert.equal(notHost.status, 400);
    const started = await request(port, 'POST', '/30-seconds/api/rooms/start', { accessCode: code, token: TOKENS.anna });
    assert.equal(started.status, 200);
    const turn = started.json.room.turn;
    const explainerToken = turn.explainerId === started.json.room.me.id ? TOKENS.anna : TOKENS.bram;
    const otherWs = explainerToken === TOKENS.anna ? b : a;
    const explainerWs = explainerToken === TOKENS.anna ? a : b;

    const startRes = await request(port, 'POST', '/30-seconds/api/rooms/turn-start', {
      accessCode: code,
      token: explainerToken,
      turnNumber: turn.number,
      now: 0
    });
    assert.equal(startRes.status, 200);
    assert.ok(startRes.json.room.turn.endsAt > Date.now() + 25_000, 'client kan de servertijd niet beïnvloeden');

    const mine = await explainerWs.waitFor((m) => m.event === 'state' && m.data.room.turn && m.data.room.turn.phase === 'running');
    assert.equal(mine.data.room.turn.card.length, 5);
    const theirs = await otherWs.waitFor((m) => m.event === 'state' && m.data.room.turn && m.data.room.turn.phase === 'running');
    assert.equal(theirs.data.room.turn.card.length, 5, 'tegenstander kijkt standaard mee');

    await request(port, 'POST', '/30-seconds/api/rooms/turn-finish', { accessCode: code, token: explainerToken, turnNumber: turn.number });
    await otherWs.waitFor((m) => m.event === 'state' && m.data.room.turn && m.data.room.turn.phase === 'review');

    const fb = await request(port, 'POST', '/30-seconds/api/feedback', { message: 'Leuk' });
    assert.equal(fb.status, 503, 'zonder gedeelde feedbackopslag geen feedback');

    const page = await request(port, 'GET', `/30-seconds/${code}`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('<title>30 Seconds</title>'));
  } finally {
    for (const ws of sockets) ws.close();
    app.shutdown();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
