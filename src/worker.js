import { DurableObject } from "cloudflare:workers";

const TOPICS = ['gaming', 'culture', 'english', 'history', 'general', 'iran'];
const AVATARS = ['😎', '🦁', '🐯', '🦊', '🐼', '🐲', '🦅', '🔥', '👑', '🚀', '🧠', '⚡'];
const REF_REWARD = 2;
const Q_TIME = 15000, REVEAL_TIME = 4000, Q_COUNT = 8, SEASON_MS = 30 * 86400000;
const LEAGUES = [
  { name: 'برنز', icon: '🥉', min: 0, win: 30, lose: 10 },
  { name: 'نقره', icon: '🥈', min: 300, win: 28, lose: 14 },
  { name: 'طلا', icon: '🥇', min: 700, win: 25, lose: 18 },
  { name: 'الماس', icon: '💎', min: 1300, win: 22, lose: 22 },
  { name: 'افسانه‌ای', icon: '👑', min: 2600, win: 18, lose: 28 }
];
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
  });
  return r.json().catch(() => ({ ok: false }));
}

// <verify>
async function verifyInitData(auth, token) {
  if (!auth.startsWith('tma ')) return null;
  const p = new URLSearchParams(auth.slice(4));
  const hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const enc = new TextEncoder();
  const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC',
    await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(data)));
  const secret = await hmac(enc.encode('WebAppData'), token);
  const sig = [...await hmac(secret, str)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sig !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 172800) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}
