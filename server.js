'use strict';
// Pocket Doodle — phone-first multiplayer draw & guess game server.
// Serves the static client from ./public and runs the game over a WebSocket at /ws.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const DEFAULT_WORDS = require('./words');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const CHOOSE_SECONDS = 15;
const TURN_END_SECONDS = 6;
const RECONNECT_GRACE_MS = 2 * 60 * 1000; // phones lock / switch apps: keep their seat
const DRAWER_AWAY_MS = 20 * 1000;          // skip a drawer who vanished mid-turn
const HOST_AWAY_MS = 20 * 1000;            // pass hosting on if the host stays away
const MAX_PLAYERS = 12;
const AVATAR_COUNT = 24;
const CANVAS_W = 800;
const CANVAS_H = 600;
const MAX_OPS = 4000;
const MAX_POINTS_PER_TURN = 80000;
const LOG_SIZE = 40;
const REACTIONS = ['👍', '😂', '🔥', '😮', '❤️', '👎'];
const LIMITS = { rounds: [1, 10], drawTime: [30, 240], wordChoices: [1, 5], hints: [0, 5] };
const DEFAULT_SETTINGS = { rounds: 3, drawTime: 80, wordChoices: 3, hints: 2, customWords: [], customOnly: false };

const rooms = new Map();

// ---------- helpers ----------
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const newId = () => crypto.randomBytes(6).toString('hex');
const newToken = () => crypto.randomBytes(16).toString('hex');
const pick = (arr) => arr[crypto.randomInt(arr.length)];

function makeCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += A[crypto.randomInt(A.length)];
  } while (rooms.has(code));
  return code;
}

function cleanText(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
const cleanName = (s) => cleanText(s, 16) || 'Player';
const cleanAvatar = (v) => clamp(Math.floor(Number(v)) || 0, 0, AVATAR_COUNT - 1);
const cleanColor = (c) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : '#000000');

// Compare guesses loosely: case, accents, punctuation and extra spaces don't matter.
function norm(s) {
  return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
}

function levenshtein(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

function isClose(guess, word) {
  if (word.length < 4 || !guess) return false;
  const d = levenshtein(guess, word);
  return d === 1 || (d === 2 && word.length >= 8);
}

function parseWords(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/[,\n]/)) {
    const w = cleanText(raw, 30);
    const k = w.toLowerCase();
    if (!w || seen.has(k)) continue;
    seen.add(k);
    out.push(w);
    if (out.length >= 500) break;
  }
  return out;
}

function cleanSettings(input, prev) {
  const s = { ...prev };
  if (!input || typeof input !== 'object') return s;
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (k in input && Number.isFinite(Number(input[k]))) s[k] = clamp(Math.round(Number(input[k])), lo, hi);
  }
  if (typeof input.customWords === 'string') s.customWords = parseWords(input.customWords);
  if ('customOnly' in input) s.customOnly = !!input.customOnly;
  return s;
}

function lanUrls() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) out.push(`http://${i.address}:${PORT}`);
    }
  }
  // Prefer typical home Wi-Fi ranges first.
  return out.sort((a, b) => Number(!/\/\/192\.168\./.test(a)) - Number(!/\/\/192\.168\./.test(b)));
}

// ---------- messaging ----------
function send(p, msg) {
  if (p.ws && p.ws.readyState === 1) p.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}
function broadcast(room, msg, filter) {
  const s = JSON.stringify(msg);
  for (const p of room.players.values()) if (!filter || filter(p)) send(p, s);
}
function pushLog(room, m) {
  room.log.push(m);
  if (room.log.length > LOG_SIZE) room.log.shift();
}
function sysMsg(room, text, kind = 'system') {
  const m = { type: 'chat', kind, text };
  pushLog(room, m);
  broadcast(room, m);
}

function hintFor(room) {
  return Array.from(room.word).map((ch, i) => {
    if (/\s/.test(ch)) return ' ';
    if (!/[\p{L}\p{N}]/u.test(ch)) return ch;
    return room.revealed.has(i) ? ch : '_';
  }).join('');
}

