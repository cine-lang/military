// newrecruit.kr 방문 통계 수집기 (Cloudflare Worker + Durable Object, SQLite)
// - POST /c            : 사이트가 보내는 기록 (페이지 방문 pv, 이벤트 ev, 접속 신호 hb, 나감 bye)
// - GET  /api/stats    : 관리자 통계 (Authorization: Bearer <관리자 키>)
// - POST /api/register : 관리자 키 최초 1회 등록 (이미 등록돼 있으면 거부)
// 개인 식별 정보는 저장하지 않습니다. 방문자 ID는 브라우저가 만든 무작위 값이에요.

const ORIGINS = ['https://newrecruit.kr', 'https://www.newrecruit.kr', 'https://cine-lang.github.io'];
const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const LIVE_MS = 150000;      // 마지막 신호 뒤 이 시간이 지나면 접속 종료로 봄 (사이트는 60초마다 신호)
const MAX_WARD = 9999;

const okOrigin = (o, env) => ORIGINS.includes(o) || (env.ALLOW_DEV === '1' && DEV_ORIGIN.test(o));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('origin') || '';
    const cors = {
      'access-control-allow-origin': okOrigin(origin, env) ? origin : ORIGINS[0],
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-max-age': '86400',
      'vary': 'origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (url.pathname === '/healthz') return new Response('ok', { headers: cors });
    const stub = env.STATS.get(env.STATS.idFromName('main'));

    if (url.pathname === '/c' && req.method === 'POST') {
      if (!okOrigin(origin, env)) return new Response('forbidden', { status: 403, headers: cors });
      const body = await req.text();
      if (body.length > 1500) return new Response('too large', { status: 413, headers: cors });
      await stub.fetch('https://do/c', { method: 'POST', body, headers: { 'x-ua': (req.headers.get('user-agent') || '').slice(0, 400), 'x-geo': encodeURIComponent(geo(req.cf)) } });
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === '/api/stats' && req.method === 'GET') {
      const r = await stub.fetch('https://do/stats' + url.search, { headers: { authorization: req.headers.get('authorization') || '' } });
      return withHeaders(r, { ...cors, 'cache-control': 'no-store' });
    }
    if (url.pathname === '/api/register' && req.method === 'POST') {
      if (!okOrigin(origin, env)) return new Response('forbidden', { status: 403, headers: cors });
      const r = await stub.fetch('https://do/register', { method: 'POST', body: await req.text() });
      return withHeaders(r, { ...cors, 'cache-control': 'no-store' });
    }
    return new Response('not found', { status: 404, headers: cors });
  },
};

// 지역: Cloudflare가 IP로 추정한 시·도 (통신사 IP라 서울로 잡히는 경우가 많아 대략적인 값)
const KR_REGION = [[/seoul/, '서울'], [/busan/, '부산'], [/daegu/, '대구'], [/incheon/, '인천'], [/gwangju/, '광주'], [/daejeon/, '대전'], [/ulsan/, '울산'], [/sejong/, '세종'], [/gyeonggi/, '경기'], [/gangwon/, '강원'], [/north chungcheong|chungcheongbuk/, '충북'], [/south chungcheong|chungcheongnam/, '충남'], [/north jeolla|jeollabuk|jeonbuk/, '전북'], [/south jeolla|jeollanam/, '전남'], [/north gyeongsang|gyeongsangbuk/, '경북'], [/south gyeongsang|gyeongsangnam/, '경남'], [/jeju/, '제주']];
function geo(cf) {
  const c = (cf && cf.country) || '', r = String((cf && cf.region) || '').toLowerCase();
  if (!c) return '알 수 없음';
  if (c !== 'KR') return '해외 · ' + c;
  for (const [re, name] of KR_REGION) if (re.test(r)) return name;
  return '국내 · 기타';
}

function withHeaders(r, h) { const out = new Response(r.body, r); for (const [k, v] of Object.entries(h)) out.headers.set(k, v); return out; }
const safeDecode = s => { try { return decodeURIComponent(s); } catch (e) { return ''; } };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

