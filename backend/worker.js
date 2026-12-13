/**
 * JW Study Assistant — Cloudflare Worker: AI bridge + visitor tracking v2.
 *
 * Deploy ONLY when you have a Cloudflare account (free plan is enough).
 * Nothing in this repo auto-deploys the worker and no credentials are stored here.
 *
 * SECRETS (npx wrangler secret put):
 *   AI_API_KEY      — provider API key (endpoint AI mode only)
 *   AI_BASE_URL     — provider base URL (default https://api.openai.com/v1)
 *   AI_MODEL        — model name (default gpt-4o-mini)
 *   ACCESS_TOKEN    — optional shared token for the AI endpoint
 *   TRACK_TOKEN     — REQUIRED for /stats: a random string only you know
 *
 * D1 (npx wrangler d1 create jwtalk-stats, then put the id in wrangler.toml):
 *   tables are created lazily on first request:
 *     users (id TEXT PRIMARY KEY, name, first_seen, last_seen, opens INTEGER, last_version)
 *       — one row per person; only people who completed the required name screen
 *     page_visits (vid TEXT PRIMARY KEY, user_id, day, ts, page, secs INTEGER, v)
 *       — one row per page-view; secs = seconds the person spent on the page
 *
 * ROUTES:
 *   POST /ai            — AI bridge (endpoint mode; body {system, user})
 *   POST /track         — enter beacon {id, name, page, v, vid, s} — s=1 marks a new session
 *                         close beacon {vid, secs} — dwell time for that page-view
 *                         beacons without a name or from versions older than the
 *                         rehaul (MIN_TRACK_VERSION) are ignored entirely
 *   GET  /stats?token=…           — visiting records (the redesigned dashboard)
 *   GET  /stats?token=…&fmt=json  — the dashboard's data feed:
 *                                   {app, updated, daily[30], today{pages,secs},
 *                                    totalSecs, pages[], people[{name,first,last,
 *                                    opens,pages,secs,app,days[]}]}
 */

import DASHBOARD_HTML from './stats.html';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return cors(new Response(null, { status: 204 }));

    if (request.method === 'POST' && url.pathname.replace(/\/$/, '') === '/track') {
      return track(request, env);
    }
    if (request.method === 'GET' && url.pathname.replace(/\/$/, '') === '/stats') {
      return stats(url, request, env);
    }

    // everything else: the AI bridge (original behaviour, POST at root or /ai)
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    return aiBridge(request, env);
  },
};

/* ---------- visitor tracking ---------- */

// Beacons from app versions older than the rehaul are ignored entirely: those
// bundles do not carry the required-name gate, so their traffic must never
// reach the records. Raise this to the version that introduced the latest
// tracking change.
const MIN_TRACK_VERSION = '3.2.2';

