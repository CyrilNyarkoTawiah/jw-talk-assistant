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
 *                         beacons without a name are ignored (named users only)
 *   GET  /stats?token=…           — overview dashboard
 *   GET  /stats?token=…&user=<id> — one person: every day, every page, time spent
 *   GET  /stats?token=…&day=<date>— one day: everyone who was on, pages, time
 *   add &fmt=json for machine output of the overview
 */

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

/* ---------- stats / dashboard ---------- */

const PAGE_LABELS = {
  '/': ['Home', 'home'],
  '/life-and-ministry': ['Life & Ministry', 'lm'],
  '/watchtower': ['Watchtower Study', 'study'],
  '/bible-study': ['Bible', 'bible'],
  '/talk': ['Talk Assistant', 'talk'],
  '/meeting-notes': ['Meeting notes', 'prep'],
  '/research': ['Research', 'other'],
  '/more': ['More', 'other'],
  '/settings': ['Settings', 'other'],
  '/discover': ["What's New", 'news'],
};

function pageLabel(p) {
  const path = String(p ?? '').replace(/\/$/, '');
  const hit = PAGE_LABELS[path];
  return hit ? hit[0] : ((path.startsWith('/') ? path.slice(1) : path) || 'Home');
}

function pageCat(p) {
  const path = String(p ?? '').replace(/\/$/, '');
  const hit = PAGE_LABELS[path];
  return hit ? hit[1] : 'other';
}

const CAT_LABELS = { lm: 'L&M', study: 'Study', bible: 'Bible', talk: 'Talk', home: 'Home', prep: 'Prep', news: 'News', other: 'Other' };

