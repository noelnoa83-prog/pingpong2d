const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = process.env.PORT || 3000;

// Medidas do jogo (iguais às do Index.html)
const W = 800, H = 500;
const PADDLE_W = 12, PADDLE_H = 90, PADDLE_X = 20;
const BALL = 10;
const PADDLE_SPEED = 520;               // pixels por segundo
const START_SPEED = 360, MAX_SPEED = 800;
const WIN_SCORE = 7;
const TICK = 1000 / 60;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url !== '/' && url !== '/Index.html') {
    res.writeHead(404);
    return res.end('Não encontrado');
  }
  fs.readFile(path.join(__dirname, 'Index.html'), (err, data) => {
    if (err) {
      res.writeHead(500);
      return res.end('Erro ao carregar o jogo');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 1024 });
const rooms = new Map();

function send(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg) {
  room.players.forEach((p) => send(p, msg));
}

function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O e 1/I
  let code;
  do {
    code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function resetBall(room, direction) {
  const angle = (Math.random() - 0.5) * (Math.PI / 3);
  room.ball = {
    x: W / 2,
    y: H / 2,
    vx: Math.cos(angle) * START_SPEED * direction,
    vy: Math.sin(angle) * START_SPEED,
  };
  room.wait = 1; // pausa de 1 segundo antes do saque
}

function startMatch(room) {
  room.paddles = [H / 2, H / 2];
  room.targets = [H / 2, H / 2];
  room.score = [0, 0];
  room.winner = null;
  resetBall(room, Math.random() < 0.5 ? -1 : 1);

  clearInterval(room.loop);
  let last = Date.now();
  room.loop = setInterval(() => {
    const now = Date.now();
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    update(room, dt);
    broadcast(room, {
      type: 'state',
      ball: { x: room.ball.x, y: room.ball.y },
      paddles: room.paddles,
      score: room.score,
      winner: room.winner,
    });
    if (room.winner !== null) clearInterval(room.loop);
  }, TICK);
}

function update(room, dt) {
  // Raquetes seguem a posição pedida, com velocidade limitada
  for (let i = 0; i < 2; i++) {
    const diff = room.targets[i] - room.paddles[i];
    const step = PADDLE_SPEED * dt;
    room.paddles[i] += Math.max(-step, Math.min(step, diff));
  }

  if (room.wait > 0) {
    room.wait -= dt;
    return;
  }

  const b = room.ball;
  const prevX = b.x;
  b.x += b.vx * dt;
  b.y += b.vy * dt;

  // Parede de cima e de baixo
  if (b.y < BALL / 2) { b.y = BALL / 2; b.vy = Math.abs(b.vy); }
  if (b.y > H - BALL / 2) { b.y = H - BALL / 2; b.vy = -Math.abs(b.vy); }

  // Colisão com as raquetes
  const side = b.vx < 0 ? 0 : 1;
  const face = side === 0 ? PADDLE_X + PADDLE_W + BALL / 2 : W - PADDLE_X - PADDLE_W - BALL / 2;
  const crossed = side === 0 ? prevX >= face && b.x <= face : prevX <= face && b.x >= face;
  const offset = b.y - room.paddles[side];

  if (crossed && Math.abs(offset) <= PADDLE_H / 2 + BALL / 2) {
    const angle = (offset / (PADDLE_H / 2 + BALL / 2)) * (Math.PI / 3);
    const speed = Math.min(Math.hypot(b.vx, b.vy) * 1.06, MAX_SPEED);
    b.x = face;
    b.vx = Math.cos(angle) * speed * (side === 0 ? 1 : -1);
    b.vy = Math.sin(angle) * speed;
  }

  // Ponto
  if (b.x < 0 || b.x > W) {
    const scorer = b.x < 0 ? 1 : 0;
    room.score[scorer]++;
    if (room.score[scorer] >= WIN_SCORE) {
      room.winner = scorer;
      b.x = W / 2;
      b.y = H / 2;
    } else {
      resetBall(room, scorer === 0 ? 1 : -1);
    }
  }
}

function leaveRoom(ws) {
  const room = rooms.get(ws.code);
  ws.code = null;
  if (!room) return;
  clearInterval(room.loop);
  rooms.delete(room.code);
  room.players.forEach((p) => {
    if (p !== ws) {
      p.code = null;
      send(p, { type: 'opponent_left' });
    }
  });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => {});

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'create') {
      leaveRoom(ws);
      const code = newCode();
      rooms.set(code, { code, players: [ws], rematch: new Set() });
      ws.code = code;
      ws.index = 0;
      send(ws, { type: 'created', code });
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) return send(ws, { type: 'error', message: 'Sala não encontrada.' });
      if (room.players.length >= 2) return send(ws, { type: 'error', message: 'Sala cheia.' });
      leaveRoom(ws);
      room.players.push(ws);
      ws.code = code;
      ws.index = 1;
      room.players.forEach((p, i) => send(p, { type: 'start', player: i, code }));
      startMatch(room);
      return;
    }

    const room = rooms.get(ws.code);
    if (!room || room.players.length < 2) return;

    if (msg.type === 'move' && Number.isFinite(msg.y)) {
      room.targets[ws.index] = Math.max(PADDLE_H / 2, Math.min(H - PADDLE_H / 2, msg.y));
    }

    if (msg.type === 'rematch' && room.winner !== null) {
      room.rematch.add(ws.index);
      if (room.rematch.size === 2) {
        room.rematch.clear();
        room.players.forEach((p, i) => send(p, { type: 'start', player: i, code: room.code }));
        startMatch(room);
      }
    }
  });

  ws.on('close', () => leaveRoom(ws));
});

// Derruba conexões mortas (ex.: celular que perdeu o sinal)
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 15000);

server.listen(PORT, () => console.log(`Ping pong rodando em http://localhost:${PORT}`));