function snapshot(room, viewer) {
  const isDrawer = viewer.id === room.drawerId;
  const showWord = !!room.word && (isDrawer || viewer.guessed || room.phase === 'turnEnd');
  const s = room.settings;
  return {
    type: 'state',
    now: Date.now(),
    you: viewer.id,
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    round: room.round,
    settings: {
      rounds: s.rounds, drawTime: s.drawTime, wordChoices: s.wordChoices, hints: s.hints,
      customOnly: s.customOnly, customCount: s.customWords.length,
      customWords: room.phase === 'lobby' ? s.customWords : undefined,
    },
    drawerId: room.drawerId,
    endsAt: room.endsAt,
    duration: room.duration,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, avatar: p.avatar, score: p.score, connected: p.connected, guessed: p.guessed,
    })),
    hint: room.phase === 'drawing' ? hintFor(room) : null,
    word: showWord ? room.word : null,
    choices: isDrawer && room.phase === 'choosing' ? room.choices : null,
    lastTurn: room.phase === 'turnEnd' ? room.lastTurn : null,
  };
}
function broadcastState(room) {
  for (const p of room.players.values()) send(p, snapshot(room, p));
}

// ---------- timers ----------
function addTimer(room, ms, fn) {
  room.timers.push(setTimeout(() => { try { fn(); } catch (e) { console.error(e); } }, ms));
}
function clearTimers(room) {
  room.timers.forEach(clearTimeout);
  room.timers = [];
}

// ---------- game flow ----------
function createRoom() {
  const room = {
    code: makeCode(), hostId: null, players: new Map(), phase: 'lobby', round: 0,
    settings: { ...DEFAULT_SETTINGS }, queue: [], drawerId: null, choices: [], word: '',
    revealed: new Set(), endsAt: null, duration: null, timers: [], ops: [], pointCount: 0,
    turnGains: {}, guessCount: 0, usedWords: new Set(), lastTurn: null, log: [],
  };
  rooms.set(room.code, room);
  return room;
}

const inGame = (room) => room.phase === 'choosing' || room.phase === 'drawing' || room.phase === 'turnEnd';

function setPhase(room, phase, seconds) {
  room.phase = phase;
  room.duration = seconds ? seconds * 1000 : null;
  room.endsAt = seconds ? Date.now() + seconds * 1000 : null;
}

