const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const wordsNl = require('./lib/words-nl');
const { GameEngine } = require('./lib/gameEngine');
const { FeedbackStore } = require('./lib/feedbackStore');
const { generateQrSvg } = require('../shared/qrcodeSvg');
const {
  IS_CLOUD_RUN,
  getLocalLanIp,
  sendJson,
  readJsonBody,
  isLocalAddress,
  safeEqual,
  getClientIp,
  RateLimiter,
  buildSecurityHeaders,
  MIME_TYPES
} = require('../shared/http');

const TEN_MINUTES = 10 * 60 * 1000;
const DEFAULT_RATE_LIMITS = {
  api: { limit: 1500, windowMs: TEN_MINUTES },
  createRoom: { limit: 30, windowMs: TEN_MINUTES },
  join: { limit: 150, windowMs: TEN_MINUTES },
  failedRoomLookup: { limit: 40, windowMs: TEN_MINUTES },
  feedback: { limit: 20, windowMs: TEN_MINUTES },
  qrcode: { limit: 120, windowMs: TEN_MINUTES },
  failedAdmin: { limit: 20, windowMs: TEN_MINUTES }
};

function createAppServer(options = {}) {
  const rootDir = options.rootDir || __dirname;
  const publicDir = path.join(rootDir, 'public');
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(rootDir, 'data');

  // trim: een geheim dat via een pipe is aangemaakt, eindigt vaak op een regeleinde
  const adminKey = String((options.adminKey !== undefined ? options.adminKey : process.env.ADMIN_KEY) || '').trim();
  // Kort wachtwoord om feedback vanuit de browser te beheren (naast de lange ADMIN_KEY)
  const feedbackPassword = String(
    (options.feedbackPassword !== undefined ? options.feedbackPassword : process.env.FEEDBACK_PASSWORD) || ''
  ).trim();
  // Lokale toegang zonder sleutel alleen op je eigen pc, nooit in de cloud
  const allowLocalAdmin =
    options.allowLocalAdmin !== undefined
      ? Boolean(options.allowLocalAdmin)
      : !IS_CLOUD_RUN && process.env.ALLOW_LOCAL_ADMIN !== 'false';
  const trustProxy =
    options.trustProxy !== undefined
      ? Boolean(options.trustProxy)
      : IS_CLOUD_RUN || process.env.TRUST_PROXY === 'true';
  const exposeLanOrigin = options.exposeLanOrigin !== undefined ? Boolean(options.exposeLanOrigin) : !IS_CLOUD_RUN;
  const rateLimits = { ...DEFAULT_RATE_LIMITS, ...(options.rateLimits || {}) };
  const limiter = new RateLimiter();
  const maxConnectionsPerIp = options.maxConnectionsPerIp || 30;
  const maxOpenRoomsPerIp = options.maxOpenRoomsPerIp || 5;
  // Simpele botfilter op formulieren (lokveld + minimale invultijd); standaard aan in de cloud
  const botChecks = options.botChecks !== undefined ? Boolean(options.botChecks) : IS_CLOUD_RUN;
  const MIN_FORM_MS = 800;
  const connectionsPerIp = new Map(); // ip -> aantal open WebSocket/SSE-verbindingen
  const roomsByIp = new Map(); // ip -> Set<accessCode> van kamers die dit IP aanmaakte

  // Gebeurtenissen voor beheer (kamer aangemaakt, deelname, naamswijziging). Op Cloud Run komen
  // JSON-regels op stdout automatisch als gestructureerde logs in Cloud Logging terecht.
  const auditLog =
    typeof options.auditLog === 'function'
      ? options.auditLog
      : (event, fields) => {
          console.log(JSON.stringify({ severity: 'NOTICE', message: event, event, ...fields }));
        };

  function failsBotCheck(body) {
    if (!botChecks) return false;
    if (body && typeof body.hp === 'string' && body.hp.trim() !== '') return true;
    const formMs = Number(body && body.formMs);
    return !Number.isFinite(formMs) || formMs < MIN_FORM_MS;
  }

  function openRoomsForIp(ip) {
    const set = roomsByIp.get(ip);
    if (!set) return 0;
    for (const code of Array.from(set)) {
      if (!engine.getRoom(code)) set.delete(code);
    }
    if (set.size === 0) roomsByIp.delete(ip);
    return set.size;
  }

  function trackConnection(ip) {
    const current = connectionsPerIp.get(ip) || 0;
    if (current >= maxConnectionsPerIp) return null;
    connectionsPerIp.set(ip, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (connectionsPerIp.get(ip) || 1) - 1;
      if (n <= 0) connectionsPerIp.delete(ip);
      else connectionsPerIp.set(ip, n);
    };
  }

  function isValidAdminSecret(provided) {
    if (typeof provided !== 'string' || !provided) return false;
    // Beide vergelijkingen altijd uitvoeren, zodat de responstijd niet verraadt welke klopte
    const keyOk = Boolean(adminKey) && safeEqual(provided, adminKey);
    const passwordOk = Boolean(feedbackPassword) && safeEqual(provided, feedbackPassword);
    return keyOk || passwordOk;
  }

  function isLocalAdminRequest(req) {
    return allowLocalAdmin && !req.headers['x-forwarded-for'] && isLocalAddress(req.socket && req.socket.remoteAddress);
  }

  function isAdminAuthorized(req) {
    return isValidAdminSecret(req.headers['x-admin-key']) || isLocalAdminRequest(req);
  }

  const engine = new GameEngine({
    wordsList: options.wordsList || wordsNl,
    snapshotPath:
      options.snapshotPath !== undefined
        ? options.snapshotPath
        : process.env.ROOMS_SNAPSHOT_PATH || path.join(dataDir, 'rooms.json')
  });

  const feedbackStore = new FeedbackStore(
    options.feedbackPath || path.join(dataDir, 'feedback.json')
  );

  // accessCode -> Set<{ token, send(eventName, data), ping(), close() }>
  const sseRooms = new Map();
  // `${accessCode}::${token}` -> timeoutId
  const disconnectTimers = new Map();
  const disconnectGraceMs =
    typeof options.disconnectGraceMs === 'number' ? options.disconnectGraceMs : 4000;

  function clearDisconnectTimer(accessCode, token) {
    const key = `${accessCode}::${token}`;
    const timer = disconnectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      disconnectTimers.delete(key);
    }
  }

  function sendSseEvent(res, eventName, data) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (_) {
      // Verbinding is mogelijk al gesloten
    }
  }

  function sendWsEvent(socket, eventName, data) {
    try {
      const payload = Buffer.from(JSON.stringify({ event: eventName, data }), 'utf8');
      const len = payload.length;
      let header;
      if (len < 126) {
        header = Buffer.from([0x81, len]);
      } else if (len < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      socket.write(Buffer.concat([header, payload]));
    } catch (_) {}
  }

  function registerRealtimeClient(accessCode, token, room, player, clientEntry) {
    clearDisconnectTimer(accessCode, token);
    const wasOffline = !player.connected;
    engine.setPlayerConnected(accessCode, token, true);

    let roomClients = sseRooms.get(accessCode);
    if (!roomClients) {
      roomClients = new Set();
      sseRooms.set(accessCode, roomClients);
    }
    roomClients.add(clientEntry);

    // Stuur direct de actuele state naar deze speler
    clientEntry.send('state', {
      room: engine.serializeRoomForPlayer(room, token)
    });

    if (wasOffline) {
      broadcastRoom(accessCode);
    }

    let cleanedUp = false;
    return function onDisconnect() {
      if (cleanedUp) return;
      cleanedUp = true;

      const set = sseRooms.get(accessCode);
      if (set) {
        set.delete(clientEntry);
        if (set.size === 0) {
          sseRooms.delete(accessCode);
        }
      }

      // Check of deze speler nog een andere open verbinding heeft (bijv. na snelle tab-refresh)
      const stillConnected =
        sseRooms.get(accessCode) &&
        Array.from(sseRooms.get(accessCode)).some((c) => c.token === token);

      if (!stillConnected) {
        clearDisconnectTimer(accessCode, token);
        const timer = setTimeout(() => {
          disconnectTimers.delete(`${accessCode}::${token}`);
          const activeSet = sseRooms.get(accessCode);
          const reconnectedMeanwhile =
            activeSet && Array.from(activeSet).some((c) => c.token === token);
          if (!reconnectedMeanwhile) {
            const updated = engine.setPlayerConnected(accessCode, token, false);
            if (updated) {
              broadcastRoom(accessCode);
            }
          }
        }, disconnectGraceMs);
        timer.unref();
        disconnectTimers.set(`${accessCode}::${token}`, timer);
      }
    };
  }

  function broadcastRoom(accessCode) {
    const clients = sseRooms.get(accessCode);
    if (!clients || clients.size === 0) return;
    const room = engine.getRoom(accessCode);
    if (!room) {
      for (const client of clients) {
        client.send('roomClosed', { accessCode });
        client.close();
      }
      sseRooms.delete(accessCode);
      return;
    }

    for (const client of clients) {
      const payload = engine.serializeRoomForPlayer(room, client.token);
      client.send('state', { room: payload });
    }
  }

  function closeTokenConnections(accessCode, targetToken, eventName, payload) {
    clearDisconnectTimer(accessCode, targetToken);
    const clients = sseRooms.get(accessCode);
    if (!clients) return;
    for (const client of Array.from(clients)) {
      if (client.token === targetToken) {
        client.send(eventName, payload);
        clients.delete(client);
        client.close();
      }
    }
  }

  const keepAliveInterval = setInterval(() => {
    for (const clients of sseRooms.values()) {
      for (const client of clients) {
        client.ping();
      }
    }
  }, 15000);
  keepAliveInterval.unref();

  const cleanupInterval = setInterval(() => {
    engine.cleanupExpiredRooms();
    limiter.cleanup();
  }, 10 * 60 * 1000);
  cleanupInterval.unref();

  function serveStaticFile(res, filePath) {
    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Niet gevonden');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
      });
      fs.createReadStream(filePath).pipe(res);
    });
  }

  const handleRequest = async (req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch (_) {
      sendJson(res, 400, { error: 'Ongeldige URL.' });
      return;
    }

    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';
    const clientIp = getClientIp(req, trustProxy);
    const isHttps = trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

    const securityHeaders = buildSecurityHeaders(req, isHttps);
    for (const name of Object.keys(securityHeaders)) {
      res.setHeader(name, securityHeaders[name]);
    }

    function rateLimited(bucketName, { count = true } = {}) {
      const cfg = rateLimits[bucketName];
      if (!cfg) return false;
      const key = `${bucketName}:${clientIp}`;
      const limited = count
        ? limiter.consume(key, cfg.limit, cfg.windowMs)
        : limiter.isLimited(key, cfg.limit, cfg.windowMs);
      if (limited) {
        res.setHeader('Retry-After', String(Math.ceil(cfg.windowMs / 1000)));
        sendJson(res, 429, { error: 'Te veel verzoeken achter elkaar. Probeer het over een paar minuten opnieuw.' });
      }
      return limited;
    }

    function recordFailedRoomLookup() {
      const cfg = rateLimits.failedRoomLookup;
      if (cfg) limiter.hit(`failedRoomLookup:${clientIp}`, cfg.windowMs);
    }

    function recordFailedAdmin() {
      const cfg = rateLimits.failedAdmin;
      if (cfg) limiter.hit(`failedAdmin:${clientIp}`, cfg.windowMs);
    }

    try {
      if (pathname.startsWith('/api/') && rateLimited('api')) return;

      // 1. Config & LAN-informatie
      if (method === 'GET' && pathname === '/api/config') {
        const lanIp = exposeLanOrigin ? getLocalLanIp() : null;
        // Achter de hoofdserver luistert die server, niet deze
        const addr = (options.listeningServer || server).address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : 3000;
        sendJson(res, 200, {
          categories: engine.getCategories(),
          lanOrigin: lanIp ? `http://${lanIp}:${actualPort}` : null
        });
        return;
      }

      // 2. QR-code SVG
      if (method === 'GET' && pathname === '/api/qrcode') {
        if (rateLimited('qrcode')) return;
        const target = parsedUrl.searchParams.get('text') || '';
        if (!target || target.length > 106) {
          sendJson(res, 400, { error: 'Ongeldige of te lange tekst voor QR-code.' });
          return;
        }
        const svg = generateQrSvg(target, { pixelSize: 220 });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(svg);
        return;
      }

      // 3. Sessie controleren / herstellen
      if (method === 'GET' && pathname === '/api/session') {
        const token = parsedUrl.searchParams.get('token') || '';
        const urlCode = (parsedUrl.searchParams.get('accessCode') || '').trim();

        if (urlCode) {
          if (rateLimited('failedRoomLookup', { count: false })) return;
          const targetRoom = engine.getRoom(urlCode);
          if (!targetRoom) {
            recordFailedRoomLookup();
            const otherSession = engine.findSessionByToken(token);
            sendJson(res, 200, {
              foundInUrlRoom: false,
              urlRoomExists: false,
              activeRoom: otherSession
                ? {
                    accessCode: otherSession.room.accessCode,
                    playerName: otherSession.player.name,
                    state: otherSession.room.state
                  }
                : null
            });
            return;
          }

          const playerInUrlRoom = targetRoom.players.find((p) => p.token === token);
          if (playerInUrlRoom) {
            clearDisconnectTimer(targetRoom.accessCode, token);
            engine.setPlayerConnected(targetRoom.accessCode, token, true);
            broadcastRoom(targetRoom.accessCode);
            sendJson(res, 200, {
              foundInUrlRoom: true,
              urlRoomExists: true,
              room: engine.serializeRoomForPlayer(targetRoom, token)
            });
            return;
          }

          sendJson(res, 200, {
            foundInUrlRoom: false,
            urlRoomExists: true,
            accessCode: targetRoom.accessCode
          });
          return;
        }

        // Geen kamercode in URL: kijk of speler een actieve sessie heeft om met 1 klik te hervatten
        const active = engine.findSessionByToken(token);
        sendJson(res, 200, {
          foundInUrlRoom: false,
          activeRoom: active
            ? {
                accessCode: active.room.accessCode,
                playerName: active.player.name,
                state: active.room.state
              }
            : null
        });
        return;
      }

      // 4. Server-Sent Events (SSE) realtime kanaal
      if (method === 'GET' && pathname === '/api/events') {
        const accessCode = (parsedUrl.searchParams.get('accessCode') || '').trim();
        const token = parsedUrl.searchParams.get('token') || '';
        const room = engine.getRoom(accessCode);
        const player = room && room.players.find((p) => p.token === token);

        if (!room || !player) {
          sendJson(res, 404, { error: 'Kamer of speler niet gevonden.' });
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        const clientEntry = {
          token,
          send: (eventName, data) => sendSseEvent(res, eventName, data),
          ping: () => {
            try {
              res.write(': keepalive\n\n');
            } catch (_) {}
          },
          close: () => {
            try {
              res.end();
            } catch (_) {}
          }
        };

        const onDisconnect = registerRealtimeClient(accessCode, token, room, player, clientEntry);
        req.on('close', onDisconnect);
        return;
      }

      // 5. Kamer aanmaken
      if (method === 'POST' && pathname === '/api/rooms/create') {
        if (rateLimited('createRoom')) return;
        const body = await readJsonBody(req);
        const result = engine.createRoom({
          playerName: body.playerName,
          token: body.token
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 6. Kamer binnengaan / bestaande speler terugclaimen
      if (method === 'POST' && pathname === '/api/rooms/join') {
        if (rateLimited('failedRoomLookup', { count: false }) || rateLimited('join')) return;
        const body = await readJsonBody(req);
        if (!engine.getRoom(String(body.accessCode || '').trim())) {
          recordFailedRoomLookup();
        }
        const result = engine.joinRoom({
          accessCode: body.accessCode,
          playerName: body.playerName,
          token: body.token,
          forceReclaim: Boolean(body.forceReclaim)
        });

        if (result.status === 'conflict') {
          sendJson(res, 409, {
            code: result.code,
            existingName: result.existingName,
            error: result.error
          });
          return;
        }
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }

        clearDisconnectTimer(result.room.accessCode, body.token);
        if (result.evictedToken) {
          closeTokenConnections(result.room.accessCode, result.evictedToken, 'evicted', {
            message: 'Je sessie is overgenomen op een ander scherm of na herverbinden.'
          });
        }

        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          reclaimed: Boolean(result.reclaimed),
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 7. Spelernaam aanpassen in dezelfde kamer (zonder kamer te verlaten)
      if (method === 'POST' && pathname === '/api/rooms/rename') {
        const body = await readJsonBody(req);
        const result = engine.renamePlayer({
          accessCode: body.accessCode,
          token: body.token,
          newName: body.newName
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 8. Kamer expliciet verlaten
      if (method === 'POST' && pathname === '/api/rooms/leave') {
        const body = await readJsonBody(req);
        const code = String(body.accessCode || '').trim();
        closeTokenConnections(code, body.token, 'left', {});
        const result = engine.leaveRoom({
          accessCode: code,
          token: body.token
        });
        if (!result.deletedRoom) {
          broadcastRoom(code);
        }
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      // 9. Andere (inactieve) speler uit lobby verwijderen
      if (method === 'POST' && pathname === '/api/rooms/kick') {
        const body = await readJsonBody(req);
        const code = String(body.accessCode || '').trim();
        const result = engine.removePlayerById({
          accessCode: code,
          token: body.token,
          targetPlayerId: body.targetPlayerId
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        if (result.removedPlayer) {
          closeTokenConnections(code, result.removedPlayer.token, 'kicked', {
            message: 'Je bent uit de kamer verwijderd.'
          });
        }
        broadcastRoom(code);
        sendJson(res, 200, {
          room: result.room ? engine.serializeRoomForPlayer(result.room, body.token) : null
        });
        return;
      }

      // 10. Lobby-instellingen (varianten & categorieën) synchroniseren
      if (method === 'POST' && pathname === '/api/rooms/settings') {
        const body = await readJsonBody(req);
        const result = engine.updateLobbySettings({
          accessCode: body.accessCode,
          token: body.token,
          variants: body.variants,
          selectedCategories: body.selectedCategories
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 11. Ronde starten (automatisch woord, zonder Quiz Master)
      if (method === 'POST' && pathname === '/api/rooms/start') {
        const body = await readJsonBody(req);
        const result = engine.startRound({
          accessCode: body.accessCode,
          token: body.token,
          variants: body.variants,
          selectedCategories: body.selectedCategories
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 12. Ronde starten met eigen woord (indiener is deze ronde Quiz Master)
      if (method === 'POST' && pathname === '/api/rooms/start-custom') {
        const body = await readJsonBody(req);
        const result = engine.startCustomWordRound({
          accessCode: body.accessCode,
          token: body.token,
          word: body.word,
          category: body.category,
          variants: body.variants
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 13. Beurt doorgeven aan volgende tekenaar (elke speler in de kamer mag dit bedienen)
      if (method === 'POST' && pathname === '/api/rooms/next-turn') {
        const body = await readJsonBody(req);
        const result = engine.advanceTurn({
          accessCode: body.accessCode,
          token: body.token,
          expectedCurrentPlayerId: body.expectedCurrentPlayerId || null
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        if (result.status === 'ok') {
          broadcastRoom(result.room.accessCode);
        }
        sendJson(res, 200, {
          status: result.status,
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 14. Ronde beëindigen (terug naar dezelfde lobby)
      if (method === 'POST' && pathname === '/api/rooms/end') {
        const body = await readJsonBody(req);
        const result = engine.endRound({
          accessCode: body.accessCode,
          token: body.token
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        broadcastRoom(result.room.accessCode);
        sendJson(res, 200, {
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 14b. Puntentelling na de ronde (toekennen, overslaan of resetten)
      if (
        method === 'POST' &&
        (pathname === '/api/rooms/score' ||
          pathname === '/api/rooms/score-skip' ||
          pathname === '/api/rooms/score-reset')
      ) {
        const body = await readJsonBody(req);
        const base = { accessCode: body.accessCode, token: body.token };
        let result;
        if (pathname === '/api/rooms/score') {
          result = engine.scoreRound({
            ...base,
            roundNumber: body.roundNumber,
            fakeCaught: Boolean(body.fakeCaught),
            correctPlayerIds: body.correctPlayerIds
          });
        } else if (pathname === '/api/rooms/score-skip') {
          result = engine.skipScoring({ ...base, roundNumber: body.roundNumber });
        } else {
          result = engine.resetScores(base);
        }
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        if (result.status === 'ok') {
          broadcastRoom(result.room.accessCode);
        }
        sendJson(res, 200, {
          status: result.status,
          room: engine.serializeRoomForPlayer(result.room, body.token)
        });
        return;
      }

      // 15. Feedback insturen door spelers
      if (method === 'POST' && pathname === '/api/feedback') {
        if (rateLimited('feedback')) return;
        const body = await readJsonBody(req);
        const room = body.accessCode ? engine.getRoom(body.accessCode) : null;
        const result = feedbackStore.addFeedback({
          type: body.type,
          rating: body.rating,
          message: body.message,
          playerName: body.playerName,
          context: {
            view: body.view || null,
            accessCode: room ? room.accessCode : body.accessCode || null,
            roundNumber: room ? room.roundNumber : null,
            category: room && room.word ? room.word.category : null,
            word: room && room.word ? room.word.text : null
          }
        });
        if (result.error) {
          sendJson(res, 400, { error: result.error });
          return;
        }
        sendJson(res, 201, { status: 'ok', id: result.item.id });
        return;
      }

      // 16. Beheerpagina zelf bevat geen gegevens; de pagina vraagt om het wachtwoord
      if ((method === 'GET' || method === 'HEAD') && pathname === '/feedback') {
        serveStaticFile(res, path.join(publicDir, 'feedback.html'));
        return;
      }

      // 17. Inloggen op feedbackbeheer met het wachtwoord (raden wordt per IP afgeremd)
      if (method === 'POST' && pathname === '/api/admin/login') {
        if (rateLimited('failedAdmin', { count: false })) return;
        const body = await readJsonBody(req);
        if (isValidAdminSecret(body && body.password)) {
          sendJson(res, 200, { status: 'ok' });
          return;
        }
        recordFailedAdmin();
        sendJson(res, 401, { error: 'Onjuist wachtwoord.' });
        return;
      }

      // 18. Beheerroutes voor het verwerken van feedback (lokaal, met wachtwoord of met ADMIN_KEY)
      if (pathname.startsWith('/api/admin/feedback')) {
        if (rateLimited('failedAdmin', { count: false })) return;
        if (!isAdminAuthorized(req)) {
          const provided = req.headers['x-admin-key'];
          if (typeof provided === 'string' && provided) {
            recordFailedAdmin();
            sendJson(res, 401, { error: 'Onjuist wachtwoord.' });
            return;
          }
          sendJson(res, 401, { error: 'Vul het wachtwoord in om feedback te beheren.' });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/feedback') {
          const statusFilter = parsedUrl.searchParams.get('status') || null;
          sendJson(res, 200, {
            items: feedbackStore.listFeedback({ status: statusFilter })
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/admin/feedback.csv') {
          const csv = feedbackStore.toCsv();
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="fake-artist-feedback.csv"',
            'Cache-Control': 'no-store'
          });
          res.end(csv);
          return;
        }

        const itemMatch = pathname.match(/^\/api\/admin\/feedback\/([a-zA-Z0-9_]+)$/);
        if (itemMatch) {
          const itemId = itemMatch[1];
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const result = feedbackStore.updateStatus(itemId, body.status);
            if (result.error) {
              sendJson(res, 400, { error: result.error });
              return;
            }
            sendJson(res, 200, result);
            return;
          }
          if (method === 'DELETE') {
            const result = feedbackStore.deleteFeedback(itemId);
            if (result.error) {
              sendJson(res, 404, { error: result.error });
              return;
            }
            sendJson(res, 200, result);
            return;
          }
        }
      }

      // 17. SPA-routes: startpagina '/' of '/fake-artist' en directe kamerlink '/12345'
      if (
        method === 'GET' &&
        (pathname === '/' || pathname === '/fake-artist' || pathname === '/fake-artist/' || /^\/\d{5}\/?$/.test(pathname))
      ) {
        serveStaticFile(res, path.join(publicDir, 'index.html'));
        return;
      }

      // 18. Statische bestanden uit /public
      if (method === 'GET' || method === 'HEAD') {
        const safeRel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
        const resolved = path.resolve(publicDir, '.' + safeRel);
        if (!resolved.startsWith(path.resolve(publicDir))) {
          res.writeHead(403);
          res.end('Verboden');
          return;
        }
        serveStaticFile(res, resolved);
        return;
      }

      sendJson(res, 404, { error: 'Route niet gevonden.' });
    } catch (err) {
      console.error('[Server] Fout bij verwerken verzoek:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Interne serverfout.' });
      }
    }
  };

  // WebSocket realtime kanaal (/api/ws) naast SSE, zodat 6+ tabbladen in één browserprofiel nooit vastlopen
  const handleUpgrade = (req, socket, head) => {
    socket.on('error', () => {});

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch (_) {
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== '/api/ws') {
      socket.destroy();
      return;
    }

    const upgradeHeader = (req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !wsKey) {
      socket.destroy();
      return;
    }

    const accessCode = (parsedUrl.searchParams.get('accessCode') || '').trim();
    const token = parsedUrl.searchParams.get('token') || '';
    const room = engine.getRoom(accessCode);
    const player = room && room.players.find((p) => p.token === token);

    if (!room || !player) {
      try {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      } catch (_) {}
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
      );
      socket.setNoDelay(true);
    } catch (_) {
      socket.destroy();
      return;
    }

    const clientEntry = {
      token,
      send: (eventName, data) => sendWsEvent(socket, eventName, data),
      ping: () => {
        try {
          socket.write(Buffer.from([0x89, 0x00]));
        } catch (_) {}
      },
      close: () => {
        try {
          socket.end(Buffer.from([0x88, 0x00]));
        } catch (_) {
          socket.destroy();
        }
      }
    };

    const onDisconnect = registerRealtimeClient(accessCode, token, room, player, clientEntry);

    let rxBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    function processFrames() {
      while (rxBuf.length >= 2) {
        const first = rxBuf[0];
        const second = rxBuf[1];
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          const bigLen = rxBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(1024 * 1024)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskBytes = masked ? 4 : 0;
        if (rxBuf.length < offset + maskBytes + payloadLen) return;

        const frameEnd = offset + maskBytes + payloadLen;
        let payload = rxBuf.subarray(offset + maskBytes, frameEnd);
        if (masked && payloadLen > 0) {
          const mask = rxBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ mask[i & 3];
          }
          payload = unmasked;
        }
        rxBuf = rxBuf.subarray(frameEnd);

        if (opcode === 0x08) {
          clientEntry.close();
          return;
        } else if (opcode === 0x09 && payload.length <= 125) {
          try {
            socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
          } catch (_) {}
        }
      }
    }

    if (rxBuf.length > 0) {
      processFrames();
    }

    socket.on('data', (chunk) => {
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
      processFrames();
    });

    socket.on('close', onDisconnect);
  };

  const shutdown = () => {
    clearInterval(keepAliveInterval);
    clearInterval(cleanupInterval);
    for (const timer of disconnectTimers.values()) {
      clearTimeout(timer);
    }
    disconnectTimers.clear();
    for (const clients of sseRooms.values()) {
      for (const client of clients) {
        client.close();
      }
    }
    sseRooms.clear();
  };

  const server = http.createServer(handleRequest);
  server.on('upgrade', handleUpgrade);
  server.on('close', shutdown);

  return { server, engine, feedbackStore, handleRequest, handleUpgrade, shutdown };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createAppServer();

  server.listen(port, host, () => {
    const lanIp = getLocalLanIp();
    console.log('');
    console.log('====================================================');
    console.log('  Fake Artist draait!');
    console.log('====================================================');
    console.log(`  Lokaal op deze pc:       http://localhost:${port}`);
    if (lanIp) {
      console.log(`  Telefoons op je wifi:    http://${lanIp}:${port}`);
    }
    console.log(`  Feedback beheren:        http://localhost:${port}/feedback`);
    console.log('====================================================');
    console.log('');
  });
}

module.exports = { createAppServer };
