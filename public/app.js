(() => {
'use strict';

// ---------- constants ----------
const AVATARS = ['🐶', '🐱', '🦊', '🐼', '🐸', '🐵', '🦁', '🐯', '🐨', '🐷', '🐙', '🦄',
  '🐝', '🐧', '🦉', '🐢', '🦖', '👽', '🤖', '👻', '🎃', '🍕', '🌵', '⭐'];
const COLORS = ['#000000', '#5f5f5f', '#b0b0b0', '#ffffff', '#e5262b', '#ff7a1a', '#ffd21f', '#3fbf3f', '#0e8a4c',
  '#22b8f0', '#1f4fe0', '#7b2fd6', '#e83e9c', '#ffb3c6', '#8b4513', '#f2c391', '#2e2e6e', '#a0e7a0'];
const SIZES = [4, 10, 20, 40];
const REACTIONS = ['👍', '😂', '🔥', '😮', '❤️', '👎'];
const W = 800, H = 600;
const SETTING_DEFS = [
  { key: 'rounds', label: 'Rounds', min: 1, max: 10, step: 1, fmt: (v) => v },
  { key: 'drawTime', label: 'Draw time', min: 30, max: 240, step: 10, fmt: (v) => v + 's' },
  { key: 'wordChoices', label: 'Word choices', min: 1, max: 5, step: 1, fmt: (v) => v },
  { key: 'hints', label: 'Letter hints', min: 0, max: 5, step: 1, fmt: (v) => v },
];

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const randInt = (n) => Math.floor(Math.random() * n);

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
// Session lives per tab, so a refresh or a brief disconnect puts you back in your seat.
const session = {
  get() { try { return JSON.parse(sessionStorage.getItem('pd-session')); } catch { return null; } },
  set(v) { try { v ? sessionStorage.setItem('pd-session', JSON.stringify(v)) : sessionStorage.removeItem('pd-session'); } catch { /* ignore */ } },
};

const S = {
  ws: null, open: false, queue: [], retry: 0, retryTimer: null,
  state: null, you: null, ops: [], offset: 0,
  tool: 'brush', color: '#000000', size: 1,
  muted: store.get('pd-muted', false),
  avatar: store.get('pd-avatar', randInt(AVATARS.length)),
  name: store.get('pd-name', ''),
  lanBase: null, publicBase: null, overlayKey: '', lastTick: -1, busy: false,
};

// ---------- screens ----------
const appEl = $('#app');
function showScreen(name) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('active', s.id === 'screen-' + name);
  if (name === 'game') requestAnimationFrame(fitBoard);
  if (name !== 'game') { $('#menu').hidden = true; $('#react-pop').hidden = true; }
}

function toast(text, ms = 2200) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

function setRoomInUrl(code) {
  try { history.replaceState(null, '', code ? `?room=${code}` : location.pathname); } catch { /* ignore */ }
}

// ---------- connection ----------
function connect() {
  clearTimeout(S.retryTimer);
  if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) return;
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  S.ws = ws;
  ws.onopen = () => {
    S.open = true;
    S.retry = 0;
    updateConn();
    const s = session.get();
    if (s) ws.send(JSON.stringify({ type: 'rejoin', code: s.code, token: s.token }));
    const q = S.queue;
    S.queue = [];
    q.forEach((m) => ws.send(JSON.stringify(m)));
  };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onMessage(m);
  };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    S.open = false;
    S.ws = null;
    updateConn();
    const delay = Math.min(5000, 300 * Math.pow(1.6, S.retry++));
    S.retryTimer = setTimeout(connect, delay);
  };
  ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
}

function send(m, queueIfClosed = false) {
  if (S.open && S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(m));
  else if (queueIfClosed) { S.queue.push(m); connect(); }
}

function updateConn() {
  $('#conn').hidden = S.open || (!S.state && !session.get());
}

// Phones pause the page when you switch apps or lock the screen: reconnect right away when back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (!S.ws || S.ws.readyState > 1) { S.retry = 0; connect(); }
    keepAwake();
  }
});
window.addEventListener('online', () => { S.retry = 0; connect(); });
window.addEventListener('pageshow', (e) => { if (e.persisted) { S.retry = 0; connect(); } });

function onMessage(m) {
  switch (m.type) {
    case 'joined':
      S.you = m.you;
      session.set({ code: m.code, token: m.token });
      setRoomInUrl(m.code);
      setBusy(false);
      keepAwake();
      loadInfo();
      break;
    case 'history':
      clearLog();
      (m.messages || []).forEach(addChat);
      break;
    case 'state': applyState(m); break;
    case 'ops':
      S.ops = m.ops || [];
      renderAll();
      break;
    case 'draw': onRemoteDraw(m.op); break;
    case 'chat': addChat(m); if (m.kind === 'close') buzz(30); break;
    case 'react': showReaction(m); break;
    case 'error': setBusy(false); toast(m.message); break;
    case 'rejoinFailed':
      session.set(null);
      leaveToHome();
      toast('That game has ended.');
      break;
    case 'kicked':
      session.set(null);
      setRoomInUrl(null);
      leaveToHome();
      toast('You were removed from the room.');
      break;
  }
  updateConn();
}

