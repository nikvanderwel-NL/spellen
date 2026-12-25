const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const wordsNl = require('../lib/words-nl');
const { GameEngine, MAX_PLAYERS_PER_ROOM } = require('../lib/gameEngine');
const { FeedbackStore } = require('../lib/feedbackStore');
const { generateQrSvg } = require('../../shared/qrcodeSvg');
const { createAppServer } = require('../server');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fake-artist-test-'));
}

async function jsonReq(baseUrl, pathname, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, ok: res.ok, data };
}

test('Nederlandse woordenlijst bevat geen lege waarden of dubbele items', () => {
  assert.ok(wordsNl.length >= 300, `Verwacht >= 300 woorden, kreeg ${wordsNl.length}`);
  const seen = new Set();
  for (const entry of wordsNl) {
    assert.ok(entry.category && entry.category === entry.category.trim(), 'Categorie zonder spaties rondom');
    assert.ok(entry.text && entry.text === entry.text.trim(), 'Woord zonder spaties rondom');
    const key = `${entry.category.toLowerCase()}::${entry.text.toLowerCase()}`;
    assert.ok(!seen.has(key), `Dubbel woord gevonden: ${key}`);
    seen.add(key);
  }
});

test('QR-code generator produceert geldige SVG voor kamer-URL', () => {
  const svg = generateQrSvg('http://192.168.1.42:3000/48291');
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(svg.endsWith('</svg>'));
});

test('3-laags verbindingsherstel voorkomt dubbele spelers en behoudt rol midden in een ronde', () => {
  const tmpDir = makeTempDir();
  const snapshotPath = path.join(tmpDir, 'rooms.json');
  const engine = new GameEngine({ wordsList: wordsNl, snapshotPath });

  // 3 spelers starten een kamer
  const created = engine.createRoom({ playerName: 'Nik', token: 'tok_nik_1' });
  assert.equal(created.status, 'created');
  const code = created.room.accessCode;

  assert.equal(
    engine.joinRoom({ accessCode: code, playerName: 'Sanne', token: 'tok_sanne' }).status,
    'joined'
  );
  assert.equal(
    engine.joinRoom({ accessCode: code, playerName: 'Daan', token: 'tok_daan' }).status,
    'joined'
  );

  // Start een ronde
  const started = engine.startRound({ accessCode: code, token: 'tok_nik_1' });
  assert.equal(started.status, 'ok');
  const nikViewBefore = engine.serializeRoomForPlayer(started.room, 'tok_nik_1');
  const originalRole = nikViewBefore.me.role;
  const originalTurn = nikViewBefore.me.turnOrder;
  const originalId = nikViewBefore.me.id;

  // Laag 1: Zelfde token verbindt opnieuw -> geen extra speler, zelfde rol
  const rejoinSameToken = engine.joinRoom({
    accessCode: code,
    playerName: 'Nik',
    token: 'tok_nik_1'
  });
  assert.equal(rejoinSameToken.reclaimed, true);
  assert.equal(rejoinSameToken.room.players.length, 3);

  // Laag 2: Nik valt offline en komt terug met een NIEUW token (bijv. ander browsertabblad)
  engine.setPlayerConnected(code, 'tok_nik_1', false);
  const autoReclaim = engine.joinRoom({
    accessCode: code,
    playerName: 'nik', // case-insensitive
    token: 'tok_nik_2'
  });
  assert.equal(autoReclaim.status, 'joined');
  assert.equal(autoReclaim.reclaimed, true);
  assert.equal(autoReclaim.room.players.length, 3);

  const nikViewAfter = engine.serializeRoomForPlayer(autoReclaim.room, 'tok_nik_2');
  assert.equal(nikViewAfter.me.id, originalId);
  assert.equal(nikViewAfter.me.role, originalRole);
  assert.equal(nikViewAfter.me.turnOrder, originalTurn);

  // Laag 3: Als Nik nog "online" lijkt maar verbinding overneemt -> eerst conflict (409), daarna forceReclaim
  const conflict = engine.joinRoom({
    accessCode: code,
    playerName: 'Nik',
    token: 'tok_nik_3',
    forceReclaim: false
  });
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.code, 'NAME_EXISTS');
  assert.equal(engine.getRoom(code).players.length, 3);

  const forced = engine.joinRoom({
    accessCode: code,
    playerName: 'Nik',
    token: 'tok_nik_3',
    forceReclaim: true
  });
  assert.equal(forced.status, 'joined');
  assert.equal(forced.reclaimed, true);
  assert.equal(forced.evictedToken, 'tok_nik_2');
  assert.equal(forced.room.players.length, 3);

  // Anti-cheat controle: de Fake Artist krijgt het geheime woord NOOIT te zien in zijn payload
  const room = engine.getRoom(code);
  const fakePlayer = room.players.find((p) => p.isFakeArtist);
  const realPlayer = room.players.find((p) => !p.isFakeArtist);
  assert.ok(fakePlayer && realPlayer);

  const fakePayload = engine.serializeRoomForPlayer(room, fakePlayer.token);
  const realPayload = engine.serializeRoomForPlayer(room, realPlayer.token);
  assert.equal(fakePayload.me.word, null);
  assert.ok(fakePayload.me.category);
  assert.ok(realPayload.me.word);

  // Snapshot herstel na server-herstart
  const restartedEngine = new GameEngine({ wordsList: wordsNl, snapshotPath });
  const restoredSession = restartedEngine.findSessionByToken('tok_nik_3', code);
  assert.ok(restoredSession);
  assert.equal(restoredSession.player.name, 'Nik');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Woordenlijst bevat geen dubbelzinnige oude termen en categorieën zijn hernoemd', () => {
  const texts = new Set(wordsNl.map((w) => w.text));
  for (const banned of ['Golf', 'Nagel', 'Step', 'Sleutel', 'Microfoon', 'Dubbeldekker']) {
    assert.ok(!texts.has(banned), `Dubbelzinnig woord "${banned}" hoort niet meer in de lijst`);
  }
  const beroepen = wordsNl.filter((w) => w.category === 'Beroepen').map((w) => w.text);
  assert.ok(!beroepen.includes('Piraat') && !beroepen.includes('Ridder'));
});

