const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const SLEEP_GRACE_MS = 10 * 60 * 1000; // 10 minutes before expiring an all-offline room

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const roomTimers = new Map();

function normalizeCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 20);
}

function makeToken() {
  return crypto.randomBytes(8).toString('hex');
}

function pushChat(room, sender, text) {
  room.chat.push({
    sender: String(sender || 'SYS').slice(0, 16),
    text: String(text || '').slice(0, 240),
    t: Date.now()
  });
  if (room.chat.length > 30) {
    room.chat.splice(0, room.chat.length - 30);
  }
}

function clearRoomTimer(code) {
  const timer = roomTimers.get(code);
  if (timer) {
    clearTimeout(timer);
    roomTimers.delete(code);
  }
}

function getOrCreateRoom(rawCode) {
  const code = normalizeCode(rawCode);
  if (!code) return null;

  if (!rooms.has(code)) {
    rooms.set(code, {
      code,
      players: [],
      started: false,
      currentTurnId: null,
      pendingAttack: null,
      chat: []
    });
  }
  clearRoomTimer(code);
  return rooms.get(code);
}

function listRoomsSummary() {
  const list = [];
  for (const [code, room] of rooms.entries()) {
    if (room.players.length === 0) continue;
    const connected = room.players.filter(p => p.connected).length;
    list.push({
      code,
      players: room.players.length,
      connected,
      started: room.started,
      sleeping: connected === 0
    });
  }
  list.sort((a, b) => a.code.localeCompare(b.code));
  return list;
}