function leaveToHome() {
  S.state = null;
  S.ops = [];
  S.overlayKey = '';
  setBusy(false);
  renderHome();
  showScreen('home');
  updateConn();
}

// ---------- state & rendering ----------
const player = (id) => S.state && S.state.players.find((p) => p.id === id);

function applyState(m) {
  S.offset = m.now - Date.now();
  const prev = S.state;
  S.state = m;
  S.you = m.you;
  feedback(prev, m);
  render();
}

function feedback(prev, cur) {
  const me = cur.players.find((p) => p.id === cur.you);
  const pm = prev && prev.players.find((p) => p.id === cur.you);
  if (cur.phase === 'choosing' && cur.drawerId === cur.you && !(prev && prev.phase === 'choosing' && prev.drawerId === cur.you)) {
    sfx('turn'); buzz([70, 50, 70]);
  }
  if (me && me.guessed && pm && !pm.guessed) { sfx('correct'); buzz(90); }
  else if (prev && prev.phase === 'drawing' && cur.phase === 'drawing') {
    const g = (s) => s.players.filter((p) => p.guessed).length;
    if (g(cur) > g(prev)) sfx('ding');
  }
  if (prev && cur.phase === 'turnEnd' && prev.phase !== 'turnEnd') sfx('end');
  if (prev && cur.phase === 'gameOver' && prev.phase !== 'gameOver') { sfx('win'); buzz([50, 40, 50, 40, 120]); }
  if (cur.phase === 'drawing' && (!prev || prev.phase !== 'drawing')) S.lastTick = -1;
}

function render() {
  const st = S.state;
  if (!st) { showScreen('home'); return; }
  if (st.phase === 'lobby') {
    document.body.classList.remove('is-drawer', 'no-composer');
    renderLobby(st);
    showScreen('lobby');
  } else {
    renderGame(st);
    showScreen('game');
  }
}

// ---------- home ----------
const params = new URLSearchParams(location.search);
const inviteCode = (params.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);

function renderHome() {
  $('#avatar-btn').textContent = AVATARS[S.avatar];
  $('#name-input').value = S.name;
  const s = session.get();
  const code = inviteCode && !(s && s.code === inviteCode) ? inviteCode : '';
  $('#invite-box').hidden = !code;
  $('#invite-code').textContent = code;
  $('#create-btn').classList.toggle('primary', !code);
  if (code) $('#code-input').value = code;
}

function setBusy(b) {
  S.busy = b;
  for (const id of ['#create-btn', '#join-btn', '#join-invite-btn']) $(id).disabled = b;
}

function readName() {
  const input = $('#name-input');
  const name = input.value.trim().slice(0, 16);
  if (!name) {
    input.classList.remove('shake');
    void input.offsetWidth;
    input.classList.add('shake');
    input.focus();
    toast('Enter your name first');
    return null;
  }
  S.name = name;
  store.set('pd-name', name);
  return name;
}

function joinRoom(code) {
  const name = readName();
  if (!name) return;
  code = (code || '').toUpperCase().trim();
  if (code.length !== 4) { toast('Room codes have 4 letters'); $('#code-input').focus(); return; }
  setBusy(true);
  session.set(null);
  send({ type: 'join', code, name, avatar: S.avatar }, true);
}

$('#avatar-btn').addEventListener('click', () => {
  S.avatar = (S.avatar + 1) % AVATARS.length;
  store.set('pd-avatar', S.avatar);
  $('#avatar-btn').textContent = AVATARS[S.avatar];
  sfx('pop');
});
$('#name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('#create-btn').addEventListener('click', () => {
  const name = readName();
  if (!name) return;
  setBusy(true);
  session.set(null);
  send({ type: 'create', name, avatar: S.avatar }, true);
});
$('#join-btn').addEventListener('click', () => joinRoom($('#code-input').value));
$('#join-invite-btn').addEventListener('click', () => joinRoom(inviteCode));
$('#code-input').addEventListener('input', (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z]/g, ''); });
$('#code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(e.target.value); });

// ---------- invite ----------
// Invites use the online link when the server has one (works from anywhere),
// otherwise the Wi-Fi address when the host is on the server's own computer.
function inviteLink(code) {
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  const base = S.publicBase || (local && S.lanBase ? S.lanBase : location.origin);
  return `${base}/?room=${code}`;
}

function loadInfo() {
  fetch('/api/info', { cache: 'no-store' }).then((r) => r.json()).then((info) => {
    if (!info) return;
    const changed = info.public !== S.publicBase;
    if (info.lan && info.lan[0]) S.lanBase = info.lan[0];
    S.publicBase = info.public || null;
    if (changed && S.state) render();
  }).catch(() => {});
}
loadInfo();

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* insecure context */ }
  const ta = el('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
  return ok;
}

