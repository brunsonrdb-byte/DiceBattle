const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const httpServer = http.createServer(app);
const io = new Server(httpServer);

const PORT = process.env.PORT || 3000;
const GRACE = 10 * 60 * 1000;
const DIE_SIDES = 20;
const START_HP = 50;
const CRIT_THRESHOLD = 5;
const MAX_PENALTY = 4;

const rooms = new Map();
app.use(express.static(path.join(__dirname, 'public')));

const roll = n => crypto.randomInt(1, n + 1);
const cleanCode = v => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20);
const cleanHandle = v => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 3) || 'ACE';
const tokenNew = () => crypto.randomBytes(16).toString('hex');
const alive = r => r.players.filter(p => p.alive && p.hp > 0);
const onlineAlive = r => alive(r).filter(p => p.connected);

function log(r, text, sender = 'SYS') {
  r.chat.push({ sender, text: String(text).slice(0, 240), t: Date.now() });
  if (r.chat.length > 30) r.chat.shift();
}

function summary() {
  return [...rooms.values()].filter(r => r.players.length).map(r => ({
    code: r.code,
    players: r.players.length,
    connected: r.players.filter(p => p.connected).length,
    locked: r.started,
    sleeping: !r.players.some(p => p.connected)
  })).sort((a, b) => a.code.localeCompare(b.code));
}

function state(r) {
  return {
    roomCode: r.code,
    started: r.started,
    phase: r.phase,
    turn: r.turn,
    dieSides: DIE_SIDES,
    pending: r.pending ? {
      attacker: r.pending.attacker,
      defender: r.pending.defender,
      attackRoll: r.pending.attackRoll,
      attackValue: r.pending.attackValue
    } : null,
    critical: r.critical ? {
      defender: r.critical.defender,
      damage: r.critical.damage,
      col: r.critical.col,
      row: r.critical.row,
      tile: r.critical.tile,
      grid: r.critical.grid,
      resolved: r.critical.resolved
    } : null,
    players: r.players.map(p => ({
      token: p.token,
      pid: p.pid,
      handle: p.handle,
      hp: p.hp,
      alive: p.alive,
      connected: p.connected,
      ready: p.ready,
      initiative: p.initiative,
      atkPenalty: p.atkPenalty,
      defPenalty: p.defPenalty
    })),
    chat: r.chat
  };
}

function publish(r) {
  io.to(r.code).emit('state', state(r));
  io.emit('lobby_list', summary());
}

function roomFor(socket) { return rooms.get(socket.data.roomCode); }

function actor(socket) {
  const r = roomFor(socket);
  const p = r?.players.find(x => x.token === socket.data.token && x.socketId === socket.id && x.connected);
  return p ? { r, p } : null;
}

function nextTurn(r, previous) {
  const start = r.players.findIndex(p => p.token === previous);
  for (let n = 1; n <= r.players.length; n++) {
    const p = r.players[(start + n + r.players.length) % r.players.length];
    if (p?.alive && p.hp > 0 && p.connected) return p.token;
  }
  return null;
}

function endIfOver(r) {
  const survivors = alive(r);
  if (survivors.length > 1) return false;
  r.started = false;
  r.phase = 'lobby';
  r.turn = null;
  r.lastTurn = null;
  r.pending = null;
  r.critical = null;
  for (const p of r.players) { p.ready = false; p.initiative = null; }
  log(r, `Match over! Winner: ${survivors[0]?.handle || 'NONE'}. Lobby unlocked.`);
  io.to(r.code).emit('game_over', { winner: survivors[0]?.handle || 'NONE' });
  return true;
}

function finishTurn(r, previous) {
  r.pending = null;
  r.critical = null;
  r.lastTurn = previous;
  if (!endIfOver(r)) {
    r.turn = nextTurn(r, previous);
    r.phase = 'attack';
    if (!r.turn) {
      r.phase = 'paused';
      log(r, 'Waiting for an active player to reconnect.');
    }
  }
  publish(r);
}

