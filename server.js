// TEN — dependency-free Node.js server (standard library only).
// Start: node server.js   (PORT env var respected, default 3000)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const RANK_FILE = path.join(__dirname, 'rankings.json');

// ---------- ranking (win streaks, persisted to rankings.json) ----------
let streaks = {}; // name -> current streak
try { streaks = JSON.parse(fs.readFileSync(RANK_FILE, 'utf8')) || {}; } catch (e) { streaks = {}; }
function saveStreaks() {
  try { fs.writeFileSync(RANK_FILE, JSON.stringify(streaks)); } catch (e) { /* read-only fs: keep in memory */ }
}
function rankingList() {
  return Object.entries(streaks)
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, streak]) => ({ name, streak }));
}
const validName = (n) => typeof n === 'string' && /^[A-Z]{3}$/.test(n);

// ---------- game state ----------
const players = new Map(); // id -> {id,name,matchId,res,disconnectedAt}
const matches = new Map(); // id -> match
let randomWaiting = null;  // playerId waiting for a random human opponent
const roomWaiting = new Map(); // code -> playerId

const uid = () => crypto.randomBytes(8).toString('hex');

function newMatch(type, p0, p1, waitingFor, code) {
  const m = {
    id: uid(), type, players: [p0, p1], // p1 === 'CPU' for cpu matches
    pools: [10, 10], lives: [3, 3], bids: [null, null],
    history: [], phase: 'playing', reveal: null, revealSeq: 0,
    winner: null, rematch: [false, false], waitingFor: waitingFor || null,
    code: code || null, streakApplied: false, claimTimer: null,
  };
  matches.set(m.id, m);
  for (const pid of m.players) {
    if (pid !== 'CPU' && players.has(pid)) players.get(pid).matchId = m.id;
  }
  return m;
}

function viewFor(pid) {
  const p = players.get(pid);
  if (!p || !p.matchId) return null;
  const m = matches.get(p.matchId);
  if (!m) return null;
  const i = m.players.indexOf(pid);
  const j = 1 - i;
  const oppId = m.players[j];
  const opp = oppId === 'CPU' ? null : players.get(oppId);
  return {
    playerId: pid, matchId: m.id, type: m.type,
    waiting: !!m.waitingFor, code: m.code,
    you: { pool: m.pools[i], life: m.lives[i], name: p.name || '' },
    opp: {
      pool: m.pools[j], life: m.lives[j],
      name: oppId === 'CPU' ? 'CPU' : (opp && opp.name) || '',
      isCpu: oppId === 'CPU',
      connected: oppId === 'CPU' ? true : !!(opp && opp.res),
    },
    phase: m.phase,
    yourSubmitted: m.bids[i] !== null,
    oppSubmitted: m.bids[j] !== null, // never leaks the opponent's number
    reveal: m.reveal ? {
      seq: m.revealSeq,
      yourBid: m.reveal.bids[i], oppBid: m.reveal.bids[j],
      result: m.reveal.winner === null ? 'draw' : (m.reveal.winner === i ? 'you' : 'opp'),
      poolsBefore: [m.reveal.poolsBefore[i], m.reveal.poolsBefore[j]],
      livesBefore: [m.reveal.livesBefore[i], m.reveal.livesBefore[j]],
      poolsAfter: [m.reveal.poolsAfter[i], m.reveal.poolsAfter[j]],
      livesAfter: [m.reveal.livesAfter[i], m.reveal.livesAfter[j]],
    } : null,
    winner: m.winner === null ? null : (m.winner === 'draw' ? 'draw' : (m.winner === i ? 'you' : 'opp')),
    rematchYou: m.rematch[i], rematchOpp: m.rematch[j],
    ranking: rankingList(),
  };
}

function send(pid) {
  const p = players.get(pid);
  if (!p || !p.res) return;
  const v = viewFor(pid);
  if (v) p.res.write('data: ' + JSON.stringify(v) + '\n\n');
}
function sendMatch(m) {
  for (const pid of m.players) if (pid !== 'CPU') send(pid);
}