async function shareInvite() {
  if (!S.state) return;
  const url = inviteLink(S.state.code);
  if (navigator.share) {
    try { await navigator.share({ title: 'Pocket Doodle', text: `Join my Pocket Doodle game! Room ${S.state.code}`, url }); return; } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }
  if (await copyText(url)) toast('Invite link copied');
  else window.prompt('Copy this link', url);
}

// ---------- lobby ----------
const stepperEls = {};
for (const def of SETTING_DEFS) {
  const row = el('div', 'stepper');
  row.append(el('span', 'lbl', def.label));
  const ctl = el('div', 'ctl');
  const minus = el('button', null, '−');
  const val = el('span', 'val');
  const plus = el('button', null, '+');
  minus.type = plus.type = 'button';
  minus.setAttribute('aria-label', `Less ${def.label}`);
  plus.setAttribute('aria-label', `More ${def.label}`);
  const change = (dir) => {
    const st = S.state;
    if (!st) return;
    const v = Math.max(def.min, Math.min(def.max, st.settings[def.key] + dir * def.step));
    if (v === st.settings[def.key]) return;
    st.settings[def.key] = v;
    renderLobby(st);
    send({ type: 'settings', settings: { [def.key]: v } });
  };
  minus.addEventListener('click', () => change(-1));
  plus.addEventListener('click', () => change(1));
  ctl.append(minus, val, plus);
  row.append(ctl);
  $('#steppers').append(row);
  stepperEls[def.key] = { minus, plus, val };
}

let wordsTimer = null;
const pushWords = () => {
  clearTimeout(wordsTimer);
  if (S.state && S.state.hostId === S.you) send({ type: 'settings', settings: { customWords: $('#custom-words').value } });
};
$('#custom-words').addEventListener('input', () => { clearTimeout(wordsTimer); wordsTimer = setTimeout(pushWords, 700); });
$('#custom-words').addEventListener('blur', pushWords);
$('#custom-only').addEventListener('change', (e) => send({ type: 'settings', settings: { customOnly: e.target.checked } }));
$('#start-btn').addEventListener('click', () => send({ type: 'start' }));
$('#lobby-share').addEventListener('click', shareInvite);
$('#copy-link').addEventListener('click', async () => {
  if (S.state && await copyText(inviteLink(S.state.code))) toast('Invite link copied');
});
$('#lobby-leave').addEventListener('click', leaveGame);

