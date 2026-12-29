// TEN — external-hosting port of the online version.
//
// The frontend in public/ is the online version's built client,
// byte for byte: same screens, animation, and controls. It talks
// to this server exactly the way it talked to the online host —
// POST ./actions with { action, args } and a { data } reply — so
// nothing in the client had to change.
//
// The action logic below is the online version's server logic
// carried over as-is: random matches and four-digit room codes,
// server-side judging, a committed number never sent to the
// opponent until both sides are in, reconnect by device token,
// rematch, timeout claim, and the win-streak ranking. Only the
// storage differs: matches live in memory, and rankings live
// in Neon Postgres when DATABASE_URL is set (so they survive
// restarts on hosts with an ephemeral filesystem), otherwise
// in rankings.json next to this file.
//
// Dependency-free Node.js (standard library only).
// Start: node server.js   (PORT env var respected, default 3000)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const RANK_FILE = path.join(__dirname, 'rankings.json');

const POINTS = 10;
const LIFE = 3;
// A waiting random match is only offered while its host is around.
const QUEUE_FRESH_MS = 30_000;
// How long the opponent must be gone before a timeout win can be claimed.
const TIMEOUT_MS = 45_000;
const CODE_CHARS = '0123456789'; // room codes are four digits
// Brute-force guard for the 10,000 possible codes: a token locks
// out after a few misses, total misses per minute are capped, and
// a room code only works while its host is actually around.
const JOIN_FAIL_LIMIT = 8;
const JOIN_FAIL_WINDOW_MS = 10 * 60_000;
const JOIN_GLOBAL_FAIL_LIMIT = 60;
const JOIN_GLOBAL_WINDOW_MS = 60_000;
const ROOM_HOST_FRESH_MS = 15 * 60_000;

// ---------- storage (matches in memory; rankings in Neon or on disk) ----------
const matches = new Map(); // id -> match row, same fields as online
let nextMatchId = 1;
let roomJoinAttempts = []; // { tokenHash, createdAt }
const rankings = new Map(); // tokenHash -> { tokenHash, name, currentStreak, bestStreak, updatedAt }

// When DATABASE_URL points at Neon, rankings persist in Postgres
// through Neon's SQL-over-HTTP endpoint — no driver package
// needed, just fetch. The connection string itself is only ever
// read from the environment and sent back to Neon in a header.
const DATABASE_URL = process.env.DATABASE_URL || null;
// Override for tests / local mocks of the Neon endpoint.
const NEON_SQL_URL = process.env.NEON_SQL_URL || null;
let rankingsLoadedFromDb = false;
let rankingWriteQueue = Promise.resolve();

function neonSqlEndpoint() {
  if (NEON_SQL_URL) return NEON_SQL_URL;
  const host = new URL(DATABASE_URL).hostname;
  // Same derivation as @neondatabase/serverless: the HTTP query
  // endpoint lives on api.<rest-of-host>.
  const rest = host.split('.').slice(1).join('.');
  return 'https://api.' + rest + '/sql';
}

async function neonQuery(query, params = []) {
  const res = await fetch(neonSqlEndpoint(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Neon-Connection-String': DATABASE_URL,
    },
    body: JSON.stringify({ query, params }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      'Neon query failed (' + res.status + '): ' +
        (body && body.message ? body.message : 'unknown error'),
    );
  }
  return body.rows ?? [];
}

function loadRankingsFromFile() {
  try {
    const saved = JSON.parse(fs.readFileSync(RANK_FILE, 'utf8'));
    if (Array.isArray(saved)) {
      for (const r of saved) {
        if (r && typeof r.tokenHash === 'string') {
          rankings.set(r.tokenHash, {
            tokenHash: r.tokenHash,
            name: typeof r.name === 'string' ? r.name : null,
            currentStreak: Number(r.currentStreak) || 0,
            bestStreak: Number(r.bestStreak) || 0,
            updatedAt: Number(r.updatedAt) || 0,
          });
        }
      }
    } else if (saved && typeof saved === 'object') {
      // Legacy format from the earlier external build: name -> streak.
      for (const [name, streak] of Object.entries(saved)) {
        if (/^[A-Z]{3}$/.test(name) && Number(streak) > 0) {
          rankings.set('legacy:' + name, {
            tokenHash: 'legacy:' + name,
            name,
            currentStreak: Number(streak),
            bestStreak: Number(streak),
            updatedAt: 0,
          });
        }
      }
    }
  } catch (e) { /* no rankings yet */ }
}

