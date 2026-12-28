const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

const rooms = new Map();
const GRACE_MS = 25000;

function generateCritGrid() {
  const cells = Array.from({ length: 36 }, () => ({ type: '.', hit: false }));
  const place = (type, count) => {
    let placed = 0;
    while (placed < count) {
      const r = Math.floor(Math.random() * 36);
      if (cells[r].type === '.') {
        cells[r].type = type;
        placed++;
      }
    }
  };
  place('A', 4);
  place('D', 4);
  place('H', 1);
  return cells;
}

function getOrCreateRoom(code) {
  const clean = (code || 'LOBBY1').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 10) || 'LOBBY1';
  if (!rooms.has(clean)) {
    rooms.set(clean, {
      code: clean,
      started: false,
      players: [], // { token, socketId, pid, hp, atkPenalty, defPenalty, alive, connected, grid, dropTimer }
      turnOrder: [],
      currentTurnIdx: 0,
      pendingAttack: null,
      chat: []
    });
  }
  return rooms.get(clean);
}

function getAlive(room) {
  return room.players.filter(p => p.alive);
}

function nextSlotLabel(room) {
  let n = 1;
  while (room.players.some(p => p.pid === `P${n}`)) n++;
  return `P${n}`;
}

function pushChat(room, sender, text) {
  const msg = String(text || '').trim().slice(0, 140);
  if (!msg) return;
  room.chat.push({ sender, text: msg, t: Date.now() });
  if (room.chat.length > 30) room.chat.shift();
} 
function listRoomsSummary() {
  return Array.from(rooms.values()).map(r => ({
    code: r.code,
    started: r.started,
    players: r.players.length,
    connected: r.players.filter(p => p.connected).length
  }));
}
function removePlayerFromRoom(roomCode, { token, socketId } = {}, reason = 'left') {
  const room = rooms.get(roomCode);
  if (!room) return;

  const before = room.players.length;
  room.players = room.players.filter(p =>
    (token ? p.token !== token : true) &&
    (socketId ? p.socketId !== socketId : true)
  );

  if (room.players.length === before) return;

  if (room.started && room.players.filter(p => p.connected).length < 2) {
    room.started = false;
    room.pendingAttack = null;
    room.currentTurnIdx = 0;
    pushChat(room, 'SYS', 'Match ended — waiting for another player.');
  } else {
    pushChat(room, 'SYS', `A player ${reason} ${roomCode}.`);
  }

  broadcastRoom(room);
  io.emit('lobby_list', listRoomsSummary());
}
function broadcastRoom(room) {
  io.to(room.code).emit('state', {
    roomCode: room.code,
    started: room.started,
    players: room.players.map(p => ({
      token: p.token,
      pid: p.pid,
      hp: p.hp,
      atkPenalty: p.atkPenalty,
      defPenalty: p.defPenalty,
      alive: p.alive,
      connected: p.connected
    })),
    currentTurnId: room.started ? room.turnOrder[room.currentTurnIdx] : null,
    pendingAttack: room.pendingAttack,
    chat: room.chat,
    lobbies: listRoomsSummary()
  });
}

function advanceTurn(room) {
  const alive = getAlive(room);
  if (alive.length <= 1) {
    const winner = alive[0] ? alive[0].pid : 'NONE';
    io.to(room.code).emit('game_over', { winner });
    room.started = false;
    room.pendingAttack = null;
    broadcastRoom(room);
    return;
  }
  let guard = 0;
  do {
    room.currentTurnIdx = (room.currentTurnIdx + 1) % room.turnOrder.length;
    guard++;
  } while (!room.players.find(p => p.token === room.turnOrder[room.currentTurnIdx])?.alive && guard <= room.turnOrder.length);
  room.pendingAttack = null;
  broadcastRoom(room);
}