function renderLobby(st) {
  const isHost = st.hostId === st.you;
  $('#lobby-code').textContent = st.code;
  const link = inviteLink(st.code);
  $('#invite-link').textContent = link.replace(/^https?:\/\//, '');
  const online = /^https:/.test(link);
  $('#invite-scope').textContent = online ? '🌍 Works from anywhere' : '📶 Same Wi-Fi only';
  $('#invite-scope').classList.toggle('online', online);
  const qrSrc = '/qr.svg?text=' + encodeURIComponent(link);
  if ($('#qr').getAttribute('src') !== qrSrc) $('#qr').setAttribute('src', qrSrc);

  const grid = $('#lobby-players');
  grid.textContent = '';
  for (const p of st.players) {
    const c = el('div', 'pcard' + (p.id === st.you ? ' me' : '') + (p.connected ? '' : ' offline'));
    c.append(el('div', 'av', AVATARS[p.avatar] || '🙂'), el('div', 'nm', p.name + (p.id === st.you ? ' (you)' : '')));
    if (p.id === st.hostId) c.append(el('span', 'crown', '👑'));
    if (isHost && p.id !== st.you) {
      const k = el('button', 'kick', '✕');
      k.type = 'button';
      k.setAttribute('aria-label', `Remove ${p.name}`);
      k.addEventListener('click', () => { if (confirm(`Remove ${p.name} from the room?`)) send({ type: 'kick', id: p.id }); });
      c.append(k);
    }
    grid.append(c);
  }
  $('#lobby-count').textContent = `${st.players.length}/12`;
  $('#host-note').textContent = isHost ? '' : '(host decides)';

  for (const def of SETTING_DEFS) {
    const { minus, plus, val } = stepperEls[def.key];
    const v = st.settings[def.key];
    val.textContent = def.fmt(v);
    minus.disabled = !isHost || v <= def.min;
    plus.disabled = !isHost || v >= def.max;
  }
  const ta = $('#custom-words');
  ta.disabled = !isHost;
  if (document.activeElement !== ta && st.settings.customWords) ta.value = st.settings.customWords.join(', ');
  $('#custom-only').disabled = !isHost;
  $('#custom-only').checked = !!st.settings.customOnly;

  const enough = st.players.filter((p) => p.connected).length >= 2;
  $('#start-btn').hidden = !isHost;
  $('#start-btn').disabled = !enough;
  $('#start-btn').textContent = enough ? 'Start game' : 'Waiting for players…';
  const host = player(st.hostId);
  $('#wait-text').hidden = isHost;
  $('#wait-text').textContent = `Waiting for ${host ? host.name : 'the host'} to start…`;
}

// ---------- game screen ----------
function renderGame(st) {
  const isDrawer = st.drawerId === st.you;
  const drawer = player(st.drawerId);
  const me = player(st.you);
  document.body.classList.toggle('is-drawer', isDrawer && st.phase === 'drawing');
  const noComposer = isDrawer && (st.phase === 'drawing' || st.phase === 'choosing');
  document.body.classList.toggle('no-composer', noComposer);
  if (noComposer && document.activeElement === $('#chat-input')) $('#chat-input').blur();

  // top bar
  let label = st.phase === 'gameOver' ? 'Game over' : `Round ${Math.max(1, st.round)} of ${st.settings.rounds}`;
  if (drawer && (st.phase === 'drawing' || st.phase === 'choosing')) label += ` · ${isDrawer ? 'You are' : drawer.name + ' is'} ${st.phase === 'choosing' ? 'choosing' : 'drawing'}`;
  $('#round-label').textContent = label;

  const wordEl = $('#word');
  wordEl.className = 'word';
  wordEl.textContent = '';
  if (st.phase === 'drawing') {
    if (st.word) {
      wordEl.classList.add('known');
      wordEl.textContent = st.word;
    } else if (st.hint) {
      wordEl.classList.add('hint');
      wordEl.textContent = Array.from(st.hint).map((c) => (c === ' ' ? ' ' : c)).join(' ');
      const lens = st.hint.split(' ').map((w) => Array.from(w).length).join(' ');
      wordEl.append(el('span', 'len', lens));
    }
  } else if (st.phase === 'choosing') {
    wordEl.textContent = isDrawer ? 'Pick a word!' : 'Get ready…';
  } else if (st.phase === 'turnEnd' && st.lastTurn) {
    wordEl.classList.add('known');
    wordEl.textContent = st.lastTurn.word;
  } else if (st.phase === 'gameOver') {
    wordEl.textContent = '🏆';
  }

  // players strip, best first
  const strip = $('#strip');
  strip.textContent = '';
  const sorted = st.players.slice().sort((a, b) => b.score - a.score);
  sorted.forEach((p, i) => {
    const cls = ['chip'];
    if (p.id === st.you) cls.push('me');
    if (p.guessed) cls.push('guessed');
    if (p.id === st.drawerId) cls.push('drawing');
    if (!p.connected) cls.push('offline');
    const c = el('div', cls.join(' '));
    const meta = el('div', 'meta');
    meta.append(el('div', 'nm', p.name), el('div', 'sc', `#${i + 1} · ${p.score}`));
    c.append(el('div', 'av', AVATARS[p.avatar] || '🙂'), meta);
    if (p.id === st.drawerId) c.append(el('span', 'badge', '✏️'));
    else if (p.guessed) c.append(el('span', 'badge', '✅'));
    strip.append(c);
  });

  // composer
  const input = $('#chat-input');
  input.placeholder = st.phase === 'drawing'
    ? (me && me.guessed ? 'Chat with players who got it…' : 'Type your guess…')
    : 'Say something…';

  renderOverlay(st);
  updateTimer();
}

function renderOverlay(st) {
  const isDrawer = st.drawerId === st.you;
  const key = [st.phase, st.drawerId, st.round, st.choices ? st.choices.join('|') : '', st.lastTurn ? st.lastTurn.word : '', st.phase === 'gameOver' ? st.hostId : ''].join('#');
  if (key === S.overlayKey) return;
  S.overlayKey = key;

  const ov = $('#overlay');
  ov.textContent = '';
  ov.classList.add('hidden');
  const box = el('div', 'ov');
  const drawer = player(st.drawerId);

  if (st.phase === 'choosing') {
    if (isDrawer && st.choices) {
      box.append(el('h2', null, 'Your turn! Pick a word'));
      const list = el('div', 'choices');
      st.choices.forEach((w, i) => {
        const b = el('button', 'btn primary', w);
        b.type = 'button';
        b.addEventListener('click', () => {
          for (const x of list.children) x.disabled = true;
          send({ type: 'choose', index: i });
        });
        list.append(b);
      });
      box.append(list);
      const p = el('p', 'muted small');
      p.append('Auto-picks in ', el('span', 'countdown', ''), 's');
      box.append(p);
    } else {
      box.append(el('div', 'big-av', drawer ? AVATARS[drawer.avatar] : '🙂'));
      box.append(el('h2', null, `${drawer ? drawer.name : 'Someone'} is picking a word…`));
    }
    ov.classList.remove('hidden');
  } else if (st.phase === 'turnEnd' && st.lastTurn) {
    const lt = st.lastTurn;
    box.append(el('p', 'muted small', lt.reason || ''), el('p', null, 'The word was'), el('h2', 'reveal-word', lt.word));
    const gains = Object.entries(lt.gains || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    if (gains.length) {
      const ul = el('ul', 'gains');
      for (const [id, pts] of gains) {
        const p = player(id);
        if (!p) continue;
        const li = el('li', null, `${AVATARS[p.avatar]} ${p.name} `);
        li.append(el('b', null, `+${pts}`));
        ul.append(li);
      }
      box.append(ul);
    } else {
      box.append(el('p', 'muted', 'Nobody got it this time 😅'));
    }
    ov.classList.remove('hidden');
  }
  ov.append(box);

  // final scores sheet
  const go = $('#gameover');
  go.hidden = st.phase !== 'gameOver';
  if (!go.hidden) renderGameOver(st);
}

function renderGameOver(st) {
  const sorted = st.players.slice().sort((a, b) => b.score - a.score);
  const podium = $('#podium');
  podium.textContent = '';
  [1, 0, 2].forEach((i) => {
    const p = sorted[i];
    if (!p) return;
    const d = el('div', `pod p${i + 1}`);
    d.append(el('div', 'av', AVATARS[p.avatar]), el('div', 'nm', p.name), el('div', 'pts', `${p.score} pts`), el('div', 'block', String(i + 1)));
    podium.append(d);
  });
  const list = $('#final-list');
  list.textContent = '';
  list.start = 4;
  sorted.slice(3).forEach((p) => list.append(el('li', null, `${AVATARS[p.avatar]} ${p.name} — ${p.score}`)));

  const actions = $('#go-actions');
  actions.textContent = '';
  if (st.hostId === st.you) {
    const again = el('button', 'btn primary big', 'Play again');
    again.addEventListener('click', () => send({ type: 'start' }));
    const lobby = el('button', 'btn big', 'Change settings');
    lobby.addEventListener('click', () => send({ type: 'toLobby' }));
    actions.append(again, lobby);
  } else {
    const host = player(st.hostId);
    actions.append(el('p', 'muted', `Waiting for ${host ? host.name : 'the host'} to start a new game…`));
  }
  const leave = el('button', 'btn ghost big', 'Leave');
  leave.addEventListener('click', leaveGame);
  actions.append(leave);
}

// ---------- timer ----------
const RING = 2 * Math.PI * 19;
function updateTimer() {
  const st = S.state;
  const timer = $('#timer');
  const text = $('#timer-text');
  const ring = $('#timer-ring');
  if (!st || !st.endsAt || !st.duration) {
    text.textContent = '';
    ring.style.strokeDashoffset = '0';
    timer.classList.remove('urgent');
    return;
  }
  const msLeft = Math.max(0, st.endsAt - (Date.now() + S.offset));
  const left = Math.ceil(msLeft / 1000);
  text.textContent = left;
  ring.style.strokeDashoffset = String(RING * (1 - msLeft / st.duration));
  const urgent = st.phase === 'drawing' && left <= 10;
  timer.classList.toggle('urgent', urgent);
  if (urgent && left > 0 && left !== S.lastTick) { S.lastTick = left; sfx('tick'); }
  const cd = $('#overlay .countdown');
  if (cd) cd.textContent = left;
}
setInterval(updateTimer, 200);

// ---------- chat ----------
const logEl = $('#log');
// Keep the newest message in view unless the player scrolled up to read older ones.
let stickToBottom = true;
const scrollLogDown = () => { logEl.scrollTop = logEl.scrollHeight; };
logEl.addEventListener('scroll', () => {
  stickToBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
}, { passive: true });
if (window.ResizeObserver) new ResizeObserver(() => { if (stickToBottom) scrollLogDown(); }).observe(logEl);
function clearLog() { logEl.textContent = ''; stickToBottom = true; }
function addChat(m) {
  const row = el('div', 'msg ' + (m.kind || 'system'));
  if (m.kind === 'chat' || m.kind === 'secret') {
    row.append(el('b', null, `${m.name}: `), document.createTextNode(m.text));
  } else {
    row.textContent = m.text;
  }
  logEl.append(row);
  while (logEl.children.length > 150) logEl.firstChild.remove();
  if (stickToBottom || m.from === S.you) { stickToBottom = true; scrollLogDown(); }
}

const chatInput = $('#chat-input');
// Keep the keyboard open when tapping send (don't let the button steal focus).
$('#send-btn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  chatInput.value = '';
});

// reactions
const pop = $('#react-pop');
for (const r of REACTIONS) {
  const b = el('button', null, r);
  b.type = 'button';
  b.addEventListener('click', () => { send({ type: 'react', e: r }); pop.hidden = true; });
  pop.append(b);
}
$('#react-btn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#react-btn').addEventListener('click', (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; });
document.addEventListener('click', (e) => {
  if (!pop.hidden && !pop.contains(e.target)) pop.hidden = true;
  const menu = $('#menu');
  if (!menu.hidden && !menu.contains(e.target) && e.target !== $('#menu-btn')) menu.hidden = true;
});

function showReaction(m) {
  const layer = $('#reactions');
  const f = el('span', 'floaty', m.e);
  f.style.left = (8 + Math.random() * 78) + '%';
  layer.append(f);
  setTimeout(() => f.remove(), 2300);
  sfx('pop');
}

// ---------- menu ----------
function renderMenu() {
  $('#m-sound').textContent = S.muted ? '🔇 Sound: off' : '🔊 Sound: on';
  $('#m-full').hidden = !(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  $('#m-full').textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
}
$('#menu-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  renderMenu();
  $('#menu').hidden = !$('#menu').hidden;
});
$('#m-sound').addEventListener('click', () => {
  S.muted = !S.muted;
  store.set('pd-muted', S.muted);
  renderMenu();
});
$('#m-invite').addEventListener('click', async () => {
  $('#menu').hidden = true;
  if (S.state && await copyText(inviteLink(S.state.code))) toast('Invite link copied');
});
$('#m-full').addEventListener('click', () => {
  $('#menu').hidden = true;
  const d = document.documentElement;
  if (document.fullscreenElement) document.exitFullscreen();
  else {
    const r = (d.requestFullscreen || d.webkitRequestFullscreen).call(d);
    if (r && r.catch) r.catch(() => {});
  }
});
$('#m-leave').addEventListener('click', () => { $('#menu').hidden = true; leaveGame(); });

function leaveGame() {
  if (S.state && S.state.phase !== 'lobby' && S.state.phase !== 'gameOver' && !confirm('Leave this game?')) return;
  send({ type: 'leave' });
  session.set(null);
  setRoomInUrl(null);
  leaveToHome();
}

// ---------- canvas ----------
const board = $('#board');
const ctx = board.getContext('2d', { willReadFrequently: true });
board.width = W;
board.height = H;

function clearBoard() {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
}
function renderAll() {
  clearBoard();
  let start = 0;
  for (let i = S.ops.length - 1; i >= 0; i--) if (S.ops[i].t === 'c') { start = i + 1; break; }
  for (let i = start; i < S.ops.length; i++) drawOp(S.ops[i]);
}
function drawOp(op) {
  if (op.t === 's') drawStroke(op, 0);
  else if (op.t === 'f') floodFill(op.x, op.y, op.c);
  else if (op.t === 'c') clearBoard();
}
// Draws a stroke's points starting at point index `from` (0 = draw the starting dot too).
function drawStroke(op, from) {
  const p = op.p;
  const n = p.length / 2;
  ctx.strokeStyle = op.c;
  ctx.fillStyle = op.c;
  ctx.lineWidth = op.w;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (from === 0) {
    ctx.beginPath();
    ctx.arc(p[0], p[1], op.w / 2, 0, Math.PI * 2);
    ctx.fill();
    from = 1;
  }
  if (from >= n) return;
  ctx.beginPath();
  ctx.moveTo(p[(from - 1) * 2], p[(from - 1) * 2 + 1]);
  for (let i = from; i < n; i++) ctx.lineTo(p[i * 2], p[i * 2 + 1]);
  ctx.stroke();
}
function hexToRgb(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function floodFill(x0, y0, hex) {
  x0 = Math.floor(x0); y0 = Math.floor(y0);
  if (x0 < 0 || y0 < 0 || x0 >= W || y0 >= H) return;
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const [r, g, b] = hexToRgb(hex);
  const i0 = (y0 * W + x0) * 4;
  const sr = d[i0], sg = d[i0 + 1], sb = d[i0 + 2];
  if (Math.abs(sr - r) + Math.abs(sg - g) + Math.abs(sb - b) < 8) return;
  const TOL = 90;
  const match = (k) => {
    const j = k * 4;
    return Math.abs(d[j] - sr) + Math.abs(d[j + 1] - sg) + Math.abs(d[j + 2] - sb) <= TOL;
  };
  const seen = new Uint8Array(W * H);
  const stack = [y0 * W + x0];
  while (stack.length) {
    const k = stack.pop();
    if (seen[k]) continue;
    const x = k % W;
    const y = (k - x) / W;
    let lx = x, rx = x;
    while (lx > 0 && !seen[k - (x - lx) - 1] && match(k - (x - lx) - 1)) lx--;
    while (rx < W - 1 && !seen[k + (rx - x) + 1] && match(k + (rx - x) + 1)) rx++;
    for (let xx = lx; xx <= rx; xx++) {
      const kk = y * W + xx;
      seen[kk] = 1;
      const j = kk * 4;
      d[j] = r; d[j + 1] = g; d[j + 2] = b; d[j + 3] = 255;
      if (y > 0 && !seen[kk - W] && match(kk - W)) stack.push(kk - W);
      if (y < H - 1 && !seen[kk + W] && match(kk + W)) stack.push(kk + W);
    }
  }
  ctx.putImageData(img, 0, 0);
}

function onRemoteDraw(op) {
  if (!op) return;
  switch (op.t) {
    case 's': S.ops.push(op); drawStroke(op, 0); break;
    case 'a': {
      const o = findStroke(op.id);
      if (!o) return;
      const from = o.p.length / 2;
      for (const v of op.p) o.p.push(v);
      drawStroke(o, from);
      break;
    }
    case 'f': S.ops.push(op); floodFill(op.x, op.y, op.c); break;
    case 'c': S.ops.push(op); clearBoard(); break;
    case 'u': S.ops.pop(); renderAll(); break;
  }
}
function findStroke(id) {
  for (let i = S.ops.length - 1; i >= 0; i--) if (S.ops[i].t === 's' && S.ops[i].id === id) return S.ops[i];
  return null;
}

// ---------- drawing input ----------
const canDraw = () => S.state && S.state.phase === 'drawing' && S.state.drawerId === S.you;
let cur = null;
let pending = [];
let flushTimer = null;

function toBoard(e) {
  const r = board.getBoundingClientRect();
  return [
    Math.max(0, Math.min(W, Math.round(((e.clientX - r.left) / r.width) * W))),
    Math.max(0, Math.min(H, Math.round(((e.clientY - r.top) / r.height) * H))),
  ];
}
function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (cur && pending.length) send({ type: 'draw', op: { t: 'a', id: cur.op.id, p: pending } });
  pending = [];
}
function endStroke() {
  if (!cur) return;
  flush();
  cur = null;
}

board.addEventListener('pointerdown', (e) => {
  if (!canDraw() || cur) return; // one finger draws; extra fingers are ignored
  e.preventDefault();
  const [x, y] = toBoard(e);
  if (S.tool === 'fill') {
    const op = { t: 'f', x, y, c: S.color };
    S.ops.push(op);
    floodFill(x, y, S.color);
    send({ type: 'draw', op });
    return;
  }
  try { board.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  const eraser = S.tool === 'eraser';
  const op = { t: 's', id: Math.random().toString(36).slice(2, 10), c: eraser ? '#ffffff' : S.color, w: SIZES[S.size] * (eraser ? 2 : 1), p: [x, y] };
  cur = { pid: e.pointerId, op, lx: x, ly: y };
  S.ops.push(op);
  drawStroke(op, 0);
  send({ type: 'draw', op: { t: 's', id: op.id, c: op.c, w: op.w, p: [x, y] } });
});
board.addEventListener('pointermove', (e) => {
  if (!cur || e.pointerId !== cur.pid) return;
  e.preventDefault();
  const events = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
  const from = cur.op.p.length / 2;
  for (const ev of events.length ? events : [e]) {
    const [x, y] = toBoard(ev);
    if (Math.abs(x - cur.lx) + Math.abs(y - cur.ly) < 2) continue;
    cur.op.p.push(x, y);
    pending.push(x, y);
    cur.lx = x;
    cur.ly = y;
  }
  if (cur.op.p.length / 2 > from) drawStroke(cur.op, from);
  if (pending.length >= 400) flush();
  else if (!flushTimer) flushTimer = setTimeout(flush, 40);
});
for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  board.addEventListener(t, (e) => { if (cur && e.pointerId === cur.pid) endStroke(); });
}
board.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------- tools ----------
const paletteEl = $('#palette');
for (const c of COLORS) {
  const b = el('button', 'swatch');
  b.type = 'button';
  b.style.background = c;
  b.dataset.color = c;
  b.setAttribute('aria-label', `Color ${c}`);
  b.addEventListener('click', () => {
    S.color = c;
    if (S.tool === 'eraser') S.tool = 'brush';
    renderTools();
  });
  paletteEl.append(b);
}
for (const b of document.querySelectorAll('.tool[data-tool]')) {
  b.addEventListener('click', () => { S.tool = b.dataset.tool; renderTools(); });
}
$('#size-btn').addEventListener('click', () => { S.size = (S.size + 1) % SIZES.length; renderTools(); });
$('#undo-btn').addEventListener('click', () => {
  if (!canDraw() || !S.ops.length) return;
  endStroke();
  S.ops.pop();
  renderAll();
  send({ type: 'draw', op: { t: 'u' } });
});
$('#clear-btn').addEventListener('click', () => {
  if (!canDraw()) return;
  endStroke();
  S.ops.push({ t: 'c' });
  clearBoard();
  send({ type: 'draw', op: { t: 'c' } });
  toast('Cleared — tap undo to bring it back', 1600);
});
function renderTools() {
  for (const b of paletteEl.children) b.classList.toggle('active', b.dataset.color === S.color && S.tool !== 'eraser');
  for (const b of document.querySelectorAll('.tool[data-tool]')) b.classList.toggle('active', b.dataset.tool === S.tool);
  const dot = $('#size-dot');
  const px = [5, 9, 14, 20][S.size];
  dot.style.width = dot.style.height = px + 'px';
  dot.style.color = S.tool === 'eraser' ? '#fff' : (S.color === '#ffffff' ? '#ddd' : S.color);
}

// ---------- layout: keep the board visible on phones (keyboard, notch, rotation) ----------
const stage = $('#stage');
const wrap = $('#board-wrap');
function isLandscape() {
  const o = screen.orientation && screen.orientation.type;
  const land = o ? o.startsWith('landscape') : Math.abs(window.orientation || 0) === 90;
  return land && window.innerWidth >= 560;
}
function fitViewport() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  document.documentElement.style.setProperty('--app-h', h + 'px');
  appEl.style.transform = vv && vv.offsetTop > 0 ? `translateY(${vv.offsetTop}px)` : '';
  const land = isLandscape();
  document.body.classList.toggle('landscape', land);
  document.body.classList.toggle('compact', !land && h < 600);
  fitBoard();
}
function fitBoard() {
  const w = stage.clientWidth - (document.body.classList.contains('landscape') ? 0 : 12);
  const h = stage.clientHeight;
  if (w <= 0 || h <= 0) return;
  const bw = Math.floor(Math.min(w, (h * 4) / 3));
  wrap.style.width = bw + 'px';
  wrap.style.height = Math.floor((bw * 3) / 4) + 'px';
}
if (window.visualViewport) {
  visualViewport.addEventListener('resize', fitViewport);
  visualViewport.addEventListener('scroll', fitViewport);
}
window.addEventListener('resize', fitViewport);
window.addEventListener('orientationchange', () => setTimeout(fitViewport, 250));
if (window.ResizeObserver) new ResizeObserver(fitBoard).observe(stage);
// iOS sometimes scrolls the page when the keyboard opens; snap it back.
chatInput.addEventListener('focus', () => setTimeout(() => { window.scrollTo(0, 0); fitViewport(); stickToBottom = true; scrollLogDown(); }, 50));
chatInput.addEventListener('blur', () => setTimeout(fitViewport, 50));