// </verify>

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/tg') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('no', { status: 403 });
      const u = await req.json().catch(() => null);
      const m = u && u.message;
      if (m && m.text && m.text.startsWith('/start')) {
        const pm = /^\/start\s+(ref|room)_([A-Za-z0-9]{3,15})/.exec(m.text);
        const wurl = url.origin + '/' + (pm ? '?' + pm[1] + '=' + pm[2] : '');
        await tg(env, 'sendMessage', {
          chat_id: m.chat.id,
          text: '🏆 به کوییز ایران خوش اومدی!\nبرای شروع روی دکمه زیر بزن.',
          reply_markup: { inline_keyboard: [[{ text: '🎮 ورود به بازی', web_app: { url: wurl } }]] }
        });
      }
      return new Response('ok');
    }
    if (url.pathname === '/ws') return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || !env.BOT_TOKEN) return json({ missing: [!env.WEBHOOK_SECRET && 'WEBHOOK_SECRET', !env.BOT_TOKEN && 'BOT_TOKEN'].filter(Boolean) });
      if (url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('no', { status: 403 });
      const a = await tg(env, 'setWebhook', { url: url.origin + '/tg', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message'] });
      const b = await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: '🎮 بازی', web_app: { url: url.origin + '/' } } });
      return json({ webhook: a, menu: b });
    }
    if (url.pathname.startsWith('/api/')) {
      const user = await verifyInitData(req.headers.get('Authorization') || '', env.BOT_TOKEN);
      if (!user) return json({ error: 'unauthorized' }, 401);
      const h = new Headers({ 'content-type': 'application/json' });
      h.set('x-uid', String(user.id));
      h.set('x-name', encodeURIComponent(user.first_name || ''));
      const stub = env.HUB.get(env.HUB.idFromName('main'));
      return stub.fetch(new Request(req.url, { method: req.method, headers: h, body: req.method === 'GET' ? undefined : req.body }));
    }
    return env.ASSETS.fetch(req);
  }
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql; this.env = env; this.cache = new Map(); this.rooms = new Map(); this.queue = new Map(); this.mmTimer = null;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players(id TEXT PRIMARY KEY, name TEXT, avatar TEXT DEFAULT '😎', xp INTEGER DEFAULT 0, coins INTEGER DEFAULT 0, cups INTEGER DEFAULT 0, wins INTEGER DEFAULT 0, losses INTEGER DEFAULT 0, banned INTEGER DEFAULT 0, until INTEGER DEFAULT 0, created INTEGER, seen INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS channels(username TEXT PRIMARY KEY, title TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, q TEXT, o TEXT, c INTEGER)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS qt ON questions(topic)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT)`);
    for (const c of ['ref_by TEXT', 'ref_paid INTEGER DEFAULT 0', 'refs INTEGER DEFAULT 0', 'scup INTEGER DEFAULT 0']) { try { this.sql.exec(`ALTER TABLE players ADD COLUMN ${c}`); } catch { } }
  }
  q(sql, ...b) { return this.sql.exec(sql, ...b).toArray(); }
  pub(p) {
    return { id: p.id, name: p.name, avatar: p.avatar, xp: p.xp, coins: p.coins, cups: p.cups, wins: p.wins, losses: p.losses, refs: p.refs || 0, scup: p.scup || 0, level: Math.floor(Math.sqrt(p.xp / 50)) + 1 };
  }
  validQ(it) {
    const q = String((it && it.q) || '').trim();
    const o = Array.isArray(it && it.o) ? it.o.map(x => String(x).trim()) : [];
    const c = Number(it && it.c);
    if (q.length < 3 || q.length > 500 || o.length !== 4 || o.some(x => !x || x.length > 200) || ![0, 1, 2, 3].includes(c)) return null;
    return { q, o, c };
  }
  async missing(uid) {
    const list = [this.env.MAIN_CHANNEL, ...this.q('SELECT username FROM channels').map(r => r.username)];
    const res = await Promise.all(list.map(async u => {
      const k = u + ':' + uid, c = this.cache.get(k);
      if (c && c.t > Date.now()) return c.ok ? null : u;
      const r = await tg(this.env, 'getChatMember', { chat_id: u, user_id: Number(uid) });
      const st = r.ok && r.result.status;
      const ok = ['creator', 'administrator', 'member'].includes(st) || (st === 'restricted' && r.result.is_member);
      this.cache.set(k, { ok, t: Date.now() + (ok ? 120000 : 4000) });
      return ok ? null : u;
    }));
    return res.filter(Boolean);
  }
  async fetch(req) {
    if (req.headers.get('Upgrade') === 'websocket') return this.openWs();
    this.season();
    const url = new URL(req.url), uid = req.headers.get('x-uid'), now = Date.now();
    const admin = uid === String(this.env.ADMIN_ID);
    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}));
    let p = this.q('SELECT * FROM players WHERE id=?', uid)[0], isNew = false;
    if (!p) {
      isNew = true;
      let nm = '';
      try { nm = decodeURIComponent(req.headers.get('x-name') || ''); } catch { }
      this.sql.exec('INSERT INTO players(id,name,created,seen) VALUES(?,?,?,?)', uid, nm.trim().slice(0, 20) || 'بازیکن', now, now);
      p = this.q('SELECT * FROM players WHERE id=?', uid)[0];
    } else this.sql.exec('UPDATE players SET seen=? WHERE id=?', now, uid);
    if (!admin && (p.banned || p.until > now)) return json({ error: 'banned', until: p.banned ? 0 : p.until }, 403);
    const path = url.pathname;
    if (path === '/api/me') {
      const ref = String(body.ref || '').replace(/\D/g, '').slice(0, 15);
      if (isNew && ref && ref !== uid && this.q('SELECT id FROM players WHERE id=?', ref)[0]) this.sql.exec('UPDATE players SET ref_by=? WHERE id=?', ref, uid);
      const missing = await this.missing(uid);
      p = this.q('SELECT * FROM players WHERE id=?', uid)[0];
      if (!missing.length && p.ref_by && !p.ref_paid) {
        this.sql.exec('UPDATE players SET ref_paid=1 WHERE id=?', uid);
        this.sql.exec('UPDATE players SET coins=coins+?, refs=refs+1 WHERE id=?', REF_REWARD, p.ref_by);
      }
      return json({ player: this.pub(p), isAdmin: admin, missing, topics: TOPICS, avatars: AVATARS, reward: REF_REWARD, leagues: LEAGUES, bot: this.env.BOT_USERNAME, app: this.env.APP_NAME || '', link: `https://t.me/${this.env.BOT_USERNAME}?start=ref_${uid}` });
    }
    if (path === '/api/lb') {
      const top = this.q('SELECT id,name,avatar,cups,scup FROM players WHERE banned=0 AND scup>0 ORDER BY scup DESC, cups DESC LIMIT 50').map(x => ({ name: x.name, avatar: x.avatar, cups: x.cups, scup: x.scup, me: x.id === uid }));
      const mine = this.q('SELECT scup FROM players WHERE id=?', uid)[0].scup || 0;
      const rank = mine > 0 ? 1 + this.q('SELECT COUNT(*) n FROM players WHERE banned=0 AND scup>?', mine)[0].n : null;
      return json({ top, rank, mine, end: Number(this.q("SELECT v FROM settings WHERE k='season'")[0].v) + SEASON_MS });
    }
    if (path === '/api/profile') {
      const name = String(body.name || '').trim().slice(0, 20);
      if (name.length < 2) return json({ error: 'اسم خیلی کوتاهه' }, 400);
      const av = AVATARS.includes(body.avatar) ? body.avatar : p.avatar;
      this.sql.exec('UPDATE players SET name=?, avatar=? WHERE id=?', name, av, uid);
      return json({ player: this.pub(this.q('SELECT * FROM players WHERE id=?', uid)[0]) });
    }
    if (path.startsWith('/api/admin/')) return admin ? this.adminApi(path, req.method, url, body, now) : json({ error: 'forbidden' }, 403);
    return json({ error: 'not found' }, 404);
  }
  // ---------- فصل و رتبه‌بندی ----------
  season() {
    const now = Date.now(), s = this.q("SELECT v FROM settings WHERE k='season'")[0];
    if (!s) { this.sql.exec("INSERT INTO settings(k,v) VALUES('season',?)", String(now)); return; }
    if (now - Number(s.v) < SEASON_MS) return;
    this.q('SELECT id FROM players WHERE banned=0 AND scup>0 ORDER BY scup DESC, cups DESC LIMIT 3').forEach((p, i) => this.sql.exec('UPDATE players SET coins=coins+? WHERE id=?', [50, 30, 20][i], p.id));
    this.sql.exec('UPDATE players SET scup=0');
    this.sql.exec("UPDATE settings SET v=? WHERE k='season'", String(now));
  }
  lg(cups) { let i = 0; LEAGUES.forEach((l, k) => { if (cups >= l.min) i = k; }); return i; }

  // ---------- بازی زنده (WebSocket) ----------
  openWs() {
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    server.accept();
    const c = { ws: server, uid: null, room: null };
    server.addEventListener('message', e => this.onMsg(c, e.data).catch(err => console.error(err)));
    server.addEventListener('close', () => this.onClose(c));
    server.addEventListener('error', () => this.onClose(c));
    return new Response(null, { status: 101, webSocket: client });
  }
  sendTo(ws, m) { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); } catch { } }
  bc(r, m) { for (const p of r.players.values()) this.sendTo(p.ws, m); }
  roomMsg(r) {
    const h = r.players.get(r.host);
    return { t: 'room', code: r.code, host: h ? h.id : null, max: r.max, state: r.state, players: [...r.players.values()].map(p => ({ id: p.id, name: p.name, avatar: p.avatar })) };
  }
  getP(uid, name) {
    let p = this.q('SELECT * FROM players WHERE id=?', uid)[0];
    if (!p) {
      const now = Date.now();
      this.sql.exec('INSERT INTO players(id,name,created,seen) VALUES(?,?,?,?)', uid, String(name || '').trim().slice(0, 20) || 'بازیکن', now, now);
      p = this.q('SELECT * FROM players WHERE id=?', uid)[0];
    }
    return p;
  }
  newRoom(extra) {
    let code;
    do { code = Array.from({ length: 5 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join(''); } while (this.rooms.has(code));
    const r = { code, host: null, max: 2, state: 'lobby', players: new Map(), qs: [], n: -1, phase: '', ans: {}, helped: {}, timer: null, kind: 'friend', anon: false, bot: false, ...extra };
    this.rooms.set(code, r);
    return r;
  }
  async onMsg(c, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'auth') {
      this.season();
      const user = await verifyInitData('tma ' + String(m.init || ''), this.env.BOT_TOKEN);
      if (!user) return this.sendTo(c.ws, { t: 'err', msg: 'ورود نامعتبر', fatal: true });
      const uid = String(user.id), p = this.getP(uid, user.first_name), admin = uid === String(this.env.ADMIN_ID);
      if (!admin && (p.banned || p.until > Date.now())) return this.sendTo(c.ws, { t: 'err', msg: 'حساب شما محدود شده', fatal: true });
      if (!admin && (await this.missing(uid)).length) return this.sendTo(c.ws, { t: 'err', msg: 'اول عضو چنل‌ها شو', fatal: true });
      c.uid = uid;
      this.queueDel(uid);
      this.sendTo(c.ws, { t: 'ready' });
      for (const r of this.rooms.values()) {
        const q = r.players.get(uid);
        if (q && r.state !== 'done') { q.ws = c.ws; q.conn = c; c.room = r; this.sendTo(c.ws, { t: 'you', id: q.id }); this.resync(c, r); break; }
      }
      return;
    }
    if (!c.uid) return;
    if (m.t === 'create') {
      if (c.room) this.leave(c);
      const r = this.newRoom({ host: c.uid, max: Math.min(6, Math.max(2, Number(m.max) || 2)) });
      this.addPlayer(r, c);
      return this.bc(r, this.roomMsg(r));
    }
    if (m.t === 'join') {
      const r = this.rooms.get(String(m.code || '').toUpperCase());
      if (!r || r.kind !== 'friend') return this.sendTo(c.ws, { t: 'err', msg: 'این اتاق پیدا نشد یا بسته شده' });
      if (c.room && c.room !== r) this.leave(c);
      const ex = r.players.get(c.uid);
      if (!ex) {
        if (r.state !== 'lobby') return this.sendTo(c.ws, { t: 'err', msg: 'بازی همین الان شروع شده' });
        if (r.players.size >= r.max) return this.sendTo(c.ws, { t: 'err', msg: 'اتاق پر است' });
        this.addPlayer(r, c);
      } else { ex.ws = c.ws; ex.conn = c; c.room = r; this.sendTo(c.ws, { t: 'you', id: ex.id }); }
      if (r.state === 'lobby') return this.bc(r, this.roomMsg(r));
      return this.resync(c, r);
    }
    if (m.t === 'queue') { if (!c.room) this.queueAdd(c); return; }
    if (m.t === 'unqueue') { this.queueDel(c.uid); return; }
    const r = c.room;
    if (!r) return;
    if (m.t === 'leave') return this.leave(c);
    if (m.t === 'start') {
      if (r.kind !== 'friend' || r.host !== c.uid || r.state !== 'lobby') return;
      r.qs = this.pickQs(Q_COUNT);
      if (!r.qs.length) return this.sendTo(c.ws, { t: 'err', msg: 'هنوز سؤالی تو بانک نیست' });
      r.state = 'playing'; r.n = -1; r.rewarded = r.players.size >= 2;
      return this.nextQ(r);
    }
    if (r.state !== 'playing' || r.phase !== 'q') return;
    if (m.t === 'ans') {
      const i = Number(m.i);
      if (!(i >= 0 && i < 4) || r.ans[c.uid] || (r.helped[c.uid] || []).includes(i)) return;
      r.ans[c.uid] = { i, t: Date.now() - r.startAt };
      this.sendTo(c.ws, { t: 'ack' });
      return this.maybeReveal(r);
    }
    if (m.t === 'help') {
      if (r.ans[c.uid] || r.helped[c.uid]) return;
      const kind = Number(m.kind) === 2 ? 2 : 1, cost = kind === 2 ? 30 : 15;
      const row = this.q('SELECT coins FROM players WHERE id=?', c.uid)[0];
      if (!row || row.coins < cost) return this.sendTo(c.ws, { t: 'err', msg: 'سکه کافی نداری' });
      const wrong = [0, 1, 2, 3].filter(i => i !== r.qs[r.n].a).sort(() => Math.random() - 0.5).slice(0, kind);
      this.sql.exec('UPDATE players SET coins=coins-? WHERE id=?', cost, c.uid);
      r.helped[c.uid] = wrong;
      return this.sendTo(c.ws, { t: 'hide', opts: wrong, coins: row.coins - cost });
    }
  }
  addPlayer(r, c, pid) {
    const p = this.q('SELECT name,avatar FROM players WHERE id=?', c.uid)[0], id = pid || c.uid;
    r.players.set(c.uid, { uid: c.uid, id, name: r.anon ? 'حریف ناشناس' : p.name, avatar: r.anon ? '🕶️' : p.avatar, score: 0, ok: 0, gain: 0, ws: c.ws, conn: c });
    c.room = r;
    this.sendTo(c.ws, { t: 'you', id });
  }
  leave(c) {
    this.onClose(c);
    c.room = null;
  }
  onClose(c) {
    const qe = this.queue.get(c.uid);
    if (qe && qe.c === c) this.queueDel(c.uid);
    const r = c.room;
    if (!r) return;
    const p = r.players.get(c.uid);
    if (!p || p.ws !== c.ws) return;
    p.ws = null;
    if (r.state === 'lobby') {
      r.players.delete(c.uid);
      if (!r.players.size) { this.rooms.delete(r.code); return; }
      if (r.host === c.uid) r.host = [...r.players.keys()][0];
      this.bc(r, this.roomMsg(r));
    } else if (![...r.players.values()].some(x => x.ws)) {
      clearTimeout(r.timer); this.rooms.delete(r.code);
    } else this.maybeReveal(r);
  }
  resync(c, r) {
    if (r.state === 'lobby' || r.kind === 'friend') this.sendTo(c.ws, this.roomMsg(r));
    if (r.phase === 'q' && r.curMsg) {
      this.sendTo(c.ws, { ...r.curMsg, ms: Math.max(0, Q_TIME - (Date.now() - r.startAt)) });
      if (r.helped[c.uid]) this.sendTo(c.ws, { t: 'hide', opts: r.helped[c.uid], coins: (this.q('SELECT coins FROM players WHERE id=?', c.uid)[0] || {}).coins });
    } else if (r.phase === 'rev' && r.lastRev) this.sendTo(c.ws, r.lastRev);
    else if (r.state === 'done' && r.end) this.sendTo(c.ws, r.end);
  }
  // ---------- بازی تصادفی ----------
  queueAdd(c) {
    if (this.queue.has(c.uid)) return;
    this.queue.set(c.uid, { c, cups: this.q('SELECT cups FROM players WHERE id=?', c.uid)[0].cups, since: Date.now() });
    this.sendTo(c.ws, { t: 'queued' });
    this.mmTick();
    if (this.queue.size && !this.mmTimer) this.mmTimer = setInterval(() => this.mmTick(), 2000);
  }
  queueDel(uid) {
    this.queue.delete(uid);
    if (!this.queue.size && this.mmTimer) { clearInterval(this.mmTimer); this.mmTimer = null; }
  }
  mmTick() {
    const now = Date.now(), list = [...this.queue.values()].sort((a, b) => a.cups - b.cups), used = new Set();
    for (let i = 0; i < list.length - 1; i++) {
      const a = list[i], b = list[i + 1];
      if (used.has(a.c.uid) || used.has(b.c.uid)) continue;
      const w = Math.max(now - a.since, now - b.since) / 1000;
      if (Math.abs(a.cups - b.cups) <= 200 + w * 40) { used.add(a.c.uid); used.add(b.c.uid); this.startRnd([a.c, b.c], false); }
    }
    for (const e of list) if (!used.has(e.c.uid) && now - e.since >= 10000) { used.add(e.c.uid); this.startRnd([e.c], true); }
  }
  startRnd(cs, bot) {
    cs.forEach(c => this.queueDel(c.uid));
    const r = this.newRoom({ kind: 'rnd', anon: true, bot, rewarded: true });
    cs.forEach((c, i) => this.addPlayer(r, c, 'p' + (i + 1)));
    if (bot) r.players.set('bot', { uid: 'bot', id: 'p2', name: 'ربات', avatar: '🤖', score: 0, ok: 0, gain: 0, ws: null, bot: true });
    const hs = [...r.players.values()].filter(p => !p.bot), cup = p => this.q('SELECT cups FROM players WHERE id=?', p.uid)[0].cups;
    for (const p of hs) {
      const o = hs.find(x => x !== p);
      this.sendTo(p.ws, { t: 'matched', bot: !!bot, opp: this.lg(o ? cup(o) : cup(p)) });
    }
    r.qs = this.pickQs(7);
    if (!r.qs.length) { this.bc(r, { t: 'err', msg: 'هنوز سؤالی تو بانک نیست' }); hs.forEach(p => { p.conn.room = null; }); this.rooms.delete(r.code); return; }
    r.state = 'playing';
    r.timer = setTimeout(() => {
      if (hs.some(p => !p.ws)) { this.bc(r, { t: 'err', msg: 'حریف قطع شد، دوباره جستجو کن' }); hs.forEach(p => { if (p.conn.room === r) p.conn.room = null; }); this.rooms.delete(r.code); return; }
      this.nextQ(r);
    }, 2500);
  }
  pickQs(n) {
    const topics = this.q('SELECT topic, COUNT(*) c FROM questions GROUP BY topic'), used = [], out = [];
    for (let i = 0; i < n && topics.some(t => t.c > 0); i++) {
      const avail = topics.filter(t => t.c > 0), t = avail[Math.floor(Math.random() * avail.length)];
      const row = this.q(`SELECT * FROM questions WHERE topic=? ${used.length ? `AND id NOT IN (${used.map(() => '?').join(',')})` : ''} ORDER BY RANDOM() LIMIT 1`, t.topic, ...used)[0];
      if (!row) { t.c = 0; i--; continue; }
      used.push(row.id);
      const o = JSON.parse(row.o), idx = [0, 1, 2, 3].sort(() => Math.random() - 0.5);
      out.push({ topic: row.topic, q: row.q, o: idx.map(k => o[k]), a: idx.indexOf(row.c) });
    }
    return out;
  }
  nextQ(r) {
    r.n++;
    if (r.n >= r.qs.length) return this.finish(r);
    r.phase = 'q'; r.startAt = Date.now(); r.ans = {}; r.helped = {};
    const q = r.qs[r.n];
    if (r.bot) {
      const h = [...r.players.values()].find(p => !p.bot), pc = [0.5, 0.6, 0.7, 0.8, 0.88][this.lg(this.q('SELECT cups FROM players WHERE id=?', h.uid)[0].cups)];
      const wrong = [0, 1, 2, 3].filter(i => i !== q.a);
      r.ans.bot = { i: Math.random() < pc ? q.a : wrong[Math.floor(Math.random() * 3)], t: 2500 + Math.random() * 9000 };
    }
    r.curMsg = { t: 'q', n: r.n + 1, total: r.qs.length, topic: q.topic, text: q.q, opts: q.o, ms: Q_TIME };
    this.bc(r, r.curMsg);
    clearTimeout(r.timer);
    r.timer = setTimeout(() => this.reveal(r), Q_TIME + 500);
  }
  maybeReveal(r) {
    if (r.phase !== 'q') return;
    const on = [...r.players.values()].filter(p => p.ws);
    if (on.length && on.every(p => r.ans[p.uid])) this.reveal(r);
  }
  reveal(r) {
    if (r.phase !== 'q') return;
    r.phase = 'rev'; clearTimeout(r.timer);
    const q = r.qs[r.n], picks = {};
    for (const p of r.players.values()) {
      const a = r.ans[p.uid]; let g = 0;
      if (a) { picks[p.id] = a.i; if (a.i === q.a) { g = Math.round(1000 - 500 * Math.min(a.t / Q_TIME, 1)); p.ok++; } }
      p.score += g; p.gain = g;
    }
    const players = [...r.players.values()].map(p => ({ id: p.id, name: p.name, avatar: p.avatar, score: p.score, gain: p.gain })).sort((a, b) => b.score - a.score);
    r.lastRev = { t: 'rev', correct: q.a, picks, players };
    this.bc(r, r.lastRev);
    r.timer = setTimeout(() => this.nextQ(r), REVEAL_TIME);
  }
  finish(r) {
    r.state = 'done'; r.phase = 'end';
    const list = [...r.players.values()].sort((a, b) => b.score - a.score), top = list[0].score, L = x => Math.floor(Math.sqrt(x / 50)) + 1, out = [], cupD = {};
    const hs = list.filter(p => !p.bot);
    if (r.kind === 'rnd' && !r.bot && hs.length === 2 && hs[0].score !== hs[1].score) {
      const [w, l] = hs, wr = this.q('SELECT cups FROM players WHERE id=?', w.uid)[0], lr = this.q('SELECT cups FROM players WHERE id=?', l.uid)[0];
      cupD[w.uid] = LEAGUES[this.lg(wr.cups)].win;
      cupD[l.uid] = -Math.min(LEAGUES[this.lg(lr.cups)].lose, lr.cups);
    }
    for (const p of list) {
      const info = { id: p.id, name: p.name, avatar: p.avatar, score: p.score, xp: 0, coins: 0, win: false, level: 0, up: false, cups: 0, cupsTotal: null, league: 0, lUp: 0 };
      if (!p.bot && r.rewarded) {
        const win = top > 0 && p.score === top, b = this.q('SELECT xp,cups,scup FROM players WHERE id=?', p.uid)[0];
        const xp = 10 + p.ok * 5 + (win ? 20 : 0), coins = win ? (r.bot ? 2 : 4) : (r.bot ? 0 : 1), d = cupD[p.uid] || 0;
        const nc = Math.max(0, b.cups + d), ns = Math.max(0, (b.scup || 0) + d);
        this.sql.exec('UPDATE players SET xp=xp+?, coins=coins+?, wins=wins+?, losses=losses+?, cups=?, scup=? WHERE id=?', xp, coins, win ? 1 : 0, win ? 0 : 1, nc, ns, p.uid);
        Object.assign(info, { xp, coins, win, level: L(b.xp + xp), up: L(b.xp + xp) > L(b.xp), cups: nc - b.cups, cupsTotal: nc, league: this.lg(nc), lUp: this.lg(nc) - this.lg(b.cups) });
      }
      out.push(info);
    }
    r.end = { t: 'end', kind: r.kind, bot: r.bot, players: out, rewarded: !!r.rewarded };
    this.bc(r, r.end);
    setTimeout(() => this.rooms.delete(r.code), 120000);
  }

  async adminApi(path, m, url, b, now) {
    const seg = path.split('/').slice(3), r = seg[0];
    if (r === 'questions') {
      if (m === 'GET') {
        const t = url.searchParams.get('topic'), s = url.searchParams.get('q') || '';
        const pg = Math.max(0, Number(url.searchParams.get('page')) || 0), a = [t, '%' + s + '%'];
        const total = this.q('SELECT COUNT(*) n FROM questions WHERE topic=? AND q LIKE ?', ...a)[0].n;
        const items = this.q('SELECT * FROM questions WHERE topic=? AND q LIKE ? ORDER BY id DESC LIMIT 15 OFFSET ?', ...a, pg * 15).map(x => ({ ...x, o: JSON.parse(x.o) }));
        return json({ total, items });
      }
      if (m === 'POST') {
        if (!TOPICS.includes(b.topic) || !Array.isArray(b.items)) return json({ error: 'ورودی نامعتبر' }, 400);
        const items = b.items.slice(0, 500); let n = 0;
        for (const it of items) {
          const v = this.validQ(it);
          if (v) { this.sql.exec('INSERT INTO questions(topic,q,o,c) VALUES(?,?,?,?)', b.topic, v.q, JSON.stringify(v.o), v.c); n++; }
        }
        return json({ added: n, skipped: items.length - n });
      }
      const id = Number(seg[1]);
      if (m === 'PUT') {
        const v = this.validQ(b);
        if (!v || !TOPICS.includes(b.topic)) return json({ error: 'ورودی نامعتبر' }, 400);
        this.sql.exec('UPDATE questions SET topic=?, q=?, o=?, c=? WHERE id=?', b.topic, v.q, JSON.stringify(v.o), v.c, id);
        return json({ ok: true });
      }
      if (m === 'DELETE') { this.sql.exec('DELETE FROM questions WHERE id=?', id); return json({ ok: true }); }
    }
    if (r === 'channels') {
      if (m === 'GET') return json({ main: this.env.MAIN_CHANNEL, items: this.q('SELECT * FROM channels') });
      if (m === 'POST') {
        const u = '@' + String(b.username || '').replace(/^@/, '').trim();
        if (u.length < 4) return json({ error: 'یوزرنیم نامعتبر' }, 400);
        const c = await tg(this.env, 'getChat', { chat_id: u });
        if (!c.ok) return json({ error: 'چنل پیدا نشد' }, 400);
        const me = await tg(this.env, 'getMe');
        const mm = await tg(this.env, 'getChatMember', { chat_id: u, user_id: me.result.id });
        if (!mm.ok || !['administrator', 'creator'].includes(mm.result.status)) return json({ error: 'بات تو این چنل ادمین نیست' }, 400);
        this.sql.exec('INSERT OR REPLACE INTO channels(username,title) VALUES(?,?)', u, c.result.title || u);
        return json({ ok: true });
      }
      if (m === 'DELETE') { this.sql.exec('DELETE FROM channels WHERE username=?', '@' + seg[1]); return json({ ok: true }); }
    }
    if (r === 'players' && m === 'GET') {
      const s = url.searchParams.get('q') || '';
      return json({ items: this.q('SELECT id,name,xp,cups,coins,banned,until FROM players WHERE name LIKE ? OR id=? ORDER BY seen DESC LIMIT 20', '%' + s + '%', s), total: this.q('SELECT COUNT(*) n FROM players')[0].n });
    }
    if (r === 'coins' && m === 'POST') {
      const id = String(b.id || '').replace(/\D/g, ''), n = Math.trunc(Number(b.amount));
      if (!id || !n || Math.abs(n) > 100000) return json({ error: 'آیدی یا تعداد سکه نامعتبره' }, 400);
      const t = this.q('SELECT coins FROM players WHERE id=?', id)[0];
      if (!t) return json({ error: 'بازیکنی با این آیدی پیدا نشد' }, 404);
      const coins = Math.max(0, t.coins + n);
      this.sql.exec('UPDATE players SET coins=? WHERE id=?', coins, id);
      return json({ ok: true, coins });
    }
    if (r === 'ban' && m === 'POST') {
      const id = String(b.id), h = Number(b.hours);
      if (id === String(this.env.ADMIN_ID)) return json({ error: 'نمیشه خودت رو بن کنی' }, 400);
      if (h === 0) this.sql.exec('UPDATE players SET banned=0, until=0 WHERE id=?', id);
      else if (h < 0) this.sql.exec('UPDATE players SET banned=1 WHERE id=?', id);
      else this.sql.exec('UPDATE players SET banned=0, until=? WHERE id=?', now + h * 3600000, id);
      return json({ ok: true });
    }
    return json({ error: 'not found' }, 404);
  }
}