function removePlayerAndSplitHp(room, token, reason) {
  const idx = room.players.findIndex(p => p.token === token);
  if (idx === -1) return;
  const dropped = room.players[idx];
  if (dropped.dropTimer) clearTimeout(dropped.dropTimer);
  room.players.splice(idx, 1);

  if (room.started && dropped.alive && dropped.hp > 0) {
    const alive = getAlive(room);
    if (alive.length > 0) {
      const share = Math.floor(dropped.hp / alive.length);
      const rem = dropped.hp % alive.length;
      alive.forEach(p => { p.hp += share; });
      if (rem > 0) alive[Math.floor(Math.random() * alive.length)].hp += rem;
    }
  }

  pushChat(room, 'SYS', `${dropped.pid} ${reason}.`);

  const wasTurn = room.started && room.turnOrder[room.currentTurnIdx] === token;
  room.turnOrder = room.turnOrder.filter(t => t !== token);
  if (room.pendingAttack && (room.pendingAttack.attackerId === token || room.pendingAttack.defenderId === token)) {
    room.pendingAttack = null;
  }

  if (room.players.length === 0) {
    rooms.delete(room.code);
    return;
  }

  if (wasTurn) {
    if (room.currentTurnIdx >= room.turnOrder.length) room.currentTurnIdx = 0;
    advanceTurn(room);
  } else {
    if (room.currentTurnIdx >= room.turnOrder.length) room.currentTurnIdx = 0;
    broadcastRoom(room);
  }
}