async function initRankings() {
  if (!DATABASE_URL) {
    loadRankingsFromFile();
    return;
  }
  try {
    await neonQuery(
      'CREATE TABLE IF NOT EXISTS ten_rankings (' +
        'token_hash text PRIMARY KEY, ' +
        'name text, ' +
        'current_streak integer NOT NULL DEFAULT 0, ' +
        'best_streak integer NOT NULL DEFAULT 0, ' +
        'updated_at bigint NOT NULL DEFAULT 0)',
    );
    const rows = await neonQuery(
      'SELECT token_hash, name, current_streak, best_streak, updated_at ' +
        'FROM ten_rankings',
    );
    for (const r of rows) {
      rankings.set(r.token_hash, {
        tokenHash: r.token_hash,
        name: typeof r.name === 'string' ? r.name : null,
        currentStreak: Number(r.current_streak) || 0,
        bestStreak: Number(r.best_streak) || 0,
        updatedAt: Number(r.updated_at) || 0,
      });
    }
    rankingsLoadedFromDb = true;
    if (rankings.size === 0) {
      // First run against a fresh database: carry over any
      // rankings.json sitting next to the server, if present.
      loadRankingsFromFile();
      for (const row of rankings.values()) queueRankingWrite(row);
      await rankingWriteQueue;
    }
    console.log('TEN rankings: Neon Postgres (' + rankings.size + ' rows)');
  } catch (err) {
    // Keep the game up; getRanking retries the load. Never log
    // the connection string.
    console.error('TEN rankings: Neon load failed:', err.message);
    loadRankingsFromFile();
  }
}

// Refresh the cache from Neon (after any queued writes land),
// so what the ranking screen shows is what actually persisted.
async function refreshRankingsFromDb() {
  if (!DATABASE_URL) return;
  await rankingWriteQueue;
  if (!rankingsLoadedFromDb) {
    await initRankings();
    return;
  }
  try {
    const rows = await neonQuery(
      'SELECT token_hash, name, current_streak, best_streak, updated_at ' +
        'FROM ten_rankings',
    );
    rankings.clear();
    for (const r of rows) {
      rankings.set(r.token_hash, {
        tokenHash: r.token_hash,
        name: typeof r.name === 'string' ? r.name : null,
        currentStreak: Number(r.current_streak) || 0,
        bestStreak: Number(r.best_streak) || 0,
        updatedAt: Number(r.updated_at) || 0,
      });
    }
  } catch (err) {
    console.error('TEN rankings: Neon refresh failed:', err.message);
  }
}

function queueRankingWrite(row) {
  if (!DATABASE_URL) return Promise.resolve();
  const snapshot = { ...row };
  rankingWriteQueue = rankingWriteQueue.then(async () => {
    try {
      await neonQuery(
        'INSERT INTO ten_rankings ' +
          '(token_hash, name, current_streak, best_streak, updated_at) ' +
          'VALUES ($1, $2, $3, $4, $5) ' +
          'ON CONFLICT (token_hash) DO UPDATE SET ' +
          'name = EXCLUDED.name, ' +
          'current_streak = EXCLUDED.current_streak, ' +
          'best_streak = EXCLUDED.best_streak, ' +
          'updated_at = EXCLUDED.updated_at',
        [
          snapshot.tokenHash,
          snapshot.name,
          snapshot.currentStreak,
          snapshot.bestStreak,
          snapshot.updatedAt,
        ],
      );
    } catch (err) {
      console.error('TEN rankings: Neon write failed:', err.message);
    }
  });
  return rankingWriteQueue;
}