// 한국 시간 기준 날짜·시간 키
function kst(t = Date.now()) {
  const d = new Date(t + 9 * 3600e3);
  const day = d.toISOString().slice(0, 10);
  return { day, hour: day + 'T' + String(d.getUTCHours()).padStart(2, '0') };
}
function device(ua) {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iPhone·iPad';
  if (/Macintosh/i.test(ua) && /Mobile\//.test(ua)) return 'iPhone·iPad';
  if (/Android/i.test(ua)) return '안드로이드';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  return '기타';
}
const isBot = ua => !ua || /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|kakaotalk-scrap|yeti/i.test(ua) && !/KAKAOTALK\s/i.test(ua);
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯]/g, '').trim().slice(0, n);
async function sha256(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }

export class Stats {
  constructor(state) {
    this.state = state;
    this.sql = state.storage.sql;
    this.live = new Map();      // sid -> { at, g, w }
    this.hourPeak = null;       // { hour, n } 메모리 캐시
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS vis (vid TEXT PRIMARY KEY, first TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dvis (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, pv INTEGER NOT NULL DEFAULT 0, uv INTEGER NOT NULL DEFAULT 0, nv INTEGER NOT NULL DEFAULT 0, mob INTEGER NOT NULL DEFAULT 0, peak INTEGER NOT NULL DEFAULT 0, peak_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS hourly (h TEXT PRIMARY KEY, pv INTEGER NOT NULL DEFAULT 0, peak INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS dim (day TEXT NOT NULL, k TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, nv INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k, key)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/c') { this.collect(await req.text(), req.headers.get('x-ua') || '', safeDecode(req.headers.get('x-geo') || '')); return new Response(null, { status: 204 }); }
    if (url.pathname === '/register') return this.register(await req.text());
    if (url.pathname === '/stats') {
      const st = await this.auth(req.headers.get('authorization') || '');
      if (st !== 'ok') return json({ error: st }, 401);
      return json(this.stats(Number(url.searchParams.get('days')) || 30));
    }
    return new Response('not found', { status: 404 });
  }

  meta(k) { const r = this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray(); return r.length ? r[0].v : null; }
  setMeta(k, v) { this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v)); }

  async auth(header) {
    const kh = this.meta('keyhash');
    if (!kh) return 'unregistered';
    const m = /^Bearer ([0-9a-f]{64})$/.exec(header);
    if (!m) return 'unauthorized';
    return (await sha256(m[1])) === kh ? 'ok' : 'unauthorized';
  }
  async register(body) {
    let key = ''; try { key = String(JSON.parse(body).key || ''); } catch (e) {}
    if (!/^[0-9a-f]{64}$/.test(key)) return json({ error: 'bad key' }, 400);
    const kh = this.meta('keyhash');
    const h = await sha256(key);
    if (kh) return json({ ok: kh === h, already: true }, kh === h ? 200 : 409);
    this.setMeta('keyhash', h); this.setMeta('keyhash_at', Date.now());
    return json({ ok: true });
  }

  collect(body, ua, geo) {
    let m; try { m = JSON.parse(body); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const now = Date.now(), { day, hour } = kst(now);
    if (m.t === 'pv') {
      if (isBot(ua)) return;
      const vid = clean(m.v, 40); if (!/^[a-z0-9]{8,40}$/i.test(vid)) return;
      const ref = clean(m.r, 40) || '직접 입력·북마크';
      const dev = device(ua), mob = /iPhone·iPad|안드로이드/.test(dev) ? 1 : 0;
      const isNew = this.sql.exec('INSERT INTO vis (vid, first) VALUES (?, ?) ON CONFLICT(vid) DO NOTHING RETURNING vid', vid, day).toArray().length ? 1 : 0;
      const newToday = this.sql.exec('INSERT INTO dvis (day, vid) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING vid', day, vid).toArray().length ? 1 : 0;
      this.sql.exec(`INSERT INTO daily (day, pv, uv, nv, mob) VALUES (?, 1, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET pv = pv + 1, uv = uv + excluded.uv, nv = nv + excluded.nv, mob = mob + excluded.mob`, day, newToday, isNew, mob);
      this.sql.exec('INSERT INTO hourly (h, pv) VALUES (?, 1) ON CONFLICT(h) DO UPDATE SET pv = pv + 1', hour);
      this.bump(day, 'ref', ref, isNew);
      this.bump(day, 'dev', dev, isNew);
      this.bump(day, 'geo', clean(geo, 20) || '알 수 없음', isNew);
      // 오늘·어제만 있으면 되는 일별 방문자 목록은 가끔 정리
      if (Math.random() < 0.01) this.sql.exec('DELETE FROM dvis WHERE day < ?', kst(now - 3 * 864e5).day);
    } else if (m.t === 'ev') {
      const e = clean(m.e, 30); if (!/^[a-z_]{2,30}$/.test(e)) return;
      this.bump(day, 'ev', e, 0);
    } else if (m.t === 'hb' || m.t === 'bye') {
      const sid = clean(m.s, 40); if (!/^[a-z0-9]{8,40}$/i.test(sid)) return;
      if (m.t === 'bye') { this.live.delete(sid); return; }
      if (isBot(ua)) return;
      const w = Number(m.w);
      this.live.set(sid, { at: now, g: m.g ? 1 : 0, w: Number.isInteger(w) && w > 0 && w <= MAX_WARD ? w : 0 });
      this.recordPeak(now);
    }
  }
  bump(day, k, key, nv) {
    this.sql.exec('INSERT INTO dim (day, k, key, n, nv) VALUES (?, ?, ?, 1, ?) ON CONFLICT(day, k, key) DO UPDATE SET n = n + 1, nv = nv + excluded.nv', day, k, key, nv);
  }
  prune(now) { for (const [s, p] of this.live) if (now - p.at > LIVE_MS) this.live.delete(s); }
  recordPeak(now) {
    this.prune(now);
    const n = this.live.size, { day, hour } = kst(now);
    if (!this.hourPeak || this.hourPeak.hour !== hour) {
      const r = this.sql.exec('SELECT peak FROM hourly WHERE h = ?', hour).toArray();
      this.hourPeak = { hour, n: r.length ? r[0].peak : 0 };
    }
    if (n <= this.hourPeak.n) return;
    this.hourPeak.n = n;
    this.sql.exec('INSERT INTO hourly (h, peak) VALUES (?, ?) ON CONFLICT(h) DO UPDATE SET peak = MAX(peak, excluded.peak)', hour, n);
    this.sql.exec(`INSERT INTO daily (day, peak, peak_at) VALUES (?, ?, ?)
      ON CONFLICT(day) DO UPDATE SET peak_at = CASE WHEN excluded.peak > peak THEN excluded.peak_at ELSE peak_at END, peak = MAX(peak, excluded.peak)`, day, n, now);
    const best = Number(this.meta('peak') || 0);
    if (n > best) { this.setMeta('peak', n); this.setMeta('peak_at', now); }
  }

  stats(days) {
    const now = Date.now();
    this.prune(now);
    days = Math.max(1, Math.min(9999, Math.floor(days)));
    const from = kst(now - (Math.min(days, 4000) - 1) * 864e5).day;
    const daily = this.sql.exec('SELECT day, pv, uv, nv, mob, peak, peak_at FROM daily WHERE day >= ? ORDER BY day', from).toArray();
    const dims = this.sql.exec('SELECT k, key, SUM(n) AS n, SUM(nv) AS nv FROM dim WHERE day >= ? GROUP BY k, key ORDER BY n DESC', from).toArray();
    const refDaily = this.sql.exec("SELECT day, key, n FROM dim WHERE k = 'ref' AND day >= ? ORDER BY day, n DESC", from).toArray();
    const hourFrom = kst(now - Math.min(days, 400) * 864e5).day;
    const hourly = this.sql.exec('SELECT h, pv, peak FROM hourly WHERE h >= ? ORDER BY h', hourFrom).toArray();
    const last48 = this.sql.exec('SELECT h, pv, peak FROM hourly WHERE h >= ? ORDER BY h', kst(now - 48 * 3600e3).hour).toArray();
    const all = this.sql.exec('SELECT COUNT(*) AS n, MIN(first) AS first FROM vis').toArray()[0];
    const allPv = this.sql.exec('SELECT COALESCE(SUM(pv), 0) AS pv FROM daily').toArray()[0].pv;
    let game = 0; const wards = {};
    for (const p of this.live.values()) { if (p.g) { game++; if (p.w) wards[p.w] = (wards[p.w] || 0) + 1; } }
    return {
      at: now, days,
      now: { total: this.live.size, game, gate: this.live.size - game, wards },
      allTime: { visitors: all.n, since: all.first, pv: allPv, peak: Number(this.meta('peak') || 0), peakAt: Number(this.meta('peak_at') || 0) },
      daily, dims, refDaily, hourly, last48,
    };
  }
}