function cmpVer(a, b) {
  const pa = String(a || '0').split('.').map(Number);
  const pb = String(b || '0').split('.').map(Number);
  return (pa[0] - pb[0]) || (pa[1] - pb[1]) || (pa[2] - pb[2]);
}

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT, first_seen TEXT, last_seen TEXT,
      opens INTEGER DEFAULT 0, last_version TEXT)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS page_visits (
      vid TEXT PRIMARY KEY, user_id TEXT, day TEXT, ts TEXT, page TEXT,
      secs INTEGER DEFAULT 0, v TEXT)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_pv_user ON page_visits(user_id, day)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_pv_day ON page_visits(day)`),
  ]);
}

async function track(request, env) {
  if (!env.DB) return new Response('Worker not configured: bind D1 as DB', { status: 500 });
  let body;
  try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }

  // close beacon: {vid, secs} — record dwell time for that page-view
  const secs = Number(body.secs);
  const vid = String(body.vid || '').slice(0, 40);
  if (vid && Number.isFinite(secs)) {
    await ensureSchema(env.DB);
    await env.DB.prepare(`UPDATE page_visits SET secs = ?2 WHERE vid = ?1`)
      .bind(vid, Math.max(0, Math.min(7200, Math.round(secs)))).run();
    return new Response(null, { status: 204 });
  }

  // enter beacon: {id, name, page, v, vid, s}
  const id = String(body.id || '').slice(0, 64);
  const name = String(body.name || '').slice(0, 40);
  const page = String(body.page || '').slice(0, 120);
  const v = String(body.v || '').slice(0, 12);
  const isSessionStart = Number(body.s) === 1;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return new Response('Bad id', { status: 400 });
  if (!vid || !/^[A-Za-z0-9_-]{6,40}$/.test(vid)) return new Response('Bad vid', { status: 400 });
  if (!name) return new Response(null, { status: 204 }); // named users only
  if (!v || cmpVer(v, MIN_TRACK_VERSION) < 0) return new Response(null, { status: 204 }); // pre-rehaul bundles: ignored
  const now = new Date().toISOString();
  const day = now.slice(0, 10); // UTC == Accra (GMT)

  await ensureSchema(env.DB);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, first_seen, last_seen, opens, last_version) VALUES (?1, ?2, ?3, ?3, ?4, ?5)
       ON CONFLICT(id) DO UPDATE SET last_seen=?3, last_version=COALESCE(NULLIF(?5,''), users.last_version),
         opens = opens + ?4,
         name=CASE WHEN ?2<>'' THEN ?2 ELSE users.name END`
    ).bind(id, name, now, isSessionStart ? 1 : 0, v),
    env.DB.prepare(`INSERT INTO page_visits (vid, user_id, day, ts, page, secs, v) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)`)
      .bind(vid, id, day, now, page, v),
  ]);
  return new Response(null, { status: 204 });
}

/* ---------- visiting records (redesigned dashboard) ---------- */

// The dashboard speaks THREE sections only: study / lm / other.
const FRIENDLY = {
  '/': 'Home',
  '/life-and-ministry': 'Life & Ministry',
  '/watchtower': 'Watchtower Study',
  '/bible-study': 'Bible',
  '/talk': 'Talk Assistant',
  '/talk-assistant': 'Talk Assistant',
  '/library': 'Library',
  '/meetings': 'Meetings',
  '/meeting-notes': 'Meeting notes',
  '/research': 'Research',
  '/more': 'More',
  '/settings': 'Settings',
  '/discover': "What's New",
};

function pageName(p) {
  const path = String(p ?? '').replace(/\/$/, '');
  return FRIENDLY[path] || (path.startsWith('/') ? path.slice(1) : path) || 'Home';
}

function sectionOf(p) {
  const path = String(p ?? '').replace(/\/$/, '');
  return path === '/watchtower' ? 'study' : path === '/life-and-ministry' ? 'lm' : 'other';
}