function pickWords(room, n) {
  const seen = new Set();
  const dedupe = (list) => list.filter((w) => { const k = w.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  const custom = room.settings.customWords;
  const pool = dedupe(room.settings.customOnly && custom.length >= n ? custom : custom.concat(DEFAULT_WORDS));
  let fresh = pool.filter((w) => !room.usedWords.has(w.toLowerCase()));
  if (fresh.length < n) { room.usedWords.clear(); fresh = pool.slice(); }
  const out = [];
  while (out.length < n && fresh.length) out.push(fresh.splice(crypto.randomInt(fresh.length), 1)[0]);
  return out;
}

function startGame(room) {
  clearTimers(room);
  for (const p of room.players.values()) { p.score = 0; p.guessed = false; }
  room.round = 1;
  room.usedWords = new Set();
  room.queue = [...room.players.keys()];
  sysMsg(room, 'Game started — good luck!');
  nextTurn(room);
}

function nextTurn(room) {
  clearTimers(room);
  for (const p of room.players.values()) p.guessed = false;
  room.ops = []; room.pointCount = 0; room.word = ''; room.revealed = new Set();
  room.turnGains = {}; room.guessCount = 0; room.lastTurn = null; room.choices = [];
  if (room.players.size < 2) return toLobby(room, 'Not enough players — back to the lobby.');

  let drawer = null;
  while (!drawer) {
    if (room.queue.length === 0) {
      room.round++;
      if (room.round > room.settings.rounds) return endGame(room);
      room.queue = [...room.players.keys()];
    }
    const p = room.players.get(room.queue.shift());
    if (p && p.connected) drawer = p;
  }
  room.drawerId = drawer.id;
  room.choices = pickWords(room, room.settings.wordChoices);
  setPhase(room, 'choosing', CHOOSE_SECONDS);
  addTimer(room, CHOOSE_SECONDS * 1000, () => beginDrawing(room, pick(room.choices)));
  broadcast(room, { type: 'ops', ops: [] });
  broadcastState(room);
}

function beginDrawing(room, word) {
  if (room.phase !== 'choosing') return;
  clearTimers(room);
  room.word = word;
  room.usedWords.add(word.toLowerCase());
  room.choices = [];
  room.revealed = new Set();
  const seconds = room.settings.drawTime;
  setPhase(room, 'drawing', seconds);

  const letters = Array.from(word).filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
  const hints = Math.min(room.settings.hints, Math.floor(letters / 2));
  for (let i = 1; i <= hints; i++) addTimer(room, (seconds * 1000 * i) / (hints + 1), () => revealHint(room));
  addTimer(room, seconds * 1000, () => endTurn(room, "Time's up!"));

  const drawer = room.players.get(room.drawerId);
  if (drawer && !drawer.connected) watchAwayDrawer(room, drawer);
  sysMsg(room, `${drawer ? drawer.name : 'Someone'} is drawing now!`);
  broadcastState(room);
}

function revealHint(room) {
  if (room.phase !== 'drawing') return;
  const hidden = [];
  Array.from(room.word).forEach((ch, i) => { if (/[\p{L}\p{N}]/u.test(ch) && !room.revealed.has(i)) hidden.push(i); });
  if (hidden.length <= 1) return;
  room.revealed.add(pick(hidden));
  broadcastState(room);
}

function endTurn(room, reason) {
  if (room.phase === 'choosing') return nextTurn(room);
  if (room.phase !== 'drawing') return;
  clearTimers(room);
  room.lastTurn = { word: room.word, reason, drawerId: room.drawerId, gains: room.turnGains };
  setPhase(room, 'turnEnd', TURN_END_SECONDS);
  sysMsg(room, `The word was "${room.word}"`, 'reveal');
  addTimer(room, TURN_END_SECONDS * 1000, () => nextTurn(room));
  broadcastState(room);
}

function endGame(room) {
  clearTimers(room);
  room.drawerId = null; room.word = ''; room.choices = [];
  setPhase(room, 'gameOver');
  const best = [...room.players.values()].sort((a, b) => b.score - a.score)[0];
  sysMsg(room, best ? `Game over! ${best.name} wins 🏆` : 'Game over!');
  broadcastState(room);
}

function toLobby(room, text) {
  clearTimers(room);
  room.drawerId = null; room.word = ''; room.choices = []; room.ops = []; room.round = 0;
  for (const p of room.players.values()) p.guessed = false;
  setPhase(room, 'lobby');
  if (text) sysMsg(room, text);
  broadcast(room, { type: 'ops', ops: [] });
  broadcastState(room);
}

function checkAllGuessed(room) {
  if (room.phase !== 'drawing') return;
  const guessers = [...room.players.values()].filter((p) => p.connected && p.id !== room.drawerId);
  if (guessers.length > 0 && guessers.every((p) => p.guessed)) endTurn(room, 'Everyone guessed it!');
}

function watchAwayDrawer(room, drawer) {
  addTimer(room, DRAWER_AWAY_MS, () => {
    if (room.drawerId === drawer.id && !drawer.connected && (room.phase === 'drawing' || room.phase === 'choosing')) {
      sysMsg(room, `${drawer.name} disconnected — skipping their turn.`);
      endTurn(room, 'The drawer disconnected.');
    }
  });
}

function correctGuess(room, p) {
  p.guessed = true;
  const left = Math.max(0, room.endsAt - Date.now()) / (room.settings.drawTime * 1000);
  const orderBonus = Math.max(0, 100 - room.guessCount * 25);
  const pts = Math.max(25, Math.round((50 + 250 * left + orderBonus) / 5) * 5);
  room.guessCount++;
  p.score += pts;
  room.turnGains[p.id] = pts;
  const drawer = room.players.get(room.drawerId);
  if (drawer) {
    const dp = Math.round((pts * 0.4) / 5) * 5;
    drawer.score += dp;
    room.turnGains[drawer.id] = (room.turnGains[drawer.id] || 0) + dp;
  }
  sysMsg(room, `${p.name} guessed the word! +${pts}`, 'correct');
  broadcastState(room);
  checkAllGuessed(room);
}

function handleChat(room, p, raw) {
  const text = cleanText(raw, 100);
  if (!text) return;
  const isDrawer = p.id === room.drawerId;
  // A correct guess always counts, however fast it was typed.
  if (room.phase === 'drawing' && !isDrawer && !p.guessed && norm(text) === norm(room.word)) return correctGuess(room, p);

  // Spam guard: a bucket of 6 messages that refills at ~2 per second.
  const now = Date.now();
  p.chatTokens = Math.min(6, p.chatTokens + (now - p.lastChat) / 500);
  p.lastChat = now;
  if (p.chatTokens < 1) return send(p, { type: 'chat', kind: 'warn', text: 'Slow down a little!' });
  p.chatTokens -= 1;

  const msg = { type: 'chat', kind: 'chat', from: p.id, name: p.name, avatar: p.avatar, text };
  if (room.phase === 'drawing') {
    const w = norm(room.word);
    if (isDrawer || p.guessed) {
      // Players who know the word can only talk among themselves.
      if (isDrawer && norm(text).includes(w)) return send(p, { type: 'chat', kind: 'warn', text: "Don't give away the word!" });
      msg.kind = 'secret';
      return broadcast(room, msg, (q) => q.guessed || q.id === room.drawerId);
    }
    const g = norm(text);
    if (isClose(g, w)) send(p, { type: 'chat', kind: 'close', text: `"${text}" is so close!` });
  }
  pushLog(room, msg);
  broadcast(room, msg);
}

function cleanPoints(arr) {
  if (!Array.isArray(arr) || arr.length < 2 || arr.length > 4000 || arr.length % 2) return null;
  const out = new Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = Number(arr[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = clamp(Math.round(v), 0, i % 2 ? CANVAS_H : CANVAS_W);
  }
  return out;
}

function applyDraw(room, p, op) {
  if (room.phase !== 'drawing' || p.id !== room.drawerId || !op || typeof op !== 'object') return;
  const relay = (o) => broadcast(room, { type: 'draw', op: o }, (q) => q.id !== p.id);
  switch (op.t) {
    case 's': {
      if (room.ops.length >= MAX_OPS || room.pointCount > MAX_POINTS_PER_TURN) return;
      const pts = cleanPoints(op.p);
      if (!pts) return;
      const o = { t: 's', id: cleanText(op.id, 16), c: cleanColor(op.c), w: clamp(Math.round(Number(op.w)) || 4, 1, 100), p: pts };
      room.ops.push(o);
      room.pointCount += pts.length / 2;
      return relay(o);
    }
    case 'a': {
      if (room.pointCount > MAX_POINTS_PER_TURN) return;
      const id = cleanText(op.id, 16);
      let o = null;
      for (let i = room.ops.length - 1; i >= Math.max(0, room.ops.length - 30); i--) {
        if (room.ops[i].t === 's' && room.ops[i].id === id) { o = room.ops[i]; break; }
      }
      const pts = cleanPoints(op.p);
      if (!o || !pts) return;
      for (const v of pts) o.p.push(v);
      room.pointCount += pts.length / 2;
      return relay({ t: 'a', id, p: pts });
    }
    case 'f': {
      if (room.ops.length >= MAX_OPS) return;
      const o = { t: 'f', x: clamp(Math.round(Number(op.x)) || 0, 0, CANVAS_W - 1), y: clamp(Math.round(Number(op.y)) || 0, 0, CANVAS_H - 1), c: cleanColor(op.c) };
      room.ops.push(o);
      return relay(o);
    }
    case 'c': {
      if (room.ops.length >= MAX_OPS) return;
      room.ops.push({ t: 'c' });
      return relay({ t: 'c' });
    }
    case 'u': {
      if (!room.ops.length) return;
      room.ops.pop();
      return relay({ t: 'u' });
    }
  }
}

// ---------- players ----------
function attach(ws, room, p) {
  if (p.ws && p.ws !== ws) {
    p.ws.player = null;
    p.ws.room = null;
    try { p.ws.close(); } catch { /* ignore */ }
  }
  clearTimeout(p.leaveTimer);
  p.leaveTimer = null;
  p.ws = ws;
  p.connected = true;
  ws.player = p;
  ws.room = room;
}

function welcome(room, p) {
  send(p, { type: 'joined', code: room.code, token: p.token, you: p.id });
  send(p, { type: 'history', messages: room.log });
  send(p, { type: 'ops', ops: room.ops });
}

function addPlayer(room, ws, msg) {
  const p = {
    id: newId(), token: newToken(), name: cleanName(msg.name), avatar: cleanAvatar(msg.avatar),
    score: 0, guessed: false, connected: true, ws: null, leaveTimer: null, lastChat: 0, chatTokens: 6, lastReact: 0,
  };
  room.players.set(p.id, p);
  if (!room.hostId) room.hostId = p.id;
  attach(ws, room, p);
  if (inGame(room)) room.queue.push(p.id);
  welcome(room, p);
  sysMsg(room, `${p.name} joined`, 'join');
  broadcastState(room);
}

function removePlayer(room, p, verb = 'left') {
  if (room.players.get(p.id) !== p) return;
  clearTimeout(p.leaveTimer);
  clearTimeout(p.hostTimer);
  room.players.delete(p.id);
  if (p.ws) { p.ws.player = null; p.ws.room = null; p.ws = null; }
  room.queue = room.queue.filter((id) => id !== p.id);
  if (room.players.size === 0) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === p.id) {
    const all = [...room.players.values()];
    room.hostId = (all.find((q) => q.connected) || all[0]).id;
  }
  sysMsg(room, `${p.name} ${verb}`, 'leave');
  if (inGame(room)) {
    if (room.players.size < 2) return toLobby(room, 'Not enough players — back to the lobby.');
    if (room.drawerId === p.id) {
      if (room.phase === 'choosing') return nextTurn(room);
      if (room.phase === 'drawing') return endTurn(room, 'The drawer left.');
    } else {
      checkAllGuessed(room);
    }
  }
  broadcastState(room);
}

function onClose(ws) {
  const p = ws.player;
  const room = ws.room;
  if (!p || !room || p.ws !== ws) return;
  p.ws = null;
  p.connected = false;
  p.leaveTimer = setTimeout(() => removePlayer(room, p, 'left'), RECONNECT_GRACE_MS);
  if (room.drawerId === p.id && room.phase === 'drawing') watchAwayDrawer(room, p);
  // A host who reloads or locks their phone keeps the role; hand it over only if they stay away.
  clearTimeout(p.hostTimer);
  p.hostTimer = setTimeout(() => {
    if (room.hostId !== p.id || p.connected || !room.players.has(p.id)) return;
    const other = [...room.players.values()].find((q) => q.connected);
    if (!other) return;
    room.hostId = other.id;
    sysMsg(room, `${other.name} is now the host.`);
    broadcastState(room);
  }, HOST_AWAY_MS);
  checkAllGuessed(room);
  broadcastState(room);
}

// ---------- message router ----------
function handle(ws, msg) {
  if (msg.type === 'create' || msg.type === 'join' || msg.type === 'rejoin') {
    if (ws.player && ws.room) removePlayer(ws.room, ws.player, 'left');
  }
  switch (msg.type) {
    case 'create':
      return addPlayer(createRoom(), ws, msg);
    case 'join': {
      const room = rooms.get(String(msg.code || '').toUpperCase().trim());
      if (!room) return send({ ws }, { type: 'error', message: "Couldn't find that room. Check the code." });
      if (room.players.size >= MAX_PLAYERS) return send({ ws }, { type: 'error', message: 'That room is full.' });
      return addPlayer(room, ws, msg);
    }
    case 'rejoin': {
      const room = rooms.get(String(msg.code || '').toUpperCase());
      const p = room && [...room.players.values()].find((q) => q.token === msg.token);
      if (!p) return send({ ws }, { type: 'rejoinFailed' });
      const wasAway = !p.connected;
      attach(ws, room, p);
      welcome(room, p);
      if (wasAway) broadcastState(room); else send(p, snapshot(room, p));
      return;
    }
  }

  const p = ws.player;
  const room = ws.room;
  if (!p || !room) return;
  const isHost = room.hostId === p.id;

  switch (msg.type) {
    case 'settings':
      if (!isHost || room.phase !== 'lobby') return;
      room.settings = cleanSettings(msg.settings, room.settings);
      return broadcastState(room);
    case 'start':
      if (!isHost || inGame(room)) return;
      if ([...room.players.values()].filter((q) => q.connected).length < 2) {
        return send(p, { type: 'error', message: 'You need at least 2 players to start.' });
      }
      return startGame(room);
    case 'toLobby':
      if (isHost && room.phase === 'gameOver') toLobby(room);
      return;
    case 'choose': {
      const i = Number(msg.index);
      if (room.phase === 'choosing' && room.drawerId === p.id && Number.isInteger(i) && room.choices[i]) beginDrawing(room, room.choices[i]);
      return;
    }
    case 'draw':
      return applyDraw(room, p, msg.op);
    case 'chat':
      return handleChat(room, p, msg.text);
    case 'react': {
      const now = Date.now();
      if (!REACTIONS.includes(msg.e) || now - p.lastReact < 600) return;
      p.lastReact = now;
      return broadcast(room, { type: 'react', from: p.id, avatar: p.avatar, e: msg.e });
    }
    case 'kick': {
      const target = room.players.get(msg.id);
      if (!isHost || !target || target === p) return;
      send(target, { type: 'kicked' });
      return removePlayer(room, target, 'was removed');
    }
    case 'leave':
      return removePlayer(room, p, 'left');
  }
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end(); }

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (url.pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ lan: lanUrls(), public: publicUrl }));
  }
  if (url.pathname === '/qr.svg') {
    const text = url.searchParams.get('text') || '';
    if (!text || text.length > 300) { res.writeHead(400); return res.end(); }
    return QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#1d1b3a', light: '#ffffff' } }, (err, svg) => {
      if (err) { res.writeHead(500); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
      res.end(svg);
    });
  }

  const rel = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    try { handle(ws, msg); } catch (e) { console.error(e); }
  });
  ws.on('close', () => onClose(ws));
  ws.on('error', () => {});
});

