'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
/* IA: Groq como principal (texto) y Cloudflare Workers AI para imágenes y como respaldo */
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_MODEL_QUICK = process.env.GROQ_MODEL_QUICK || 'llama-3.1-8b-instant';
const GROQ_MODEL_BIG = process.env.GROQ_MODEL_BIG || 'llama-3.3-70b-versatile';
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const CF_MODEL = process.env.CLOUDFLARE_MODEL || '@cf/meta/llama-4-scout-17b-16e-instruct';
const HAS_GROQ = !!GROQ_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const HAS_CLAUDE = !!ANTHROPIC_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const HAS_GEMINI = !!GEMINI_API_KEY;
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
const GEMINI = { model: process.env.GEMINI_MODEL || '', quick: process.env.GEMINI_MODEL_QUICK || '', ok: false, effort: process.env.GEMINI_REASONING || 'low' };
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const CLAUDE_MODEL_QUICK = process.env.CLAUDE_MODEL_QUICK || 'claude-haiku-5-5';
const HAS_CF = !!(CF_ACCOUNT_ID && CF_API_TOKEN);
const AI_READY = HAS_CLAUDE || HAS_GEMINI || HAS_GROQ || HAS_CF;

if (!DATABASE_URL) { console.error('Falta DATABASE_URL'); process.exit(1); }
if (!process.env.SESSION_SECRET) console.warn('Aviso: SESSION_SECRET no está definido; las sesiones se cerrarán al reiniciar.');

const pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 5 });

// Superadministradora: solo Ainara. Se reconoce por el identificador fijo de su cuenta, no por el nombre,
// así que nadie más puede llegar a serlo aunque se registre con un nombre parecido.
// Es la única que puede nombrar o quitar administradores y eliminar cuentas.
const SUPERADMIN_ID = (process.env.SUPERADMIN_ID || 'gQOHNACJwGC9Au-v').trim();

async function migrate() {
  const sql = [
    `CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, username text UNIQUE NOT NULL, pass text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS docs (user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, doc_id text NOT NULL, body jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, doc_id))`,
    `CREATE TABLE IF NOT EXISTS shares (dst_user text NOT NULL REFERENCES users(id) ON DELETE CASCADE, dst_sid text NOT NULL, src_user text NOT NULL REFERENCES users(id) ON DELETE CASCADE, src_sid text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (dst_user, dst_sid))`,
    `CREATE TABLE IF NOT EXISTS qbank (user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, subj text NOT NULL, topic text NOT NULL, body jsonb NOT NULL, n int NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (user_id, subj, topic))`,
    `CREATE TABLE IF NOT EXISTS shared (code text PRIMARY KEY, owner text NOT NULL REFERENCES users(id) ON DELETE CASCADE, body jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS scores (code text NOT NULL REFERENCES shared(code) ON DELETE CASCADE, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, body jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (code, user_id))`,
    `CREATE TABLE IF NOT EXISTS assets (id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS admin_log (id serial PRIMARY KEY, admin_id text, admin_name text NOT NULL DEFAULT '', action text NOT NULL, target_id text, target_label text NOT NULL DEFAULT '', detail text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS tts_cache (key text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE IF NOT EXISTS messages (id serial PRIMARY KEY, user_id text, username text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '', kind text NOT NULL DEFAULT 'consulta', subject text NOT NULL DEFAULT '', body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz, resolved_by text)`
  ];
  for (const q of sql) await pool.query(q);
  const extra = [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS email text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at timestamptz`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS suspend_reason text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS delete_suggested_at timestamptz`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS delete_suggested_by text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS delete_suggested_reason text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS session_ver integer NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at timestamptz`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS online_at timestamptz`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS online_where text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS online_device text`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS sess_start timestamptz`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions integer NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS active_s bigint NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS activity (user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, day date NOT NULL, secs integer NOT NULL DEFAULT 0, sessions integer NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower ON users (lower(email)) WHERE email IS NOT NULL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower ON users (lower(username))`
  ];
  for (const q of extra) { try { await pool.query(q); } catch (e) { console.warn('Migración:', e.message); } }
  // Solo hay una superadministradora: la cuenta con el identificador configurado.
  await pool.query("UPDATE users SET role='user' WHERE role='superadmin' AND id<>$1", [SUPERADMIN_ID]);
  // La cuenta de la superadministradora no se puede borrar nunca, ni siquiera por SQL directo.
  await pool.query(`CREATE OR REPLACE FUNCTION protect_superadmin() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF OLD.id = '${SUPERADMIN_ID.replace(/'/g,"''")}' OR OLD.role = 'superadmin' THEN RAISE EXCEPTION 'La cuenta de la superadministradora no se puede eliminar.'; END IF; RETURN OLD; END $f$`);
  await pool.query('DROP TRIGGER IF EXISTS users_protect_superadmin ON users');
  await pool.query('CREATE TRIGGER users_protect_superadmin BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION protect_superadmin()');
  await pool.query("UPDATE users SET role='superadmin', suspended_at=NULL, suspend_reason=NULL, delete_suggested_at=NULL WHERE id=$1", [SUPERADMIN_ID]);
}

/* ---------- sesiones ---------- */
const COOKIE = 'mnema_s';
const sign = (v) => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url');
function makeToken(uid, ver) { const exp = Date.now() + 1000 * 60 * 60 * 24 * 60; const v = uid + '.' + (ver || 0) + '.' + exp; return v + '.' + sign(v); }
function readToken(t) {
  if (!t) return null; const parts = t.split('.'); if (parts.length !== 4) return null;
  const v = parts.slice(0, 3).join('.'); const sig = parts[3]; const good = sign(v);
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  if (Number(parts[2]) < Date.now()) return null; return { uid: parts[0], ver: Number(parts[1]) || 0 };
}
function cookies(req) { const out = {}; (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return out; }
function setSession(res, u) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append('Set-Cookie', `${COOKIE}=${u ? makeToken(u.id, u.session_ver) : ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${u ? 60 * 60 * 24 * 60 : 0}${secure}`);
}
const USER_COLS = 'id, username, email, display_name, avatar, role, suspended_at, suspend_reason, session_ver, last_seen_at, created_at, delete_suggested_at, delete_suggested_by, delete_suggested_reason';
const userCache = new Map();
function forget(uid) { userCache.delete(uid); }
async function loadUser(id) { const r = await pool.query(`SELECT ${USER_COLS} FROM users WHERE id=$1`, [id]); return r.rows[0] || null; }
async function sessionUser(req) {
  const tok = readToken(cookies(req)[COOKIE]); if (!tok) return null;
  let c = userCache.get(tok.uid);
  if (!c || Date.now() - c.t > 15000) {
    c = { u: await loadUser(tok.uid), t: Date.now() }; userCache.set(tok.uid, c);
    if (c.u && (!c.u.last_seen_at || Date.now() - new Date(c.u.last_seen_at).getTime() > 5 * 60e3)) pool.query('UPDATE users SET last_seen_at=now() WHERE id=$1', [tok.uid]).catch(() => {});
  }
  if (!c.u || (c.u.session_ver || 0) !== tok.ver) return null;
  return c.u;
}
async function auth(req, res, next) {
  try {
    const u = await sessionUser(req);
    if (!u) return res.status(401).json({ error: 'not_signed_in' });
    if (u.suspended_at) return res.status(403).json({ code: 'suspended', error: 'Tu cuenta está suspendida.' + (u.suspend_reason ? ' Motivo: ' + u.suspend_reason : '') });
    req.uid = u.id; req.user = u; next();
  } catch (e) { next(e); }
}

function hashPass(p) { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(p, salt, 64); return salt.toString('hex') + ':' + h.toString('hex'); }
function checkPass(p, stored) { const [s, h] = stored.split(':'); const hh = crypto.scryptSync(p, Buffer.from(s, 'hex'), 64); return crypto.timingSafeEqual(hh, Buffer.from(h, 'hex')); }
const newId = () => crypto.randomBytes(12).toString('base64url');

/* ---------- límites ---------- */
const buckets = new Map();
function limit(key, max, windowMs) {
  const now = Date.now(); const b = buckets.get(key) || []; const fresh = b.filter(t => now - t < windowMs);
  if (fresh.length >= max) { buckets.set(key, fresh); return false; } fresh.push(now); buckets.set(key, fresh); return true;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });
app.use('/api', express.json({ limit: '30mb' }));
/* errores de rutas async → manejador de errores */
for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
  const orig = app[m].bind(app);
  app[m] = (p, ...hs) => orig(p, ...hs.map(h => (typeof h === 'function' && h.length < 4) ? (req, res, next) => { try { const r = h(req, res, next); if (r && typeof r.catch === 'function') r.catch(next); } catch (e) { next(e); } } : h));
}
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; this.expose = true; } }

app.get('/healthz', (req, res) => res.send('ok'));

/* ---------- cuentas ---------- */
const USER_RE = /^[\p{L}\p{N}_.\-]{3,30}$/u;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const isSuper = (u) => !!u && u.id === SUPERADMIN_ID && u.role === 'superadmin';
const isAdmin = (u) => !!u && (u.role === 'admin' || isSuper(u));
const publicUser = (u) => u && ({ id: u.id, username: u.username, email: u.email || '', displayName: u.display_name || '', avatarUrl: u.avatar || '', role: isSuper(u) ? 'superadmin' : u.role === 'admin' ? 'admin' : 'user', isAdmin: isAdmin(u), isSuperadmin: isSuper(u) });
function dupMsg(e) { const c = String(e.constraint || e.detail || ''); return /email/.test(c) ? 'Ese correo ya está registrado.' : 'Ese nombre de usuario ya está en uso.'; }
const USER_HELP = 'El nombre de usuario debe tener entre 3 y 30 letras, números, puntos, guiones o guiones bajos, sin espacios.';