function serializeRoom(room) {
  return {
    roomCode: room.code,
    started: room.started,
    currentTurnId: room.currentTurnId,
    pendingAttack: room.pendingAttack,
    players: room.players.map(p => ({
      token: p.token,
      pid: p.pid,
      hp: p.hp,
      alive: p.alive,
      atkPenalty: p.atkPenalty,
      defPenalty: p.defPenalty,
      connected: p.connected,
      ready: Boolean(p.ready),
      initiative: p.initiative ?? null
    })),
    chat: room.chat,
    lobbies: listRoomsSummary()
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('state', serializeRoom(room));
  io.emit('lobby_list', listRoomsSummary());
}

function nextPid(room) {
  const used = new Set(room.players.map(p => p.pid));
  let i = 1;
  while (used.has(`P${i}`)) i += 1;
  return `P${i}`;
}

function getAlivePlayers(room) {
  return room.players.filter(p => p.connected && p.alive && p.hp > 0);
}

function scheduleEmptyRoomCleanup(code) {
  const room = rooms.get(code);
  if (!room) return;
  const connectedCount = room.players.filter(p => p.connected).length;
  if (connectedCount > 0) {
    clearRoomTimer(code);
    return;
  }
  if (roomTimers.has(code)) return;

  const timer = setTimeout(() => {
    roomTimers.delete(code);
    const current = rooms.get(code);
    if (!current) return;
    if (current.players.filter(p => p.connected).length === 0) {
      rooms.delete(code);
      io.to(code).emit('room_closed', { roomCode: code, reason: 'expired' });
      io.emit('lobby_list', listRoomsSummary());
    }
  }, SLEEP_GRACE_MS);

  roomTimers.set(code, timer);
}

function markPlayerOffline(code, { token, socketId } = {}) {
  const room = rooms.get(code);
  if (!room) return null;

  const player = room.players.find(p =>
    (token && p.token === token) || (socketId && p.socketId === socketId)
  );
  if (!player) return null;

  player.connected = false;
  player.socketId = null;
  pushChat(room, 'SYS', `${player.pid} went to sleep (state preserved).`);
  broadcastRoom(room);
  scheduleEmptyRoomCleanup(code);
  return player;
}

function removePlayerFromRoom(code, { token, socketId } = {}, reason = 'left', silent = false) {
  const room = rooms.get(code);
  if (!room) return null;

  const idx = room.players.findIndex(p =>
    (token && p.token === token) || (socketId && p.socketId === socketId)
  );
  if (idx === -1) return null;

  const [removed] = room.players.splice(idx, 1);

  if (
    room.pendingAttack &&
    (room.pendingAttack.attackerToken === removed.token || room.pendingAttack.targetToken === removed.token)
  ) {
    room.pendingAttack = null;
  }

  const remainingPlayers = room.players;
  const remainingConnected = remainingPlayers.filter(p => p.connected);

  if (remainingPlayers.length === 0) {
    clearRoomTimer(code);
    rooms.delete(code);
    io.to(code).emit('room_closed', { roomCode: code, reason: 'empty' });
    io.to(code).emit('state', {
      roomCode: code,
      started: false,
      currentTurnId: null,
      pendingAttack: null,
      players: [],
      chat: [],
      lobbies: listRoomsSummary()
    });
    io.emit('lobby_list', listRoomsSummary());
    return removed;
  }

  if (room.started && remainingPlayers.length < 2) {
    room.started = false;
    room.currentTurnId = null;
    room.pendingAttack = null;
    for (const p of room.players) {
      p.hp = 50;
      p.alive = true;
      p.atkPenalty = 0;
      p.defPenalty = 0;
      p.ready = false;
      p.initiative = null;
    }
    pushChat(room, 'SYS', `${removed.pid} ${reason} ${code} — match ended, waiting for another player.`);
  } else if (!silent) {
    pushChat(room, 'SYS', `${removed.pid} ${reason} ${code}.`);
    if (room.started && room.currentTurnId === removed.token) {
      const alive = getAlivePlayers(room);
      room.currentTurnId = alive.length ? alive[0].token : null;
    }
  }

  if (remainingConnected.length === 0) {
    scheduleEmptyRoomCleanup(code);
  } else {
    clearRoomTimer(code);
  }

  broadcastRoom(room);
  return removed;
}

function removePlayerFromAllOtherRooms(keepCode, token, socketId) {
  for (const [code, room] of rooms.entries()) {
    if (code === keepCode) continue;
    const hadPlayer = room.players.some(p =>
      (token && p.token === token) || (socketId && p.socketId === socketId)
    );
    if (hadPlayer) {
      io.sockets.sockets.get(socketId)?.leave(code);
      removePlayerFromRoom(code, { token, socketId }, 'switched from');
    }
  }
}

function rollD20() {
  return Math.floor(Math.random() * 20) + 1;
}

function handleJoin(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || payload.room || payload.code);
  if (!code) {
    socket.emit('error_msg', 'Invalid lobby name.');
    return;
  }

  const cleanToken = typeof payload.token === 'string' && payload.token.trim()
    ? payload.token.trim().slice(0, 32)
    : makeToken();

  for (const r of socket.rooms) {
    if (r !== socket.id && r !== code) {
      socket.leave(r);
    }
  }

  removePlayerFromAllOtherRooms(code, cleanToken, socket.id);

  const room = getOrCreateRoom(code);
  socket.join(code);
  socket.data.roomCode = code;
  socket.data.token = cleanToken;

  let player = room.players.find(p => p.token === cleanToken);
  const isNew = !player;

  if (isNew) {
    player = {
      token: cleanToken,
      pid: nextPid(room),
      hp: 50,
      alive: true,
      atkPenalty: 0,
      defPenalty: 0,
      connected: true,
      ready: false,
      initiative: null,
      socketId: socket.id
    };
    room.players.push(player);
  } else {
    player.socketId = socket.id;
    player.connected = true;
  }

  socket.emit('assigned_id', {
    token: player.token,
    pid: player.pid,
    roomCode: code
  });

  if (isNew) {
    pushChat(room, 'SYS', `${player.pid} joined ${code}.`);
  } else {
    pushChat(room, 'SYS', `${player.pid} reconnected to ${code}.`);
  }

  broadcastRoom(room);
}