// Persist the given ranking rows: Neon when configured, else
// rankings.json. Resolves once the write has landed (or failed
// and been logged — a ranking write must not break a match).
function saveRankings(rows) {
  if (DATABASE_URL) {
    for (const row of rows) queueRankingWrite(row);
    return rankingWriteQueue;
  }
  try {
    fs.writeFileSync(RANK_FILE, JSON.stringify([...rankings.values()]));
  } catch (e) { /* read-only fs: keep in memory */ }
  return Promise.resolve();
}

// Everyone on the ranking gets a name: players who never picked
// one are given a random three letters, fixed on their record
// until they change it themselves.
function ensureRankingName(row) {
  if (row.name && /^[A-Z]{3}$/.test(row.name)) return false;
  const taken = new Set(
    [...rankings.values()].map((r) => r.name).filter(Boolean),
  );
  let name = '';
  do {
    name = '';
    const bytes = crypto.randomBytes(3);
    for (const b of bytes) name += String.fromCharCode(65 + (b % 26));
  } while (taken.has(name));
  row.name = name;
  return true;
}

// ---------- helpers, same as the online server ----------
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function cleanName(name) {
  const trimmed = (name ?? '').trim().slice(0, 24);
  return trimmed ? trimmed : null;
}

function seatOf(row, hash) {
  if (row.p1Token === hash) return 'p1';
  if (row.p2Token === hash) return 'p2';
  return null;
}

function toState(row, seat, now) {
  const me = seat === 'p1';
  const oppSeenAt = me ? row.p2SeenAt : row.p1SeenAt;
  const oppPresent = me ? row.p2Token !== null : true;
  return {
    ok: true,
    matchId: row.id,
    code: row.code,
    status: row.status,
    seat,
    round: row.round,
    me: {
      pool: me ? row.p1Pool : row.p2Pool,
      life: me ? row.p1Life : row.p2Life,
      bidSubmitted: (me ? row.p1Bid : row.p2Bid) !== null,
      bid: me ? row.p1Bid : row.p2Bid,
      priority: row.priority === seat,
      rematch: (me ? row.p1Rematch : row.p2Rematch) === 1,
    },
    opp: {
      present: oppPresent,
      name: me ? row.p2Name : row.p1Name,
      pool: me ? row.p2Pool : row.p1Pool,
      life: me ? row.p2Life : row.p1Life,
      // Only that a card is down — never the number itself.
      bidSubmitted: (me ? row.p2Bid : row.p1Bid) !== null,
      priority: row.priority === (me ? 'p2' : 'p1'),
      rematch: (me ? row.p2Rematch : row.p1Rematch) === 1,
      awaySec:
        oppPresent && oppSeenAt !== null
          ? Math.max(0, Math.floor((now - oppSeenAt) / 1000))
          : null,
    },
    reveal:
      row.revealP1Bid !== null &&
      row.revealP2Bid !== null &&
      row.revealRound !== null
        ? {
            seq: row.revealSeq,
            round: row.revealRound,
            myBid: me ? row.revealP1Bid : row.revealP2Bid,
            oppBid: me ? row.revealP2Bid : row.revealP1Bid,
            result:
              row.revealResult === null
                ? null
                : row.revealResult === seat
                  ? 'me'
                  : 'opp',
            priorityBefore:
              row.revealPriorityBefore === null
                ? null
                : row.revealPriorityBefore === seat
                  ? 'me'
                  : 'opp',
            priorityAfter:
              row.priority === null
                ? null
                : row.priority === seat
                  ? 'me'
                  : 'opp',
          }
        : null,
    winner:
      row.winner === null
        ? null
        : row.winner === 'draw'
          ? 'draw'
          : row.winner === seat
            ? 'me'
            : 'opp',
    endReason: row.endReason,
  };
}

// Record that this seat is still here; drives presence and timeouts.
function touch(row, seat, now) {
  if (seat === 'p1') row.p1SeenAt = now;
  else row.p2SeenAt = now;
}