test('Avatars, beurt doorgeven en modus "alleen startspeler" werken', () => {
  const engine = new GameEngine({ wordsList: wordsNl, snapshotPath: null });
  const { room } = engine.createRoom({ playerName: 'A', token: 'tA' });
  const code = room.accessCode;
  ['B', 'C', 'D'].forEach((n) => engine.joinRoom({ accessCode: code, playerName: n, token: `t${n}` }));

  // Iedereen heeft een avatar, en bij <= 12 spelers zijn ze uniek
  const avatars = room.players.map((p) => p.avatar);
  assert.ok(avatars.every(Boolean));
  assert.equal(new Set(avatars).size, avatars.length);

  // Vaste volgorde: beurt start bij turnOrder 1
  engine.startRound({ accessCode: code, token: 'tA' });
  let view = engine.serializeRoomForPlayer(room, 'tA');
  assert.equal(view.onlyStartPlayer, false);
  const ordered = room.players.slice().sort((a, b) => a.turnOrder - b.turnOrder);
  assert.equal(view.turnState.currentPlayerId, ordered[0].id);
  assert.equal(view.turnState.lap, 1);

  // Speler D (beurtregelaar) geeft de beurt door voor iedereen
  engine.advanceTurn({ accessCode: code, token: 'tD', expectedCurrentPlayerId: ordered[0].id });
  view = engine.serializeRoomForPlayer(room, 'tB');
  assert.equal(view.turnState.currentPlayerId, ordered[1].id);
  assert.equal(view.turnState.lastTransfer.passedByName, 'D');
  assert.equal(view.turnState.lastTransfer.fromPlayerName, ordered[0].name);
  assert.equal(view.turnState.lastTransfer.toPlayerName, ordered[1].name);

  // Dubbele klik met verouderde verwachting verschuift de beurt niet nogmaals
  const dup = engine.advanceTurn({ accessCode: code, token: 'tC', expectedCurrentPlayerId: ordered[0].id });
  assert.equal(dup.status, 'already_advanced');
  assert.equal(engine.serializeRoomForPlayer(room, 'tA').turnState.currentPlayerId, ordered[1].id);

  // Na een volledige ronde begint tekenronde 2
  for (let i = 1; i < ordered.length; i++) {
    engine.advanceTurn({ accessCode: code, token: 'tA' });
  }
  view = engine.serializeRoomForPlayer(room, 'tA');
  assert.equal(view.turnState.currentPlayerId, ordered[0].id);
  assert.equal(view.turnState.lap, 2);
  assert.equal(view.turnState.turnNumber, ordered.length + 1);
  assert.equal(view.turnState.totalTurns, ordered.length * 2);

  // Na 2 tekenrondes (iedereen 2 lijnen) stoppen de beurten
  for (let i = 0; i < ordered.length - 1; i++) {
    engine.advanceTurn({ accessCode: code, token: 'tA' });
  }
  view = engine.serializeRoomForPlayer(room, 'tA');
  assert.equal(view.turnState.currentPlayerId, ordered[ordered.length - 1].id);
  assert.equal(view.turnState.nextPlayerId, null);
  engine.advanceTurn({ accessCode: code, token: 'tA' });
  view = engine.serializeRoomForPlayer(room, 'tA');
  assert.equal(view.turnState.finished, true);
  assert.equal(view.turnState.currentPlayerId, null);
  assert.ok(view.players.every((p) => !p.isCurrentTurn));
  assert.equal(engine.advanceTurn({ accessCode: code, token: 'tA' }).status, 'already_finished');
  assert.equal(view.remainingMs, undefined);

  // Modus alleen startspeler: precies 1 speler met turnOrder 1, geen beurtbalk
  engine.endRound({ accessCode: code, token: 'tA' });
  engine.updateLobbySettings({
    accessCode: code,
    token: 'tA',
    variants: { onlyStartPlayer: true }
  });
  engine.startRound({ accessCode: code, token: 'tA' });
  view = engine.serializeRoomForPlayer(room, 'tA');
  assert.equal(view.onlyStartPlayer, true);
  assert.equal(view.turnState, null);
  assert.equal(view.players.filter((p) => p.turnOrder === 1).length, 1);
  assert.equal(view.players.filter((p) => typeof p.turnOrder === 'number').length, 1);
  assert.ok(engine.advanceTurn({ accessCode: code, token: 'tA' }).error);
});