function handleLeave(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const token = payload.token || socket.data.token;
  if (code) {
    socket.leave(code);
    removePlayerFromRoom(code, { token, socketId: socket.id }, 'left');
  }
  socket.data.roomCode = null;
  socket.emit('lobby_list', listRoomsSummary());
}

function handleRollInitiative(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const token = payload.token || socket.data.token;
  const room = rooms.get(code);
  if (!room || room.started) return;

  const player = room.players.find(p => p.token === token && p.connected);
  if (!player) return;

  if (!player.ready) {
    player.initiative = rollD20();
    player.ready = true;
    pushChat(room, 'SYS', `${player.pid} rolled ${player.initiative} for initiative.`);
  }

  const connected = room.players.filter(p => p.connected);
  if (connected.length >= 2 && connected.every(p => p.ready)) {
    room.players.sort((a, b) => (b.initiative ?? 0) - (a.initiative ?? 0));
    room.started = true;
    room.pendingAttack = null;
    for (const p of room.players) {
      p.hp = 50;
      p.alive = p.connected;
      p.atkPenalty = 0;
      p.defPenalty = 0;
    }
    const ordered = room.players.filter(p => p.connected);
    room.currentTurnId = ordered[0].token;
    const orderText = ordered.map(p => `${p.pid}(${p.initiative})`).join(' -> ');
    pushChat(room, 'SYS', `Initiative set: ${orderText}. ${ordered[0].pid}'s turn!`);
  }

  broadcastRoom(room);
}

function handleStart(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const room = rooms.get(code);
  if (!room) return;

  const connected = room.players.filter(p => p.connected);
  if (connected.length < 2) {
    socket.emit('error_msg', 'Need at least 2 players to start.');
    return;
  }

  room.started = true;
  room.pendingAttack = null;
  for (const p of room.players) {
    p.hp = 50;
    p.alive = p.connected;
    p.atkPenalty = 0;
    p.defPenalty = 0;
    p.ready = true;
  }
  room.currentTurnId = connected[0].token;
  pushChat(room, 'SYS', `Match initiated in ${code}! ${connected[0].pid}'s turn.`);
  broadcastRoom(room);
}

function handleAttack(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const token = payload.token || socket.data.token;
  const room = rooms.get(code);
  if (!room || !room.started || room.pendingAttack) return;
  if (room.currentTurnId !== token) {
    socket.emit('error_msg', 'Not your turn.');
    return;
  }

  const attacker = room.players.find(p => p.token === token && p.connected && p.alive);
  if (!attacker) return;

  const targets = room.players.filter(p => p.token !== token && p.connected && p.alive && p.hp > 0);
  if (!targets.length) return;

  const target = (payload.targetToken && targets.find(t => t.token === payload.targetToken)) || targets[0];
  const rawRoll = rollD20();
  const dmg = Math.max(1, rawRoll - attacker.atkPenalty);

  room.pendingAttack = {
    attackerToken: attacker.token,
    attackerPid: attacker.pid,
    targetToken: target.token,
    targetPid: target.pid,
    dmg,
    rawRoll
  };

  pushChat(room, 'SYS', `${attacker.pid} rolled ${rawRoll} (DMG ${dmg}) against ${target.pid}!`);
  broadcastRoom(room);
}

function handleDefend(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const token = payload.token || socket.data.token;
  const room = rooms.get(code);
  if (!room || !room.started || !room.pendingAttack) return;
  if (room.pendingAttack.targetToken !== token) {
    socket.emit('error_msg', 'No incoming attack for you to defend.');
    return;
  }

  const atk = room.pendingAttack;
  const defender = room.players.find(p => p.token === token);
  if (!defender) return;

  const defRoll = rollD20();
  const reduced = Math.max(0, atk.dmg - Math.floor(defRoll / 2) + defender.defPenalty);
  defender.hp = Math.max(0, defender.hp - reduced);
  if (defender.hp === 0) defender.alive = false;

  pushChat(room, 'SYS', `${defender.pid} rolled DEF ${defRoll}, took ${reduced} DMG (${defender.hp} HP left).`);
  room.pendingAttack = null;

  const alive = getAlivePlayers(room);
  if (alive.length <= 1) {
    const winner = alive[0] ? alive[0].pid : 'NONE';
    room.started = false;
    room.currentTurnId = null;
    for (const p of room.players) {
      p.ready = false;
      p.initiative = null;
    }
    pushChat(room, 'SYS', `Match over — winner: ${winner}!`);
    broadcastRoom(room);
    io.to(code).emit('game_over', { winner });
    return;
  }

  const idx = alive.findIndex(p => p.token === atk.attackerToken);
  const next = alive[(idx + 1) % alive.length] || alive[0];
  room.currentTurnId = next.token;
  broadcastRoom(room);
}