// Drop dead connections (phones that lost signal) so their seat goes into reconnect mode.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 20000);

// ---------- online mode: public https link through a Cloudflare quick tunnel ----------
// On a host like Render the site's own address is the public link.
const HOSTED_URL = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || null;
let publicUrl = HOSTED_URL;
const ONLINE = process.argv.includes('--online') || process.env.ONLINE === '1';

function startTunnel() {
  const bin = process.env.CLOUDFLARED || 'cloudflared';
  const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let announced = false;
  const onData = (buf) => {
    const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (!m || announced) return;
    announced = true;
    publicUrl = m[0];
    QRCode.toString(publicUrl, { type: 'terminal', small: true }, (err, qr) => {
      console.log(`\n  🌍 ONLINE — friends anywhere can join at:\n\n     ${publicUrl}\n`);
      if (!err) console.log(qr);
      console.log('  (This link works while this window stays open. It changes each time you start.)\n');
    });
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', () => {
    console.log('\n  Could not start cloudflared. Install it from');
    console.log('  https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    console.log('  then run "npm run online" again. Same-Wi-Fi play still works.\n');
  });
  child.on('exit', (code) => {
    if (announced) console.log(`\n  The online link stopped (cloudflared exited with code ${code}). Restart to get a new one.\n`);
    publicUrl = HOSTED_URL;
  });
  const stop = () => { try { child.kill(); } catch { /* ignore */ } };
  process.on('exit', stop);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { stop(); process.exit(0); });
}

server.listen(PORT, () => {
  console.log(`\n  Pocket Doodle is running!\n`);
  console.log(`  On this computer:  http://localhost:${PORT}`);
  for (const u of lanUrls()) console.log(`  On your phone:     ${u}   (same Wi-Fi)`);
  if (publicUrl) console.log(`  Online:            ${publicUrl}`);
  console.log('');
  if (ONLINE && !HOSTED_URL) {
    console.log('  Opening an online link for friends who are not on your Wi-Fi…');
    startTunnel();
  }
});