function dayLabel(day) {
  const d = new Date(`${day}T12:00:00Z`);
  if (isNaN(d)) return day;
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

async function allRows(db, query, ...binds) {
  try {
    const r = await db.prepare(query).bind(...binds).all();
    return r.results ?? [];
  } catch {
    return [];
  }
}

async function buildFeed(db) {
  const [dayRows, pageRows, userRows, pvRows] = await Promise.all([
    allRows(db, `SELECT day, COUNT(*) AS n, COALESCE(SUM(secs),0) AS secs FROM page_visits GROUP BY day`),
    allRows(db, `SELECT page, COUNT(*) AS views, COALESCE(SUM(secs),0) AS secs FROM page_visits GROUP BY page ORDER BY views DESC LIMIT 10`),
    allRows(db, `SELECT id, name, first_seen, last_seen, opens, last_version FROM users ORDER BY last_seen DESC LIMIT 200`),
    allRows(db, `SELECT user_id, day, page, COUNT(*) AS count, COALESCE(SUM(secs),0) AS secs
                 FROM page_visits GROUP BY user_id, day, page ORDER BY day DESC LIMIT 3000`),
  ]);

  // daily: page views per day, last 30 days, oldest first, zero-filled
  const byDay = new Map(dayRows.map((r) => [r.day, r]));
  const daily = [];
  let today = null;
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const hit = byDay.get(d);
    daily.push(hit ? hit.n : 0);
    if (i === 0) today = { pages: hit ? hit.n : 0, secs: hit ? Number(hit.secs) : 0 };
  }
  const totalSecs = dayRows.reduce((a, r) => a + Number(r.secs || 0), 0);

  const pages = pageRows.map((r) => ({
    name: pageName(r.page),
    section: sectionOf(r.page),
    views: Number(r.views),
    secs: Number(r.secs),
  }));

  const perUser = new Map();
  for (const r of pvRows) {
    if (!perUser.has(r.user_id)) perUser.set(r.user_id, []);
    perUser.get(r.user_id).push(r);
  }

  const people = userRows.map((u) => {
    const mine = perUser.get(u.id) || [];
    const dayMap = new Map();
    let pCount = 0, pSecs = 0;
    for (const r of mine) {
      pCount += Number(r.count);
      pSecs += Number(r.secs);
      if (!dayMap.has(r.day)) dayMap.set(r.day, []);
      dayMap.get(r.day).push({
        page: pageName(r.page),
        section: sectionOf(r.page),
        count: Number(r.count),
        secs: Number(r.secs),
      });
    }
    const days = [...dayMap.keys()].sort().reverse().slice(0, 30).map((day) => ({
      date: dayLabel(day),
      views: dayMap.get(day),
    }));
    return {
      name: u.name || null,
      first: Date.parse(u.first_seen) || 0,
      last: Date.parse(u.last_seen) || 0,
      opens: Number(u.opens) || 0,
      pages: pCount,
      secs: pSecs,
      app: u.last_version || null,
      days,
    };
  });

  return {
    app: 'JW Study Assistant',
    updated: Date.now(),
    daily,
    today,
    totalSecs,
    pages,
    people,
  };
}

async function stats(url, request, env) {
  if (!env.DB) return new Response('Worker not configured: bind D1 as DB', { status: 500 });
  const token = env.TRACK_TOKEN ?? null;
  if (!token) return new Response('Worker not configured: set TRACK_TOKEN secret', { status: 500 });
  if (url.searchParams.get('token') !== token) return new Response('Unauthorized', { status: 401 });

  await ensureSchema(env.DB);

  if (url.searchParams.get('fmt') === 'json') {
    return cors(jsonRes(await buildFeed(env.DB)));
  }
  // the dashboard shell; the token rides inside so its fetches stay authorised.
  // no-store: it is a live dashboard and the HTML carries the token.
  const html = DASHBOARD_HTML.split('__TOKEN__').join(encodeURIComponent(token));
  return cors(new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  }));
}

function jsonRes(obj) {
  return new Response(JSON.stringify(obj, null, 2), { headers: { 'Content-Type': 'application/json' } });
}

/* ---------- AI bridge (unchanged) ---------- */

async function aiBridge(request, env) {
  let body;
  try { body = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
  const system = String(body.system ?? '').slice(0, 8000);
  const user = String(body.user ?? '').slice(0, 60000);
  if (!user) return new Response('Missing user prompt', { status: 400 });

  const token = env.ACCESS_TOKEN ?? null;
  if (token) {
    const auth = request.headers.get('Authorization') || '';
    if (auth !== `Bearer ${token}`) return new Response('Unauthorized', { status: 401 });
  }

  const base = (env.AI_BASE_URL ?? null) || 'https://api.openai.com/v1';
  const key = env.AI_API_KEY ?? null;
  const model = (env.AI_MODEL ?? null) || 'gpt-4o-mini';
  if (!key) return new Response('Worker not configured: set AI_API_KEY secret', { status: 500 });

  const upstream = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.7,
    }),
  });

  if (!upstream.ok) return cors(new Response(`Upstream error ${upstream.status}`, { status: 502 }));
  const data = await upstream.json();
  const text = data.choices?.[0]?.message?.content ?? '';
  return cors(new Response(JSON.stringify({ text }), {
    headers: { 'Content-Type': 'application/json' },
  }));
}

function cors(res) {
  res.headers.set('Access-Control-Allow-Origin', '*'); // tighten to your Pages origin before production
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.headers.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  return res;
}
