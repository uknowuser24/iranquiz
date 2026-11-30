import { DurableObject } from "cloudflare:workers";

const TOPICS = ['gaming', 'culture', 'english', 'history', 'general', 'iran'];
const AVATARS = ['😎', '🦁', '🐯', '🦊', '🐼', '🐲', '🦅', '🔥', '👑', '🚀', '🧠', '⚡'];
const REF_REWARD = 2;
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {})
  });
  return r.json().catch(() => ({ ok: false }));
}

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

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/tg') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('no', { status: 403 });
      const u = await req.json().catch(() => null);
      const m = u && u.message;
      if (m && m.text && m.text.startsWith('/start')) {
        const pm = /^\/start\s+ref_(\d{3,15})/.exec(m.text);
        const wurl = url.origin + '/' + (pm ? '?ref=' + pm[1] : '');
        await tg(env, 'sendMessage', {
          chat_id: m.chat.id,
          text: '🏆 به کوییز ایران خوش اومدی!\nبرای شروع روی دکمه زیر بزن.',
          reply_markup: { inline_keyboard: [[{ text: '🎮 ورود به بازی', web_app: { url: wurl } }]] }
        });
      }
      return new Response('ok');
    }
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
    this.sql = ctx.storage.sql; this.env = env; this.cache = new Map();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS players(id TEXT PRIMARY KEY, name TEXT, avatar TEXT DEFAULT '😎', xp INTEGER DEFAULT 0, coins INTEGER DEFAULT 0, cups INTEGER DEFAULT 0, wins INTEGER DEFAULT 0, losses INTEGER DEFAULT 0, banned INTEGER DEFAULT 0, until INTEGER DEFAULT 0, created INTEGER, seen INTEGER)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS channels(username TEXT PRIMARY KEY, title TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS questions(id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, q TEXT, o TEXT, c INTEGER)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS qt ON questions(topic)`);
    for (const c of ['ref_by TEXT', 'ref_paid INTEGER DEFAULT 0', 'refs INTEGER DEFAULT 0']) { try { this.sql.exec(`ALTER TABLE players ADD COLUMN ${c}`); } catch { } }
  }
  q(sql, ...b) { return this.sql.exec(sql, ...b).toArray(); }
  pub(p) {
    return { id: p.id, name: p.name, avatar: p.avatar, xp: p.xp, coins: p.coins, cups: p.cups, wins: p.wins, losses: p.losses, refs: p.refs || 0, level: Math.floor(Math.sqrt(p.xp / 50)) + 1 };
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
      return json({ player: this.pub(p), isAdmin: admin, missing, topics: TOPICS, avatars: AVATARS, reward: REF_REWARD, link: `https://t.me/${this.env.BOT_USERNAME}?start=ref_${uid}` });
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