function gridFor(p) {
  const indices = Array.from({ length: 36 }, (_, i) => i);
  for (let i = 35; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  const grid = Array(36).fill('');
  for (let i = 0; i < 4; i++) grid[indices[i]] = 'A';
  for (let i = 4; i < 8; i++) grid[indices[i]] = 'D';
  grid[indices[8]] = 'H';
  p.grid = grid;
  p.usedTiles = new Set();
}

function closeIfEmpty(r) {
  if (r.timer) clearTimeout(r.timer);
  r.timer = null;
  if (r.players.some(p => p.connected)) return;
  r.timer = setTimeout(() => {
    if (rooms.get(r.code) === r && !r.players.some(p => p.connected)) {
      rooms.delete(r.code);
      io.emit('lobby_list', summary());
    }
  }, GRACE);
}

function removePlayer(r, p) {
  r.players = r.players.filter(x => x !== p);
  if (r.pending && [r.pending.attacker, r.pending.defender].includes(p.token)) {
    const previous = r.pending.attacker;
    r.pending = null;
    r.critical = null;
    if (r.started) finishTurn(r, previous);
  } else if (r.started && r.turn === p.token) {
    finishTurn(r, p.token);
  }
  if (r.started && alive(r).length <= 1) endIfOver(r);
  if (!r.players.length) {
    if (r.timer) clearTimeout(r.timer);
    rooms.delete(r.code);
  } else {
    log(r, `${p.handle} left.`);
    closeIfEmpty(r);
    publish(r);
  }
  io.emit('lobby_list', summary());
}

function disconnectPlayer(socket) {
  const r = roomFor(socket);
  const p = r?.players.find(x => x.socketId === socket.id);
  if (!p) return;
  p.connected = false;
  p.socketId = null;
  log(r, `${p.handle} went to sleep. State preserved.`);
  if (r.started && r.phase === 'attack' && r.turn === p.token) {
    r.lastTurn = p.token;
    r.turn = nextTurn(r, p.token);
    if (!r.turn) r.phase = 'paused';
  }
  closeIfEmpty(r);
  publish(r);
}

io.on('connection', socket => {
  socket.emit('lobby_list', summary());

  socket.on('join_room', data => {
    const code = cleanCode(data?.roomCode);
    if (!code) return socket.emit('error_msg', 'Enter a valid lobby name.');
    let r = rooms.get(code);
    const requested = typeof data?.token === 'string' ? data.token : '';
    const existing = r?.players.find(p => p.token === requested && requested);
    if (r?.started && !existing) return socket.emit('error_msg', 'Lobby is LOCKED.');

    const old = roomFor(socket);
    if (old && old.code !== code) {
      const oldP = old.players.find(p => p.socketId === socket.id);
      if (oldP) removePlayer(old, oldP);
      socket.leave(old.code);
    }

    if (!r) {
      r = {
        code, players: [], started: false, phase: 'lobby',
        turn: null, lastTurn: null, pending: null, critical: null, chat: [], timer: null
      };
      rooms.set(code, r);
    }
    if (r.timer) { clearTimeout(r.timer); r.timer = null; }

    let p = r.players.find(x => x.token === requested && requested);
    if (p) {
      if (p.socketId && p.socketId !== socket.id) {
        const oldSocket = io.sockets.sockets.get(p.socketId);
        if (oldSocket) {
          oldSocket.data.roomCode = null;
          oldSocket.leave(code);
          oldSocket.emit('error_msg', 'Session opened on another connection.');
        }
      }
      p.socketId = socket.id;
      p.connected = true;
      log(r, `${p.handle} reconnected.`);
    } else {
      const used = new Set(r.players.map(x => x.pid));
      let n = 1;
      while (used.has('P' + n)) n++;
      p = {
        token: tokenNew(), pid: 'P' + n, handle: cleanHandle(data?.handle),
        hp: START_HP, alive: true, connected: true, socketId: socket.id,
        ready: false, initiative: null, atkPenalty: 0, defPenalty: 0
      };
      gridFor(p);
      r.players.push(p);
      log(r, `${p.handle} joined.`);
    }

    socket.join(code);
    socket.data.roomCode = code;
    socket.data.token = p.token;

    if (r.started && r.phase === 'paused' && onlineAlive(r).length) {
      r.phase = 'attack';
      r.turn = nextTurn(r, r.lastTurn);
    }

    socket.emit('assigned_id', { roomCode: code, token: p.token, pid: p.pid, handle: p.handle });
    publish(r);
  });

  socket.on('set_handle', data => {
    const a = actor(socket);
    if (!a || a.r.started) return;
    a.p.handle = cleanHandle(data?.handle);
    publish(a.r);
  });

  socket.on('leave_lobby', () => {
    const a = actor(socket);
    if (a) { socket.leave(a.r.code); removePlayer(a.r, a.p); }
    socket.data.roomCode = null;
    socket.data.token = null;
  });

  socket.on('roll_initiative', () => {
    const a = actor(socket);
    if (!a || a.r.started || a.p.ready) return;
    const { r, p } = a;
    p.initiative = roll(DIE_SIDES);
    p.ready = true;
    log(r, `${p.handle} rolled ${p.initiative} for initiative.`);

    const connected = r.players.filter(x => x.connected);
    if (connected.length >= 2 && connected.every(x => x.ready)) {
      r.players.sort((x, y) => y.initiative - x.initiative || x.pid.localeCompare(y.pid));
      r.started = true;
      r.phase = 'attack';
      r.pending = null;
      r.critical = null;
      for (const x of r.players) {
        x.hp = START_HP;
        x.alive = x.connected;
        x.atkPenalty = 0;
        x.defPenalty = 0;
        gridFor(x);
      }
      const first = r.players.find(x => x.connected);
      r.turn = first ? first.token : null;
      r.lastTurn = null;
      log(r, `Lobby LOCKED. Turn order: ${r.players.filter(x => x.connected).map(x => `${x.handle}(${x.initiative})`).join(' > ')}.`);
    }
    publish(r);
  });

  socket.on('attack', data => {
    const a = actor(socket);
    if (!a) return;
    const { r, p } = a;
    if (!r.started || r.phase !== 'attack' || r.turn !== p.token) return socket.emit('error_msg', 'Not your attack turn.');
    const target = r.players.find(x => x.token === data?.targetToken && x !== p && x.alive && x.connected);
    if (!target) return socket.emit('error_msg', 'Choose an available target.');

    const attackRoll = roll(DIE_SIDES);
    const attackValue = Math.max(1, attackRoll - p.atkPenalty);
    r.pending = { attacker: p.token, defender: target.token, attackRoll, attackValue };
    r.phase = 'defend';
    log(r, `${p.handle} rolled ATK ${attackRoll} (pen -${p.atkPenalty} => ${attackValue}) vs ${target.handle}.`);
    socket.emit('attack_roll_result', { rawRoll: attackRoll, effectiveValue: attackValue, dieSides: DIE_SIDES });
    publish(r);
  });

  socket.on('defend', () => {
    const a = actor(socket);
    if (!a) return;
    const { r, p } = a;
    const attack = r.pending;
    if (!r.started || r.phase !== 'defend' || !attack || attack.defender !== p.token) return socket.emit('error_msg', 'No attack to defend.');

    const rawRoll = roll(DIE_SIDES);
    const defenseValue = Math.max(0, rawRoll - p.defPenalty);
    const damage = Math.max(0, attack.attackValue - defenseValue);
    p.hp = Math.max(0, p.hp - damage);
    if (p.hp === 0) p.alive = false;

    log(r, `${p.handle} rolled DEF ${rawRoll} (pen -${p.defPenalty} => ${defenseValue}) vs ATK ${attack.attackValue} => ${damage} DMG (${p.hp} HP).`);
    socket.emit('defense_roll_result', {
      rawRoll,
      defenseValue,
      attackValue: attack.attackValue,
      damageTaken: damage,
      dieSides: DIE_SIDES
    });

    if (damage > CRIT_THRESHOLD && p.alive) {
      r.phase = 'critical';
      r.critical = {
        defender: p.token,
        damage,
        col: null,
        row: null,
        tile: null,
        grid: p.grid.slice(),
        resolved: false
      };
      publish(r);
    } else {
      finishTurn(r, attack.attacker);
    }
  });

  socket.on('critical_roll', data => {
    const a = actor(socket);
    if (!a) return;
    const { r, p } = a;
    const c = r.critical;
    if (!r.started || r.phase !== 'critical' || !c || c.defender !== p.token || c.resolved) return;

    if (data?.axis === 'col' && c.col === null) {
      c.col = roll(6);
      log(r, `${p.handle} rolled critical COL ${c.col}.`);
    } else if (data?.axis === 'row' && c.col !== null && c.row === null) {
      c.row = roll(6);
      const idx = (c.row - 1) * 6 + (c.col - 1);
      c.tile = c.grid[idx] || 'SAFE';
      c.resolved = true;
      if (!p.usedTiles.has(idx)) {
        if (c.tile === 'A') p.atkPenalty = Math.min(MAX_PENALTY, p.atkPenalty + 1);
        if (c.tile === 'D') p.defPenalty = Math.min(MAX_PENALTY, p.defPenalty + 1);
        p.usedTiles.add(idx);
      }
      if (c.tile === 'H') { p.hp = 0; p.alive = false; }
      log(r, `${p.handle} rolled critical ROW ${c.row}: ${c.tile}${c.tile === 'H' ? ' (INSTANT KO)' : ''}.`);
    }
    publish(r);
  });

  socket.on('critical_done', () => {
    const a = actor(socket);
    if (!a) return;
    const { r, p } = a;
    if (r.phase !== 'critical' || r.critical?.defender !== p.token || !r.critical.resolved) return;
    finishTurn(r, r.pending.attacker);
  });

  socket.on('chat', data => {
    const a = actor(socket);
    if (!a) return;
    const text = String(data?.text || '').trim().slice(0, 160);
    if (text) { log(a.r, text, a.p.handle); publish(a.r); }
  });

  socket.on('disconnect', () => disconnectPlayer(socket));
});

httpServer.listen(PORT, () => console.log(`ORBITAL DICE.20 listening on ${PORT}`));