app.post('/api/register', async (req, res) => {
  const username = String(req.body.username || '').trim(); const password = String(req.body.password || '');
  const email = String(req.body.email || '').trim().toLowerCase(); const displayName = String(req.body.displayName || '').trim().slice(0, 60);
  if (!USER_RE.test(username)) return res.status(400).json({ error: USER_HELP });
  if (!email) return res.status(400).json({ error: 'El correo es obligatorio.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'El correo no parece válido.' });
  if (password.length < 6) return res.status(400).json({ error: 'La contraseña debe tener al menos 6 caracteres.' });
  if (!limit('reg:' + req.ip, 10, 3600e3)) return res.status(429).json({ error: 'Demasiados intentos. Prueba más tarde.' });
  const id = newId(); const role = 'user';
  try { await pool.query('INSERT INTO users (id, username, pass, email, display_name, role, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,now())', [id, username, hashPass(password), email, displayName || null, role]); }
  catch (e) { if (e.code === '23505') return res.status(409).json({ error: dupMsg(e) }); throw e; }
  const u = await loadUser(id); setSession(res, u); res.json(publicUser(u));
});
app.post('/api/login', async (req, res) => {
  const login = String(req.body.username || '').trim(); const password = String(req.body.password || '');
  if (!limit('login:' + req.ip, 20, 600e3)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
  const r = await pool.query('SELECT id, pass FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [login]);
  if (!r.rows[0] || !checkPass(password, r.rows[0].pass)) return res.status(401).json({ error: 'Usuario, correo o contraseña incorrectos.' });
  const u = await loadUser(r.rows[0].id);
  if (u.suspended_at) return res.status(403).json({ error: 'Tu cuenta está suspendida.' + (u.suspend_reason ? ' Motivo: ' + u.suspend_reason : '') + ' Si crees que es un error, escribe a la administración.' });
  forget(u.id); setSession(res, u); res.json(publicUser(u));
});
app.post('/api/logout', (req, res) => { setSession(res, null); res.json({ ok: true }); });

/* ---------- varias cuentas (solo superadministración): añadir cuentas y cambiar sin cerrar sesión ---------- */
const ACCTS = 'mnema_a';
/* enlace de cuenta: no depende de la contraseña ni de la versión de sesión, así no se pierde al cambiarla */
function makeLink(uid) { const v = 'L' + uid + '.' + '0'; return v + '.' + sign('acct:' + v); }
function readLink(t) {
  const parts = String(t || '').split('.'); if (parts.length !== 3 || parts[0][0] !== 'L') return null;
  const v = parts[0] + '.' + parts[1]; const good = sign('acct:' + v);
  if (parts[2].length !== good.length || !crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(good))) return null;
  return parts[0].slice(1);
}
function setAccts(res, toks) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const v = toks && toks.length ? encodeURIComponent(toks.join('~')) : '';
  res.append('Set-Cookie', `${ACCTS}=${v}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${v ? 60 * 60 * 24 * 400 : 0}${secure}`);
}
async function acctState(req) {
  const cur = await sessionUser(req); if (!cur) return null;
  const raw = (cookies(req)[ACCTS] || '').split('~').filter(Boolean).slice(0, 12);
  const list = []; const seen = new Set([cur.id]);
  list.push({ u: cur, tok: makeLink(cur.id) });
  const linked = new Set();
  for (const t of raw) {
    const uid = readLink(t); if (uid) linked.add(uid); if (!uid || seen.has(uid)) continue;
    const u = await loadUser(uid); if (!u) continue;
    seen.add(u.id); list.push({ u, tok: t });
  }
  /* solo vale si la cuenta actual es la superadministradora o una de las que ella añadió */
  return { cur, list, allowed: isSuper(cur) || (linked.has(cur.id) && list.some(x => isSuper(x.u))) };
}
const acctPublic = (u) => ({ id: u.id, username: u.username, displayName: u.display_name || '', avatarUrl: u.avatar || '', isSuperadmin: isSuper(u) });
app.get('/api/accounts', async (req, res) => {
  const st = await acctState(req); if (!st) return res.status(401).json({ error: 'not_signed_in' });
  if (!st.allowed) return res.json({ allowed: false, accounts: [] });
  setAccts(res, st.list.map(a => a.tok)); /* renueva la cookie: la lista dura mientras no la quites tú */
  res.json({ allowed: true, current: st.cur.id, accounts: st.list.map(x => acctPublic(x.u)) });
});
app.post('/api/accounts/add', async (req, res) => {
  const st = await acctState(req); if (!st) return res.status(401).json({ error: 'not_signed_in' });
  if (!st.allowed) return res.status(403).json({ error: 'Solo la superadministradora puede añadir cuentas.' });
  const login = String(req.body.username || '').trim(); const password = String(req.body.password || '');
  if (!limit('login:' + req.ip, 20, 600e3)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
  const r = await pool.query('SELECT id, pass FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [login]);
  if (!r.rows[0] || !checkPass(password, r.rows[0].pass)) return res.status(401).json({ error: 'Usuario, correo o contraseña incorrectos.' });
  const u = await loadUser(r.rows[0].id);
  if (u.suspended_at) return res.status(403).json({ error: 'Esa cuenta está suspendida.' });
  const toks = st.list.filter(x => x.u.id !== u.id).map(x => x.tok);
  forget(u.id); setSession(res, u); setAccts(res, toks.concat(makeLink(u.id)).slice(-12));
  res.json(acctPublic(u));
});
app.post('/api/accounts/switch', async (req, res) => {
  const st = await acctState(req); if (!st) return res.status(401).json({ error: 'not_signed_in' });
  if (!st.allowed) return res.status(403).json({ error: 'No tienes permiso para cambiar de cuenta.' });
  const x = st.list.find(a => a.u.id === String(req.body.id || ''));
  if (!x) return res.status(404).json({ error: 'Esa cuenta ya no está añadida. Vuelve a añadirla.' });
  if (x.u.suspended_at) return res.status(403).json({ error: 'Esa cuenta está suspendida.' });
  forget(x.u.id); setSession(res, x.u); setAccts(res, st.list.map(a => a.tok));
  res.json(acctPublic(x.u));
});
app.post('/api/accounts/remove', async (req, res) => {
  const st = await acctState(req); if (!st) return res.status(401).json({ error: 'not_signed_in' });
  if (!st.allowed) return res.status(403).json({ error: 'No tienes permiso.' });
  const id = String(req.body.id || '');
  if (id === st.cur.id) return res.status(400).json({ error: 'No puedes quitar la cuenta que estás usando.' });
  const rest = st.list.filter(a => a.u.id !== id);
  if (!rest.some(a => isSuper(a.u))) return res.status(400).json({ error: 'No puedes quitar la cuenta de superadministradora.' });
  setAccts(res, rest.map(a => a.tok)); res.json({ ok: true });
});
/* funciones que se activan desde administración (nadie / algunos / todos) */
const FEATURES = { idiomas: 'Idiomas' };
let featCache = null;
async function featureCfg() {
  if (featCache) return featCache;
  const r = await pool.query('SELECT key, value FROM settings WHERE key LIKE $1', ['feature:%']);
  const out = {}; for (const k of Object.keys(FEATURES)) out[k] = { mode: 'off', users: [] };
  r.rows.forEach(x => { const k = x.key.slice(8); if (out[k]) out[k] = { mode: ['off', 'some', 'all'].includes(x.value.mode) ? x.value.mode : 'off', users: Array.isArray(x.value.users) ? x.value.users : [] }; });
  return (featCache = out);
}
async function featuresFor(u) {
  const c = await featureCfg(); const out = {};
  for (const k of Object.keys(c)) out[k] = !!u && (c[k].mode === 'all' || isAdmin(u) || (c[k].mode === 'some' && c[k].users.includes(u.id)));
  return out;
}
app.get('/api/me', async (req, res) => {
  const u = await sessionUser(req);
  if (!u) return res.json({ user: null, ai: AI_READY, tts: HAS_CF });
  if (u.suspended_at) { setSession(res, null); return res.json({ user: null, ai: AI_READY, suspended: true, reason: u.suspend_reason || '' }); }
  res.json({ user: publicUser(u), ai: AI_READY, tts: HAS_CF, features: await featuresFor(u).catch(() => ({})) });
});
app.patch('/api/account', auth, async (req, res) => {
  const b = req.body || {}; const sets = []; const vals = [];
  if (b.username !== undefined) {
    const v = String(b.username).trim();
    if (isSuper(req.user) && v.toLowerCase() !== req.user.username.toLowerCase()) return res.status(400).json({ error: 'El nombre de usuario de la superadministradora está fijado y no se puede cambiar.' });
    if (!USER_RE.test(v)) return res.status(400).json({ error: USER_HELP });
    vals.push(v); sets.push('username=$' + vals.length);
  }
  if (b.email !== undefined) { const v = String(b.email).trim().toLowerCase(); if (!v) return res.status(400).json({ error: 'El correo es obligatorio.' }); if (!EMAIL_RE.test(v)) return res.status(400).json({ error: 'El correo no parece válido.' }); vals.push(v); sets.push('email=$' + vals.length); }
  if (b.displayName !== undefined) { const v = String(b.displayName).trim().slice(0, 60); vals.push(v || null); sets.push('display_name=$' + vals.length); }
  if (b.avatar !== undefined) { const v = String(b.avatar || ''); if (v && !/^\/a\/[A-Za-z0-9_\-]{8,40}$/.test(v)) return res.status(400).json({ error: 'Foto no válida.' }); vals.push(v || null); sets.push('avatar=$' + vals.length); }
  if (sets.length) {
    vals.push(req.uid);
    try { await pool.query('UPDATE users SET ' + sets.join(', ') + ' WHERE id=$' + vals.length, vals); }
    catch (e) { if (e.code === '23505') return res.status(409).json({ error: dupMsg(e) }); throw e; }
    forget(req.uid);
  }
  res.json(publicUser(await loadUser(req.uid)));
});
app.post('/api/account/password', auth, async (req, res) => {
  const cur = String(req.body.current || ''); const next = String(req.body.password || '');
  if (!limit('pw:' + req.uid, 10, 600e3)) return res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos.' });
  if (next.length < 6) return res.status(400).json({ error: 'La contraseña nueva debe tener al menos 6 caracteres.' });
  const r = await pool.query('SELECT pass FROM users WHERE id=$1', [req.uid]);
  if (!r.rows[0] || !checkPass(cur, r.rows[0].pass)) return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
  await pool.query('UPDATE users SET pass=$1, session_ver=session_ver+1 WHERE id=$2', [hashPass(next), req.uid]);
  forget(req.uid); setSession(res, await loadUser(req.uid));
  res.json({ ok: true });
});
app.post('/api/account/delete', auth, async (req, res) => {
  if (isSuper(req.user)) return res.status(403).json({ error: 'La cuenta de la superadministradora no se puede eliminar nunca.' });
  const r = await pool.query('SELECT pass FROM users WHERE id=$1', [req.uid]);
  if (!r.rows[0] || !checkPass(String(req.body.password || ''), r.rows[0].pass)) return res.status(401).json({ error: 'La contraseña no es correcta.' });
  await pool.query('DELETE FROM users WHERE id=$1', [req.uid]); forget(req.uid);
  setSession(res, null); res.json({ ok: true });
});
app.get('/api/profiles', auth, async (req, res) => {
  const ids = String(req.query.ids || '').split(',').filter(Boolean).slice(0, 200);
  const r = ids.length ? await pool.query('SELECT id, username, display_name, avatar FROM users WHERE id = ANY($1)', [ids]) : { rows: [] };
  const out = {}; r.rows.forEach(u => { out[u.id] = { id: u.id, name: u.display_name || u.username, username: u.username, avatarUrl: u.avatar || '' }; }); res.json(out);
});
app.post('/api/messages', auth, async (req, res) => {
  const kind = ['consulta', 'sugerencia', 'error'].includes(req.body.kind) ? req.body.kind : 'consulta';
  const subject = String(req.body.subject || '').trim().slice(0, 140); const body = String(req.body.body || '').trim().slice(0, 5000);
  if (body.length < 5) return res.status(400).json({ error: 'Escribe tu mensaje.' });
  if (!limit('msg:' + req.uid, 8, 3600e3)) return res.status(429).json({ error: 'Has enviado muchos mensajes seguidos. Prueba más tarde.' });
  await pool.query('INSERT INTO messages (user_id, username, email, kind, subject, body) VALUES ($1,$2,$3,$4,$5,$6)', [req.uid, req.user.username, req.user.email || '', kind, subject, body]);
  res.json({ ok: true });
});

/* ---------- panel de administración ---------- */
function requireAdmin(req) { if (!isAdmin(req.user)) throw new HttpError(403, 'Solo para administración.'); return req.user; }
function requireSuper(req) { if (!isSuper(req.user)) throw new HttpError(403, 'Solo la superadministradora puede hacer esto.'); return req.user; }
const label = (t) => `${t.display_name || t.username} (@${t.username})`;
async function logAdmin(admin, action, t, detail) {
  await pool.query('INSERT INTO admin_log (admin_id, admin_name, action, target_id, target_label, detail) VALUES ($1,$2,$3,$4,$5,$6)', [admin.id, admin.display_name || admin.username, action, t ? t.id : null, t ? label(t) : '', detail || '']);
}
async function targetUser(admin, id) {
  const t = await loadUser(id); if (!t) throw new HttpError(404, 'Esa cuenta ya no existe.');
  if (t.id === admin.id) throw new HttpError(400, 'No puedes hacer esto con tu propia cuenta desde el panel. Usa «Mi cuenta».');
  if (t.id === SUPERADMIN_ID || t.role === 'superadmin') throw new HttpError(403, 'La cuenta de la superadministradora está protegida.');
  if (t.role === 'admin' && !isSuper(admin)) throw new HttpError(403, 'Solo la superadministradora puede actuar sobre otros administradores.');
  return t;
}
const ONLINE_S = 150;
const adminRow = (u) => ({ onlineAt: u.online_at, online: !!(u.online_at && Date.now() - new Date(u.online_at).getTime() < ONLINE_S * 1000), onlineWhere: u.online_where || '', device: u.online_device || '', sessStart: u.sess_start, sessions: Number(u.sessions || 0), totalS: Number(u.active_s || 0), todayS: Number(u.today_s || 0), weekS: Number(u.week_s || 0), id: u.id, username: u.username, displayName: u.display_name || '', email: u.email || '', avatarUrl: u.avatar || '', role: u.role, createdAt: u.created_at, lastSeenAt: u.last_seen_at, suspendedAt: u.suspended_at, suspendReason: u.suspend_reason || '', deleteSuggestedAt: u.delete_suggested_at, deleteSuggestedBy: u.delete_suggested_by || '', deleteSuggestedReason: u.delete_suggested_reason || '', subjects: Number(u.subjects || 0) });
const n = async (q, p) => Number((await pool.query(q, p)).rows[0].n || 0);

function deviceOf(ua, pwa) {
  ua = String(ua || ''); let d = /iPad/.test(ua) ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? (/Mobile/.test(ua) ? 'Móvil Android' : 'Tablet Android') : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'Otro';
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return d + (pwa ? ' · app instalada' : b ? ' · ' + b : '');
}
const MADRID_DAY = "(now() AT TIME ZONE 'Europe/Madrid')::date";
app.post('/api/ping', auth, async (req, res) => {
  const uid = req.user.id; const where = String((req.body && req.body.where) || '').slice(0, 60); const dev = deviceOf(req.headers['user-agent'], req.body && req.body.pwa);
  const r = await pool.query('SELECT online_at FROM users WHERE id=$1', [uid]); const last = r.rows[0] && r.rows[0].online_at;
  const gap = last ? (Date.now() - new Date(last).getTime()) / 1000 : Infinity;
  if (gap <= ONLINE_S) {
    const add = Math.max(0, Math.round(gap));
    await pool.query('UPDATE users SET online_at=now(), last_seen_at=now(), online_where=$2, online_device=$3, active_s=active_s+$4 WHERE id=$1', [uid, where, dev, add]);
    await pool.query(`INSERT INTO activity (user_id, day, secs, sessions) VALUES ($1, ${MADRID_DAY}, $2, 0) ON CONFLICT (user_id, day) DO UPDATE SET secs = activity.secs + $2`, [uid, add]);
  } else {
    await pool.query('UPDATE users SET online_at=now(), last_seen_at=now(), online_where=$2, online_device=$3, sess_start=now(), sessions=sessions+1 WHERE id=$1', [uid, where, dev]);
    await pool.query(`INSERT INTO activity (user_id, day, secs, sessions) VALUES ($1, ${MADRID_DAY}, 0, 1) ON CONFLICT (user_id, day) DO UPDATE SET sessions = activity.sessions + 1`, [uid]);
  }
  res.json({ ok: true });
});
app.post('/api/ping/bye', auth, async (req, res) => { await pool.query("UPDATE users SET online_at = online_at - interval '10 minutes' WHERE id=$1 AND online_at IS NOT NULL", [req.user.id]); res.json({ ok: true }); });
app.get('/api/admin/stats', auth, async (req, res) => {
  requireAdmin(req);
  const signups = (await pool.query("SELECT to_char(created_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD') AS d, count(*) AS n FROM users WHERE created_at >= now() - interval '30 days' GROUP BY 1")).rows;
  const map = Object.fromEntries(signups.map(r => [r.d, Number(r.n)]));
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });
  const perDay = []; for (let i = 29; i >= 0; i--) { const k = fmt.format(new Date(Date.now() - i * 86400000)); perDay.push({ date: k, n: map[k] || 0 }); }
  res.json({
    users: {
      total: await n('SELECT count(*) AS n FROM users'),
      admins: await n("SELECT count(*) AS n FROM users WHERE role IN ('admin','superadmin')"),
      suspended: await n('SELECT count(*) AS n FROM users WHERE suspended_at IS NOT NULL'),
      deleteSuggested: await n('SELECT count(*) AS n FROM users WHERE delete_suggested_at IS NOT NULL'),
      new7: await n("SELECT count(*) AS n FROM users WHERE created_at >= now() - interval '7 days'"),
      new30: await n("SELECT count(*) AS n FROM users WHERE created_at >= now() - interval '30 days'"),
      active7: await n("SELECT count(*) AS n FROM users WHERE last_seen_at >= now() - interval '7 days'"),
      active30: await n("SELECT count(*) AS n FROM users WHERE last_seen_at >= now() - interval '30 days'"),
      noEmail: await n("SELECT count(*) AS n FROM users WHERE email IS NULL OR email = ''")
    },
    content: {
      subjects: await n("SELECT count(*) AS n FROM docs WHERE doc_id LIKE 's\\_%'"),
      files: await n("SELECT count(*) AS n FROM docs WHERE doc_id LIKE 'm\\_%'"),
      cards: await n("SELECT COALESCE(sum(jsonb_array_length(CASE WHEN jsonb_typeof(body->'cards')='array' THEN body->'cards' ELSE '[]'::jsonb END)),0) AS n FROM docs WHERE doc_id LIKE 's\\_%'"),
      groups: await n('SELECT count(*) AS n FROM shared'),
      images: await n('SELECT count(*) AS n FROM assets')
    },
    messagesOpen: await n('SELECT count(*) AS n FROM messages WHERE resolved_at IS NULL'),
    activity: {
      onlineNow: (await pool.query(`SELECT id, username, display_name, online_where, online_device, sess_start FROM users WHERE online_at >= now() - interval '${ONLINE_S} seconds' ORDER BY sess_start`)).rows.map(x => ({ id: x.id, username: x.username, displayName: x.display_name || '', where: x.online_where || '', device: x.online_device || '', sessStart: x.sess_start })),
      todayUsers: await n(`SELECT count(*) AS n FROM activity WHERE day=${MADRID_DAY} AND (secs>0 OR sessions>0)`),
      todayS: await n(`SELECT COALESCE(sum(secs),0) AS n FROM activity WHERE day=${MADRID_DAY}`),
      weekS: await n(`SELECT COALESCE(sum(secs),0) AS n FROM activity WHERE day > ${MADRID_DAY} - 7`),
      weekUsers: await n(`SELECT count(DISTINCT user_id) AS n FROM activity WHERE day > ${MADRID_DAY} - 7 AND secs>0`),
      perDay: (await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS d, sum(secs) AS s, count(DISTINCT user_id) FILTER (WHERE secs>0 OR sessions>0) AS u FROM activity WHERE day > ${MADRID_DAY} - 30 GROUP BY day`)).rows.reduce((o, x) => (o[x.d] = { s: Number(x.s), u: Number(x.u) }, o), {}),
      top7: (await pool.query(`SELECT u.id, u.username, u.display_name, sum(a.secs) AS s FROM activity a JOIN users u ON u.id=a.user_id WHERE a.day > ${MADRID_DAY} - 7 GROUP BY u.id ORDER BY s DESC LIMIT 5`)).rows.map(x => ({ id: x.id, username: x.username, displayName: x.display_name || '', s: Number(x.s) }))
    },
    signupsPerDay: perDay,
    system: { database: 'PostgreSQL (Neon)', ai: [HAS_CLAUDE ? 'Claude (' + CLAUDE_MODEL + ')' : null, HAS_GEMINI ? 'Gemini (' + (GEMINI.model || 'buscando modelo') + ')' : null, HAS_GROQ ? 'Groq' : null, HAS_CF ? 'Cloudflare Workers AI' : null].filter(Boolean), node: process.version, uptimeS: Math.round(process.uptime()) }
  });
});
app.get('/api/admin/users', auth, async (req, res) => {
  requireAdmin(req);
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100); const filter = String(req.query.filter || 'all');
  const where = []; const p = [];
  if (q) { p.push('%' + q + '%'); where.push(`(lower(u.username) LIKE $${p.length} OR lower(coalesce(u.email,'')) LIKE $${p.length} OR lower(coalesce(u.display_name,'')) LIKE $${p.length})`); }
  if (filter === 'admins') where.push("u.role IN ('admin','superadmin')");
  if (filter === 'suspended') where.push('u.suspended_at IS NOT NULL');
  if (filter === 'delete_suggested') where.push('u.delete_suggested_at IS NOT NULL');
  if (filter === 'active') where.push("u.last_seen_at >= now() - interval '7 days'");
  if (filter === 'no_email') where.push("(u.email IS NULL OR u.email = '')");
  if (filter === 'online') where.push(`u.online_at >= now() - interval '${ONLINE_S} seconds'`);
  if (filter === 'today') where.push(`EXISTS (SELECT 1 FROM activity a WHERE a.user_id=u.id AND a.day=${MADRID_DAY})`);
  const sort = String(req.query.sort || '');
  const order = sort === 'recent' ? 'u.online_at DESC NULLS LAST, u.last_seen_at DESC NULLS LAST' : sort === 'time' ? 'week_s DESC, u.active_s DESC' : "CASE u.role WHEN 'superadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.created_at DESC";
  const r = await pool.query(`SELECT u.*, (SELECT count(*) FROM docs d WHERE d.user_id=u.id AND d.doc_id LIKE 's\\_%') AS subjects, (SELECT COALESCE(sum(secs),0) FROM activity a WHERE a.user_id=u.id AND a.day=${MADRID_DAY}) AS today_s, (SELECT COALESCE(sum(secs),0) FROM activity a WHERE a.user_id=u.id AND a.day > ${MADRID_DAY} - 7) AS week_s FROM users u ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${order} LIMIT 300`, p);
  res.json(r.rows.map(adminRow));
});
app.get('/api/admin/users/:id', auth, async (req, res) => {
  requireAdmin(req);
  const r = await pool.query(`SELECT u.*, (SELECT count(*) FROM docs d WHERE d.user_id=u.id AND d.doc_id LIKE 's\\_%') AS subjects, (SELECT COALESCE(sum(secs),0) FROM activity a WHERE a.user_id=u.id AND a.day=${MADRID_DAY}) AS today_s, (SELECT COALESCE(sum(secs),0) FROM activity a WHERE a.user_id=u.id AND a.day > ${MADRID_DAY} - 7) AS week_s FROM users u WHERE u.id=$1`, [req.params.id]);
  if (!r.rows[0]) throw new HttpError(404, 'Esa cuenta ya no existe.');
  const id = req.params.id;
  res.json(Object.assign(adminRow(r.rows[0]), {
    files: await n("SELECT count(*) AS n FROM docs WHERE user_id=$1 AND doc_id LIKE 'm\\_%'", [id]),
    cards: await n("SELECT COALESCE(sum(jsonb_array_length(CASE WHEN jsonb_typeof(body->'cards')='array' THEN body->'cards' ELSE '[]'::jsonb END)),0) AS n FROM docs WHERE user_id=$1 AND doc_id LIKE 's\\_%'", [id]),
    groups: await n('SELECT count(*) AS n FROM shared WHERE owner=$1', [id]),
    tests: await n("SELECT COALESCE(sum(jsonb_array_length(CASE WHEN jsonb_typeof(body->'tests')='array' THEN body->'tests' ELSE '[]'::jsonb END)),0) AS n FROM docs WHERE user_id=$1 AND doc_id LIKE 's\\_%'", [id]),
    bankQs: await n('SELECT COALESCE(sum(n),0) AS n FROM qbank WHERE user_id=$1', [id]),
    storageKB: Math.round(await n('SELECT COALESCE(sum(pg_column_size(body)),0) AS n FROM docs WHERE user_id=$1', [id]) / 1024),
    monthS: await n(`SELECT COALESCE(sum(secs),0) AS n FROM activity WHERE user_id=$1 AND day > ${MADRID_DAY} - 30`, [id]),
    daysActive30: await n(`SELECT count(*) AS n FROM activity WHERE user_id=$1 AND day > ${MADRID_DAY} - 30 AND (secs>0 OR sessions>0)`, [id]),
    firstDay: ((await pool.query('SELECT to_char(min(day),\'YYYY-MM-DD\') AS d FROM activity WHERE user_id=$1', [id])).rows[0] || {}).d || null,
    days: (await pool.query(`SELECT to_char(day,'YYYY-MM-DD') AS d, secs, sessions FROM activity WHERE user_id=$1 AND day > ${MADRID_DAY} - 30 ORDER BY day`, [id])).rows.map(x => ({ d: x.d, s: Number(x.secs), n: Number(x.sessions) }))
  }));
});
app.get('/api/admin/features', auth, async (req, res) => {
  requireAdmin(req); const c = await featureCfg(); const ids = [...new Set(Object.values(c).flatMap(x => x.users))];
  const r = ids.length ? await pool.query('SELECT id, username, display_name FROM users WHERE id = ANY($1)', [ids]) : { rows: [] };
  const people = Object.fromEntries(r.rows.map(x => [x.id, { id: x.id, username: x.username, displayName: x.display_name || '' }]));
  res.json(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, { name: FEATURES[k], mode: v.mode, users: v.users.filter(id => people[id]).map(id => people[id]) }])));
});
app.put('/api/admin/features/:key', auth, async (req, res) => {
  const admin = requireAdmin(req); const key = req.params.key; if (!FEATURES[key]) throw new HttpError(404, 'Esa función no existe.');
  const mode = ['off', 'some', 'all'].includes(req.body.mode) ? req.body.mode : 'off';
  const users = Array.isArray(req.body.users) ? [...new Set(req.body.users.map(String))].slice(0, 500) : [];
  await pool.query('INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()', ['feature:' + key, { mode, users }]);
  featCache = null;
  await logAdmin(admin, 'Función ' + FEATURES[key] + ': ' + ({ off: 'nadie', some: 'algunos usuarios (' + users.length + ')', all: 'todos' })[mode], null);
  res.json({ ok: true });
});
/* superadministradora: crear y editar cuentas */
app.post('/api/admin/users', auth, async (req, res) => {
  const admin = requireSuper(req);
  const username = String(req.body.username || '').trim(); const password = String(req.body.password || '');
  const email = String(req.body.email || '').trim().toLowerCase(); const displayName = String(req.body.displayName || '').trim().slice(0, 60);
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (!USER_RE.test(username)) throw new HttpError(400, USER_HELP);
  if (email && !EMAIL_RE.test(email)) throw new HttpError(400, 'El correo no parece válido.');
  if (password.length < 6) throw new HttpError(400, 'La contraseña debe tener al menos 6 caracteres.');
  const id = newId();
  try { await pool.query('INSERT INTO users (id, username, pass, email, display_name, role) VALUES ($1,$2,$3,$4,$5,$6)', [id, username, hashPass(password), email || null, displayName || null, role]); }
  catch (e) { if (e.code === '23505') throw new HttpError(409, dupMsg(e)); throw e; }
  const t = await loadUser(id); await logAdmin(admin, 'Crear cuenta', t, role === 'admin' ? 'como administrador' : ''); res.json(adminRow(t));
});
app.put('/api/admin/users/:id', auth, async (req, res) => {
  const admin = requireSuper(req); const t = await targetUser(admin, req.params.id);
  const sets = [], vals = [], changed = [];
  if (req.body.username != null) { const v = String(req.body.username).trim(); if (!USER_RE.test(v)) throw new HttpError(400, USER_HELP); if (v !== t.username) { vals.push(v); sets.push('username=$' + vals.length); changed.push('usuario'); } }
  if (req.body.displayName != null) { const v = String(req.body.displayName).trim().slice(0, 60); if (v !== (t.display_name || '')) { vals.push(v || null); sets.push('display_name=$' + vals.length); changed.push('nombre'); } }
  if (req.body.email != null) { const v = String(req.body.email).trim().toLowerCase(); if (v && !EMAIL_RE.test(v)) throw new HttpError(400, 'El correo no parece válido.'); if (v !== (t.email || '')) { vals.push(v || null); sets.push('email=$' + vals.length); changed.push('correo'); } }
  if (req.body.password) { const v = String(req.body.password); if (v.length < 6) throw new HttpError(400, 'La contraseña debe tener al menos 6 caracteres.'); vals.push(hashPass(v)); sets.push('pass=$' + vals.length, 'session_ver=session_ver+1'); changed.push('contraseña'); }
  if (!sets.length) return res.json(adminRow(t));
  vals.push(t.id);
  try { await pool.query('UPDATE users SET ' + sets.join(', ') + ' WHERE id=$' + vals.length, vals); }
  catch (e) { if (e.code === '23505') throw new HttpError(409, dupMsg(e)); throw e; }
  forget(t.id); const u = await loadUser(t.id); await logAdmin(admin, 'Editar cuenta', u, changed.join(', ')); res.json(adminRow(u));
});
app.put('/api/admin/users/:id/role', auth, async (req, res) => {
  const admin = requireSuper(req); const t = await targetUser(admin, req.params.id);
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  if (t.suspended_at && role === 'admin') throw new HttpError(400, 'Reactiva la cuenta antes de hacerla administradora.');
  await pool.query('UPDATE users SET role=$1 WHERE id=$2', [role, t.id]); forget(t.id);
  await logAdmin(admin, role === 'admin' ? 'Nombrar administrador' : 'Quitar administrador', t); res.json({ ok: true });
});
app.put('/api/admin/users/:id/suspend', auth, async (req, res) => {
  const admin = requireAdmin(req); const t = await targetUser(admin, req.params.id);
  const suspend = !!req.body.suspended; const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (suspend && !reason) throw new HttpError(400, 'Escribe el motivo de la suspensión.');
  if (suspend) await pool.query('UPDATE users SET suspended_at=now(), suspend_reason=$1, session_ver=session_ver+1 WHERE id=$2', [reason, t.id]);
  else await pool.query('UPDATE users SET suspended_at=NULL, suspend_reason=NULL WHERE id=$1', [t.id]);
  forget(t.id); await logAdmin(admin, suspend ? 'Suspender cuenta' : 'Reactivar cuenta', t, reason); res.json({ ok: true });
});
app.post('/api/admin/users/:id/suggest-delete', auth, async (req, res) => {
  const admin = requireAdmin(req); const t = await targetUser(admin, req.params.id);
  const reason = String(req.body.reason || '').trim().slice(0, 300); if (!reason) throw new HttpError(400, 'Escribe el motivo.');
  await pool.query('UPDATE users SET delete_suggested_at=now(), delete_suggested_by=$1, delete_suggested_reason=$2 WHERE id=$3', [admin.display_name || admin.username, reason, t.id]);
  forget(t.id); await logAdmin(admin, 'Sugerir eliminación', t, reason); res.json({ ok: true });
});
app.delete('/api/admin/users/:id/suggest-delete', auth, async (req, res) => {
  const admin = requireAdmin(req); const t = await targetUser(admin, req.params.id);
  await pool.query('UPDATE users SET delete_suggested_at=NULL, delete_suggested_by=NULL, delete_suggested_reason=NULL WHERE id=$1', [t.id]);
  forget(t.id); await logAdmin(admin, isSuper(admin) ? 'Descartar sugerencia de eliminación' : 'Retirar sugerencia de eliminación', t); res.json({ ok: true });
});
app.post('/api/admin/users/:id/logout', auth, async (req, res) => {
  const admin = requireAdmin(req); const t = await targetUser(admin, req.params.id);
  await pool.query('UPDATE users SET session_ver=session_ver+1 WHERE id=$1', [t.id]); forget(t.id);
  await logAdmin(admin, 'Cerrar sesiones', t); res.json({ ok: true });
});
app.delete('/api/admin/users/:id', auth, async (req, res) => {
  const admin = requireSuper(req); const t = await targetUser(admin, req.params.id);
  const r = await pool.query('SELECT pass FROM users WHERE id=$1', [admin.id]);
  if (!checkPass(String(req.body.password || ''), r.rows[0].pass)) throw new HttpError(401, 'Tu contraseña no es correcta.');
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  await logAdmin(admin, 'Eliminar cuenta', t, reason);
  await pool.query('DELETE FROM users WHERE id=$1', [t.id]); forget(t.id); res.json({ ok: true });
});
app.get('/api/admin/messages', auth, async (req, res) => {
  requireAdmin(req); const st = String(req.query.status || 'open');
  const where = st === 'open' ? 'WHERE resolved_at IS NULL' : st === 'resolved' ? 'WHERE resolved_at IS NOT NULL' : '';
  const r = await pool.query(`SELECT * FROM messages ${where} ORDER BY created_at DESC LIMIT 300`);
  res.json(r.rows.map(m => ({ id: m.id, userId: m.user_id, username: m.username, email: m.email, kind: m.kind, subject: m.subject, body: m.body, createdAt: m.created_at, resolvedAt: m.resolved_at, resolvedBy: m.resolved_by })));
});
app.put('/api/admin/messages/:id', auth, async (req, res) => {
  const admin = requireAdmin(req);
  if (req.body.resolved) await pool.query('UPDATE messages SET resolved_at=now(), resolved_by=$1 WHERE id=$2', [admin.display_name || admin.username, Number(req.params.id)]);
  else await pool.query('UPDATE messages SET resolved_at=NULL, resolved_by=NULL WHERE id=$1', [Number(req.params.id)]);
  res.json({ ok: true });
});
app.delete('/api/admin/messages/:id', auth, async (req, res) => {
  const admin = requireAdmin(req);
  await pool.query('DELETE FROM messages WHERE id=$1', [Number(req.params.id)]); await logAdmin(admin, 'Borrar mensaje', null, '#' + req.params.id); res.json({ ok: true });
});
app.get('/api/admin/log', auth, async (req, res) => {
  requireAdmin(req);
  const r = await pool.query('SELECT * FROM admin_log ORDER BY created_at DESC LIMIT 200');
  res.json(r.rows.map(l => ({ id: l.id, adminName: l.admin_name, action: l.action, target: l.target_label, detail: l.detail, createdAt: l.created_at })));
});

/* documentos privados */
const DOC_RE = /^[A-Za-z0-9_\-]{1,80}$/;
app.get('/api/docs', auth, async (req, res) => {
  const r = await pool.query('SELECT doc_id, body FROM docs WHERE user_id=$1 ORDER BY doc_id LIMIT 2000', [req.uid]);
  res.json(r.rows.map(x => ({ id: x.doc_id, body: x.body })));
});
app.put('/api/docs/:id', auth, async (req, res) => {
  if (!DOC_RE.test(req.params.id)) return res.status(400).json({ error: 'bad_id' });
  const body = req.body; if (!body || typeof body !== 'object' || Array.isArray(body)) return res.status(400).json({ error: 'bad_body' });
  if (JSON.stringify(body).length > 2_000_000) return res.status(413).json({ error: 'too_large' });
  await pool.query('INSERT INTO docs (user_id, doc_id, body, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (user_id, doc_id) DO UPDATE SET body=EXCLUDED.body, updated_at=now()', [req.uid, req.params.id, body]);
  res.json({ ok: true });
});
app.delete('/api/docs/:id', auth, async (req, res) => {
  await pool.query('DELETE FROM docs WHERE user_id=$1 AND doc_id=$2', [req.uid, req.params.id]); res.json({ ok: true });
});

/* banco de preguntas por tema (aparte de los documentos, para no cargarlo al abrir la app) */
const QB_RE = /^[A-Za-z0-9_\-]{1,80}$/;
app.get('/api/qbank', auth, async (req, res) => {
  const r = await pool.query("SELECT subj, topic, n, (body->>'full') = 'true' AS full FROM qbank WHERE user_id=$1", [req.uid]);
  res.json(r.rows.map(x => ({ subj: x.subj, topic: x.topic, n: x.n, full: !!x.full })));
});
app.get('/api/qbank/:subj/:topic', auth, async (req, res) => {
  if (!QB_RE.test(req.params.subj) || !QB_RE.test(req.params.topic)) return res.status(400).json({ error: 'bad_id' });
  const r = await pool.query('SELECT body FROM qbank WHERE user_id=$1 AND subj=$2 AND topic=$3', [req.uid, req.params.subj, req.params.topic]);
  res.json(r.rows[0] ? r.rows[0].body : {});
});
app.put('/api/qbank/:subj/:topic', auth, async (req, res) => {
  if (!QB_RE.test(req.params.subj) || !QB_RE.test(req.params.topic)) return res.status(400).json({ error: 'bad_id' });
  const body = req.body; if (!body || typeof body !== 'object' || !Array.isArray(body.qs)) return res.status(400).json({ error: 'bad_body' });
  if (JSON.stringify(body).length > 4_000_000) return res.status(413).json({ error: 'too_large' });
  const old = await pool.query('SELECT body FROM qbank WHERE user_id=$1 AND subj=$2 AND topic=$3', [req.uid, req.params.subj, req.params.topic]);
  const ob = old.rows[0] && old.rows[0].body;
  if (ob && ob.byClaude && !body.byClaude) return res.status(409).json({ error: 'locked' });
  // Las preguntas corregidas en el servidor llevan «ed» (fecha de edición). Una copia antigua del
  // navegador no puede pisarlas: se conserva el contenido del servidor y solo se toman sus aciertos/fallos.
  let merged = false;
  if (ob && Array.isArray(ob.qs)) {
    const om = new Map(ob.qs.filter(q => q && q.qbid).map(q => [q.qbid, q]));
    const seen = new Set();
    body.qs = body.qs.map(q => {
      if (!q || !q.qbid) return q; seen.add(q.qbid);
      const o = om.get(q.qbid);
      if (o && (o.ed || 0) > (q.ed || 0)) { merged = true; return Object.assign({}, o, { u: q.u != null ? q.u : o.u, w: q.w != null ? q.w : o.w }); }
      return q;
    });
    for (const o of ob.qs) if (o && o.qbid && o.ed && !o.exq && !seen.has(o.qbid)) { body.qs.push(o); merged = true; }
  }
  await pool.query('INSERT INTO qbank (user_id, subj, topic, body, n, updated_at) VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (user_id, subj, topic) DO UPDATE SET body=EXCLUDED.body, n=EXCLUDED.n, updated_at=now()', [req.uid, req.params.subj, req.params.topic, body, body.qs.length]);
  res.json(merged ? { ok: true, qs: body.qs } : { ok: true });
});
app.delete('/api/qbank/:subj', auth, async (req, res) => {
  await pool.query('DELETE FROM qbank WHERE user_id=$1 AND subj=$2', [req.uid, req.params.subj]); res.json({ ok: true });
});
app.delete('/api/qbank/:subj/:topic', auth, async (req, res) => {
  await pool.query('DELETE FROM qbank WHERE user_id=$1 AND subj=$2 AND topic=$3', [req.uid, req.params.subj, req.params.topic]); res.json({ ok: true });
});


/* asignaturas compartidas entre cuentas: copia independiente + contenido nuevo del original que se va añadiendo */
const SID_RE = /^[A-Za-z0-9_\-]{1,60}$/;
const shareMid = (srcMid, srcSid, dstSid) => dstSid === srcSid ? srcMid : (srcMid + '-' + dstSid.slice(0, 6));
const todayISO = () => new Date().toISOString().slice(0, 10);
function shareSubject(src) {
  const b = JSON.parse(JSON.stringify(src || {}));
  ['tests', 'answers', 'passed', 'testDraft', 'shareCode', 'sharedAt', 'joined', '_testsClean', 'materialsChanged', 'scores', 'origin', 'originSeen', 'updatedAt'].forEach(k => delete b[k]);
  b.cards = (b.cards || []).map(c => Object.assign({}, c, { ease: 2.5, interval: 0, reps: 0, lapses: 0, due: todayISO() }));
  return b;
}
const noteKey = n => typeof n === 'string' ? n : JSON.stringify(n && (n.text || n.t || n));
app.get('/api/admin/users/:id/subjects', auth, async (req, res) => {
  requireSuper(req);
  const r = await pool.query("SELECT doc_id, body->>'name' AS name, body->'origin' AS origin, body->'passed' AS passed FROM docs WHERE user_id=$1 AND doc_id LIKE 's\\_%' ORDER BY body->>'name'", [req.params.id]);
  res.json(r.rows.map(x => ({ sid: x.doc_id.slice(2), name: x.name || '(sin nombre)', origin: x.origin || null, passed: !!x.passed })));
});
app.post('/api/admin/share', auth, async (req, res) => {
  const admin = requireSuper(req);
  const from = String(req.body.from || ''), to = String(req.body.to || ''), sid = String(req.body.sid || '');
  if (!SID_RE.test(sid)) throw new HttpError(400, 'Asignatura no válida.');
  if (from === to) throw new HttpError(400, 'Elige otra cuenta de destino.');
  const [src, dst] = [await loadUser(from), await loadUser(to)];
  if (!src || !dst) throw new HttpError(404, 'Esa cuenta ya no existe.');
  const sd = await pool.query('SELECT body FROM docs WHERE user_id=$1 AND doc_id=$2', [from, 's_' + sid]);
  if (!sd.rows[0]) throw new HttpError(404, 'Esa asignatura ya no existe.');
  const dup = await pool.query('SELECT dst_sid FROM shares WHERE dst_user=$1 AND src_user=$2 AND src_sid=$3', [to, from, sid]);
  if (dup.rows[0]) throw new HttpError(409, 'Esa cuenta ya tiene esta asignatura compartida.');
  const has = await pool.query('SELECT 1 FROM docs WHERE user_id=$1 AND doc_id=$2', [to, 's_' + sid]);
  const dstSid = has.rows[0] ? crypto.randomBytes(8).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 11) : sid;
  const body = shareSubject(sd.rows[0].body); body.id = dstSid; body.folderId = null; body.createdAt = Date.now(); body.updatedAt = Date.now();
  const mats = await pool.query("SELECT doc_id, body FROM docs WHERE user_id=$1 AND doc_id LIKE 'm\\_%' AND body->>'subjectId'=$2", [from, sid]);
  const qb = await pool.query('SELECT topic, body FROM qbank WHERE user_id=$1 AND subj=$2', [from, sid]);
  body.origin = { user: from, sid, owner: src.display_name || src.username, at: Date.now(), syncedAt: Date.now() };
  body.originSeen = { blocks: (body.blocks || []).map(x => x.id), topics: (body.topics || []).map(x => x.id), cards: (body.cards || []).map(x => x.id), examNotes: (body.examNotes || []).map(noteKey), materials: mats.rows.map(m => m.doc_id.slice(2)), fields: [] };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO docs (user_id, doc_id, body, updated_at) VALUES ($1,$2,$3,now())', [to, 's_' + dstSid, body]);
    for (const m of mats.rows) { const mid = shareMid(m.doc_id.slice(2), sid, dstSid); const mb = Object.assign({}, m.body, { id: mid, subjectId: dstSid });
      await client.query('INSERT INTO docs (user_id, doc_id, body, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (user_id, doc_id) DO NOTHING', [to, 'm_' + mid, mb]); }
    for (const q of qb.rows) { const qs = (q.body.qs || []).map(x => Object.assign({}, x, { u: 0, w: 0 }));
      const qbody = Object.assign({}, q.body, { qs, originSeen: qs.map(x => x.qbid) });
      await client.query('INSERT INTO qbank (user_id, subj, topic, body, n, updated_at) VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (user_id, subj, topic) DO NOTHING', [to, dstSid, q.topic, qbody, qs.length]); }
    await client.query('INSERT INTO shares (dst_user, dst_sid, src_user, src_sid) VALUES ($1,$2,$3,$4)', [to, dstSid, from, sid]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  await logAdmin(admin, 'Compartir asignatura', dst, '«' + (body.name || '') + '» desde @' + src.username);
  res.json({ ok: true, sid: dstSid, materials: mats.rows.length, questions: qb.rows.reduce((a, q) => a + (q.body.qs || []).length, 0) });
});
/* para la cuenta que recibe: contenido actual del original (solo lo cambiado desde la última vez) */
app.post('/api/shares/sync', auth, async (req, res) => {
  const since = (req.body && typeof req.body.since === 'object' && req.body.since) || {};
  const r = await pool.query('SELECT dst_sid, src_user, src_sid FROM shares WHERE dst_user=$1', [req.uid]);
  const out = []; const now = Date.now();
  for (const sh of r.rows) {
    const t = new Date(Number(since[sh.dst_sid]) || 0);
    const sd = await pool.query('SELECT body, updated_at FROM docs WHERE user_id=$1 AND doc_id=$2', [sh.src_user, 's_' + sh.src_sid]);
    if (!sd.rows[0]) continue;
    const mats = await pool.query("SELECT doc_id, body FROM docs WHERE user_id=$1 AND doc_id LIKE 'm\\_%' AND body->>'subjectId'=$2 AND updated_at > $3", [sh.src_user, sh.src_sid, t]);
    const qb = await pool.query('SELECT topic, body FROM qbank WHERE user_id=$1 AND subj=$2 AND updated_at > $3', [sh.src_user, sh.src_sid, t]);
    const changed = sd.rows[0].updated_at > t;
    if (!changed && !mats.rows.length && !qb.rows.length) { out.push({ dstSid: sh.dst_sid, now }); continue; }
    out.push({ dstSid: sh.dst_sid, now, subject: changed ? shareSubject(sd.rows[0].body) : null,
      materials: mats.rows.map(m => Object.assign({}, m.body, { id: shareMid(m.doc_id.slice(2), sh.src_sid, sh.dst_sid), srcId: m.doc_id.slice(2), subjectId: sh.dst_sid })),
      qb: qb.rows.map(q => ({ topic: q.topic, qs: (q.body.qs || []).map(x => Object.assign({}, x, { u: 0, w: 0 })) })) });
  }
  res.json(out);
});

/* grupos compartidos */
const CODE_RE = /^[A-Z0-9]{6}$/;
app.get('/api/shared/:code', auth, async (req, res) => {
  if (!CODE_RE.test(req.params.code)) return res.json({ exists: false });
  const r = await pool.query('SELECT body FROM shared WHERE code=$1', [req.params.code]);
  res.json(r.rows[0] ? { exists: true, body: r.rows[0].body } : { exists: false });
});
app.put('/api/shared/:code', auth, async (req, res) => {
  const code = req.params.code; if (!CODE_RE.test(code)) return res.status(400).json({ error: 'bad_code' });
  const body = req.body; if (!body || typeof body !== 'object') return res.status(400).json({ error: 'bad_body' });
  if (JSON.stringify(body).length > 2_000_000) return res.status(413).json({ error: 'too_large' });
  const cur = await pool.query('SELECT owner FROM shared WHERE code=$1', [code]);
  if (cur.rows[0] && cur.rows[0].owner !== req.uid) return res.status(403).json({ error: 'not_owner' });
  body.owner = req.uid;
  await pool.query('INSERT INTO shared (code, owner, body, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (code) DO UPDATE SET body=EXCLUDED.body, updated_at=now()', [code, req.uid, body]);
  res.json({ ok: true });
});
app.get('/api/shared/:code/scores', auth, async (req, res) => {
  const r = await pool.query('SELECT user_id, body FROM scores WHERE code=$1 LIMIT 500', [req.params.code]);
  res.json(r.rows.map(x => ({ id: x.user_id, body: Object.assign({}, x.body, { uid: x.user_id }) })));
});
app.put('/api/shared/:code/scores', auth, async (req, res) => {
  const code = req.params.code; const b = req.body || {};
  const ex = await pool.query('SELECT 1 FROM shared WHERE code=$1', [code]); if (!ex.rows[0]) return res.status(404).json({ error: 'no_group' });
  const body = { uid: req.uid, best: typeof b.best === 'number' ? Math.max(0, Math.min(1, b.best)) : null, match: typeof b.match === 'number' ? Math.max(0, b.match) : null, tests: Number(b.tests) || 0, updatedAt: Date.now() };
  await pool.query('INSERT INTO scores (code, user_id, body, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (code, user_id) DO UPDATE SET body=EXCLUDED.body, updated_at=now()', [code, req.uid, body]);
  res.json({ ok: true });
});

/* imágenes */
const ASSET_TYPES = /^(image\/(png|jpeg|webp|gif)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|text\/plain|text\/markdown)$/;
app.post('/api/assets', auth, express.raw({ type: () => true, limit: '20mb' }), async (req, res) => {
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!ASSET_TYPES.test(mime) || !Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Tipo de archivo no admitido.' });
  const id = newId();
  await pool.query('INSERT INTO assets (id, user_id, mime, data) VALUES ($1,$2,$3,$4)', [id, req.uid, mime, req.body]);
  res.json({ id, url: '/a/' + id, sizeBytes: req.body.length, contentType: mime });
});
app.get('/a/:id', async (req, res) => {
  const r = await pool.query('SELECT mime, data FROM assets WHERE id=$1', [req.params.id]);
  if (!r.rows[0]) return res.status(404).end();
  res.setHeader('Content-Type', r.rows[0].mime); res.setHeader('Content-Disposition', 'inline'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); res.end(r.rows[0].data);
});

/* IA (Groq + Cloudflare) */
const SYSTEM_PROMPT = 'Eres el asistente de estudio de la app Mnema. Responde siempre en español de España, con claridad. Sigue exactamente el formato que se te pida.';
/* Modelos de visión: se comprueban al arrancar y se usa el primero que funcione */
const VISION = { groq: HAS_GROQ ? GROQ_VISION_MODEL : null, cf: HAS_CF ? CF_MODEL : null, checked: false };
function tinyPng() {
  const w = 32, h = 32; const raw = Buffer.alloc((w * 3 + 1) * h, 255); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const zlib = require('zlib'); const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = b => { let c = 0xFFFFFFFF; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}
async function visionWorks(url, key, model) {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(25000),
      body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: [{ type: 'text', text: '¿De qué color es esta imagen? Una palabra.' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + tinyPng() } }] }] }) });
    if (!r.ok) { console.error('visión', model, r.status, (await r.text().catch(() => '')).slice(0, 160)); return false; }
    return true;
  } catch (e) { console.error('visión', model, String(e && e.message)); return false; }
}
async function checkGemini() {
  if (!HAS_GEMINI) return;
  try {
    let ids = [];
    try { const r = await fetch('https://generativelanguage.googleapis.com/v1beta/openai/models', { headers: { authorization: 'Bearer ' + GEMINI_API_KEY }, signal: AbortSignal.timeout(20000) }); const j = await r.json(); ids = (j.data || []).map(m => String(m.id || '').replace(/^models\//, '')); } catch (e) {}
    const ver = id => { const m = id.match(/gemini-(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : 0; };
    const bad = /(image|tts|audio|live|embed|veo|imagen|thinking|exp|learnlm|robotics|computer)/i;
    const flash = ids.filter(id => /^gemini-[\d.]+-flash(-\d+)?$/i.test(id) || (/^gemini-[\d.]+-flash/i.test(id) && !/lite/i.test(id) && !bad.test(id) && !/preview/i.test(id))).sort((a, b) => ver(b) - ver(a));
    const lite = ids.filter(id => /flash-lite/i.test(id) && !bad.test(id) && !/preview/i.test(id)).sort((a, b) => ver(b) - ver(a));
    const cands = [GEMINI.model].concat(flash, ids.filter(id => /^gemini-.*flash/i.test(id) && !bad.test(id)).sort((a, b) => ver(b) - ver(a))).filter((x, i, a) => x && a.indexOf(x) === i);
    for (const m of cands.slice(0, 6)) if (await visionWorks(GEMINI_URL, GEMINI_API_KEY, m)) { GEMINI.model = m; GEMINI.ok = true; break; }
    if (!GEMINI.quick) GEMINI.quick = lite[0] || GEMINI.model;
    console.log(GEMINI.ok ? 'Gemini OK: ' + GEMINI.model + ' (rápido: ' + GEMINI.quick + ')' : 'Gemini NO responde. Modelos vistos: ' + ids.slice(0, 15).join(', '));
    if (!GEMINI.ok) GEMINI.model = '';
  } catch (e) { console.error('Gemini', String(e && e.message)); GEMINI.model = ''; }
}
async function checkVision() {
  if (HAS_GROQ) {
    let ids = [];
    try { const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { authorization: 'Bearer ' + GROQ_API_KEY } }); const j = await r.json(); ids = (j.data || []).filter(m => m.active !== false).map(m => m.id); } catch (e) {}
    const pats = [/llama-4-maverick/i, /llama-4-scout/i, /qwen.*vl|vl.*qwen/i, /vision/i, /(^|[-\/])vl([-\/]|$)/i, /gemma-3/i, /llama-4/i];
    const cands = [GROQ_VISION_MODEL].concat(...pats.map(p => ids.filter(id => p.test(id)))).filter((x, i, a) => x && a.indexOf(x) === i && (!ids.length || ids.includes(x)));
    VISION.groq = null;
    for (const m of cands.slice(0, 6)) if (await visionWorks('https://api.groq.com/openai/v1/chat/completions', GROQ_API_KEY, m)) { VISION.groq = m; break; }
  }
  if (HAS_CF) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/v1/chat/completions`;
    VISION.cf = null;
    for (const m of [CF_MODEL, '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/mistralai/mistral-small-3.1-24b-instruct', '@cf/google/gemma-3-12b-it'].filter((x, i, a) => a.indexOf(x) === i))
      if (await visionWorks(url, CF_API_TOKEN, m)) { VISION.cf = m; break; }
  }
  VISION.checked = true;
  console.log('Lectura de imágenes: ' + (HAS_CLAUDE ? 'claude=' + CLAUDE_MODEL + ' · ' : '') + 'groq=' + (VISION.groq || 'no') + ' · cloudflare=' + (VISION.cf || 'no'));
  if (HAS_CLAUDE) {
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(25000), headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 5, messages: [{ role: 'user', content: 'Di OK' }] }) });
      console.log(r.ok ? 'Claude OK: ' + CLAUDE_MODEL : 'Claude NO responde (' + r.status + '): ' + (await r.text().catch(() => '')).slice(0, 200));
    } catch (e) { console.error('Claude NO responde:', String(e && e.message)); }
  }
}
function providersFor(tier, hasImages) {
  const gModel = hasImages ? VISION.groq : tier === 'quick' ? GROQ_MODEL_QUICK : GROQ_MODEL;
  const cModel = hasImages ? VISION.cf : CF_MODEL;
  const GURL = 'https://api.groq.com/openai/v1/chat/completions';
  const groq = HAS_GROQ && gModel ? { name: 'groq', url: GURL, key: GROQ_API_KEY, model: gModel, maxTokens: 8000, maxChars: 380000, tpm: +(process.env.GROQ_TPM || 8000) } : null;
  const groqBig = HAS_GROQ && !hasImages && GROQ_MODEL_BIG && GROQ_MODEL_BIG !== gModel ? { name: 'groq', url: GURL, key: GROQ_API_KEY, model: GROQ_MODEL_BIG, maxTokens: 8000, maxChars: 380000, tpm: +(process.env.GROQ_TPM_BIG || 12000) } : null;
  const cf = HAS_CF && cModel ? { name: 'cloudflare', url: `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/v1/chat/completions`, key: CF_API_TOKEN, model: cModel, maxTokens: 4096, maxChars: 300000 } : null;
  // Los modelos de Groq no leen imágenes: las fotos van a Cloudflare (Llama 4 Scout, con visión)
  const claude = HAS_CLAUDE ? { name: 'claude', kind: 'anthropic', url: 'https://api.anthropic.com/v1/messages', key: ANTHROPIC_API_KEY, model: tier === 'quick' ? CLAUDE_MODEL_QUICK : CLAUDE_MODEL, maxTokens: 12000, maxChars: 500000 } : null;
  const gm = tier === 'quick' && GEMINI.quick ? GEMINI.quick : GEMINI.model;
  const gem = HAS_GEMINI && gm ? { name: 'gemini', url: GEMINI_URL, key: GEMINI_API_KEY, model: gm, maxTokens: 16000, maxChars: 900000 } : null;
  // si el modelo principal de Gemini está saturado (503), se prueba el ligero antes de salir de Gemini
  const gem2 = HAS_GEMINI && GEMINI.quick && GEMINI.quick !== gm ? { name: 'gemini', url: GEMINI_URL, key: GEMINI_API_KEY, model: GEMINI.quick, maxTokens: 16000, maxChars: 900000 } : null;
  const order = [claude, gem, gem2, groq, groqBig, cf];
  return order.filter(Boolean);
}
function fitMessages(msgs, maxChars) {
  const size = () => msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : m.content.reduce((k, c) => k + (c.text ? c.text.length : 0), 0)), 0);
  let over = size() - maxChars;
  if (over <= 0) return msgs;
  // recorta el texto más largo por el medio
  let biggest = null, len = 0;
  msgs.forEach(m => { const t = typeof m.content === 'string' ? m.content : (m.content.find(c => c.text) || {}).text || ''; if (t.length > len) { len = t.length; biggest = m; } });
  if (!biggest) return msgs;
  const cut = (t) => { const keep = Math.max(2000, t.length - over - 200); const half = Math.floor(keep / 2); return t.slice(0, half) + '\n\n[…]\n\n' + t.slice(t.length - half); };
  if (typeof biggest.content === 'string') biggest.content = cut(biggest.content); else { const c = biggest.content.find(x => x.text); c.text = cut(c.text); }
  return msgs;
}
/* Motor de IA: prueba proveedores en orden y va entregando el texto a un «sink» (respuesta en directo o tarea en segundo plano) */
function aiValidate(body) {
  const { messages, images, tier } = body || {};
  if (!Array.isArray(messages) || !messages.length) return { err: [400, { code: 'bad_request', message: 'Faltan mensajes.' }] };
  if (JSON.stringify(messages).length > 400_000) return { err: [413, { code: 'prompt_too_large', message: 'Demasiado texto.' }] };
  const base = [];
  for (const m of messages.slice(-30)) {
    const role = m.role === 'assistant' ? 'assistant' : 'user'; const content = String(m.content || '…');
    if (base.length && base[base.length - 1].role === role) base[base.length - 1].content += '\n\n' + content; else base.push({ role, content });
  }
  if (base[0].role !== 'user') base.unshift({ role: 'user', content: '…' });
  const imgs = Array.isArray(images) ? images.slice(0, 4).filter(i => i && /^image\/(png|jpeg|webp|gif)$/.test(i.media_type) && typeof i.data === 'string') : [];
  return { base, imgs, tier };
}
async function runAI({ base, imgs, tier }, sink, signal) {
  const providers = providersFor(tier, imgs.length > 0);
  let lastErr = null;
  for (const p of providers) {
    let msgs = base.map(m => ({ role: m.role, content: m.content }));
    msgs = fitMessages(msgs, p.maxChars);
    let maxTok = p.maxTokens;
    if (p.tpm) {
      const est = Math.ceil((SYSTEM_PROMPT.length + msgs.reduce((n, m) => n + String(m.content || '').length, 0)) / 3.2) + 120;
      const budget = p.tpm - est - 150;
      if (budget < 1500) continue;
      maxTok = Math.min(p.maxTokens, budget);
    }
    const inChars = msgs.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
    if (imgs.length) {
      const last = msgs[msgs.length - 1];
      last.content = p.kind === 'anthropic'
        ? imgs.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.media_type, data: i.data } })).concat([{ type: 'text', text: last.content }])
        : [{ type: 'text', text: last.content }].concat(imgs.map(i => ({ type: 'image_url', image_url: { url: `data:${i.media_type};base64,${i.data}` } })));
    }
    const reqHeaders = p.kind === 'anthropic'
      ? { 'content-type': 'application/json', 'x-api-key': p.key, 'anthropic-version': '2023-06-01' }
      : { 'content-type': 'application/json', authorization: 'Bearer ' + p.key };
    const reqBody = p.kind === 'anthropic'
      ? { model: p.model, stream: true, max_tokens: maxTok, temperature: 0.4, system: SYSTEM_PROMPT, messages: msgs }
      : { model: p.model, stream: true, max_tokens: maxTok, temperature: 0.4, messages: [{ role: 'system', content: SYSTEM_PROMPT }].concat(msgs) };
    if (p.name === 'gemini' && GEMINI.effort) reqBody.reasoning_effort = GEMINI.effort;
    let upstream; const t0 = Date.now();
    const pc = new AbortController(); if (signal) signal.addEventListener('abort', () => pc.abort());
    const firstByte = setTimeout(() => pc.abort(), imgs.length ? 60000 : 90000);
    try {
      upstream = await fetch(p.url, { method: 'POST', signal: pc.signal, headers: reqHeaders, body: JSON.stringify(reqBody) });
    } catch (e) { clearTimeout(firstByte); if (signal && signal.aborted) return sink.end(false); lastErr = { status: 504, text: String(e && e.message) }; console.error('IA', p.name, p.model, 'sin respuesta tras', Date.now() - t0, 'ms', imgs.length ? '(' + imgs.length + ' imágenes)' : ''); continue; }
    clearTimeout(firstByte);
    if (!upstream.ok && p.name === 'gemini' && upstream.status === 400 && reqBody.reasoning_effort) {
      const t1 = await upstream.text().catch(() => '');
      if (/reasoning|thinking/i.test(t1)) { console.error('Gemini no acepta reasoning_effort=' + GEMINI.effort + '; lo quito'); GEMINI.effort = ''; delete reqBody.reasoning_effort;
        try { upstream = await fetch(p.url, { method: 'POST', signal: pc.signal, headers: reqHeaders, body: JSON.stringify(reqBody) }); } catch (e) { lastErr = { status: 504, text: String(e && e.message) }; continue; } }
      else { lastErr = { status: 400, text: t1.slice(0, 500) }; console.error(p.name, 400, lastErr.text); continue; }
    }
    if (!upstream.ok) { const txt = await upstream.text().catch(() => ''); lastErr = { status: upstream.status, text: txt.slice(0, 500) }; console.error(p.name, upstream.status, lastErr.text);
      if (imgs.length && (upstream.status === 404 || /model_not_found|does not exist|not support/i.test(txt))) { if (p.name === 'groq') VISION.groq = null; else VISION.cf = null; checkVision().catch(() => {}); }
      continue; }
    sink.start(p.name);
    const reader = upstream.body.getReader(); const dec = new TextDecoder(); let buf = ''; let finish = ''; let outChars = 0;
    // si el proveedor se queda callado a mitad, cortamos para no dejar la tarea colgada
    let idle = setTimeout(() => pc.abort(), 60000); const poke = () => { clearTimeout(idle); idle = setTimeout(() => pc.abort(), 60000); };
    try {
      outer: for (;;) {
        const { done, value } = await reader.read(); if (done) break; poke();
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') break outer;
          let ev; try { ev = JSON.parse(data); } catch { continue; }
          if (p.kind === 'anthropic') {
            if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta.text === 'string') { outChars += ev.delta.text.length; sink.write(ev.delta.text); }
            else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) finish = ev.delta.stop_reason === 'max_tokens' ? 'length' : ev.delta.stop_reason;
            else if (ev.type === 'message_stop') break outer;
            else if (ev.type === 'error') { finish = 'cortado'; break outer; }
            continue;
          }
          const ch = ev.choices && ev.choices[0]; if (!ch) { if (typeof ev.response === 'string') { outChars += ev.response.length; sink.write(ev.response); } continue; }
          const t = ch.delta && typeof ch.delta.content === 'string' ? ch.delta.content : ''; if (t) { outChars += t.length; sink.write(t); }
          if (ch.finish_reason) finish = ch.finish_reason;
        }
      }
    } catch (e) { if (!finish) finish = 'cortado'; }
    clearTimeout(idle);
    console.log('IA', p.name, p.model + (p.name === 'gemini' && GEMINI.effort ? ' (razonamiento ' + GEMINI.effort + ')' : ''), imgs.length ? imgs.length + ' imágenes' : 'texto', (Date.now() - t0) + ' ms', 'fin=' + (finish || '?'), 'max=' + maxTok, 'salida≈' + outChars + ' car.', 'entrada≈' + inChars + ' car.');
    return sink.end(finish === 'length' || finish === 'cortado');
  }
  const st = lastErr && lastErr.status;
  const code = st === 429 ? 'rate_limited' : st === 413 ? 'prompt_too_large' : 'unavailable';
  sink.fail(st === 429 ? 429 : 502, { code, message: 'La IA devolvió un error' + (st ? ' (' + st + ')' : '') + '. Prueba de nuevo en un momento.' });
}
function aiGuard(req, res) {
  if (!AI_READY) { res.status(503).json({ code: 'unavailable', message: 'La IA no está configurada en el servidor (faltan las claves de Groq o Cloudflare).' }); return null; }
  if (req.body && req.body.tier === 'bank') { if (!limit('aib:' + req.uid, 200, 3600e3)) { res.status(429).json({ code: 'rate_limited', message: 'Banco de preguntas: demasiadas peticiones seguidas.' }); return null; } req.body.tier = 'default'; }
  else if (!limit('ai:' + req.uid, 120, 3600e3)) { res.status(429).json({ code: 'rate_limited', message: 'Has hecho muchas peticiones seguidas.' }); return null; }
  const v = aiValidate(req.body); if (v.err) { res.status(v.err[0]).json(v.err[1]); return null; }
  return v;
}
// En directo (texto que va llegando mientras la conexión siga abierta)
app.post('/api/ai', auth, async (req, res) => {
  const v = aiGuard(req, res); if (!v) return;
  const ctrl = new AbortController(); req.on('close', () => ctrl.abort());
  await runAI(v, {
    start: name => { res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('X-Accel-Buffering', 'no'); res.setHeader('X-Mnema-Provider', name); },
    write: t => res.write(t),
    end: trunc => { if (trunc) res.write('\u0000TRUNCATED'); res.end(); },
    fail: (st, j) => res.status(st).json(j)
  }, ctrl.signal);
});
// En segundo plano: el servidor termina el trabajo aunque el móvil cambie de app o pierda la conexión
const AI_JOBS = new Map();
setInterval(() => { const now = Date.now(); for (const [id, j] of AI_JOBS) if (now - j.at > 30 * 60e3) AI_JOBS.delete(id); }, 5 * 60e3).unref();
app.post('/api/ai/job', auth, (req, res) => {
  const v = aiGuard(req, res); if (!v) return;
  const id = crypto.randomBytes(12).toString('hex');
  const job = { uid: req.uid, at: Date.now(), status: 'running', text: '', truncated: false, error: null };
  AI_JOBS.set(id, job);
  runAI(v, {
    start: () => {}, write: t => { job.text += t; },
    end: trunc => { job.truncated = !!trunc; job.status = 'done'; },
    fail: (st, j) => { job.status = 'error'; job.error = Object.assign({ status: st }, j); }
  }).catch(e => { job.status = 'error'; job.error = { code: 'unavailable', message: 'La IA falló. Prueba de nuevo.' }; });
  res.json({ id });
});
app.get('/api/ai/job/:id', auth, (req, res) => {
  const job = AI_JOBS.get(req.params.id);
  if (!job || job.uid !== req.uid) return res.status(404).json({ code: 'not_found', message: 'Esta tarea ya no existe. Vuelve a intentarlo.' });
  const from = Math.max(0, parseInt(req.query.from, 10) || 0);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ status: job.status, text: job.text.slice(from), len: job.text.length, truncated: job.truncated, error: job.error });
});