// ---------- screen wake lock ----------
let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || wakeLock || !S.state || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch { /* not allowed (e.g. not https) */ }
}

// ---------- sound & haptics ----------
let actx = null;
function unlockAudio() {
  if (!actx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (C) actx = new C();
  }
  if (actx && actx.state === 'suspended') actx.resume();
}
document.addEventListener('pointerdown', unlockAudio, { passive: true });
document.addEventListener('keydown', unlockAudio);

function tone(freq, start, dur, type = 'sine', vol = 0.15) {
  const t = actx.currentTime + start;
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(actx.destination);
  o.start(t);
  o.stop(t + dur + 0.05);
}
const SFX = {
  correct: () => { tone(660, 0, 0.12); tone(880, 0.1, 0.12); tone(1320, 0.2, 0.28); },
  ding: () => tone(1040, 0, 0.15, 'triangle', 0.1),
  turn: () => { tone(523, 0, 0.15, 'triangle'); tone(784, 0.15, 0.3, 'triangle'); },
  tick: () => tone(1500, 0, 0.04, 'square', 0.03),
  end: () => { tone(392, 0, 0.2, 'triangle'); tone(330, 0.18, 0.3, 'triangle'); },
  win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, i * 0.12, 0.3, 'triangle')),
  pop: () => tone(720, 0, 0.06, 'sine', 0.08),
};
function sfx(name) {
  if (S.muted || !actx || actx.state !== 'running') return;
  try { SFX[name](); } catch { /* ignore */ }
}
function buzz(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch { /* ignore */ }
}

// ---------- boot ----------
renderTools();
renderHome();
clearBoard();
fitViewport();
const saved = session.get();
if (saved && inviteCode && saved.code !== inviteCode) session.set(null);
if (session.get()) { setBusy(true); updateConn(); }
connect();
})();
