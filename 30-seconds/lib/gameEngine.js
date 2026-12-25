const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DECK_MODES } = require('./cards');

const ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ROOMS = 500;
const MAX_PLAYERS_PER_ROOM = 20;
const TERMS_PER_CARD = 5;
const DICE_FACES = [0, 0, 1, 1, 2, 2];
const TARGET_SCORES = [15, 20, 30, 40, 50];
const TURN_SECONDS = [30, 45, 60];

const TEAM_PRESETS = [
  { id: 'rood', name: 'Team Rood', color: '#e11d48' },
  { id: 'blauw', name: 'Team Blauw', color: '#2563eb' },
  { id: 'groen', name: 'Team Groen', color: '#16a34a' },
  { id: 'geel', name: 'Team Geel', color: '#ca8a04' }
];

const DEFAULT_SETTINGS = {
  teamCount: 2,
  targetScore: 30,
  deckMode: 'standaard',
  dice: false,
  opponentsSee: true,
  turnSeconds: 30
};

function randomInt(maxExclusive) {
  return crypto.randomInt(0, maxExclusive);
}

function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function normalizeName(name) {
  return String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function sanitizeSettings(input, base = DEFAULT_SETTINGS) {
  const s = { ...base };
  if (!input || typeof input !== 'object') return s;
  const teamCount = Number(input.teamCount);
  if (Number.isInteger(teamCount) && teamCount >= 2 && teamCount <= TEAM_PRESETS.length) s.teamCount = teamCount;
  const target = Number(input.targetScore);
  if (TARGET_SCORES.includes(target)) s.targetScore = target;
  if (typeof input.deckMode === 'string' && DECK_MODES[input.deckMode]) s.deckMode = input.deckMode;
  if (typeof input.dice === 'boolean') s.dice = input.dice;
  if (typeof input.opponentsSee === 'boolean') s.opponentsSee = input.opponentsSee;
  const secs = Number(input.turnSeconds);
  if (TURN_SECONDS.includes(secs)) s.turnSeconds = secs;
  return s;
}

class ThirtySecondsEngine {
  constructor({ decks, snapshotPath = null }) {
    this.decks = decks || {};
    this.snapshotPath = snapshotPath;
    this.rooms = new Map();
    if (this.snapshotPath) this._loadSnapshot();
  }

  // ---------- opslag ----------

  _saveSnapshot() {
    if (!this.snapshotPath) return;
    try {
      fs.mkdirSync(path.dirname(this.snapshotPath), { recursive: true });
      const json = JSON.stringify(Array.from(this.rooms.values()));
      const tmpFile = `${this.snapshotPath}.tmp`;
      fs.writeFileSync(tmpFile, json, 'utf8');
      try {
        fs.renameSync(tmpFile, this.snapshotPath);
      } catch (renameErr) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(renameErr.code)) throw renameErr;
        fs.writeFileSync(this.snapshotPath, json, 'utf8');
        try {
          fs.unlinkSync(tmpFile);
        } catch (_) {}
      }
    } catch (err) {
      console.error('[30 Seconds] Kon kamersnapshot niet opslaan:', err.message);
    }
  }

  _loadSnapshot() {
    try {
      if (!fs.existsSync(this.snapshotPath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
      if (!Array.isArray(parsed)) return;
      const cutoff = Date.now() - ROOM_TTL_MS;
      for (const room of parsed) {
        if (!room || !room.accessCode || (room.updatedAt || 0) < cutoff) continue;
        for (const p of room.players || []) p.connected = false;
        room.settings = sanitizeSettings(room.settings);
        this._ensureHost(room);
        this.rooms.set(room.accessCode, room);
        this.expireTurnIfDue(room.accessCode);
      }
    } catch (err) {
      console.error('[30 Seconds] Kon kamersnapshot niet laden:', err.message);
    }
  }

  _touch(room) {
    room.updatedAt = Date.now();
    this._saveSnapshot();
  }

  cleanupExpiredRooms() {
    const cutoff = Date.now() - ROOM_TTL_MS;
    let removed = 0;
    for (const [code, room] of this.rooms) {
      if (!room.players.some((p) => p.connected) && (room.updatedAt || 0) < cutoff) {
        this.rooms.delete(code);
        removed++;
      }
    }
    if (removed > 0) this._saveSnapshot();
    return removed;
  }

  // ---------- hulpfuncties ----------

  getRoom(accessCode) {
    if (!accessCode) return null;
    return this.rooms.get(String(accessCode).trim()) || null;
  }

  findSessionByToken(token) {
    if (!token) return null;
    let best = null;
    for (const room of this.rooms.values()) {
      const player = room.players.find((p) => p.token === token);
      if (player && (!best || room.updatedAt > best.room.updatedAt)) best = { room, player };
    }
    return best;
  }

  getDeckSizes() {
    const sizes = {};
    for (const [id, terms] of Object.entries(this.decks)) sizes[id] = terms.length;
    return sizes;
  }

  /** Aantal unieke begrippen per kaartkeuze (dubbele woorden tussen stapels tellen één keer). */
  getModeSizes() {
    const sizes = {};
    for (const mode of Object.keys(DECK_MODES)) sizes[mode] = this._buildPool(mode).length;
    return sizes;
  }

  _generateAccessCode() {
    for (let i = 0; i < 1000; i++) {
      const code = String(crypto.randomInt(10000, 100000));
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('Kon geen unieke kamercode genereren.');
  }

  _newPlayer(token, name) {
    const now = Date.now();
    return {
      id: 'p_' + crypto.randomBytes(6).toString('hex'),
      token,
      name,
      teamId: null,
      connected: true,
      joinedAt: now,
      lastSeenAt: now
    };
  }

  _buildTeams(count, previous = []) {
    return TEAM_PRESETS.slice(0, count).map((preset) => {
      const old = previous.find((t) => t.id === preset.id);
      return { ...preset, score: old ? old.score : 0, explainerCursor: old ? old.explainerCursor : 0 };
    });
  }

  _teamMembers(room, teamId) {
    return room.players.filter((p) => p.teamId === teamId).sort((a, b) => a.joinedAt - b.joinedAt);
  }

  _smallestTeamId(room) {
    let best = null;
    for (const team of room.teams) {
      const size = this._teamMembers(room, team.id).length;
      if (!best || size < best.size) best = { id: team.id, size };
    }
    return best ? best.id : null;
  }

  _ensureHost(room) {
    if (room.players.some((p) => p.id === room.hostId)) return;
    const next = room.players.slice().sort((a, b) => a.joinedAt - b.joinedAt)[0];
    room.hostId = next ? next.id : null;
  }

  _actor(accessCode, token) {
    const room = this.getRoom(accessCode);
    if (!room) return { error: 'Kamer niet gevonden.' };
    const player = room.players.find((p) => p.token === token);
    if (!player) return { error: 'Je zit niet (meer) in deze kamer.' };
    player.lastSeenAt = Date.now();
    return { room, player, isHost: room.hostId === player.id };
  }

  _hostActor(accessCode, token) {
    const actor = this._actor(accessCode, token);
    if (actor.error) return actor;
    if (!actor.isHost) return { error: 'Alleen de spelleider (host) kan dit doen.' };
    return actor;
  }

  // ---------- kamers ----------

  createRoom({ playerName, token, deckMode }) {
    const name = normalizeName(playerName);
    if (!name) return { error: 'Vul eerst je naam in.' };
    if (!token || String(token).length < 16) return { error: 'Ongeldige sessie-token.' };
    if (this.rooms.size >= MAX_ROOMS) {
      this.cleanupExpiredRooms();
      if (this.rooms.size >= MAX_ROOMS) {
        return { error: 'Er zijn op dit moment te veel actieve kamers. Probeer het later opnieuw.' };
      }
    }
    const now = Date.now();
    const settings = sanitizeSettings({ deckMode });
    const host = this._newPlayer(token, name);
    const room = {
      accessCode: this._generateAccessCode(),
      createdAt: now,
      updatedAt: now,
      state: 'lobby',
      settings,
      teams: this._buildTeams(settings.teamCount),
      players: [host],
      hostId: host.id,
      turnTeamIndex: 0,
      turnNumber: 0,
      turn: null,
      lastTurn: null,
      usedTerms: [],
      winnerTeamId: null
    };
    host.teamId = room.teams[0].id;
    this.rooms.set(room.accessCode, room);
    this._saveSnapshot();
    return { status: 'created', room, player: host };
  }

  joinRoom({ accessCode, playerName, token, forceReclaim = false }) {
    const name = normalizeName(playerName);
    if (!String(accessCode || '').trim()) return { error: 'Vul een geldige 5-cijferige kamercode in.' };
    if (!name) return { error: 'Vul je naam in.' };
    if (!token || String(token).length < 16) return { error: 'Ongeldige sessie-token.' };
    const room = this.getRoom(accessCode);
    if (!room) return { error: 'Geen kamer gevonden met deze kamercode. Controleer de 5 cijfers.' };

    const byToken = room.players.find((p) => p.token === token);
    if (byToken) {
      const clash = room.players.find((p) => p.id !== byToken.id && p.name.toLowerCase() === name.toLowerCase());
      if (!clash) byToken.name = name;
      byToken.connected = true;
      this._touch(room);
      return { status: 'joined', room, player: byToken };
    }

    const byName = room.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (byName) {
      if (!byName.connected || forceReclaim) {
        const evictedToken = byName.token;
        byName.token = token;
        byName.connected = true;
        this._touch(room);
        return { status: 'joined', room, player: byName, evictedToken };
      }
      return {
        status: 'conflict',
        code: 'NAME_EXISTS',
        existingName: byName.name,
        error: `Er zit al een speler met de naam "${byName.name}" in deze kamer.`
      };
    }

    if (room.players.length >= MAX_PLAYERS_PER_ROOM) {
      return { error: `Deze kamer is vol (maximaal ${MAX_PLAYERS_PER_ROOM} spelers).` };
    }
    const player = this._newPlayer(token, name);
    player.teamId = this._smallestTeamId(room);
    room.players.push(player);
    this._touch(room);
    return { status: 'joined', room, player };
  }

  setPlayerConnected(accessCode, token, connected) {
    const room = this.getRoom(accessCode);
    const player = room && room.players.find((p) => p.token === token);
    if (!player) return null;
    if (player.connected === Boolean(connected)) return null;
    player.connected = Boolean(connected);
    player.lastSeenAt = Date.now();
    this._touch(room);
    return { room, player };
  }

  _removePlayer(room, player) {
    const turn = room.turn;
    const wasExplainer = turn && turn.explainerId === player.id;
    room.players = room.players.filter((p) => p.id !== player.id);
    if (room.players.length === 0) {
      this.rooms.delete(room.accessCode);
      this._saveSnapshot();
      return { status: 'ok', roomClosed: true };
    }
    this._ensureHost(room);
    if (room.state === 'playing' && turn && turn.phase === 'ready' && wasExplainer) {
      this._prepareTurn(room, { sameTeam: true });
    }
    this._touch(room);
    return { status: 'ok', room };
  }

  leaveRoom({ accessCode, token }) {
    const actor = this._actor(accessCode, token);
    if (actor.error) return actor;
    return this._removePlayer(actor.room, actor.player);
  }

  kickPlayer({ accessCode, token, targetPlayerId }) {
    const actor = this._hostActor(accessCode, token);
    if (actor.error) return actor;
    const target = actor.room.players.find((p) => p.id === targetPlayerId);
    if (!target) return { error: 'Speler niet gevonden.' };
    if (target.id === actor.player.id) return { error: 'Je kunt jezelf niet verwijderen; gebruik "Verlaten".' };
    const result = this._removePlayer(actor.room, target);
    return { ...result, kickedToken: target.token };
  }

  // ---------- lobby ----------

  updateSettings({ accessCode, token, settings }) {
    const actor = this._hostActor(accessCode, token);
    if (actor.error) return actor;
    const { room } = actor;
    if (room.state === 'playing') return { error: 'Instellingen kun je alleen in de wachtkamer wijzigen.' };
    const next = sanitizeSettings(settings, room.settings);
    if (next.teamCount !== room.settings.teamCount) {
      room.teams = this._buildTeams(next.teamCount, room.teams);
      const validIds = new Set(room.teams.map((t) => t.id));
      for (const p of room.players) {
        if (!validIds.has(p.teamId)) p.teamId = null;
      }
      for (const p of room.players) {
        if (!p.teamId) p.teamId = this._smallestTeamId(room);
      }
    }
    room.settings = next;
    this._touch(room);
    return { status: 'ok', room };
  }

  setTeam({ accessCode, token, teamId, targetPlayerId }) {
    const actor = this._actor(accessCode, token);
    if (actor.error) return actor;
    const { room, player, isHost } = actor;
    const target = targetPlayerId ? room.players.find((p) => p.id === targetPlayerId) : player;
    if (!target) return { error: 'Speler niet gevonden.' };
    if (target.id !== player.id && !isHost) return { error: 'Alleen de spelleider kan andere spelers verplaatsen.' };
    if (!room.teams.some((t) => t.id === teamId)) return { error: 'Onbekend team.' };
    if (room.state === 'playing' && room.turn && room.turn.explainerId === target.id && room.turn.phase !== 'ready') {
      return { error: 'De uitlegger kan tijdens de beurt niet van team wisselen.' };
    }
    target.teamId = teamId;
    if (room.state === 'playing' && room.turn && room.turn.phase === 'ready' && room.turn.explainerId === target.id) {
      this._prepareTurn(room, { sameTeam: true });
    }
    this._touch(room);
    return { status: 'ok', room };
  }

  shuffleTeams({ accessCode, token }) {
    const actor = this._hostActor(accessCode, token);
    if (actor.error) return actor;
    const { room } = actor;
    if (room.state === 'playing') return { error: 'Teams husselen kan alleen in de wachtkamer.' };
    shuffle(room.players).forEach((p, i) => {
      p.teamId = room.teams[i % room.teams.length].id;
    });
    this._touch(room);
    return { status: 'ok', room };
  }

  startGame({ accessCode, token }) {
    const actor = this._hostActor(accessCode, token);
    if (actor.error) return actor;
    const { room } = actor;
    const empty = room.teams.filter((t) => this._teamMembers(room, t.id).length === 0);
    if (empty.length > 0) {
      return { error: `Elk team heeft minstens 1 speler met een telefoon nodig (${empty.map((t) => t.name).join(', ')} is nog leeg).` };
    }
    for (const team of room.teams) {
      team.score = 0;
      team.explainerCursor = 0;
    }
    room.state = 'playing';
    room.winnerTeamId = null;
    room.lastTurn = null;
    room.turnTeamIndex = randomInt(room.teams.length);
    this._prepareTurn(room, { sameTeam: true });
    this._touch(room);
    return { status: 'ok', room };
  }

  backToLobby({ accessCode, token }) {
    const actor = this._hostActor(accessCode, token);
    if (actor.error) return actor;
    const { room } = actor;
    room.state = 'lobby';
    room.turn = null;
    room.lastTurn = null;
    room.winnerTeamId = null;
    for (const team of room.teams) team.score = 0;
    this._touch(room);
    return { status: 'ok', room };
  }

  // ---------- beurten ----------

  /** Kiest het volgende team met spelers en de uitlegger (rouleert binnen het team). */
  _prepareTurn(room, { sameTeam = false } = {}) {
    const count = room.teams.length;
    for (let step = 0; step < count; step++) {
      const index = (room.turnTeamIndex + (sameTeam ? step : step + 1)) % count;
      const team = room.teams[index];
      const members = this._teamMembers(room, team.id);
      if (members.length === 0) continue;
      room.turnTeamIndex = index;
      const explainer = members[team.explainerCursor % members.length];
      room.turnNumber += 1;
      room.turn = {
        number: room.turnNumber,
        teamId: team.id,
        explainerId: explainer.id,
        phase: 'ready',
        card: null,
        guessed: [],
        dice: null,
        startedAt: null,
        endsAt: null
      };
      return true;
    }
    room.turn = null;
    room.state = 'lobby';
    return false;
  }

  _buildPool(deckMode) {
    const deckIds = DECK_MODES[deckMode] || DECK_MODES.standaard;
    const pool = [];
    const seen = new Set();
    for (const id of deckIds) {
      for (const term of this.decks[id] || []) {
        const key = term.text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        pool.push(term);
      }
    }
    return pool;
  }

  _drawCard(room) {
    const pool = this._buildPool(room.settings.deckMode);
    let used = new Set(room.usedTerms || []);
    let available = pool.filter((t) => !used.has(t.text.toLowerCase()));
    if (available.length < TERMS_PER_CARD) {
      // Stapel is op: begin opnieuw met alle begrippen
      used = new Set();
      available = pool.slice();
    }
    const shuffled = shuffle(available);
    const card = [];
    const categories = new Set();
    for (const term of shuffled) {
      if (card.length >= TERMS_PER_CARD) break;
      if (!categories.has(term.category)) {
        card.push(term);
        categories.add(term.category);
      }
    }
    for (const term of shuffled) {
      if (card.length >= TERMS_PER_CARD) break;
      if (!card.includes(term)) card.push(term);
    }
    for (const term of card) used.add(term.text.toLowerCase());
    room.usedTerms = Array.from(used);
    return card.map((t) => ({ text: t.text, category: t.category, deck: t.deck }));
  }

  _turnActor(accessCode, token, expectedTurnNumber) {
    const actor = this._actor(accessCode, token);
    if (actor.error) return actor;
    const { room } = actor;
    if (room.state !== 'playing' || !room.turn) return { error: 'Er is geen beurt bezig.' };
    if (expectedTurnNumber !== undefined && expectedTurnNumber !== null && Number(expectedTurnNumber) !== room.turn.number) {
      return { error: 'Deze beurt is al voorbij.', stale: true };
    }
    return { ...actor, turn: room.turn, isExplainer: room.turn.explainerId === actor.player.id };
  }

  claimExplainer({ accessCode, token }) {
    const actor = this._turnActor(accessCode, token);
    if (actor.error) return actor;
    const { room, player, turn } = actor;
    if (turn.phase !== 'ready') return { error: 'De beurt is al begonnen.' };
    if (player.teamId !== turn.teamId) return { error: 'Alleen iemand uit het team dat aan de beurt is kan uitleggen.' };
    turn.explainerId = player.id;
    const members = this._teamMembers(room, turn.teamId);
    const team = room.teams.find((t) => t.id === turn.teamId);
    team.explainerCursor = Math.max(0, members.findIndex((m) => m.id === player.id));
    this._touch(room);
    return { status: 'ok', room };
  }

  startTurn({ accessCode, token, turnNumber, now = Date.now() }) {
    const actor = this._turnActor(accessCode, token, turnNumber);
    if (actor.error) return actor;
    const { room, turn, isExplainer } = actor;
    if (!isExplainer) return { error: 'Alleen de uitlegger kan de beurt starten.' };
    if (turn.phase !== 'ready') return { error: 'De beurt is al begonnen.' };
    turn.card = this._drawCard(room);
    turn.guessed = turn.card.map(() => false);
    turn.dice = room.settings.dice ? DICE_FACES[randomInt(DICE_FACES.length)] : null;
    turn.phase = 'running';
    turn.startedAt = now;
    turn.endsAt = now + room.settings.turnSeconds * 1000;
    this._touch(room);
    return { status: 'ok', room };
  }

  toggleTerm({ accessCode, token, turnNumber, index }) {
    const actor = this._turnActor(accessCode, token, turnNumber);
    if (actor.error) return actor;
    const { room, turn, isExplainer, isHost } = actor;
    const allowed = (turn.phase === 'running' && isExplainer) || (turn.phase === 'review' && (isExplainer || isHost));
    if (!allowed) return { error: 'Je kunt deze kaart nu niet aanpassen.' };
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= turn.guessed.length) return { error: 'Ongeldig begrip.' };
    turn.guessed[i] = !turn.guessed[i];
    this._touch(room);
    return { status: 'ok', room };
  }

  finishTurn({ accessCode, token, turnNumber, now = Date.now() }) {
    const actor = this._turnActor(accessCode, token, turnNumber);
    if (actor.error) return actor;
    const { room, turn, isExplainer, isHost } = actor;
    if (turn.phase !== 'running') return { error: 'De beurt loopt niet.' };
    if (!isExplainer && !isHost) return { error: 'Alleen de uitlegger kan de beurt stoppen.' };
    turn.phase = 'review';
    turn.endsAt = Math.min(turn.endsAt, now);
    this._touch(room);
    return { status: 'ok', room };
  }

  /** Zet een lopende beurt op 'nakijken' zodra de tijd om is. Geeft true terug als er iets veranderde. */
  expireTurnIfDue(accessCode, now = Date.now()) {
    const room = this.getRoom(accessCode);
    if (!room || room.state !== 'playing' || !room.turn) return false;
    if (room.turn.phase !== 'running' || room.turn.endsAt > now) return false;
    room.turn.phase = 'review';
    this._touch(room);
    return true;
  }

  static pointsFor(turn) {
    const guessed = (turn.guessed || []).filter(Boolean).length;
    return Math.max(0, guessed - (turn.dice || 0));
  }

  confirmTurn({ accessCode, token, turnNumber }) {
    const actor = this._turnActor(accessCode, token, turnNumber);
    if (actor.error) return actor;
    const { room, turn, isExplainer, isHost } = actor;
    if (turn.phase !== 'review') return { error: 'Je kunt pas bevestigen als de tijd om is.' };
    if (!isExplainer && !isHost) return { error: 'Alleen de uitlegger of spelleider kan de punten bevestigen.' };
    const team = room.teams.find((t) => t.id === turn.teamId);
    const points = ThirtySecondsEngine.pointsFor(turn);
    if (team) {
      team.score += points;
      team.explainerCursor += 1;
    }
    const explainer = room.players.find((p) => p.id === turn.explainerId);
    room.lastTurn = {
      number: turn.number,
      teamId: turn.teamId,
      explainerName: explainer ? explainer.name : null,
      card: turn.card,
      guessed: turn.guessed,
      dice: turn.dice,
      points
    };
    if (team && team.score >= room.settings.targetScore) {
      room.state = 'finished';
      room.winnerTeamId = team.id;
      room.turn = null;
    } else {
      this._prepareTurn(room);
    }
    this._touch(room);
    return { status: 'ok', room, points };
  }

  skipTurn({ accessCode, token, turnNumber }) {
    const actor = this._turnActor(accessCode, token, turnNumber);
    if (actor.error) return actor;
    const { room, turn, isHost } = actor;
    if (!isHost) return { error: 'Alleen de spelleider kan een beurt overslaan.' };
    if (turn.phase !== 'ready') return { error: 'Een gestarte beurt kun je niet meer overslaan.' };
    const team = room.teams.find((t) => t.id === turn.teamId);
    if (team) team.explainerCursor += 1;
    this._prepareTurn(room);
    this._touch(room);
    return { status: 'ok', room };
  }

  // ---------- weergave ----------

  serializeRoomForPlayer(room, viewerToken, now = Date.now()) {
    const viewer = room.players.find((p) => p.token === viewerToken) || null;
    const turn = room.turn;
    let turnView = null;
    if (turn) {
      const isExplainer = Boolean(viewer && viewer.id === turn.explainerId);
      const isOpponent = Boolean(viewer && viewer.teamId !== turn.teamId);
      const canSeeCard =
        turn.card &&
        (turn.phase === 'review' || isExplainer || (turn.phase === 'running' && isOpponent && room.settings.opponentsSee));
      turnView = {
        number: turn.number,
        teamId: turn.teamId,
        explainerId: turn.explainerId,
        phase: turn.phase,
        // Geheim tot de tijd om is, zodat de dobbelsteen pas dan wordt onthuld
        dice: turn.phase === 'review' ? turn.dice : null,
        startedAt: turn.startedAt,
        endsAt: turn.endsAt,
        card: canSeeCard ? turn.card.map((t) => ({ text: t.text, category: t.category })) : null,
        guessed: canSeeCard ? turn.guessed.slice() : null,
        guessedCount: turn.guessed.filter(Boolean).length,
        points: turn.phase === 'review' ? ThirtySecondsEngine.pointsFor(turn) : null
      };
    }
    return {
      accessCode: room.accessCode,
      state: room.state,
      settings: { ...room.settings },
      hostId: room.hostId,
      serverNow: now,
      me: viewer ? { id: viewer.id, name: viewer.name, teamId: viewer.teamId, isHost: viewer.id === room.hostId } : null,
      teams: room.teams.map((t) => ({ id: t.id, name: t.name, color: t.color, score: t.score })),
      players: room.players
        .slice()
        .sort((a, b) => a.joinedAt - b.joinedAt)
        .map((p) => ({ id: p.id, name: p.name, teamId: p.teamId, connected: p.connected, isHost: p.id === room.hostId })),
      turn: turnView,
      lastTurn: room.lastTurn,
      winnerTeamId: room.winnerTeamId
    };
  }
}

module.exports = {
  ThirtySecondsEngine,
  sanitizeSettings,
  DEFAULT_SETTINGS,
  TEAM_PRESETS,
  TARGET_SCORES,
  TURN_SECONDS,
  MAX_PLAYERS_PER_ROOM,
  TERMS_PER_CARD
};