io.on('connection', (socket) => {
  socket.emit('lobby_list', listRoomsSummary());
  let currentRoomCode = null;
  let currentToken = null;

  socket.on('join_room', ({ roomCode, token }) => {
    const room = getOrCreateRoom(roomCode);
    const cleanToken = String(token || socket.id).slice(0, 32);
    for (const [otherCode, otherRoom] of rooms.entries()) {
  if (otherCode !== room.code) {
    removePlayerFromRoom(otherCode, { token: cleanToken }, 'switched from');
    socket.leave(otherCode);
  }
}
    if (currentRoomCode && currentRoom.code !== room.code) {
      socket.leave(currentRoomCode);
    }

    currentRoomCode = room.code;
    currentToken = cleanToken;
    socket.join(room.code);

    let player = room.players.find(p => p.token === cleanToken);
    if (player) {
      if (player.dropTimer) {
        clearTimeout(player.dropTimer);
        player.dropTimer = null;
      }
      player.socketId = socket.id;
      player.connected = true;
      pushChat(room, 'SYS', `${player.pid} reconnected.`);
    } else {
      player = {
        token: cleanToken,
        socketId: socket.id,
        pid: nextSlotLabel(room),
        hp: 50,
        atkPenalty: 0,
        defPenalty: 0,
        alive: true,
        connected: true,
        grid: generateCritGrid(),
        dropTimer: null
      };
      room.players.push(player);
      pushChat(room, 'SYS', `${player.pid} joined ${room.code}.`);
    }

    socket.emit('assigned_id', { token: player.token, pid: player.pid, roomCode: room.code });
    broadcastRoom(room);
  });

  socket.on('chat', (text) => {
    if (!currentRoomCode || !currentToken) return;
    const room = rooms.get(currentRoomCode);
    if (!room) return;
    const player = room.players.find(p => p.token === currentToken);
    if (!player) return;
    pushChat(room, player.pid, text);
    broadcastRoom(room);
  });

  socket.on('leave_lobby', () => {
    if (!currentRoomCode || !currentToken) return;
    const room = rooms.get(currentRoomCode);
    if (!room) return;
    socket.leave(room.code);
    removePlayerAndSplitHp(room, currentToken, 'left');
    currentRoomCode = null;
    currentToken = null;
  });

  socket.on('start_game', () => {
    if (!currentRoomCode) return;
    const room = rooms.get(currentRoomCode);
    if (!room || room.players.length < 2) return;
    room.started = true;
    room.pendingAttack = null;
    room.players.forEach(p => {
      p.hp = 50;
      p.atkPenalty = 0;
      p.defPenalty = 0;
      p.alive = true;
      p.grid = generateCritGrid();
    });
    room.turnOrder = room.players.map(p => p.token).sort(() => Math.random() - 0.5);
    room.currentTurnIdx = 0;
    pushChat(room, 'SYS', 'Match initiated.');
    broadcastRoom(room);
  });

  socket.on('attack', ({ targetId }) => {
    if (!currentRoomCode || !currentToken) return;
    const room = rooms.get(currentRoomCode);
    if (!room || !room.started || room.pendingAttack) return;
    if (room.turnOrder[room.currentTurnIdx] !== currentToken) return;

    const attacker = room.players.find(p => p.token === currentToken);
    const defender = room.players.find(p => p.token === targetId);
    if (!attacker || !defender || !defender.alive) return;

    const rawRoll = Math.floor(Math.random() * 20) + 1;
    const atkRoll = Math.max(1, rawRoll - attacker.atkPenalty);

    room.pendingAttack = {
      attackerId: attacker.token,
      attackerPid: attacker.pid,
      defenderId: defender.token,
      defenderPid: defender.pid,
      atkRoll
    };
    io.to(room.code).emit('attack_rolled', room.pendingAttack);
    broadcastRoom(room);
  });

  socket.on('defend', () => {
    if (!currentRoomCode || !currentToken) return;
    const room = rooms.get(currentRoomCode);
    if (!room || !room.pendingAttack || room.pendingAttack.defenderId !== currentToken) return;

    const { attackerId, defenderId, atkRoll } = room.pendingAttack;
    const attacker = room.players.find(p => p.token === attackerId);
    const defender = room.players.find(p => p.token === defenderId);
    if (!attacker || !defender) return;

    const rawDef = Math.floor(Math.random() * 20) + 1;
    const defRoll = Math.max(1, rawDef - defender.defPenalty);
    const diff = atkRoll - defRoll;

    let crit = null;
    if (diff > 0) {
      defender.hp = Math.max(0, defender.hp - diff);
      if (defender.hp <= 0) {
        defender.alive = false;
      } else if (diff > 5) {
        const col = Math.floor(Math.random() * 6);
        const row = Math.floor(Math.random() * 6);
        const idx = row * 6 + col;
        const cell = defender.grid[idx];
        let effect = 'MISS';
        if (cell.hit) {
          effect = 'SPENT';
        } else {
          cell.hit = true;
          if (cell.type === 'A') {
            defender.atkPenalty = Math.min(4, defender.atkPenalty + 1);
            effect = 'ATK-1';
          } else if (cell.type === 'D') {
            defender.defPenalty = Math.min(4, defender.defPenalty + 1);
            effect = 'DEF-1';
          } else if (cell.type === 'H') {
            defender.hp = 0;
            defender.alive = false;
            effect = 'KILL';
          }
        }
        crit = { col, row, idx, effect, grid: defender.grid };
      }
    }

    io.to(room.code).emit('combat_result', {
      attackerPid: attacker.pid,
      defenderPid: defender.pid,
      atkRoll,
      defRoll,
      diff,
      crit
    });

    setTimeout(() => {
      if (rooms.has(room.code)) advanceTurn(room);
    }, crit ? 5200 : 2800);
  });

  socket.on('disconnect', () => {
    if (!currentRoomCode || !currentToken) return;
    const room = rooms.get(currentRoomCode);
    if (!room) return;
    const player = room.players.find(p => p.token === currentToken);
    if (!player) return;

    player.connected = false;
    broadcastRoom(room);

    player.dropTimer = setTimeout(() => {
      if (!rooms.has(room.code)) return;
      const stillThere = room.players.find(p => p.token === currentToken);
      if (stillThere && !stillThere.connected) {
        removePlayerAndSplitHp(room, currentToken, 'timed out');
      }
    }, GRACE_MS);
  });
});

const PORT = process.env.PORT || 3005;
server.listen(PORT, () => console.log(`Dice Battler running on port ${PORT}`));
