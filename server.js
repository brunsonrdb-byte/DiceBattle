const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

let game = {
  started: false,
  players: [],
  turnOrder: [],
  currentTurnIdx: 0,
  pendingAttack: null
};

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

function getPlayer(id) {
  return game.players.find(p => p.id === id);
}

function getAlive() {
  return game.players.filter(p => p.alive);
}

function nextSlotLabel() {
  let num = 1;
  while (game.players.some(p => p.pid === `P${num}`)) num++;
  return `P${num}`;
}

function broadcastState() {
  io.emit('state', {
    started: game.started,
    players: game.players.map(p => ({
      id: p.id,
      pid: p.pid,
      name: p.name,
      hp: p.hp,
      atkPenalty: p.atkPenalty,
      defPenalty: p.defPenalty,
      alive: p.alive
    })),
    currentTurnId: game.started ? game.turnOrder[game.currentTurnIdx] : null,
    pendingAttack: game.pendingAttack
  });
}

function advanceTurn() {
  const alive = getAlive();
  if (alive.length <= 1) {
    io.emit('game_over', { winner: alive[0] ? alive[0].pid : 'NONE' });
    game.started = false;
    game.pendingAttack = null;
    broadcastState();
    return;
  }
  do {
    game.currentTurnIdx = (game.currentTurnIdx + 1) % game.turnOrder.length;
  } while (!getPlayer(game.turnOrder[game.currentTurnIdx])?.alive);
  game.pendingAttack = null;
  broadcastState();
}

io.on('connection', (socket) => {
  const pid = nextSlotLabel();
  game.players.push({
    id: socket.id,
    pid,
    name: pid,
    hp: 50,
    atkPenalty: 0,
    defPenalty: 0,
    alive: true,
    grid: generateCritGrid()
  });

  socket.emit('assigned_id', { id: socket.id, pid });
  broadcastState();

  socket.on('start_game', () => {
    if (game.players.length < 2) return;
    game.started = true;
    game.pendingAttack = null;
    game.players.forEach(p => {
      p.hp = 50;
      p.atkPenalty = 0;
      p.defPenalty = 0;
      p.alive = true;
      p.grid = generateCritGrid();
    });
    game.turnOrder = game.players.map(p => p.id).sort(() => Math.random() - 0.5);
    game.currentTurnIdx = 0;
    io.emit('game_started');
    broadcastState();
  });

  socket.on('attack', ({ targetId }) => {
    if (!game.started || game.pendingAttack) return;
    const attacker = getPlayer(socket.id);
    const defender = getPlayer(targetId);
    if (!attacker || !defender || !defender.alive) return;
    if (game.turnOrder[game.currentTurnIdx] !== socket.id) return;

    const rawRoll = Math.floor(Math.random() * 20) + 1;
    const atkRoll = Math.max(1, rawRoll - attacker.atkPenalty);

    game.pendingAttack = {
      attackerId: attacker.id,
      attackerPid: attacker.pid,
      defenderId: defender.id,
      defenderPid: defender.pid,
      atkRoll
    };
    io.emit('attack_rolled', game.pendingAttack);
    broadcastState();
  });

  socket.on('defend', () => {
    if (!game.pendingAttack || game.pendingAttack.defenderId !== socket.id) return;
    const { attackerId, defenderId, atkRoll } = game.pendingAttack;
    const attacker = getPlayer(attackerId);
    const defender = getPlayer(defenderId);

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

    io.emit('combat_result', {
      attackerPid: attacker.pid,
      defenderPid: defender.pid,
      atkRoll,
      defRoll,
      diff,
      crit
    });

    setTimeout(() => {
      advanceTurn();
    }, crit ? 5200 : 2800);
  });

  socket.on('disconnect', () => {
    const idx = game.players.findIndex(p => p.id === socket.id);
    if (idx === -1) return;
    const dropped = game.players[idx];
    game.players.splice(idx, 1);

    if (game.started && dropped.alive && dropped.hp > 0) {
      const alive = getAlive();
      if (alive.length > 0) {
        const share = Math.floor(dropped.hp / alive.length);
        const remainder = dropped.hp % alive.length;
        alive.forEach(p => { p.hp += share; });
        if (remainder > 0) {
          const lucky = alive[Math.floor(Math.random() * alive.length)];
          lucky.hp += remainder;
        }
      }
    }

    if (game.started && game.turnOrder[game.currentTurnIdx] === socket.id) {
      advanceTurn();
    } else {
      game.turnOrder = game.turnOrder.filter(id => id !== socket.id);
      if (game.currentTurnIdx >= game.turnOrder.length) game.currentTurnIdx = 0;
      broadcastState();
    }
  });
});

const PORT = process.env.PORT || 3005;
server.listen(PORT, () => console.log(`Dice Battler running on port ${PORT}`));