/* voces naturales para pódcast y lectura en voz alta (Cloudflare Workers AI · Deepgram Aura 2 en español) */
const TTS_MODEL = process.env.CLOUDFLARE_TTS_MODEL || '@cf/deepgram/aura-2-es';
const TTS_VOICES = { A: process.env.TTS_VOICE_A || 'carina', B: process.env.TTS_VOICE_B || 'alvaro' };
const TTS_MODEL_EN = process.env.CLOUDFLARE_TTS_MODEL_EN || '@cf/deepgram/aura-1';
const TTS_VOICES_EN = { A: process.env.TTS_VOICE_EN_A || 'luna', B: process.env.TTS_VOICE_EN_B || 'orion' };
async function cfTTS(text, speaker, model) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${model || TTS_MODEL}`, {
    method: 'POST', headers: { authorization: 'Bearer ' + CF_API_TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ text, speaker, encoding: 'mp3' })
  });
  const ct = String(r.headers.get('content-type') || '');
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('TTS ' + r.status + ' ' + t.slice(0, 300)); }
  if (ct.includes('application/json')) {
    const j = await r.json();
    const b64 = j && (j.result && (j.result.audio || j.result) || j.audio);
    if (typeof b64 !== 'string') throw new Error('TTS: respuesta sin audio ' + JSON.stringify(j).slice(0, 200));
    return { mime: 'audio/mpeg', data: Buffer.from(b64, 'base64') };
  }
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error('TTS: audio vacío');
  return { mime: ct.startsWith('audio/') ? ct.split(';')[0] : 'audio/mpeg', data: buf };
}
app.post('/api/tts', auth, async (req, res) => {
  if (!HAS_CF) return res.status(503).json({ code: 'unavailable', message: 'Las voces naturales no están configuradas.' });
  const text = String(req.body.text || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
  const voz = req.body.voz === 'B' ? 'B' : 'A';
  const en = req.body.lang === 'en';const model = en ? TTS_MODEL_EN : TTS_MODEL;const speaker = (en ? TTS_VOICES_EN : TTS_VOICES)[voz];
  if (!text) return res.status(400).json({ code: 'bad_request', message: 'Falta el texto.' });
  const key = crypto.createHash('sha256').update(model + '|' + speaker + '|' + text).digest('hex');
  const hit = await pool.query('SELECT mime, data FROM tts_cache WHERE key=$1', [key]);
  if (hit.rows[0]) { res.setHeader('Content-Type', hit.rows[0].mime); res.setHeader('Cache-Control', 'private, max-age=31536000'); return res.end(hit.rows[0].data); }
  if (!limit('tts:' + req.uid, 600, 3600e3)) return res.status(429).json({ code: 'rate_limited', message: 'Has generado mucho audio seguido. Espera un poco.' });
  let out;
  try { out = await cfTTS(text, speaker, model); }
  catch (e) { console.error(e.message); return res.status(502).json({ code: 'unavailable', message: 'No se pudo generar la voz.' }); }
  pool.query('INSERT INTO tts_cache (key, mime, data) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING', [key, out.mime, out.data]).catch(() => {});
  res.setHeader('Content-Type', out.mime); res.setHeader('Cache-Control', 'private, max-age=31536000'); res.end(out.data);
});

/* ---- material de clase (carpeta de Drive compartida con enlace) ---- */
let bankCache = null;
const BANK_ROOT = process.env.BANK_FOLDER_ID || '1Fo3tPob2mVsvAFsDeBQLGQ4WqoITyS7X';
async function bankManifest() {
  if (bankCache && Date.now() - bankCache.t < 600000) return bankCache.v;
  const r = await pool.query("SELECT value FROM settings WHERE key='bank:manifest'");
  const v = (r.rows[0] && r.rows[0].value && r.rows[0].value.sets) || [];
  bankCache = { t: Date.now(), v, files: new Map(v.flatMap(s => s.files.map(f => [f.id, f]))) };
  return v;
}
/* lee la carpeta compartida de Drive (vista pública incrustada) y arma el índice de material */
const decodeHtml = (t) => String(t).replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)).replace(/´/g, "'").trim();
async function driveList(folderId) {
  const r = await fetch('https://drive.google.com/embeddedfolderview?id=' + encodeURIComponent(folderId), { signal: AbortSignal.timeout(30000), headers: { 'accept-language': 'es' } });
  if (!r.ok) throw new Error('Drive ' + r.status);
  const html = await r.text(); const out = [];
  const re = /<div class="flip-entry" id="entry-([^"]+)"[\s\S]*?<a href="([^"]+)"[\s\S]*?<div class="flip-entry-title">([\s\S]*?)<\/div>/g; let m;
  while ((m = re.exec(html))) out.push({ id: m[1], folder: /\/folders\//.test(m[2]), n: decodeHtml(m[3]) });
  return out;
}
function bankKind(n, lang) {
  const x = n.toLowerCase().normalize('NFC');
  if (/\.(mp3|m4a|wav|ogg)$/.test(x) || /^audio/.test(x) || /audio/.test(x) && !/\.pdf$/.test(x)) return 'audio';
  if (lang === 'fr') {
    if (/compréhension de l'oral|compréhension orale|compréhension de la oral/.test(x)) return 'co';
    if (/corrig|transcription/.test(x)) return 'key';
    if (/compréhension de l'écrit|compréhension écrite|compréhension des écrits/.test(x)) return 'ce';
    if (/production écrite|courrier|courriel|essai|article agence/.test(x)) return 'pe';
    if (/point de vue|interaction|entretien|épreuve individuelle/.test(x)) return 'po';
    if (/épreuve/.test(x) && /collective/.test(x)) return 'exam';
    return null;
  }
  if (/answer/.test(x)) return 'key';
  if (/ - rue/.test(x)) return 'ruoe';
  if (/ - listening/.test(x)) return 'listening';
  if (/ - writing/.test(x)) return 'writing';
  if (/speaking/.test(x)) return 'speaking';
  return null;
}
async function crawlBank() {
  const sets = []; let calls = 0;
  async function walk(id, path) {
    if (++calls > 200 || path.length > 6) return;
    const items = await driveList(id);
    const top = path[0] || '';
    const lang = /^fran/i.test(top) ? 'fr' : /^engl|^ingl/i.test(top) ? 'en' : null;
    const lvl = (path.join(' ').match(/\b(A1|A2|B1|B2|C1|C2)\b/) || [])[1] || (lang === 'fr' ? 'B1' : 'B2');
    const files = lang ? items.filter(i => !i.folder).map(i => ({ id: i.id, n: i.n, k: bankKind(i.n, lang) })).filter(f => f.k) : [];
    if (files.some(f => f.k !== 'audio' && f.k !== 'key')) sets.push({ id, lang, level: lvl, title: path[path.length - 1] || '', files: files.sort((a, b) => a.n.localeCompare(b.n)) });
    for (const f of items.filter(i => i.folder)) await walk(f.id, path.concat(f.n));
  }
  await walk(BANK_ROOT, []);
  return sets;
}
async function refreshBank(force) {
  const r = await pool.query("SELECT updated_at FROM settings WHERE key='bank:manifest'");
  if (!force && r.rows[0] && Date.now() - new Date(r.rows[0].updated_at).getTime() < 12 * 3600e3) return null;
  const sets = await crawlBank();
  if (!sets.length) throw new Error('no se encontró material (¿la carpeta está compartida con enlace?)');
  await pool.query('INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()', ['bank:manifest', { sets }]);
  bankCache = null;
  console.log('Material de clase: ' + sets.length + ' bloques, ' + sets.reduce((n, s) => n + s.files.length, 0) + ' archivos');
  return sets;
}
app.post('/api/admin/bank/refresh', auth, async (req, res) => { requireAdmin(req); const sets = await refreshBank(true); res.json({ sets: sets.length, files: sets.reduce((n, s) => n + s.files.length, 0) }); });
async function bankAllowed(req) { const f = await featuresFor(req.user); if (!f.idiomas) throw new HttpError(403, 'Esta sección no está activada para tu cuenta.'); }
app.get('/api/bank', auth, async (req, res) => {
  await bankAllowed(req); const sets = await bankManifest();
  const lang = String(req.query.lang || ''), level = String(req.query.level || '');
  res.json(sets.filter(s => (!lang || s.lang === lang) && (!level || s.level === level)));
});
app.get('/api/bank/file/:id', auth, async (req, res) => {
  await bankAllowed(req); await bankManifest();
  const f = bankCache.files.get(req.params.id); if (!f) throw new HttpError(404, 'Ese archivo no está en el material.');
  const headers = {}; if (req.headers.range) headers.range = req.headers.range;
  const r = await fetch('https://drive.usercontent.google.com/download?id=' + encodeURIComponent(f.id) + '&export=download&confirm=t', { headers, redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!r.ok && r.status !== 206) { console.error('Drive ' + f.id + ' ' + r.status); throw new HttpError(502, 'No se pudo traer el archivo de Drive.'); }
  const ct = String(r.headers.get('content-type') || '');
  if (/text\/html/.test(ct)) { console.error('Drive ' + f.id + ' devolvió HTML (¿no está compartido?)'); throw new HttpError(502, 'Drive no deja descargar el archivo: revisa que la carpeta esté compartida con enlace.'); }
  const mime = f.k === 'audio' ? 'audio/mpeg' : /\.pdf$/i.test(f.n) ? 'application/pdf' : /\.odt$/i.test(f.n) ? 'application/vnd.oasis.opendocument.text' : (ct || 'application/octet-stream');
  res.status(r.status); res.setHeader('Content-Type', mime); res.setHeader('Cache-Control', 'private, max-age=86400'); res.setHeader('Accept-Ranges', 'bytes');
  for (const h of ['content-length', 'content-range']) { const v = r.headers.get(h); if (v) res.setHeader(h, v); }
  const reader = r.body.getReader();
  req.on('close', () => { try { reader.cancel(); } catch (e) {} });
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (!res.write(Buffer.from(value))) await new Promise(ok => res.once('drain', ok)); }
  res.end();
});
/* ejercicios ya convertidos de un archivo del material (se comparten entre usuarios con acceso) */
app.get('/api/bank/ex/:key', auth, async (req, res) => {
  await bankAllowed(req); const k = String(req.params.key).replace(/[^A-Za-z0-9_\-:]/g, '').slice(0, 120);
  const r = await pool.query('SELECT value FROM settings WHERE key=$1', ['bankex:' + k]); res.json(r.rows[0] ? r.rows[0].value : null);
});
app.put('/api/bank/ex/:key', auth, async (req, res) => {
  await bankAllowed(req); const k = String(req.params.key).replace(/[^A-Za-z0-9_\-:]/g, '').slice(0, 120);
  const body = req.body; if (!body || typeof body !== 'object' || JSON.stringify(body).length > 600000) throw new HttpError(400, 'Ejercicio no válido.');
  await pool.query('INSERT INTO settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()', ['bankex:' + k, body]);
  res.json({ ok: true });
});

/* Listening: un fragmento de diálogo (1 o 2 voces) leído por Gemini; se guarda en caché */
const GEM_VOICES = new Set(['Kore','Puck','Aoede','Charon','Leda','Orus','Zephyr','Fenrir','Callirrhoe','Autonoe','Enceladus','Iapetus','Umbriel','Algieba','Despina','Erinome','Algenib','Rasalgethi','Laomedeia','Achernar','Alnilam','Schedar','Gacrux','Pulcherrima','Achird','Zubenelgenubi','Vindemiatrix','Sadachbia','Sadaltager','Sulafat']);
app.post('/api/tts/dialogue', auth, async (req, res) => {
  if (!HAS_GEMINI) return res.status(503).json({ code: 'unavailable' });
  const lang = req.body.lang === 'fr' ? 'fr' : 'en';
  const lines = (Array.isArray(req.body.lines) ? req.body.lines : []).slice(0, 60).map(l => ({ s: String(l.speaker || 'A').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'A', v: GEM_VOICES.has(l.voice) ? l.voice : 'Kore', t: String(l.text || '').replace(/\s+/g, ' ').trim().slice(0, 1500) })).filter(l => l.t);
  if (!lines.length) return res.status(400).json({ code: 'bad_request' });
  const names = [...new Set(lines.map(l => l.s))];
  if (names.length > 2) return res.status(400).json({ code: 'too_many_speakers' });
  const level = String(req.body.level || '').replace(/[^A-C12]/g, '').slice(0, 2);
  // solo el texto a leer: cualquier indicación añadida la lee en voz alta
  const text = names.length > 1 ? lines.map(l => l.s + ': ' + l.t).join('\n') : lines.map(l => l.t).join(' ');
  const voices = names.map(n => ({ speaker: n, voice: lines.find(l => l.s === n).v }));
  const key = crypto.createHash('sha256').update('gem-dialogue|' + JSON.stringify(voices) + '|' + text).digest('hex');
  const hit = await pool.query('SELECT mime, data FROM tts_cache WHERE key=$1', [key]);
  if (hit.rows[0]) { res.setHeader('Content-Type', hit.rows[0].mime); res.setHeader('Cache-Control', 'private, max-age=31536000'); return res.end(hit.rows[0].data); }
  if (!limit('gtts:' + req.uid, 300, 3600e3)) return res.status(429).json({ code: 'rate_limited' });
  let out;
  try { out = await geminiTTS(text, voices); console.log('Voz Gemini ' + out.model + ' ' + lang + ' ' + out.data.length + ' bytes'); }
  catch (e) { console.error('Voz Gemini falló: ' + e.message); return res.status(502).json({ code: 'unavailable' }); }
  pool.query('INSERT INTO tts_cache (key, mime, data) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING', [key, out.mime, out.data]).catch(() => {});
  res.setHeader('Content-Type', out.mime); res.setHeader('Cache-Control', 'private, max-age=31536000'); res.end(out.data);
});

/* estáticos */
app.get('/sw.js', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Service-Worker-Allowed', '/'); res.sendFile(path.join(__dirname, 'public', 'sw.js')); });
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'], maxAge: '1h', setHeaders: (res, file) => { if (/\.(html|webmanifest)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); } }));
app.get('*', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'index.html')); });

app.use((err, req, res, next) => { if (!err.expose) console.error(err); if (res.headersSent) return res.end(); res.status(err.status || 500).json({ error: err.expose ? err.message : err.status === 413 ? 'Archivo demasiado grande.' : 'Error del servidor. Inténtalo de nuevo.' }); });


/* ---- voces de Gemini (muestras para elegir voz de los Listening) ---- */
const GEM_TTS_MODELS = (process.env.GEMINI_TTS_MODELS || 'gemini-3.8-flash-tts,gemini-3.1-flash-tts-preview,gemini-2.5-flash-preview-tts').split(',').map(x => x.trim()).filter(Boolean);
const GEM_TTS_OK = {};
function pcmToWav(pcm, rate) {
  const h = Buffer.alloc(44); const n = pcm.length;
  h.write('RIFF', 0); h.writeUInt32LE(36 + n, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(n, 40);
  return Buffer.concat([h, pcm]);
}
async function geminiTTS(prompt, voices) {
  const speechConfig = voices.length > 1
    ? { multiSpeakerVoiceConfig: { speakerVoiceConfigs: voices.map(v => ({ speaker: v.speaker, voiceConfig: { prebuiltVoiceConfig: { voiceName: v.voice } } })) } }
    : { voiceConfig: { prebuiltVoiceConfig: { voiceName: voices[0].voice } } };
  let last = ''; const kind = voices.length > 1 ? 'multi' : 'single';
  const order = GEM_TTS_OK[kind] ? [GEM_TTS_OK[kind], ...GEM_TTS_MODELS.filter(m => m !== GEM_TTS_OK[kind])] : GEM_TTS_MODELS;
  for (const model of order) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', headers: { 'x-goog-api-key': GEMINI_API_KEY, 'content-type': 'application/json' }, signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig } })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { last = model + ' ' + r.status + ' ' + JSON.stringify(j).slice(0, 200); console.error('Voz Gemini ' + kind + ' ' + last); continue; }
      const part = ((((j.candidates || [])[0] || {}).content || {}).parts || []).find(x => x.inlineData && x.inlineData.data);
      if (!part) { last = model + ' sin audio'; continue; }
      const mime = part.inlineData.mimeType || '';
      const rate = +((mime.match(/rate=(\d+)/) || [])[1] || 24000);
      const raw = Buffer.from(part.inlineData.data, 'base64');
      const secs = raw.length / (rate * 2); const words = (prompt.match(/\S+/g) || []).length; const want = words / 3.2;
      if (want > 6 && secs < want * 0.55) { last = model + ' audio incompleto (' + secs.toFixed(1) + ' s para ' + words + ' palabras)'; console.error('Voz Gemini ' + kind + ' ' + last); continue; }
      GEM_TTS_OK[kind] = model;
      return { model, mime: 'audio/wav', data: /wav/.test(mime) ? raw : pcmToWav(raw, rate) };
    } catch (e) { last = model + ' ' + e.message; }
  }
  throw new Error(last || 'sin modelos');
}


migrate().then(() => app.listen(PORT, () => {
  console.log('Mnema escuchando en ' + PORT);
  checkGemini().catch(() => {});
  checkVision().catch(e => console.error('visión', e));
  setTimeout(() => refreshBank(false).catch(e => console.error('Material de clase: ' + e.message)), 8000);
  if (HAS_CF) cfTTS('Prueba de voz de Mnema.', TTS_VOICES.A).then(o => console.log('Voces naturales OK: ' + o.mime + ' ' + o.data.length + ' bytes')).catch(e => console.error('Voces naturales NO disponibles: ' + e.message));
})).catch(e => { console.error('No se pudo preparar la base de datos', e); process.exit(1); });