// A match the caller is already seated in and can resume, if any.
function resumable(hash) {
  const rows = [...matches.values()]
    .filter(
      (r) =>
        r.status !== 'finished' &&
        (r.p1Token === hash || r.p2Token === hash),
    )
    .sort((a, b) => a.id - b.id);
  // A live game outranks a waiting room the player may have left open.
  const row = rows.find((r) => r.status === 'playing') ?? rows[0];
  if (!row) return null;
  const seat = seatOf(row, hash);
  return seat ? { row, seat } : null;
}

function dropOwnWaiting(hash, exceptId) {
  for (const row of [...matches.values()]) {
    if (
      row.status === 'waiting' &&
      row.p1Token === hash &&
      row.id !== exceptId
    ) {
      matches.delete(row.id);
    }
  }
}

// Two pages opened at the same moment can both land in the queue
// before either sees the other. While waiting, the younger entry
// joins the older one, so polling alone completes the match.
function tryMatchWaiting(row, hash, now) {
  if (row.status !== 'waiting' || row.code !== null || row.p2Token !== null) {
    return null;
  }
  const candidates = [...matches.values()]
    .filter(
      (r) =>
        r.status === 'waiting' &&
        r.code === null &&
        r.p2Token === null &&
        r.p1Token !== hash &&
        r.id < row.id &&
        r.p1SeenAt > now - QUEUE_FRESH_MS,
    )
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(0, 5);
  for (const candidate of candidates) {
    if (candidate.p2Token === null && candidate.status === 'waiting') {
      candidate.p2Token = hash;
      candidate.p2Name = row.p1Name;
      candidate.p2SeenAt = now;
      candidate.status = 'playing';
      candidate.updatedAt = now;
      if (row.status === 'waiting' && row.p2Token === null) {
        matches.delete(row.id);
      }
      return { row: candidate, seat: 'p2' };
    }
  }
  return null;
}

function newMatch(hash, name, code, now) {
  const row = {
    id: nextMatchId++,
    code,
    status: 'waiting',
    p1Token: hash,
    p2Token: null,
    p1Name: name,
    p2Name: null,
    round: 1,
    p1Pool: POINTS,
    p2Pool: POINTS,
    p1Life: LIFE,
    p2Life: LIFE,
    p1Bid: null,
    p2Bid: null,
    // Priority (the square): held by the side that lost the
    // last decisive exchange. It only breaks the final tie
    // when both pools are empty and life is equal. Null until
    // someone loses an exchange.
    priority: null,
    revealSeq: 0,
    revealP1Bid: null,
    revealP2Bid: null,
    revealRound: null,
    revealResult: null,
    revealPriorityBefore: null,
    winner: null,
    endReason: null,
    p1Rematch: 0,
    p2Rematch: 0,
    p1SeenAt: now,
    p2SeenAt: null,
    createdAt: now,
    updatedAt: now,
  };
  matches.set(row.id, row);
  return row;
}

// Count a finished online match into both players' win streaks.
// A draw keeps a streak alive and only a loss ends it. A win by
// play (pool) extends one; a win because the opponent
// left or timed out keeps the streak without extending it, so
// abandoning a game cannot farm the ranking.
async function recordResult(row, winner, endReason, now) {
  const changed = [];
  const apply = (tokenHash, outcome) => {
    if (!tokenHash) return;
    const existing = rankings.get(tokenHash);
    const current =
      outcome === 'draw' ||
      (outcome === 'win' && endReason !== 'life' && endReason !== 'pool')
        ? (existing?.currentStreak ?? 0)
        : outcome === 'win'
          ? (existing?.currentStreak ?? 0) + 1
          : 0;
    const best = Math.max(existing?.bestStreak ?? 0, current);
    const entry = {
      tokenHash,
      name: existing?.name ?? null,
      currentStreak: current,
      bestStreak: best,
      updatedAt: now,
    };
    ensureRankingName(entry);
    rankings.set(tokenHash, entry);
    changed.push(entry);
  };
  if (winner === 'draw') {
    apply(row.p1Token, 'draw');
    apply(row.p2Token, 'draw');
  } else {
    apply(winner === 'p1' ? row.p1Token : row.p2Token, 'win');
    apply(winner === 'p1' ? row.p2Token : row.p1Token, 'lose');
  }
  await saveRankings(changed);
}