// ---------- CPU ----------
// history entries: {cpu, opp}
function cpuBid(m) {
  const pool = m.pools[1], oppPool = m.pools[0];
  const life = m.lives[1], oppLife = m.lives[0];
  const hist = m.history;
  if (pool <= 0) return 0;
  if (oppPool <= 0) return 1;                       // chip away at a dry opponent
  if (oppPool + 1 <= pool && oppLife === 1) return oppPool + 1; // guaranteed finish
  if (oppPool === 1) return 1;                      // drain the last point
  // reserve the last point unless finishing
  let cap = Math.max(1, pool - 1);
  if (pool < oppPool) cap = Math.min(cap, Math.max(1, Math.ceil(pool / 2))); // preserve when behind
  let bid;
  const n = hist.length;
  if (n < 2) {
    bid = 1 + Math.floor(Math.random() * 2);        // probe small early (1-2)
  } else if (hist[n - 1].opp === hist[n - 2].opp) {
    bid = hist[n - 1].opp + 1;                      // counter a repeated number
  } else {
    const r = Math.random();
    bid = r < 0.3 ? 1 : r < 0.7 ? 2 : 3;           // mix 1/2/3
    if (oppLife === 1 && Math.random() < 0.6) bid = Math.min(pool, Math.max(3, oppPool)); // todome read
  }
  if (life === 1 && bid === 1 && pool >= 2) bid = 2; // backwater: avoid 1
  return Math.max(1, Math.min(cap, bid));
}

// ---------- match flow ----------
function applyStreaks(m) {
  if (m.type !== 'human' || m.streakApplied) return;
  m.streakApplied = true;
  const names = m.players.map((pid) => (players.get(pid) || {}).name || '');
  if (m.winner === 'draw') {
    for (const n of names) if (validName(n)) streaks[n] = 0;
  } else if (typeof m.winner === 'number') {
    const w = names[m.winner], l = names[1 - m.winner];
    if (validName(w)) streaks[w] = (streaks[w] || 0) + 1;
    if (validName(l)) streaks[l] = 0;
  }
  saveStreaks();
}

function resolveRound(m) {
  const bids = [m.bids[0], m.bids[1]];
  const poolsBefore = [...m.pools], livesBefore = [...m.lives];
  let winner = null;
  if (bids[0] > bids[1]) winner = 0;
  else if (bids[1] > bids[0]) winner = 1;
  m.pools = [m.pools[0] - bids[0], m.pools[1] - bids[1]];
  if (winner !== null) m.lives[1 - winner] -= 1;
  m.history.push(m.type === 'cpu' ? { cpu: bids[1], opp: bids[0] } : { a: bids[0], b: bids[1] });
  m.revealSeq += 1;
  m.reveal = {
    bids, winner, poolsBefore, livesBefore,
    poolsAfter: [...m.pools], livesAfter: [...m.lives],
  };
  m.phase = 'reveal';
  // decide the game
  let ended = false;
  if (m.lives[0] <= 0) { m.winner = 1; ended = true; }
  else if (m.lives[1] <= 0) { m.winner = 0; ended = true; }
  else if (m.pools[0] <= 0 && m.pools[1] <= 0) {
    m.winner = m.lives[0] === m.lives[1] ? 'draw' : (m.lives[0] > m.lives[1] ? 0 : 1);
    ended = true;
  }
  sendMatch(m);
  setTimeout(() => {
    m.bids = [null, null];
    if (ended) {
      m.phase = 'ended';
      applyStreaks(m);
    } else {
      m.phase = 'playing';
    }
    sendMatch(m);
  }, 1100);
}

function resetMatch(m) {
  m.pools = [10, 10]; m.lives = [3, 3]; m.bids = [null, null];
  m.history = []; m.phase = 'playing'; m.reveal = null;
  m.winner = null; m.rematch = [false, false]; m.streakApplied = false;
}

// Pair a waiting player (currently in a CPU match) with a newcomer.
function pairWith(waitingPid, newPid) {
  const wp = players.get(waitingPid);
  const old = wp && matches.get(wp.matchId);
  if (old) matches.delete(old.id);
  const m = newMatch('human', waitingPid, newPid, null, old ? old.code : null);
  sendMatch(m);
  return m;
}

function join(mode, code, name) {
  const pid = uid();
  players.set(pid, { id: pid, name: validName(name) ? name : '', matchId: null, res: null, disconnectedAt: null });
  if (mode === 'room') {
    const waitingPid = roomWaiting.get(code);
    if (waitingPid && waitingPid !== pid && players.has(waitingPid)) {
      roomWaiting.delete(code);
      pairWith(waitingPid, pid);
    } else {
      roomWaiting.set(code, pid);
      newMatch('cpu', pid, 'CPU', 'room', code);
    }
  } else { // random
    if (randomWaiting && randomWaiting !== pid && players.has(randomWaiting)) {
      const wp = randomWaiting; randomWaiting = null;
      pairWith(wp, pid);
    } else {
      randomWaiting = pid;
      newMatch('cpu', pid, 'CPU', 'random', null);
    }
  }
  return pid;
}

