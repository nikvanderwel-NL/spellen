const path = require('path');

const { loadDecks, DECKS } = require('./lib/cards');
const { ThirtySecondsEngine, TARGET_SCORES, TURN_SECONDS, TEAM_PRESETS } = require('./lib/gameEngine');
const { generateQrSvg } = require('../shared/qrcodeSvg');
const { acceptWebSocket, rejectUpgrade } = require('../shared/ws');
const {
  IS_CLOUD_RUN,
  getLocalLanIp,
  sendJson,
  readJsonBody,
  getClientIp,
  RateLimiter,
  serveStaticFile,
  resolveInside
} = require('../shared/http');

const TEN_MINUTES = 10 * 60 * 1000;
const DEFAULT_RATE_LIMITS = {
  api: { limit: 1500, windowMs: TEN_MINUTES },
  createRoom: { limit: 30, windowMs: TEN_MINUTES },
  join: { limit: 150, windowMs: TEN_MINUTES },
  failedRoomLookup: { limit: 40, windowMs: TEN_MINUTES },
  feedback: { limit: 20, windowMs: TEN_MINUTES },
  qrcode: { limit: 120, windowMs: TEN_MINUTES }
};

// Acties die met { accessCode, token, ... } binnenkomen en daarna de hele kamer bijwerken
const ROOM_ACTIONS = {
  leave: (engine, b) => engine.leaveRoom(b),
  kick: (engine, b) => engine.kickPlayer(b),
  settings: (engine, b) => engine.updateSettings(b),
  team: (engine, b) => engine.setTeam(b),
  shuffle: (engine, b) => engine.shuffleTeams(b),
  start: (engine, b) => engine.startGame(b),
  lobby: (engine, b) => engine.backToLobby(b),
  'turn-claim': (engine, b) => engine.claimExplainer(b),
  'turn-start': (engine, b) => engine.startTurn(b),
  'turn-toggle': (engine, b) => engine.toggleTerm(b),
  'turn-finish': (engine, b) => engine.finishTurn(b),
  'turn-confirm': (engine, b) => engine.confirmTurn(b),
  'turn-skip': (engine, b) => engine.skipTurn(b)
};