async function rankingFor(hash) {
  await refreshRankingsFromDb();
  // Name anyone who reached the board (or is asking) without one.
  const unnamed = [...rankings.values()].filter(
    (r) => r.bestStreak > 0 || r.tokenHash === hash,
  );
  const renamed = unnamed.filter((r) => ensureRankingName(r));
  if (renamed.length) await saveRankings(renamed);
  const rows = [...rankings.values()]
    .filter((r) => r.bestStreak > 0)
    .sort((a, b) => b.bestStreak - a.bestStreak || a.updatedAt - b.updatedAt)
    .slice(0, 10);
  let me = rankings.get(hash);
  if (!me) {
    me = {
      tokenHash: hash,
      name: null,
      currentStreak: 0,
      bestStreak: 0,
      updatedAt: Date.now(),
    };
    ensureRankingName(me);
    rankings.set(hash, me);
    await saveRankings([me]);
  }
  return {
    ok: true,
    top: rows.map((r, i) => ({
      rank: i + 1,
      name: r.name,
      streak: r.bestStreak,
    })),
    me: {
      name: me.name,
      current: me.currentStreak,
      best: me.bestStreak,
    },
  };
}

// ---------- argument checks (same limits as the online server) ----------
function badArgs() {
  const err = new Error('bad request');
  err.status = 400;
  throw err;
}
function tokenArg(args) {
  if (
    !args ||
    typeof args.token !== 'string' ||
    args.token.length < 16 ||
    args.token.length > 128
  ) {
    badArgs();
  }
  return args.token;
}
function nameArg(args) {
  if (args.name === undefined) return undefined;
  if (typeof args.name !== 'string' || args.name.length > 64) badArgs();
  return args.name;
}
function matchIdArg(args) {
  if (!Number.isInteger(args.matchId) || args.matchId <= 0) badArgs();
  return args.matchId;
}