test('Puntentelling per kamer na een ronde', () => {
  const engine = new GameEngine({ wordsList: wordsNl, snapshotPath: null });
  const { room } = engine.createRoom({ playerName: 'A', token: 'sA' });
  const code = room.accessCode;
  ['B', 'C', 'D'].forEach((n) => engine.joinRoom({ accessCode: code, playerName: n, token: `s${n}` }));
  const scoreOf = (name) => room.players.find((p) => p.name === name).score;

  // Ronde 1: Fake Artist ontmaskerd door 2 spelers en raadt het woord niet
  engine.startRound({ accessCode: code, token: 'sA' });
  engine.endRound({ accessCode: code, token: 'sA' });
  let view = engine.serializeRoomForPlayer(room, 'sA');
  assert.equal(view.lastRound.roundNumber, 1);
  assert.equal(view.lastRound.fakeArtists.length, 1);
  assert.equal(view.lastRound.candidates.length, 3);
  assert.ok(view.lastRound.word);
  const fake = room.players.find((p) => p.isFakeArtist);
  const [r1, r2, r3] = view.lastRound.candidates;
  assert.ok(
    engine.scoreRound({ accessCode: code, token: 'sB', roundNumber: 1, fakeCaught: false }).error,
    'Alleen de host mag punten invullen'
  );
  assert.ok(engine.skipScoring({ accessCode: code, token: 'sC', roundNumber: 1 }).error);
  assert.equal(room.players.reduce((s, p) => s + p.score, 0), 0);
  engine.scoreRound({
    accessCode: code,
    token: 'sA',
    roundNumber: 1,
    fakeCaught: true,
    correctPlayerIds: [r1.id, r2.id, fake.id]
  });
  assert.equal(scoreOf(r1.name), 1);
  assert.equal(scoreOf(r2.name), 1);
  assert.equal(scoreOf(r3.name), 0);
  assert.equal(scoreOf(fake.name), 0, 'Fake Artist krijgt geen punt voor zichzelf aanwijzen');
  assert.equal(
    engine.scoreRound({ accessCode: code, token: 'sA', roundNumber: 1, fakeCaught: false }).status,
    'already_scored'
  );

  // Ronde 2 met eigen woord: Quiz Master + Fake Artist krijgen 2 punten als de Fake Artist niet geraden is
  engine.startCustomWordRound({ accessCode: code, token: 'sD', word: 'Vuurtoren', category: 'Gebouwen' });
  assert.equal(engine.serializeRoomForPlayer(room, 'sA').lastRound, null);
  engine.endRound({ accessCode: code, token: 'sA' });
  const before = Object.fromEntries(room.players.map((p) => [p.name, p.score]));
  const fake2 = room.players.find((p) => p.isFakeArtist);
  engine.scoreRound({ accessCode: code, token: 'sA', roundNumber: 2, fakeCaught: false });
  assert.equal(scoreOf('D'), before.D + 2);
  assert.equal(scoreOf(fake2.name), before[fake2.name] + 2);
  room.players
    .filter((p) => p.name !== 'D' && p.id !== fake2.id)
    .forEach((p) => assert.equal(p.score, before[p.name], 'Overige spelers krijgen niets als de Fake Artist wint'));
  view = engine.serializeRoomForPlayer(room, 'sA');
  assert.equal(view.lastRound.scored, true);
  assert.equal(view.lastRound.awards.length, 2);
  assert.equal(view.players.find((p) => p.name === 'D').score, scoreOf('D'));

  // Overslaan kent geen punten toe; resetten zet alles op 0
  engine.startRound({ accessCode: code, token: 'sA' });
  engine.endRound({ accessCode: code, token: 'sA' });
  const total = room.players.reduce((s, p) => s + p.score, 0);
  assert.equal(engine.skipScoring({ accessCode: code, token: 'sA', roundNumber: 3 }).status, 'ok');
  assert.equal(room.players.reduce((s, p) => s + p.score, 0), total);
  engine.resetScores({ accessCode: code, token: 'sA' });
  assert.ok(room.players.every((p) => p.score === 0));

  // Vertrekt de host, dan wordt de langst aanwezige speler de nieuwe host
  assert.equal(engine.serializeRoomForPlayer(room, 'sA').me.isHost, true);
  engine.leaveRoom({ accessCode: code, token: 'sA' });
  view = engine.serializeRoomForPlayer(room, 'sB');
  assert.equal(view.me.isHost, true);
  assert.equal(view.players.filter((p) => p.isHost).length, 1);
});