function createThirtySecondsApp(options = {}) {
  const basePath = options.basePath || '/30-seconds';
  const publicDir = options.publicDir || path.join(__dirname, 'public');
  const trustProxy =
    options.trustProxy !== undefined ? Boolean(options.trustProxy) : IS_CLOUD_RUN || process.env.TRUST_PROXY === 'true';
  const exposeLanOrigin = options.exposeLanOrigin !== undefined ? Boolean(options.exposeLanOrigin) : !IS_CLOUD_RUN;
  const getPort = typeof options.getPort === 'function' ? options.getPort : () => 3000;
  const feedbackStore = options.feedbackStore || null;
  const rateLimits = { ...DEFAULT_RATE_LIMITS, ...(options.rateLimits || {}) };
  const disconnectGraceMs = typeof options.disconnectGraceMs === 'number' ? options.disconnectGraceMs : 4000;
  const limiter = new RateLimiter();

  const engine = new ThirtySecondsEngine({
    decks: options.decks || loadDecks(),
    snapshotPath:
      options.snapshotPath !== undefined
        ? options.snapshotPath
        : process.env.THIRTY_ROOMS_SNAPSHOT_PATH || path.join(__dirname, 'data', 'rooms.json')
  });

  const clientsByRoom = new Map(); // accessCode -> Set<{ token, send, ping, close }>
  const disconnectTimers = new Map(); // `${code}::${token}` -> timeout
  const turnTimers = new Map(); // accessCode -> timeout

  function broadcastRoom(accessCode) {
    const clients = clientsByRoom.get(accessCode);
    const room = engine.getRoom(accessCode);
    if (!room) {
      if (clients) {
        for (const c of clients) {
          c.send('roomClosed', { accessCode });
          c.close();
        }
        clientsByRoom.delete(accessCode);
      }
      clearTurnTimer(accessCode);
      return;
    }
    scheduleTurnTimer(room);
    if (!clients) return;
    for (const c of clients) {
      c.send('state', { room: engine.serializeRoomForPlayer(room, c.token) });
    }
  }

  function clearTurnTimer(accessCode) {
    const t = turnTimers.get(accessCode);
    if (t) clearTimeout(t);
    turnTimers.delete(accessCode);
  }

  // De server bepaalt wanneer de tijd om is, zodat alle telefoons tegelijk stoppen
  function scheduleTurnTimer(room) {
    clearTurnTimer(room.accessCode);
    const turn = room.turn;
    if (room.state !== 'playing' || !turn || turn.phase !== 'running') return;
    const delay = Math.max(0, turn.endsAt - Date.now()) + 30;
    const timer = setTimeout(() => {
      turnTimers.delete(room.accessCode);
      if (engine.expireTurnIfDue(room.accessCode)) broadcastRoom(room.accessCode);
    }, delay);
    timer.unref();
    turnTimers.set(room.accessCode, timer);
  }

  function closeTokenConnections(accessCode, token, eventName, payload) {
    const clients = clientsByRoom.get(accessCode);
    if (!clients) return;
    for (const c of Array.from(clients)) {
      if (c.token === token) {
        c.send(eventName, payload);
        clients.delete(c);
        c.close();
      }
    }
  }

  function registerClient(accessCode, token, client) {
    const key = `${accessCode}::${token}`;
    const pending = disconnectTimers.get(key);
    if (pending) {
      clearTimeout(pending);
      disconnectTimers.delete(key);
    }
    let set = clientsByRoom.get(accessCode);
    if (!set) {
      set = new Set();
      clientsByRoom.set(accessCode, set);
    }
    set.add(client);
    const changed = engine.setPlayerConnected(accessCode, token, true);
    const room = engine.getRoom(accessCode);
    if (changed) broadcastRoom(accessCode);
    else if (room) client.send('state', { room: engine.serializeRoomForPlayer(room, token) });

    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = clientsByRoom.get(accessCode);
      if (current) {
        current.delete(client);
        if (current.size === 0) clientsByRoom.delete(accessCode);
      }
      const still = clientsByRoom.get(accessCode);
      if (still && Array.from(still).some((c) => c.token === token)) return;
      const timer = setTimeout(() => {
        disconnectTimers.delete(key);
        const again = clientsByRoom.get(accessCode);
        if (again && Array.from(again).some((c) => c.token === token)) return;
        if (engine.setPlayerConnected(accessCode, token, false)) broadcastRoom(accessCode);
      }, disconnectGraceMs);
      timer.unref();
      disconnectTimers.set(key, timer);
    };
  }

  const keepAlive = setInterval(() => {
    for (const set of clientsByRoom.values()) for (const c of set) c.ping();
  }, 15000);
  keepAlive.unref();

  const cleanup = setInterval(() => {
    engine.cleanupExpiredRooms();
    limiter.cleanup();
  }, TEN_MINUTES);
  cleanup.unref();

  // Na een herstart: lopende timers opnieuw inplannen
  for (const room of engine.rooms.values()) scheduleTurnTimer(room);

  function sessionSummary(found) {
    return found
      ? { accessCode: found.room.accessCode, playerName: found.player.name, state: found.room.state }
      : null;
  }

  /** Handelt verzoeken onder basePath af. Geeft false terug als het pad niet bij dit spel hoort. */
  async function handleRequest(req, res, parsedUrl) {
    const fullPath = parsedUrl.pathname;
    if (fullPath !== basePath && !fullPath.startsWith(basePath + '/')) return false;
    const pathname = fullPath.slice(basePath.length) || '/';
    const method = req.method || 'GET';
    const clientIp = getClientIp(req, trustProxy);

    function rateLimited(bucket, { count = true } = {}) {
      const cfg = rateLimits[bucket];
      if (!cfg) return false;
      const key = `${bucket}:${clientIp}`;
      const limited = count ? limiter.consume(key, cfg.limit, cfg.windowMs) : limiter.isLimited(key, cfg.limit, cfg.windowMs);
      if (limited) {
        res.setHeader('Retry-After', String(Math.ceil(cfg.windowMs / 1000)));
        sendJson(res, 429, { error: 'Te veel verzoeken achter elkaar. Probeer het over een paar minuten opnieuw.' });
      }
      return limited;
    }
    function recordFailedLookup() {
      limiter.hit(`failedRoomLookup:${clientIp}`, rateLimits.failedRoomLookup.windowMs);
    }

    try {
      if (pathname.startsWith('/api/') && rateLimited('api')) return true;

      if (method === 'GET' && pathname === '/api/config') {
        const lanIp = exposeLanOrigin ? getLocalLanIp() : null;
        sendJson(res, 200, {
          lanOrigin: lanIp ? `http://${lanIp}:${getPort()}` : null,
          decks: Object.values(DECKS).map((d) => ({ id: d.id, label: d.label })),
          deckSizes: engine.getDeckSizes(),
          modeSizes: engine.getModeSizes(),
          targetScores: TARGET_SCORES,
          turnSeconds: TURN_SECONDS,
          maxTeams: TEAM_PRESETS.length
        });
        return true;
      }

      if (method === 'GET' && pathname === '/api/qrcode') {
        if (rateLimited('qrcode')) return true;
        const text = parsedUrl.searchParams.get('text') || '';
        if (!text || text.length > 106) {
          sendJson(res, 400, { error: 'Ongeldige of te lange tekst voor QR-code.' });
          return true;
        }
        res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(generateQrSvg(text, { pixelSize: 220 }));
        return true;
      }

      if (method === 'GET' && pathname === '/api/session') {
        const token = parsedUrl.searchParams.get('token') || '';
        const code = (parsedUrl.searchParams.get('accessCode') || '').trim();
        if (code) {
          if (rateLimited('failedRoomLookup', { count: false })) return true;
          const room = engine.getRoom(code);
          if (!room) {
            recordFailedLookup();
            sendJson(res, 200, { urlRoomExists: false, activeRoom: sessionSummary(engine.findSessionByToken(token)) });
            return true;
          }
          const player = room.players.find((p) => p.token === token);
          sendJson(res, 200, {
            urlRoomExists: true,
            foundInUrlRoom: Boolean(player),
            accessCode: room.accessCode,
            room: player ? engine.serializeRoomForPlayer(room, token) : null
          });
          return true;
        }
        sendJson(res, 200, { activeRoom: sessionSummary(engine.findSessionByToken(token)) });
        return true;
      }

      if (method === 'POST' && pathname === '/api/rooms/create') {
        if (rateLimited('createRoom')) return true;
        const body = await readJsonBody(req);
        const result = engine.createRoom({ playerName: body.playerName, token: body.token, deckMode: body.deckMode });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return true;
        }
        sendJson(res, 200, { room: engine.serializeRoomForPlayer(result.room, body.token) });
        return true;
      }

      if (method === 'POST' && pathname === '/api/rooms/join') {
        if (rateLimited('failedRoomLookup', { count: false }) || rateLimited('join')) return true;
        const body = await readJsonBody(req);
        if (!engine.getRoom(String(body.accessCode || '').trim())) recordFailedLookup();
        const result = engine.joinRoom({
          accessCode: body.accessCode,
          playerName: body.playerName,
          token: body.token,
          forceReclaim: Boolean(body.forceReclaim)
        });
        if (result.status === 'conflict') {
          sendJson(res, 409, result);
          return true;
        }
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return true;
        }
        if (result.evictedToken && result.evictedToken !== body.token) {
          closeTokenConnections(result.room.accessCode, result.evictedToken, 'replaced', {
            message: 'Iemand anders heeft je plek in deze kamer overgenomen.'
          });
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, { room: engine.serializeRoomForPlayer(result.room, body.token) });
        return true;
      }

      const actionMatch = pathname.match(/^\/api\/rooms\/([a-z-]+)$/);
      if (method === 'POST' && actionMatch && ROOM_ACTIONS[actionMatch[1]]) {
        const body = await readJsonBody(req);
        const accessCode = String(body.accessCode || '').trim();
        const result = ROOM_ACTIONS[actionMatch[1]](engine, { ...body, accessCode, now: undefined });
        if (result.error) {
          sendJson(res, result.stale ? 409 : 400, { error: result.error });
          return true;
        }
        if (result.kickedToken) {
          closeTokenConnections(accessCode, result.kickedToken, 'kicked', {
            message: 'De spelleider heeft je uit de kamer verwijderd.'
          });
        }
        if (actionMatch[1] === 'leave') closeTokenConnections(accessCode, body.token, 'left', {});
        broadcastRoom(accessCode);
        const room = engine.getRoom(accessCode);
        sendJson(res, 200, {
          status: 'ok',
          room: room && actionMatch[1] !== 'leave' ? engine.serializeRoomForPlayer(room, body.token) : null
        });
        return true;
      }

      if (method === 'POST' && pathname === '/api/feedback') {
        if (rateLimited('feedback')) return true;
        const body = await readJsonBody(req);
        if (!feedbackStore) {
          sendJson(res, 503, { error: 'Feedback is tijdelijk niet beschikbaar.' });
          return true;
        }
        const room = body.accessCode ? engine.getRoom(body.accessCode) : null;
        const result = feedbackStore.addFeedback({
          game: '30-seconds',
          type: body.type,
          rating: body.rating,
          message: body.message,
          playerName: body.playerName,
          context: {
            view: body.view || null,
            accessCode: room ? room.accessCode : null,
            roundNumber: room && room.turn ? room.turn.number : null
          }
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return true;
        }
        sendJson(res, 201, { status: 'ok', id: result.item.id });
        return true;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Route niet gevonden.' });
        return true;
      }

      if (method === 'GET' && (pathname === '/' || /^\/\d{5}\/?$/.test(pathname))) {
        serveStaticFile(res, path.join(publicDir, 'index.html'));
        return true;
      }

      if (method === 'GET' || method === 'HEAD') {
        const filePath = resolveInside(publicDir, pathname);
        if (!filePath) {
          res.writeHead(403);
          res.end('Verboden');
          return true;
        }
        serveStaticFile(res, filePath);
        return true;
      }

      sendJson(res, 404, { error: 'Route niet gevonden.' });
      return true;
    } catch (err) {
      const status = err.statusCode || 500;
      if (status === 500) console.error('[30 Seconds] Fout bij verwerken verzoek:', err);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Interne serverfout.' : err.message });
      return true;
    }
  }

  /** WebSocket op `${basePath}/api/ws`. Geeft false terug als het pad niet bij dit spel hoort. */
  function handleUpgrade(req, socket, head, parsedUrl) {
    if (parsedUrl.pathname !== `${basePath}/api/ws`) return false;
    const accessCode = (parsedUrl.searchParams.get('accessCode') || '').trim();
    const token = parsedUrl.searchParams.get('token') || '';
    const room = engine.getRoom(accessCode);
    if (!room || !room.players.some((p) => p.token === token)) {
      rejectUpgrade(socket);
      return true;
    }
    let onDisconnect = null;
    const client = acceptWebSocket(req, socket, head, {
      onClose: () => onDisconnect && onDisconnect()
    });
    if (!client) return true;
    client.token = token;
    onDisconnect = registerClient(accessCode, token, client);
    return true;
  }

  function shutdown() {
    clearInterval(keepAlive);
    clearInterval(cleanup);
    for (const t of disconnectTimers.values()) clearTimeout(t);
    disconnectTimers.clear();
    for (const t of turnTimers.values()) clearTimeout(t);
    turnTimers.clear();
    for (const set of clientsByRoom.values()) for (const c of set) c.close();
    clientsByRoom.clear();
  }

  return { engine, handleRequest, handleUpgrade, shutdown, basePath };
}

module.exports = { createThirtySecondsApp };