// ---------- actions (same names, same replies as online) ----------
const Actions = {
  joinRandom(args) {
    const hash = hashToken(tokenArg(args));
    const name = nameArg(args);
    const now = Date.now();

    const existing = resumable(hash);
    if (existing && existing.row.status === 'playing') {
      touch(existing.row, existing.seat, now);
      return toState(existing.row, existing.seat, now);
    }
    if (existing && existing.row.code === null) {
      // Already queued for a random match; complete it if
      // someone older is waiting too, else keep waiting there.
      touch(existing.row, existing.seat, now);
      const matched = tryMatchWaiting(existing.row, hash, now);
      if (matched) return toState(matched.row, matched.seat, now);
      return toState(existing.row, existing.seat, now);
    }
    // A leftover private room gives way to the random queue.
    dropOwnWaiting(hash);

    // Sweep abandoned queue entries and long-finished matches.
    for (const row of [...matches.values()]) {
      if (
        row.status === 'waiting' &&
        row.code === null &&
        row.p1SeenAt < now - 60_000
      ) {
        matches.delete(row.id);
      } else if (
        row.status === 'finished' &&
        row.updatedAt < now - 7 * 24 * 3600_000
      ) {
        matches.delete(row.id);
      }
    }

    const candidates = [...matches.values()]
      .filter(
        (r) =>
          r.status === 'waiting' &&
          r.code === null &&
          r.p2Token === null &&
          r.p1Token !== hash &&
          r.p1SeenAt > now - QUEUE_FRESH_MS,
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, 5);

    for (const candidate of candidates) {
      if (candidate.p2Token === null && candidate.status === 'waiting') {
        candidate.p2Token = hash;
        candidate.p2Name = cleanName(name);
        candidate.p2SeenAt = now;
        candidate.status = 'playing';
        candidate.updatedAt = now;
        return toState(candidate, 'p2', now);
      }
    }

    const row = newMatch(hash, cleanName(name), null, now);
    return toState(row, 'p1', now);
  },

  createRoom(args) {
    const hash = hashToken(tokenArg(args));
    const name = nameArg(args);
    const now = Date.now();

    const existing = resumable(hash);
    if (existing && existing.row.status === 'playing') {
      touch(existing.row, existing.seat, now);
      return toState(existing.row, existing.seat, now);
    }
    if (existing && existing.row.code !== null) {
      touch(existing.row, existing.seat, now);
      return toState(existing.row, existing.seat, now);
    }
    dropOwnWaiting(hash);

    for (let attempt = 0; attempt < 40; attempt++) {
      let code = '';
      const bytes = crypto.randomBytes(4);
      for (const b of bytes) code += CODE_CHARS[b % CODE_CHARS.length];
      const clash = [...matches.values()].filter((r) => r.code === code);
      if (clash.some((r) => r.status !== 'finished')) continue;
      // Only finished rooms hold this code: free it for reuse.
      for (const row of clash) matches.delete(row.id);
      const row = newMatch(hash, cleanName(name), code, now);
      return toState(row, 'p1', now);
    }
    return { ok: false, error: '部屋を作れませんでした' };
  },

  joinRoom(args) {
    const hash = hashToken(tokenArg(args));
    const name = nameArg(args);
    if (typeof args.code !== 'string' || !/^\d{4}$/.test(args.code.trim())) {
      badArgs();
    }
    const now = Date.now();
    const code = args.code.trim();

    // Throttle guessing: sweep old failures, then check this
    // token's misses and the global miss rate before answering.
    roomJoinAttempts = roomJoinAttempts.filter(
      (r) => r.createdAt >= now - JOIN_FAIL_WINDOW_MS,
    );
    const recent = roomJoinAttempts.filter(
      (r) => r.createdAt > now - JOIN_FAIL_WINDOW_MS,
    );
    const myFails = recent.filter((r) => r.tokenHash === hash).length;
    const globalFails = recent.filter(
      (r) => r.createdAt > now - JOIN_GLOBAL_WINDOW_MS,
    ).length;
    if (myFails >= JOIN_FAIL_LIMIT || globalFails >= JOIN_GLOBAL_FAIL_LIMIT) {
      return { ok: false, error: '試行回数が多すぎます。しばらく待ってください' };
    }
    const fail = (error) => {
      roomJoinAttempts.push({ tokenHash: hash, createdAt: now });
      return { ok: false, error };
    };

    const rows = [...matches.values()].filter((r) => r.code === code);
    const room = rows.find((r) => r.status !== 'finished') ?? rows[0];
    if (!room) return fail('部屋が見つかりません');

    const seat = seatOf(room, hash);
    if (seat) {
      touch(room, seat, now);
      return toState(room, seat, now);
    }
    if (room.status === 'finished') {
      return fail('この対戦は終わっています');
    }
    if (room.p2Token !== null) {
      return fail('部屋は満員です');
    }
    if (now - room.p1SeenAt > ROOM_HOST_FRESH_MS) {
      return fail('部屋が見つかりません');
    }

    if (room.p2Token !== null || room.status !== 'waiting') {
      return fail('部屋は満員です');
    }
    room.p2Token = hash;
    room.p2Name = cleanName(name);
    room.p2SeenAt = now;
    room.status = 'playing';
    room.updatedAt = now;
    roomJoinAttempts = roomJoinAttempts.filter((r) => r.tokenHash !== hash);
    dropOwnWaiting(hash, room.id);
    return toState(room, 'p2', now);
  },

  getState(args) {
    const hash = hashToken(tokenArg(args));
    const matchId = matchIdArg(args);
    const now = Date.now();
    const row = matches.get(matchId) ?? null;
    const seat = row ? seatOf(row, hash) : null;
    if (!row || !seat) return { ok: false, error: '対戦が見つかりません' };
    touch(row, seat, now);
    const matched = tryMatchWaiting(row, hash, now);
    if (matched) return toState(matched.row, matched.seat, now);
    return toState(row, seat, now);
  },

  async submitBid(args) {
    const hash = hashToken(tokenArg(args));
    const matchId = matchIdArg(args);
    if (!Number.isInteger(args.round) || args.round <= 0) badArgs();
    if (!Number.isInteger(args.bid) || args.bid < 0 || args.bid > POINTS) {
      badArgs();
    }
    const now = Date.now();
    const row = matches.get(matchId) ?? null;
    const seat = row ? seatOf(row, hash) : null;
    if (!row || !seat) return { ok: false, error: '対戦が見つかりません' };
    touch(row, seat, now);

    if (row.status !== 'playing' || row.round !== args.round) {
      // Stale round (already judged, or the game ended): report
      // the current state instead of applying anything twice.
      return toState(row, seat, now);
    }
    const myPool = seat === 'p1' ? row.p1Pool : row.p2Pool;
    const myBid = seat === 'p1' ? row.p1Bid : row.p2Bid;
    if (myBid !== null) return toState(row, seat, now); // already locked in
    const valid = myPool > 0 ? args.bid >= 1 && args.bid <= myPool : args.bid === 0;
    if (!valid) return { ok: false, error: 'その数字は出せません' };

    if (seat === 'p1') row.p1Bid = args.bid;
    else row.p2Bid = args.bid;
    row.updatedAt = now;

    if (row.p1Bid === null || row.p2Bid === null) {
      return toState(row, seat, now);
    }

    // Both numbers are in: judge the exchange.
    const p1Bid = row.p1Bid;
    const p2Bid = row.p2Bid;
    const priorityBefore = row.priority ?? null;
    row.p1Pool -= p1Bid;
    row.p2Pool -= p2Bid;
    // The bigger number wins the exchange; the loser drops
    // 1 life and gains the square. A tie is a draw on the
    // spot: no life is lost and the square does not move.
    let exchangeWinner = null;
    if (p1Bid > p2Bid) exchangeWinner = 'p1';
    else if (p2Bid > p1Bid) exchangeWinner = 'p2';
    if (exchangeWinner === 'p1') {
      row.p2Life -= 1;
      row.priority = 'p2';
    } else if (exchangeWinner === 'p2') {
      row.p1Life -= 1;
      row.priority = 'p1';
    }

    let status = 'playing';
    let winner = null;
    let endReason = null;
    // Life hitting zero ends the match at once. Otherwise,
    // once both pools are empty, more life wins; equal life
    // goes to the square holder, else a draw.
    if (row.p1Life <= 0 || row.p2Life <= 0) {
      status = 'finished';
      winner = row.p1Life <= 0 ? 'p2' : 'p1';
      endReason = 'life';
    } else if (row.p1Pool <= 0 && row.p2Pool <= 0) {
      status = 'finished';
      winner =
        row.p1Life !== row.p2Life
          ? row.p1Life > row.p2Life
            ? 'p1'
            : 'p2'
          : row.priority !== null
            ? row.priority
            : 'draw';
      endReason = 'pool';
    }

    row.p1Bid = null;
    row.p2Bid = null;
    row.revealSeq += 1;
    row.revealP1Bid = p1Bid;
    row.revealP2Bid = p2Bid;
    row.revealRound = row.round;
    row.revealResult = exchangeWinner;
    row.revealPriorityBefore = priorityBefore;
    row.round += 1;
    row.status = status;
    row.winner = winner;
    row.endReason = endReason;
    row.updatedAt = now;
    if (status === 'finished' && winner && endReason) {
      await recordResult(row, winner, endReason, now);
    }
    return toState(row, seat, now);
  },

  async leaveMatch(args) {
    const hash = hashToken(tokenArg(args));
    const matchId = matchIdArg(args);
    const now = Date.now();
    const row = matches.get(matchId) ?? null;
    const seat = row ? seatOf(row, hash) : null;
    if (row && seat) {
      if (row.status === 'waiting') {
        matches.delete(row.id);
      } else if (row.status === 'playing') {
        row.status = 'finished';
        row.winner = seat === 'p1' ? 'p2' : 'p1';
        row.endReason = 'left';
        row.updatedAt = now;
        await recordResult(row, row.winner, 'left', now);
      }
    }
    return { ok: true };
  },

  requestRematch(args) {
    const hash = hashToken(tokenArg(args));
    const matchId = matchIdArg(args);
    const now = Date.now();
    const row = matches.get(matchId) ?? null;
    const seat = row ? seatOf(row, hash) : null;
    if (!row || !seat) return { ok: false, error: '対戦が見つかりません' };
    touch(row, seat, now);
    if (row.status !== 'finished' || row.p2Token === null) {
      return toState(row, seat, now);
    }

    if (seat === 'p1') row.p1Rematch = 1;
    else row.p2Rematch = 1;
    row.updatedAt = now;

    if (row.p1Rematch === 1 && row.p2Rematch === 1) {
      row.status = 'playing';
      row.round = 1;
      row.p1Pool = POINTS;
      row.p2Pool = POINTS;
      row.p1Life = LIFE;
      row.p2Life = LIFE;
      row.p1Bid = null;
      row.p2Bid = null;
      row.priority = null;
      row.revealSeq += 1;
      row.revealP1Bid = null;
      row.revealP2Bid = null;
      row.revealRound = null;
      row.revealResult = null;
      row.revealPriorityBefore = null;
      row.winner = null;
      row.endReason = null;
      row.p1Rematch = 0;
      row.p2Rematch = 0;
      row.updatedAt = now;
    }
    return toState(row, seat, now);
  },

  async claimTimeout(args) {
    const hash = hashToken(tokenArg(args));
    const matchId = matchIdArg(args);
    const now = Date.now();
    const row = matches.get(matchId) ?? null;
    const seat = row ? seatOf(row, hash) : null;
    if (!row || !seat) return { ok: false, error: '対戦が見つかりません' };
    touch(row, seat, now);
    const oppSeenAt = seat === 'p1' ? row.p2SeenAt : row.p1SeenAt;
    if (
      row.status !== 'playing' ||
      oppSeenAt === null ||
      now - oppSeenAt < TIMEOUT_MS
    ) {
      return toState(row, seat, now);
    }
    row.status = 'finished';
    row.winner = seat;
    row.endReason = 'timeout';
    row.updatedAt = now;
    await recordResult(row, seat, 'timeout', now);
    return toState(row, seat, now);
  },

  async getRanking(args) {
    return rankingFor(hashToken(tokenArg(args)));
  },

  async setRankingName(args) {
    const hash = hashToken(tokenArg(args));
    if (typeof args.name !== 'string' || !/^[A-Z]{3}$/.test(args.name.trim())) {
      badArgs();
    }
    const now = Date.now();
    const existing = rankings.get(hash);
    rankings.set(hash, {
      tokenHash: hash,
      name: args.name.trim(),
      currentStreak: existing?.currentStreak ?? 0,
      bestStreak: existing?.bestStreak ?? 0,
      updatedAt: now,
    });
    const entry = rankings.get(hash);
    await saveRankings([entry]);
    return rankingFor(hash);
  },
};

// ---------- HTTP ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10000) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  // The client's action endpoint, same shape as the online host:
  // POST { action, args } -> { data: result }
  if (pathname === '/actions' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const handler =
        typeof body.action === 'string' ? Actions[body.action] : undefined;
      if (!handler) return json(res, 404, { error: 'unknown action' });
      const data = await handler(body.args ?? {});
      return json(res, 200, { data });
    } catch (err) {
      return json(res, err.status ?? 500, { error: err.message ?? 'error' });
    }
  }

  if (pathname === '/healthz') return json(res, 200, { ok: true });
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405);
    return res.end();
  }

  // Static files (the built client). Hashed assets may be cached
  // forever; the page itself is always revalidated.
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, 'index.html')) {
    res.writeHead(403);
    return res.end();
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control':
        ext === '.html'
          ? 'no-cache'
          : 'public, max-age=31536000, immutable',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

initRankings().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('TEN listening on http://localhost:' + PORT);
  });
});