test('Alleen de host verwijdert spelers en punten blijven bewaard bij vertrek en terugkomst', () => {
  const engine = new GameEngine({ wordsList: wordsNl, snapshotPath: null });
  const { room } = engine.createRoom({ playerName: 'Host', token: 'hH' });
  const code = room.accessCode;
  ['Bob', 'Cas'].forEach((n) => engine.joinRoom({ accessCode: code, playerName: n, token: `h${n}` }));
  const byName = (n) => room.players.find((p) => p.name === n);

  assert.ok(engine.removePlayerById({ accessCode: code, token: 'hBob', targetPlayerId: byName('Cas').id }).error);
  assert.equal(room.players.length, 3);

  byName('Bob').score = 3;
  byName('Cas').score = 2;
  engine.leaveRoom({ accessCode: code, token: 'hBob' });
  engine.joinRoom({ accessCode: code, playerName: 'bob', token: 'hBob2' });
  assert.equal(byName('bob').score, 3, 'Punten komen terug bij dezelfde naam (hoofdletterongevoelig)');

  assert.equal(
    engine.removePlayerById({ accessCode: code, token: 'hH', targetPlayerId: byName('Cas').id }).status,
    'ok'
  );
  engine.joinRoom({ accessCode: code, playerName: 'Cas', token: 'hCas2' });
  assert.equal(byName('Cas').score, 2, 'Ook na verwijderen door de host blijven punten bewaard');

  engine.joinRoom({ accessCode: code, playerName: 'Nieuw', token: 'hNew' });
  assert.equal(byName('Nieuw').score, 0);
});