function leave(pid) {
  if (randomWaiting === pid) randomWaiting = null;
  for (const [code, wp] of roomWaiting) if (wp === pid) roomWaiting.delete(code);
  const p = players.get(pid);
  if (p && p.matchId) {
    const m = matches.get(p.matchId);
    if (m && m.type === 'cpu') matches.delete(m.id);
    else if (m) sendMatch(m);
  }
}

// ---------- HTTP ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (pathname === '/api/ranking') return json(res, 200, { ranking: rankingList() });

  if (pathname === '/api/join' && req.method === 'POST') {
    const b = await readBody(req);
    const mode = b.mode === 'room' ? 'room' : 'random';
    const code = mode === 'room' ? String(b.code || '') : null;
    if (mode === 'room' && !/^\d{4}$/.test(code)) return json(res, 400, { error: 'code must be 4 digits' });
    const pid = join(mode, code, b.name);
    return json(res, 200, viewFor(pid));
  }

  if (pathname === '/api/events') {
    const pid = url.searchParams.get('playerId');
    const p = players.get(pid);
    if (!p) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    p.res = res; p.disconnectedAt = null;
    const m = matches.get(p.matchId);
    if (m && m.claimTimer) { clearTimeout(m.claimTimer); m.claimTimer = null; }
    send(pid);
    if (m) sendMatch(m);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      if (p.res === res) p.res = null;
      p.disconnectedAt = Date.now();
      const mm = matches.get(p.matchId);
      if (mm && mm.type === 'human' && mm.phase !== 'ended') {
        sendMatch(mm);
        // 45s absence -> opponent wins by claim
        mm.claimTimer = setTimeout(() => {
          if (!p.res && mm.phase !== 'ended') {
            mm.winner = 1 - mm.players.indexOf(pid);
            mm.phase = 'ended';
            applyStreaks(mm);
            sendMatch(mm);
          }
        }, 45000);
      }
    });
    return;
  }

  if (pathname === '/api/move' && req.method === 'POST') {
    const b = await readBody(req);
    const p = players.get(b.playerId);
    if (!p) return json(res, 404, { error: 'no player' });
    const m = matches.get(p.matchId);
    if (!m || m.phase !== 'playing') return json(res, 409, { error: 'not playing' });
    const i = m.players.indexOf(b.playerId);
    const bid = Math.floor(Number(b.bid));
    const maxBid = m.pools[i];
    if (!Number.isFinite(bid) || bid < 0 || bid > maxBid || (maxBid > 0 && bid < 1)) {
      return json(res, 400, { error: 'bad bid' });
    }
    if (m.bids[i] !== null) return json(res, 409, { error: 'already submitted' });
    m.bids[i] = bid;
    if (m.type === 'cpu') m.bids[1] = cpuBid(m); // decided from history only, never sees your bid
    if (m.bids[0] !== null && m.bids[1] !== null) resolveRound(m);
    else sendMatch(m);
    return json(res, 200, viewFor(b.playerId));
  }

  if (pathname === '/api/rematch' && req.method === 'POST') {
    const b = await readBody(req);
    const p = players.get(b.playerId);
    if (!p) return json(res, 404, { error: 'no player' });
    const m = matches.get(p.matchId);
    if (!m || m.phase !== 'ended') return json(res, 409, { error: 'not ended' });
    const i = m.players.indexOf(b.playerId);
    m.rematch[i] = true;
    if (m.type === 'cpu' || (m.rematch[0] && m.rematch[1])) resetMatch(m);
    sendMatch(m);
    return json(res, 200, viewFor(b.playerId));
  }

  if (pathname === '/api/name' && req.method === 'POST') {
    const b = await readBody(req);
    const p = players.get(b.playerId);
    if (!p) return json(res, 404, { error: 'no player' });
    if (!validName(b.name)) return json(res, 400, { error: 'name must be 3 uppercase letters' });
    p.name = b.name;
    sendMatch(matches.get(p.matchId) || { players: [b.playerId] });
    return json(res, 200, viewFor(b.playerId));
  }

  if (pathname === '/api/leave' && req.method === 'POST') {
    const b = await readBody(req);
    leave(b.playerId);
    return json(res, 200, { ok: true });
  }

  // static files
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('TEN listening on http://localhost:' + PORT);
});