function handleChat(socket, payload = {}) {
  const code = normalizeCode(payload.roomCode || socket.data.roomCode);
  const token = payload.token || socket.data.token;
  const text = String(payload.text || '').trim();
  if (!code || !text) return;

  const room = rooms.get(code);
  if (!room) return;

  const player = room.players.find(p => p.token === token);
  const sender = player ? player.pid : 'GUEST';
  pushChat(room, sender, text);
  broadcastRoom(room);
}

io.on('connection', (socket) => {
  socket.emit('lobby_list', listRoomsSummary());
  socket.on('hazard_hit', (payload = {}) => {
    const code = normalizeCode(payload.roomCode || socket.data.roomCode);
    const token = payload.token || socket.data.token;
    const room = rooms.get(code);
    if (!room) return;
    const player = room.players.find(p => p.token === token);
    if (!player) return;

    const tile = payload.tile;
    const col = Number(payload.col);
    const row = Number(payload.row);

    if (tile === 'A') {
      player.atkPenalty += 1;
      pushChat(room, 'SYS', `${player.pid} hit HAZARD A at (${col},${row})! ATK PEN -${player.atkPenalty}.`);
    } else if (tile === 'D') {
      player.defPenalty += 1;
      pushChat(room, 'SYS', `${player.pid} hit HAZARD D at (${col},${row})! DEF PEN -${player.defPenalty}.`);
    } else if (tile === 'H') {
      player.hp = 0;
      player.alive = false;
      pushChat(room, 'SYS', `${player.pid} hit HAZARD H at (${col},${row}) — INSTA GAME OVER!`);
      const alive = getAlivePlayers(room);
      if (alive.length <= 1) {
        const winner = alive[0] ? alive[0].pid : 'NONE';
        room.started = false;
        room.currentTurnId = null;
        room.pendingAttack = null;
        for (const p of room.players) { p.ready = false; p.initiative = null; }
        pushChat(room, 'SYS', `Match over — winner: ${winner}!`);
        broadcastRoom(room);
        io.to(code).emit('game_over', { winner });
        return;
      }
    }
    broadcastRoom(room);
  });
  socket.on('join_room', (payload) => handleJoin(socket, payload));
  socket.on('join', (payload) => handleJoin(socket, payload));

  socket.on('leave_lobby', (payload) => handleLeave(socket, payload));
  socket.on('leave', (payload) => handleLeave(socket, payload));

  socket.on('roll_initiative', (payload) => handleRollInitiative(socket, payload));
  socket.on('start_game', (payload) => handleStart(socket, payload));
  socket.on('start', (payload) => handleStart(socket, payload));

  socket.on('attack', (payload) => handleAttack(socket, payload));
  socket.on('defend', (payload) => handleDefend(socket, payload));
  socket.on('chat', (payload) => handleChat(socket, payload));

  socket.on('disconnect', () => {
    const code = socket.data.roomCode;
    const token = socket.data.token;
    if (code) {
      markPlayerOffline(code, { token, socketId: socket.id });
    } else {
      for (const [roomCode, room] of rooms.entries()) {
        if (room.players.some(p => p.socketId === socket.id)) {
          markPlayerOffline(roomCode, { socketId: socket.id });
        }
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`DiceBattle server listening on port ${PORT}`);
});