function fmtSecs(n) {
  const s = Number(n) || 0;
  if (s <= 0) return '—';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function humanTime(iso, now) {
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  const days = Math.floor((now - d) / 86400000);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
  if (days <= 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function dayLabel(day) {
  const d = new Date(`${day}T12:00:00Z`);
  if (isNaN(d)) return esc(day);
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
}

async function stats(url, request, env) {
  if (!env.DB) return new Response('Worker not configured: bind D1 as DB', { status: 500 });
  const token = env.TRACK_TOKEN ?? null;
  if (!token) return new Response('Worker not configured: set TRACK_TOKEN secret', { status: 500 });
  if (url.searchParams.get('token') !== token) return new Response('Unauthorized', { status: 401 });

  await ensureSchema(env.DB);
  const safe = async (q) => {
    try { const r = await env.DB.prepare(q).all(); return r.results ?? []; } catch { return []; }
  };
  const userId = (url.searchParams.get('user') || '').slice(0, 64);
  const day = (url.searchParams.get('day') || '').slice(0, 10);

  const accept = request?.headers?.get('accept') ?? '';
  const wantsJson = url.searchParams.get('fmt') === 'json' || !accept.includes('text/html');

  if (userId) {
    const user = await env.DB.prepare(`SELECT id, name, first_seen, last_seen, opens, last_version FROM users WHERE id = ?1`)
      .bind(userId).first().catch(() => null);
    if (!user) return cors(new Response('Unknown user', { status: 404 }));
    const perDay = await safe(`SELECT day, COUNT(*) AS views, SUM(secs) AS secs FROM page_visits
                    WHERE user_id = '${userId}' GROUP BY day ORDER BY day DESC LIMIT 60`);
    const perDayPage = await safe(`SELECT day, page, COUNT(*) AS views, SUM(secs) AS secs FROM page_visits
                    WHERE user_id = '${userId}' GROUP BY day, page ORDER BY day DESC, secs DESC LIMIT 400`);
    if (wantsJson) return cors(jsonRes({ user, perDay, perDayPage }));
    TOKEN_Q = token; return cors(new Response(userDetailHtml(user, perDay, perDayPage), { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  }

  if (day) {
    const rows = await safe(`SELECT pv.user_id AS id, u.name, COUNT(*) AS views, SUM(pv.secs) AS secs
                    FROM page_visits pv LEFT JOIN users u ON u.id = pv.user_id
                    WHERE pv.day = '${day}' GROUP BY pv.user_id ORDER BY secs DESC LIMIT 200`);
    const perDayPage = await safe(`SELECT user_id, page, COUNT(*) AS views, SUM(secs) AS secs FROM page_visits
                    WHERE day = '${day}' GROUP BY user_id, page ORDER BY secs DESC LIMIT 400`);
    if (wantsJson) return cors(jsonRes({ day, rows, perDayPage }));
    TOKEN_Q = token; return cors(new Response(dayViewHtml(day, rows, perDayPage), { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  }

  const totalsRow = await env.DB
    .prepare(`SELECT COUNT(*) AS n FROM users`)
    .first().catch(() => null);
  const data = {
    generatedAt: new Date().toISOString(),
    people: totalsRow?.n ?? 0,
    last30Days: await safe(`SELECT day, COUNT(*) AS n, SUM(secs) AS secs FROM page_visits GROUP BY day ORDER BY day DESC LIMIT 30`),
    topPages: await safe(`SELECT page, COUNT(*) AS n, SUM(secs) AS secs FROM page_visits GROUP BY page ORDER BY n DESC LIMIT 10`),
    users: await safe(`SELECT id, name, first_seen, last_seen, opens, last_version,
              (SELECT COUNT(*) FROM page_visits pv WHERE pv.user_id = users.id) AS views,
              (SELECT COALESCE(SUM(secs),0) FROM page_visits pv WHERE pv.user_id = users.id) AS secs
              FROM users ORDER BY last_seen DESC LIMIT 100`),
  };
  if (wantsJson) return cors(jsonRes(data));
  TOKEN_Q = token; return cors(new Response(dashboardHtml(data), { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
}

function jsonRes(obj) {
  return new Response(JSON.stringify(obj, null, 2), { headers: { 'Content-Type': 'application/json' } });
}

/* ---------- dashboard (private HTML views) ---------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>\"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; margin: 0; }
  body { background: #0d1017; color: #e8e6e1; font: 15px/1.5 -apple-system, 'Segoe UI', Roboto, sans-serif;
         padding: 20px 14px 48px; max-width: 640px; margin: 0 auto; }
  h1 { font-size: 20px; letter-spacing: .3px; }
  h1 a { color: inherit; text-decoration: none; }
  .sub { color: #8a90a0; font-size: 12.5px; margin: 2px 0 18px; }
  .tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 20px; }
  .tile { background: #161b26; border: 1px solid #232a38; border-radius: 14px; padding: 12px 10px; text-align: center; }
  .tile b { display: block; font-size: 21px; font-weight: 700; color: #e8c766; }
  .tile span { font-size: 10.5px; color: #8a90a0; text-transform: uppercase; letter-spacing: .5px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 1px; color: #8a90a0; margin: 22px 0 10px; }
  .card { background: #161b26; border: 1px solid #232a38; border-radius: 14px; padding: 14px; }
  .chart { display: flex; align-items: flex-end; gap: 4px; height: 110px; }
  .col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
  .bar { width: 100%; background: linear-gradient(180deg, #e8c766, #b28e2e); border-radius: 4px 4px 2px 2px; }
  .lbl { font-size: 8.5px; color: #666d80; white-space: nowrap; }
  .prow { display: grid; grid-template-columns: 128px 1fr 44px; align-items: center; gap: 10px; padding: 7px 0; }
  .prow + .prow { border-top: 1px solid #202634; }
  .pname { font-size: 13.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pbar { height: 8px; background: #202634; border-radius: 99px; overflow: hidden; }
  .pbar > div { height: 100%; background: #e8c766; border-radius: 99px; }
  .pn { text-align: right; color: #b9bfcf; font-size: 13px; font-variant-numeric: tabular-nums; }
  .psecs { text-align: right; color: #8a90a0; font-size: 11.5px; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
  th { text-align: left; color: #8a90a0; font-size: 10.5px; text-transform: uppercase; letter-spacing: .6px;
       padding: 4px 6px; border-bottom: 1px solid #232a38; }
  td { padding: 8px 6px; border-bottom: 1px solid #1c222e; }
  .vname { font-weight: 600; }
  .vname a { color: inherit; text-decoration: none; }
  .vname a:active { color: #e8c766; }
  .vnum, .vsecs { text-align: right; font-variant-numeric: tabular-nums; }
  .vver { font-size: 11px; color: #7d8595; font-variant-numeric: tabular-nums; }
  .empty { color: #6d7484; font-style: italic; padding: 8px 2px; }
  .foot { margin-top: 26px; color: #565d6d; font-size: 11.5px; text-align: center; }
  .cat { display: inline-block; font-size: 9.5px; font-weight: 700; letter-spacing: .5px; text-transform: uppercase;
         border-radius: 99px; padding: 1px 7px; margin-right: 6px; vertical-align: 1px; }
  .cat.lm { background: rgba(232,199,102,.15); color: #e8c766; }
  .cat.study { background: rgba(110,170,255,.16); color: #8db8ff; }
  .cat.bible { background: rgba(140,220,160,.15); color: #8cdca0; }
  .cat.talk { background: rgba(240,150,190,.15); color: #f096be; }
  .cat.home { background: rgba(255,255,255,.08); color: #aeb4c4; }
  .cat.news, .cat.prep, .cat.other { background: rgba(255,255,255,.08); color: #aeb4c4; }
  .dayhead { display: flex; align-items: baseline; gap: 10px; padding: 10px 2px 6px; border-bottom: 1px solid #232a38; }
  .dayhead b { font-size: 14px; }
  .dayhead span { color: #8a90a0; font-size: 12px; margin-left: auto; }
  .daypages { padding: 8px 2px; }
  .daypage { display: flex; gap: 8px; align-items: baseline; padding: 3px 0; font-size: 13px; }
  .daypage .t { margin-left: auto; color: #8a90a0; font-size: 12px; font-variant-numeric: tabular-nums; }
  .back { display: inline-block; margin-bottom: 10px; color: #e8c766; font-size: 13px; text-decoration: none; }
  .split { height: 6px; border-radius: 99px; overflow: hidden; display: flex; margin-top: 6px; background: #202634; }
  .split .s-lm { background: #e8c766; }
  .split .s-study { background: #6eaaff; }
`;

function shell(title, inner) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — JW Study Assistant</title>
<style>${CSS}</style></head><body>
${inner}
<p class="foot">Private page — token-protected. Only people who completed the name screen are counted; the app records which pages they read and how long they stayed.</p>
</body></html>`;
}

function dashboardHtml(data) {
  const now = Date.now();
  const byDayAsc = [...data.last30Days].reverse();
  const maxDay = Math.max(1, ...byDayAsc.map((d) => d.n));
  const maxPage = Math.max(1, ...data.topPages.map((p) => p.n));
  const today = new Date().toISOString().slice(0, 10);
  const viewsToday = (data.last30Days.find((d) => d.day === today) ?? { n: 0 }).n;
  const secsToday = Number((data.last30Days.find((d) => d.day === today) ?? { secs: 0 }).secs || 0);
  const totalSecs = data.users.reduce((a, u) => a + (Number(u.secs) || 0), 0);

  const dayBars = byDayAsc.length
    ? byDayAsc.map((d) => `
        <div class="col" title="${esc(d.day)}: ${d.n} page view${d.n === 1 ? '' : 's'}">
          <div class="bar" style="height:${Math.max(6, Math.round((d.n / maxDay) * 100))}%"></div>
          <span class="lbl">${esc(d.day.slice(8, 10))}/${esc(d.day.slice(5, 7))}</span>
        </div>`).join('')
    : '<p class="empty">No visits yet — counts appear as soon as someone opens the app.</p>';

  const pageRows = data.topPages.length
    ? data.topPages.map((p) => `
        <div class="prow">
          <span class="pname">${esc(pageLabel(p.page))}</span>
          <div class="pbar"><div style="width:${Math.round((p.n / maxPage) * 100)}%"></div></div>
          <span class="pn">${p.n} <span class="psecs">${fmtSecs(p.secs)}</span></span>
        </div>`).join('')
    : '<p class="empty">Nothing yet.</p>';

  const vRows = data.users.length
    ? data.users.map((v) => `
        <tr>
          <td class="vname"><a href="?token=${esc(TOKEN_Q)}&user=${esc(v.id)}">${esc(v.name)}</a></td>
          <td>${esc(humanTime(v.first_seen, now))}</td>
          <td>${esc(humanTime(v.last_seen, now))}</td>
          <td class="vnum">${v.opens}</td>
          <td class="vnum">${v.views}</td>
          <td class="vsecs">${fmtSecs(v.secs)}</td>
        </tr>`).join('')
    : '<tr><td colspan="6" class="empty">No people yet — the app counts someone once they complete the name screen.</td></tr>';

  const inner = `
<h1>Visiting Records</h1>
<p class="sub">JW Study Assistant · updated ${esc(humanTime(data.generatedAt, now))}</p>

<div class="tiles">
  <div class="tile"><b>${data.people}</b><span>People</span></div>
  <div class="tile"><b>${viewsToday}</b><span>Pages today</span></div>
  <div class="tile"><b>${fmtSecs(secsToday)}</b><span>Time today</span></div>
  <div class="tile"><b>${fmtSecs(totalSecs)}</b><span>Time total</span></div>
</div>

<h2>Page views — last 30 days</h2>
<div class="card"><div class="chart">${dayBars}</div></div>

<h2>Most-visited pages</h2>
<div class="card">${pageRows}</div>

<h2>People — tap a name for the full record</h2>
<div class="card"><table>
  <tr><th>Person</th><th>First seen</th><th>Last seen</th><th>Opens</th><th>Pages</th><th>Time</th></tr>
  ${vRows}
</table></div>`;
  return shell('Visiting Records', inner);
}

// the stats token, filled before rendering so drill-down links can carry it
let TOKEN_Q = '';

function userDetailHtml(user, perDay, perDayPage) {
  const now = Date.now();
  const totalSecs = perDay.reduce((a, d) => a + (Number(d.secs) || 0), 0);
  const totalViews = perDay.reduce((a, d) => a + (Number(d.views) || 0), 0);
  const daysHtml = perDay.map((d) => {
    const pages = perDayPage.filter((p) => p.day === d.day);
    const lmSecs = pages.filter((p) => pageCat(p.page) === 'lm').reduce((a, p) => a + (Number(p.secs) || 0), 0);
    const studySecs = pages.filter((p) => pageCat(p.page) === 'study').reduce((a, p) => a + (Number(p.secs) || 0), 0);
    const denom = Math.max(1, lmSecs + studySecs);
    const split = (lmSecs || studySecs)
      ? `<div class="split"><div class="s-lm" style="width:${Math.round((lmSecs / denom) * 100)}%"></div><div class="s-study" style="width:${Math.round((studySecs / denom) * 100)}%"></div></div>`
      : '';
    const pageRows = pages.map((p) => `
      <div class="daypage">
        <span class="cat ${esc(pageCat(p.page))}">${esc(CAT_LABELS[pageCat(p.page)] || 'Other')}</span>
        <span>${esc(pageLabel(p.page))}${p.views > 1 ? ` ×${p.views}` : ''}</span>
        <span class="t">${fmtSecs(p.secs)}</span>
      </div>`).join('');
    return `
      <div class="dayhead"><b>${dayLabel(d.day)}</b><span>${d.views} page view${d.views === 1 ? '' : 's'} · ${fmtSecs(d.secs)}</span></div>
      <div class="daypages">${pageRows}${split}</div>`;
  }).join('') || '<p class="empty">No page activity yet.</p>';

  const inner = `
<a class="back" href="?token=${esc(TOKEN_Q)}">← All people</a>
<h1>${esc(user.name)}</h1>
<p class="sub">First seen ${esc(humanTime(user.first_seen, now))} · Last seen ${esc(humanTime(user.last_seen, now))} · App ${esc(user.last_version || '—')}</p>

<div class="tiles">
  <div class="tile"><b>${user.opens}</b><span>Opens</span></div>
  <div class="tile"><b>${totalViews}</b><span>Pages</span></div>
  <div class="tile"><b>${fmtSecs(totalSecs)}</b><span>Total time</span></div>
  <div class="tile"><b>${perDay.length}</b><span>Active days</span></div>
</div>

<h2>Day by day — pages and time</h2>
<div class="card">${daysHtml}</div>`;
  return shell(user.name, inner);
}

function dayViewHtml(day, rows, perDayPage) {
  const byUser = {};
  for (const r of perDayPage) {
    (byUser[r.user_id] ||= []).push(r);
  }
  const userRows = rows.map((r) => {
    const pages = byUser[r.user_id] || [];
    const pageRows = pages.map((p) => `
      <div class="daypage">
        <span class="cat ${esc(pageCat(p.page))}">${esc(CAT_LABELS[pageCat(p.page)] || 'Other')}</span>
        <span>${esc(pageLabel(p.page))}${p.views > 1 ? ` ×${p.views}` : ''}</span>
        <span class="t">${fmtSecs(p.secs)}</span>
      </div>`).join('');
    return `
      <div class="dayhead"><b>${esc(r.name || 'Unnamed')}</b><span>${r.views} page view${r.views === 1 ? '' : 's'} · ${fmtSecs(r.secs)}</span></div>
      <div class="daypages">${pageRows || '<p class="empty">—</p>'}</div>`;
  }).join('') || '<p class="empty">Nobody was on that day.</p>';

  const inner = `
<a class="back" href="?token=${esc(TOKEN_Q)}">← All people</a>
<h1>${dayLabel(day)}</h1>
<p class="sub">Everyone who was on the app that day, and what they read.</p>
<div class="card">${userRows}</div>`;
  return shell(dayLabel(day), inner);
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