test('Beveiliging: beheerderssleutel, rate limits, security-headers en CSV-injectie', async () => {
  const tmpDir = makeTempDir();
  const { server, feedbackStore } = createAppServer({
    dataDir: tmpDir,
    disconnectGraceMs: 50,
    adminKey: 'geheime-sleutel-123',
    allowLocalAdmin: false,
    rateLimits: { failedRoomLookup: { limit: 3, windowMs: 60000 } }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const home = await fetch(`${baseUrl}/`);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.match(home.headers.get('content-security-policy'), /script-src 'self'/);
    assert.ok(!(await home.text()).includes('href="/feedback"'), 'Geen beheerlink meer in de footer');

    // Zonder of met verkeerde sleutel geen toegang; sleutel in de URL telt niet mee
    assert.equal((await jsonReq(baseUrl, '/api/admin/feedback')).status, 401);
    assert.equal(
      (await jsonReq(baseUrl, '/api/admin/feedback', { headers: { 'X-Admin-Key': 'fout' } })).status,
      401
    );
    assert.equal((await jsonReq(baseUrl, '/api/admin/feedback?key=geheime-sleutel-123')).status, 401);
    const ok = await jsonReq(baseUrl, '/api/admin/feedback', {
      headers: { 'X-Admin-Key': 'geheime-sleutel-123' }
    });
    assert.equal(ok.status, 200);

    // Kamercodes raden wordt na een paar mislukte pogingen afgeremd
    for (let i = 0; i < 3; i++) {
      const miss = await jsonReq(baseUrl, '/api/rooms/join', {
        method: 'POST',
        body: { accessCode: String(10000 + i), playerName: 'Gokker', token: 'token_gokker_1234567' }
      });
      assert.equal(miss.status, 400);
    }
    const blocked = await jsonReq(baseUrl, '/api/rooms/join', {
      method: 'POST',
      body: { accessCode: '10009', playerName: 'Gokker', token: 'token_gokker_1234567' }
    });
    assert.equal(blocked.status, 429);

    // Spelersinvoer die met = begint wordt in de CSV onschadelijk gemaakt
    feedbackStore.addFeedback({ type: 'bug', message: '=HYPERLINK("http://evil")' });
    assert.ok(feedbackStore.toCsv().includes(`"'=HYPERLINK(""http://evil"")"`));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Feedbackbeheer met wachtwoord: inloggen, toegang en afremmen van raden', async () => {
  const tmpDir = makeTempDir();
  const { server, feedbackStore } = createAppServer({
    dataDir: tmpDir,
    disconnectGraceMs: 50,
    adminKey: '',
    feedbackPassword: 'test-wachtwoord\r\n',
    allowLocalAdmin: false,
    rateLimits: { failedAdmin: { limit: 3, windowMs: 60000 } }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // De pagina zelf bevat geen gegevens en is dus zonder wachtwoord te openen
    const page = await fetch(`${baseUrl}/feedback`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="login-form"/);

    const id = feedbackStore.addFeedback({ type: 'woord', message: 'Kaart klopt niet', game: '30-seconds' }).item.id;
    const auth = { 'X-Admin-Key': 'test-wachtwoord' };

    assert.equal(
      (await jsonReq(baseUrl, '/api/admin/login', { method: 'POST', body: { password: 'test-wachtwoord' } })).status,
      200
    );
    const list = await jsonReq(baseUrl, '/api/admin/feedback', { headers: auth });
    assert.equal(list.status, 200);
    assert.equal(list.data.items[0].game, '30-seconds');
    const patch = await jsonReq(baseUrl, `/api/admin/feedback/${id}`, {
      method: 'PATCH',
      headers: auth,
      body: { status: 'verwerkt' }
    });
    assert.equal(patch.data.item.status, 'verwerkt');

    // Lege ADMIN_KEY mag nooit als geldig wachtwoord tellen
    assert.equal((await jsonReq(baseUrl, '/api/admin/login', { method: 'POST', body: { password: '' } })).status, 401);
    assert.equal((await jsonReq(baseUrl, '/api/admin/login', { method: 'POST', body: { password: 'fout' } })).status, 401);
    assert.equal(
      (await jsonReq(baseUrl, '/api/admin/feedback', { headers: { 'X-Admin-Key': 'ook-fout' } })).status,
      401
    );
    // Na de limiet wordt ook het juiste wachtwoord tijdelijk geweigerd
    assert.equal(
      (await jsonReq(baseUrl, '/api/admin/login', { method: 'POST', body: { password: 'test-wachtwoord' } })).status,
      429
    );
    assert.equal((await jsonReq(baseUrl, '/api/admin/feedback', { headers: auth })).status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Kamer heeft een maximum aantal spelers', () => {
  const engine = new GameEngine({ wordsList: wordsNl, snapshotPath: null });
  const { room } = engine.createRoom({ playerName: 'P0', token: 'm0' });
  for (let i = 1; i < MAX_PLAYERS_PER_ROOM; i++) {
    assert.equal(engine.joinRoom({ accessCode: room.accessCode, playerName: `P${i}`, token: `m${i}` }).status, 'joined');
  }
  assert.ok(engine.joinRoom({ accessCode: room.accessCode, playerName: 'Teveel', token: 'mX' }).error);
});

test('HTTP Server, SSE en Feedback workflow werken end-to-end', async () => {
  const tmpDir = makeTempDir();
  const { server } = createAppServer({
    dataDir: tmpDir,
    disconnectGraceMs: 50
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Startpagina in het Nederlands
    const home = await jsonReq(baseUrl, '/');
    assert.equal(home.status, 200);
    assert.ok(home.data.includes('<title>Fake Artist</title>'));
    assert.ok(!home.data.includes('New York'));
    assert.ok(!home.data.includes('Oink'));
    assert.ok(!home.data.includes('timer'));
    assert.ok(home.data.includes('user-scalable=no'));
    assert.ok(!home.data.includes('Nepkunstenaar'));
    assert.ok(!home.data.includes('Vragenmeester'));

    // 2. Kamer aanmaken en 2e speler laten joinen
    const createRes = await jsonReq(baseUrl, '/api/rooms/create', {
      method: 'POST',
      body: { playerName: 'Anna', token: 'token_anna_12345678' }
    });
    assert.equal(createRes.status, 200);
    const code = createRes.data.room.accessCode;
    assert.match(code, /^\d{5}$/);

    const joinRes = await jsonReq(baseUrl, '/api/rooms/join', {
      method: 'POST',
      body: { accessCode: code, playerName: 'Bram', token: 'token_bram_12345678' }
    });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.data.room.players.length, 2);

    // 2b. Variant "alleen startspeler" blijft aan staan na opslaan via de API
    const settingsRes = await jsonReq(baseUrl, '/api/rooms/settings', {
      method: 'POST',
      body: {
        accessCode: code,
        token: 'token_anna_12345678',
        variants: { onlyStartPlayer: true, allFakeArtists: false, noFakeArtist: false, betterStart: false }
      }
    });
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.data.room.variants.onlyStartPlayer, true);
    await jsonReq(baseUrl, '/api/rooms/settings', {
      method: 'POST',
      body: { accessCode: code, token: 'token_anna_12345678', variants: { onlyStartPlayer: false } }
    });

    // 3. Naam in-place wijzigen zonder kamer te verlaten
    const renameRes = await jsonReq(baseUrl, '/api/rooms/rename', {
      method: 'POST',
      body: { accessCode: code, token: 'token_bram_12345678', newName: 'Brammetje' }
    });
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.data.room.me.name, 'Brammetje');
    assert.equal(renameRes.data.room.players.length, 2);

    // 4. Open SSE stream en ontvang realtime ronde-start
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/api/events?accessCode=${code}&token=token_anna_12345678`,
        (res) => {
          let buf = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            buf += chunk;
            if (buf.includes('"state":"inProgress"')) {
              req.destroy();
              resolve(buf);
            }
          });
        }
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });

    // Start spel
    const startRes = await jsonReq(baseUrl, '/api/rooms/start', {
      method: 'POST',
      body: { accessCode: code, token: 'token_bram_12345678' }
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.room.state, 'inProgress');

    const sseOutput = await ssePromise;
    assert.ok(sseOutput.includes('event: state'));

    // 5. Feedback indienen vanuit een actieve kamer + beheer & CSV-export controleren
    const fbPost = await jsonReq(baseUrl, '/api/feedback', {
      method: 'POST',
      body: {
        type: 'woord',
        rating: 5,
        message: 'Superleuk spel, dit woord werkte top!',
        playerName: 'Anna',
        view: 'game',
        accessCode: code
      }
    });
    assert.equal(fbPost.status, 201);
    const fbId = fbPost.data.id;

    const fbList = await jsonReq(baseUrl, '/api/admin/feedback');
    assert.equal(fbList.status, 200);
    assert.equal(fbList.data.items.length, 1);
    assert.equal(fbList.data.items[0].status, 'nieuw');
    assert.ok(fbList.data.items[0].context.word, 'Server voegt automatisch het gespeelde woord toe aan de feedbackcontext');

    const fbPatch = await jsonReq(baseUrl, `/api/admin/feedback/${fbId}`, {
      method: 'PATCH',
      body: { status: 'verwerkt' }
    });
    assert.equal(fbPatch.status, 200);
    assert.equal(fbPatch.data.item.status, 'verwerkt');

    const fbCsv = await jsonReq(baseUrl, '/api/admin/feedback.csv');
    assert.equal(fbCsv.status, 200);
    assert.ok(fbCsv.data.includes('Superleuk spel'));

    // 6. Ronde beëindigen en punten toekennen via de API
    const endRes = await jsonReq(baseUrl, '/api/rooms/end', {
      method: 'POST',
      body: { accessCode: code, token: 'token_anna_12345678' }
    });
    assert.equal(endRes.data.room.lastRound.scored, false);
    const nonHostScore = await jsonReq(baseUrl, '/api/rooms/score', {
      method: 'POST',
      body: {
        accessCode: code,
        token: 'token_bram_12345678',
        roundNumber: endRes.data.room.lastRound.roundNumber,
        fakeCaught: false
      }
    });
    assert.equal(nonHostScore.status, 400);
    const scoreRes = await jsonReq(baseUrl, '/api/rooms/score', {
      method: 'POST',
      body: {
        accessCode: code,
        token: 'token_anna_12345678',
        roundNumber: endRes.data.room.lastRound.roundNumber,
        fakeCaught: false
      }
    });
    assert.equal(scoreRes.status, 200);
    assert.equal(scoreRes.data.room.lastRound.scored, true);
    assert.equal(scoreRes.data.room.players.reduce((s, p) => s + p.score, 0), 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6 gelijktijdige tabbladen blijven allemaal als 6 losse deelnemers verbonden via WebSocket', async () => {
  const tmpDir = makeTempDir();
  const { server } = createAppServer({
    dataDir: tmpDir,
    disconnectGraceMs: 50
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  function openWsMessages(accessCode, token) {
    return new Promise((resolve, reject) => {
      const messages = [];
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: `/api/ws?accessCode=${encodeURIComponent(accessCode)}&token=${encodeURIComponent(token)}`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': Buffer.from(`key-${token}`).toString('base64')
        }
      });

      req.on('upgrade', (_res, socket, head) => {
        let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

        function parseFrames() {
          while (buf.length >= 2) {
            let len = buf[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
              if (buf.length < 4) return;
              len = buf.readUInt16BE(2);
              offset = 4;
            }
            if (buf.length < offset + len) return;
            const opcode = buf[0] & 0x0f;
            const payload = buf.subarray(offset, offset + len);
            buf = buf.subarray(offset + len);
            if (opcode === 0x01) {
              messages.push(JSON.parse(payload.toString('utf8')));
            }
          }
        }

        parseFrames();
        socket.on('data', (chunk) => {
          buf = buf.length > 0 ? Buffer.concat([buf, chunk]) : chunk;
          parseFrames();
        });

        resolve({
          messages,
          close: () => {
            try {
              socket.end(Buffer.from([0x88, 0x00]));
            } catch (_) {
              socket.destroy();
            }
          }
        });
      });

      req.on('error', reject);
      req.end();
    });
  }

  const sockets = [];
  try {
    const names = ['Speler 1', 'Speler 2', 'Speler 3', 'Speler 4', 'Speler 5', 'Speler 6'];
    const tokens = names.map((_, idx) => `tab_session_token_${idx + 1}_abcdef`);

    const createRes = await jsonReq(baseUrl, '/api/rooms/create', {
      method: 'POST',
      body: { playerName: names[0], token: tokens[0] }
    });
    assert.equal(createRes.status, 200);
    const code = createRes.data.room.accessCode;
    sockets.push(await openWsMessages(code, tokens[0]));

    for (let i = 1; i < names.length; i++) {
      const joinRes = await jsonReq(baseUrl, '/api/rooms/join', {
        method: 'POST',
        body: { accessCode: code, playerName: names[i], token: tokens[i] }
      });
      assert.equal(joinRes.status, 200);
      assert.equal(joinRes.data.reclaimed, false);
      assert.equal(joinRes.data.room.players.length, i + 1);
      sockets.push(await openWsMessages(code, tokens[i]));
    }

    // Start een ronde en controleer dat alle 6 tabbladen realtime hun eigen rol en alle 6 deelnemers zien
    const startRes = await jsonReq(baseUrl, '/api/rooms/start', {
      method: 'POST',
      body: { accessCode: code, token: tokens[0] }
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.room.players.length, 6);

    await new Promise((r) => setTimeout(r, 40));

    for (let i = 0; i < sockets.length; i++) {
      const lastStateMsg = [...sockets[i].messages]
        .reverse()
        .find((m) => m.event === 'state' && m.data.room.state === 'inProgress');
      assert.ok(lastStateMsg, `Tabblad ${i + 1} ontving inProgress state via WebSocket`);
      assert.equal(lastStateMsg.data.room.players.length, 6);
      assert.equal(lastStateMsg.data.room.me.name, names[i]);
    }
  } finally {
    for (const s of sockets) s.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
