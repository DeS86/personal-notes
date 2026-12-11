'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');
const nodemailer = require('nodemailer');

function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const splitAt = trimmed.indexOf('=');
    if (splitAt < 1) continue;
    const key = trimmed.slice(0, splitAt).trim();
    let value = trimmed.slice(splitAt + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnv();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const basePathInput = String(process.env.BASE_PATH || '').trim();
const BASE_PATH = basePathInput ? `/${basePathInput.split('/').filter(Boolean).join('/')}` : '';
if (/[?#\\\s<>"']/.test(BASE_PATH)) throw new Error('BASE_PATH содержит недопустимые символы.');
const SESSION_DAYS = 30;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_IP_LIMIT = 15;
const LOGIN_ACCOUNT_LIMIT = 8;
const PASSWORD_RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
const NOTE_CREATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WEEKLY_NOTE_LIMIT = 100;
const MAX_WEEKLY_NOTE_LIMIT = 100_000;
const MAX_BODY_BYTES = 70_000;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_USER_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'notes.sqlite');
const ATTACHMENT_DIR = path.resolve(__dirname, process.env.UPLOAD_DIR || 'uploads');
const SMTP_HOST = String(process.env.SMTP_HOST || '').trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = process.env.SMTP_SECURE === '1';
const SMTP_USER = String(process.env.SMTP_USER || '');
const SMTP_PASS = String(process.env.SMTP_PASS || '');
const SMTP_FROM = String(process.env.SMTP_FROM || '').trim();
const APP_PUBLIC_URL = String(process.env.APP_PUBLIC_URL || '').trim();
const passwordMailer = SMTP_HOST && Number.isInteger(SMTP_PORT) && SMTP_PORT > 0 && SMTP_PORT <= 65535 && SMTP_FROM && SMTP_USER && SMTP_PASS
  ? nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    requireTLS: !SMTP_SECURE,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000
  })
  : null;

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL COLLATE NOCASE UNIQUE,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'superadmin')),
    created_at INTEGER NOT NULL,
    banned_at INTEGER,
    can_upload_files INTEGER NOT NULL DEFAULT 0,
    registration_country TEXT,
    registration_country_code TEXT,
    registration_ip TEXT,
    last_login_ip TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS password_reset_user_idx ON password_reset_tokens(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS password_reset_expiry_idx ON password_reset_tokens(expires_at);
  CREATE TABLE IF NOT EXISTS login_attempts (
    scope_hash TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    window_started_at INTEGER NOT NULL,
    blocked_until INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS login_attempts_cleanup_idx ON login_attempts(window_started_at, blocked_until);
  CREATE TABLE IF NOT EXISTS captcha_challenges (
    id_hash TEXT PRIMARY KEY,
    session_token_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
    answer_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS captcha_session_idx ON captcha_challenges(session_token_hash);
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    share_token TEXT
  );
  CREATE INDEX IF NOT EXISTS notes_owner_updated_idx ON notes(user_id, updated_at DESC);
  CREATE INDEX IF NOT EXISTS notes_created_at_idx ON notes(created_at);
  CREATE TABLE IF NOT EXISTS note_creation_events (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS note_creation_events_user_date_idx ON note_creation_events(user_id, created_at);
  CREATE TABLE IF NOT EXISTS app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );
`);

db.prepare('INSERT OR IGNORE INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('weekly_note_limit', String(DEFAULT_WEEKLY_NOTE_LIMIT));
db.prepare('INSERT OR IGNORE INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('notes_generation', '0');
db.prepare('INSERT OR IGNORE INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('notes_cleared_at', '0');
const noteCreationEventsMigration = 'note_creation_events_backfill_v1';
if (!db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(noteCreationEventsMigration)) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO note_creation_events(user_id, created_at) SELECT user_id, created_at FROM notes').run();
    db.prepare('INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)').run(noteCreationEventsMigration, Date.now());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const userColumns = db.prepare('PRAGMA table_info(users)').all();
if (!userColumns.some((column) => column.name === 'role')) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'superadmin'))");
}
if (!userColumns.some((column) => column.name === 'banned_at')) db.exec('ALTER TABLE users ADD COLUMN banned_at INTEGER');
if (!userColumns.some((column) => column.name === 'registration_country')) db.exec('ALTER TABLE users ADD COLUMN registration_country TEXT');
if (!userColumns.some((column) => column.name === 'registration_country_code')) db.exec('ALTER TABLE users ADD COLUMN registration_country_code TEXT');
if (!userColumns.some((column) => column.name === 'registration_ip')) db.exec('ALTER TABLE users ADD COLUMN registration_ip TEXT');
if (!userColumns.some((column) => column.name === 'last_login_ip')) db.exec('ALTER TABLE users ADD COLUMN last_login_ip TEXT');
if (!userColumns.some((column) => column.name === 'can_upload_files')) db.exec('ALTER TABLE users ADD COLUMN can_upload_files INTEGER NOT NULL DEFAULT 0');
const noteColumns = db.prepare('PRAGMA table_info(notes)').all();
if (!noteColumns.some((column) => column.name === 'share_token')) db.exec('ALTER TABLE notes ADD COLUMN share_token TEXT');
if (!noteColumns.some((column) => column.name === 'client_id')) db.exec('ALTER TABLE notes ADD COLUMN client_id TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS notes_share_token_unique_idx ON notes(share_token)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS notes_owner_client_id_unique_idx ON notes(user_id, client_id) WHERE client_id IS NOT NULL');
db.exec(`
  CREATE TABLE IF NOT EXISTS note_attachments (
    id INTEGER PRIMARY KEY,
    note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    storage_name TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS note_attachments_note_idx ON note_attachments(note_id, uploaded_at DESC);
`);
fs.mkdirSync(ATTACHMENT_DIR, { recursive: true, mode: 0o700 });

const rateBuckets = new Map();
const countryCache = new Map();
let nextLoginRateCleanup = 0;
const DUMMY_LOGIN_SALT = Buffer.from('6a9e8d320125ef3145bc762ed087fe51', 'hex');
const DUMMY_LOGIN_HASH = crypto.scryptSync('invalid-account-password', DUMMY_LOGIN_SALT, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
const rateLimit = (key, limit = 10, windowMs = 15 * 60 * 1000) => {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + windowMs };
  bucket.count += 1;
  rateBuckets.set(key, bucket);
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
  }
  return bucket.count <= limit;
};

function loginRateKey(kind, value) {
  return crypto.createHash('sha256').update(`login:${kind}:${String(value || '').trim().toLocaleLowerCase('en-US')}`).digest('hex');
}

function cleanupLoginRateLimits(now) {
  if (now < nextLoginRateCleanup) return;
  db.prepare('DELETE FROM login_attempts WHERE blocked_until <= ? AND window_started_at <= ?').run(now, now - 24 * 60 * 60 * 1000);
  nextLoginRateCleanup = now + 60 * 60 * 1000;
}

function loginBlockUntil(scopeHashes, now) {
  cleanupLoginRateLimits(now);
  const read = db.prepare('SELECT blocked_until AS blockedUntil FROM login_attempts WHERE scope_hash = ?');
  return scopeHashes.reduce((latest, key) => Math.max(latest, Number(read.get(key)?.blockedUntil || 0)), 0);
}

function recordLoginFailure(scopeHash, limit, now) {
  const existing = db.prepare('SELECT attempts, window_started_at AS windowStartedAt, blocked_until AS blockedUntil FROM login_attempts WHERE scope_hash = ?').get(scopeHash);
  const expired = !existing || Number(existing.windowStartedAt) <= now - LOGIN_WINDOW_MS || (Number(existing.blockedUntil) > 0 && Number(existing.blockedUntil) <= now);
  const attempts = expired ? 1 : Number(existing.attempts) + 1;
  const windowStartedAt = expired ? now : Number(existing.windowStartedAt);
  const blockedUntil = attempts >= limit ? now + LOGIN_WINDOW_MS : 0;
  db.prepare(`
    INSERT INTO login_attempts(scope_hash, attempts, window_started_at, blocked_until) VALUES (?, ?, ?, ?)
    ON CONFLICT(scope_hash) DO UPDATE SET attempts = excluded.attempts, window_started_at = excluded.window_started_at, blocked_until = excluded.blocked_until
  `).run(scopeHash, attempts, windowStartedAt, blockedUntil);
  return blockedUntil;
}

function clearLoginFailures(scopeHashes) {
  const remove = db.prepare('DELETE FROM login_attempts WHERE scope_hash = ?');
  for (const key of scopeHashes) remove.run(key);
}

function normalizeIp(value) {
  const address = String(value || '').trim().replace(/^\[|\]$/g, '').split('%')[0];
  const mappedV4 = address.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  const normalized = mappedV4 ? mappedV4[1] : address;
  return net.isIP(normalized) ? normalized : '';
}

function isPublicIp(address) {
  if (typeof address !== 'string') return false;
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || (b === 168) || (b === 88 && c === 99) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)) ) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    const firstGroup = Number.parseInt(address.split(':')[0] || '0', 16);
    return (firstGroup & 0xe000) === 0x2000 && !address.toLowerCase().startsWith('2001:db8:');
  }
  return false;
}

function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    const firstForwarded = typeof forwarded === 'string' ? forwarded.split(',')[0] : '';
    const trustedAddress = normalizeIp(firstForwarded);
    if (trustedAddress) return trustedAddress;
  }
  return normalizeIp(req.socket.remoteAddress);
}

async function registrationCountry(ip) {
  if (!isPublicIp(ip)) return { country: null, countryCode: null };
  const now = Date.now();
  const cached = countryCache.get(ip);
  if (cached && cached.expiresAt > now) return cached.value;

  let value = { country: null, countryCode: null };
  let ttl = 5 * 60 * 1000;
  try {
    const response = await fetch(`https://ipapi.co/${encodeURIComponent(ip)}/json/`, { signal: AbortSignal.timeout(2500), headers: { Accept: 'application/json' } });
    if (response.ok) {
      const location = await response.json();
      const country = typeof location.country_name === 'string' ? location.country_name.trim().slice(0, 100) : '';
      const countryCode = typeof location.country_code === 'string' && /^[A-Za-z]{2}$/.test(location.country_code) ? location.country_code.toUpperCase() : '';
      if (country && countryCode) {
        value = { country, countryCode };
        ttl = 24 * 60 * 60 * 1000;
      }
    }
  } catch {
    // Signup continues if the external geolocation service is unavailable.
  }
  if (countryCache.size >= 1000) countryCache.delete(countryCache.keys().next().value);
  countryCache.set(ip, { value, expiresAt: now + ttl });
  return value;
}

function zonedMidnightTimestamp(year, month, day, timeZone) {
  const localMidnight = Date.UTC(year, month - 1, day);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  });
  let candidate = localMidnight;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(candidate)).map(({ type, value }) => [type, value]));
    const representedAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
    const next = localMidnight - (representedAsUtc - candidate);
    if (next === candidate) break;
    candidate = next;
  }
  return candidate;
}

function localDayBounds(timeZone, now = Date.now()) {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(now)).map(({ type, value }) => [type, value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const nextDate = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    start: zonedMidnightTimestamp(year, month, day, timeZone),
    end: zonedMidnightTimestamp(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate(), timeZone)
  };
}

function requestedTimeZone(url) {
  const timeZone = url.searchParams.get('timeZone') || 'Africa/Khartoum';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'Africa/Khartoum';
  }
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function passwordResetUrl(token) {
  if (!passwordMailer || !APP_PUBLIC_URL || /[\r\n]/.test(SMTP_FROM)) return '';
  try {
    const url = new URL(APP_PUBLIC_URL);
    if (url.protocol !== 'https:' && !(process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return '';
    if (url.username || url.password) return '';
    url.search = '';
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/`;
    url.hash = `reset=${token}`;
    return url.toString();
  } catch {
    return '';
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

async function sendPasswordResetEmail(email, url) {
  const safeUrl = escapeHtml(url);
  await passwordMailer.sendMail({
    from: SMTP_FROM,
    to: email,
    subject: 'Сброс пароля — Личные заметки',
    text: `Вы запросили смену пароля для «Личных заметок». Ссылка действует 30 минут:\n${url}\n\nЕсли вы не запрашивали смену пароля, просто проигнорируйте это письмо.`,
    html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#222"><h2>Сброс пароля</h2><p>Вы запросили смену пароля для «Личных заметок».</p><p><a href="${safeUrl}">Создать новый пароль</a></p><p>Ссылка действует 30 минут. Если вы не запрашивали смену пароля, просто проигнорируйте это письмо.</p></div>`
  });
}

function parseCookies(header = '') {
  const result = Object.create(null);
  for (const part of header.split(';')) {
    const splitAt = part.indexOf('=');
    if (splitAt < 0) continue;
    const key = part.slice(0, splitAt).trim();
    const value = part.slice(splitAt + 1).trim();
    result[key] = value;
  }
  return result;
}

function cookieOptions(maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const cookiePath = BASE_PATH ? `${BASE_PATH}/` : '/';
  return `notes_session=; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function setSessionCookie(res, token, expiresAt) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  const cookiePath = BASE_PATH ? `${BASE_PATH}/` : '/';
  res.setHeader('Set-Cookie', `notes_session=${token}; Path=${cookiePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
}

function readSession(req, res) {
  const token = parseCookies(req.headers.cookie).notes_session;
  if (!token || !/^[A-Za-z0-9_-]{40,50}$/.test(token)) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const row = db.prepare(`
    SELECT s.token_hash, s.user_id, s.csrf_token, s.expires_at, u.banned_at
    FROM sessions s LEFT JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(tokenHash, now);
  if (row?.user_id && row.banned_at !== null) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  const refreshThreshold = SESSION_DAYS * 24 * 60 * 60 * 1000 / 2;
  if (row && row.expires_at - now < refreshThreshold) {
    row.expires_at = now + SESSION_DAYS * 24 * 60 * 60 * 1000;
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(row.expires_at, tokenHash);
    setSessionCookie(res, token, row.expires_at);
  }
  return row || null;
}

function createSession(res, userId = null) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const csrfToken = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(tokenHash, userId, csrfToken, expiresAt, now);
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  setSessionCookie(res, token, expiresAt);
  return { token_hash: tokenHash, user_id: userId, csrf_token: csrfToken, expires_at: expiresAt };
}

function rotateSession(res, previous, userId = null) {
  if (previous) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(previous.token_hash);
  return createSession(res, userId);
}

function clearSession(res) {
  res.setHeader('Set-Cookie', cookieOptions(0));
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const first = Buffer.from(a);
  const second = Buffer.from(b);
  return first.length === second.length && crypto.timingSafeEqual(first, second);
}

function ensureCsrf(req, session) {
  return session && sameToken(req.headers['x-csrf-token'], session.csrf_token);
}

async function readJson(req) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().includes('application/json')) throw Object.assign(new Error('Нужен JSON-запрос.'), { status: 415 });
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) throw Object.assign(new Error('Слишком большой запрос.'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Слишком большой запрос.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Не удалось прочитать данные формы.'), { status: 400 });
  }
}

function attachmentFileName(req) {
  const header = req.headers['x-file-name'];
  if (typeof header !== 'string' || !header) {
    req.resume();
    throw Object.assign(new Error('Укажите имя файла.'), { status: 400 });
  }
  let name;
  try {
    name = decodeURIComponent(header);
  } catch {
    req.resume();
    throw Object.assign(new Error('Не удалось прочитать имя файла.'), { status: 400 });
  }
  name = name.replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  if (!name || name === '.' || name === '..') {
    req.resume();
    throw Object.assign(new Error('Имя файла недопустимо.'), { status: 400 });
  }
  return name;
}

async function readAttachment(req, maxBytes = MAX_ATTACHMENT_BYTES, limitMessage = 'Файл больше 10 МБ.') {
  const byteLimit = Math.max(0, Math.min(MAX_ATTACHMENT_BYTES, Number(maxBytes) || 0));
  const declaredLength = req.headers['content-length'];
  if (declaredLength !== undefined) {
    if (!/^\d+$/.test(String(declaredLength))) {
      req.resume();
      throw Object.assign(new Error('Неверный размер файла.'), { status: 400 });
    }
    if (Number(declaredLength) > byteLimit) {
      req.resume();
      throw Object.assign(new Error(limitMessage), { status: 413 });
    }
  }
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > byteLimit) {
        tooLarge = true;
        chunks.length = 0;
        req.pause();
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', resolve);
    req.once('error', reject);
  });
  if (tooLarge) throw Object.assign(new Error(limitMessage), { status: 413 });
  return Buffer.concat(chunks, size);
}

function userAttachmentUsage(userId) {
  return Number(db.prepare(`
    SELECT COALESCE(SUM(a.size_bytes), 0) AS total
    FROM note_attachments a JOIN notes n ON n.id = a.note_id
    WHERE n.user_id = ?
  `).get(userId).total);
}

function safeDownloadName(name) {
  return encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

function streamAttachment(res, attachment) {
  if (!/^[a-f0-9]{64}$/.test(attachment.storageName)) return json(res, 404, { error: 'Файл не найден.' });
  const storagePath = path.join(ATTACHMENT_DIR, attachment.storageName);
  let stat;
  try { stat = fs.statSync(storagePath); } catch { return json(res, 404, { error: 'Файл не найден.' }); }
  if (!stat.isFile()) return json(res, 404, { error: 'Файл не найден.' });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
    'Content-Disposition': `attachment; filename*=UTF-8''${safeDownloadName(attachment.originalName)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  const fileStream = fs.createReadStream(storagePath);
  fileStream.on('error', () => { if (res.headersSent) res.destroy(); else json(res, 404, { error: 'Файл не найден.' }); });
  fileStream.pipe(res);
}

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const usernamePattern = /^[A-Za-z0-9_]{3,24}$/;
const passwordPattern = /.{8,256}/s;

function makeCaptcha(session) {
  const kind = crypto.randomInt(0, 3);
  let first;
  let second;
  let operator;
  let answer;
  if (kind === 0) {
    first = crypto.randomInt(3, 18);
    second = crypto.randomInt(2, 13);
    operator = '+';
    answer = first + second;
  } else if (kind === 1) {
    first = crypto.randomInt(12, 31);
    second = crypto.randomInt(2, 12);
    operator = '−';
    answer = first - second;
  } else {
    first = crypto.randomInt(2, 10);
    second = crypto.randomInt(2, 10);
    operator = '×';
    answer = first * second;
  }

  const challengeId = crypto.randomBytes(24).toString('base64url');
  const idHash = crypto.createHash('sha256').update(challengeId).digest('hex');
  const answerHash = crypto.createHash('sha256').update(`${session.token_hash}:${challengeId}:${answer}`).digest('hex');
  const now = Date.now();
  db.prepare('DELETE FROM captcha_challenges WHERE session_token_hash = ? OR expires_at <= ?').run(session.token_hash, now);
  db.prepare('INSERT INTO captcha_challenges(id_hash, session_token_hash, answer_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(idHash, session.token_hash, answerHash, now + 5 * 60 * 1000, now);
  return { challengeId, question: `Сколько будет ${first} ${operator} ${second}?` };
}

function consumeCaptcha(session, challengeId, answer) {
  if (!session || typeof challengeId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(challengeId) || typeof answer !== 'string' || !/^\d{1,3}$/.test(answer.trim())) return false;
  const idHash = crypto.createHash('sha256').update(challengeId).digest('hex');
  const challenge = db.prepare('SELECT answer_hash FROM captcha_challenges WHERE id_hash = ? AND session_token_hash = ? AND expires_at > ?').get(idHash, session.token_hash, Date.now());
  if (!challenge) return false;
  db.prepare('DELETE FROM captcha_challenges WHERE id_hash = ?').run(idHash);
  const candidate = crypto.createHash('sha256').update(`${session.token_hash}:${challengeId}:${answer.trim()}`).digest('hex');
  return sameToken(candidate, challenge.answer_hash);
}

function publicUser(user) {
  const role = user.role || 'user';
  return {
    id: Number(user.id), email: user.email, username: user.username, role,
    canUploadFiles: role === 'superadmin' || Boolean(user.canUploadFiles ?? user.can_upload_files)
  };
}

function getWeeklyNoteLimit() {
  const row = db.prepare('SELECT setting_value AS settingValue FROM app_settings WHERE setting_key = ?').get('weekly_note_limit');
  const limit = Number(row?.settingValue);
  return Number.isSafeInteger(limit) && limit >= 0 && limit <= MAX_WEEKLY_NOTE_LIMIT ? limit : DEFAULT_WEEKLY_NOTE_LIMIT;
}

function getNotesGeneration() {
  const row = db.prepare('SELECT setting_value AS settingValue FROM app_settings WHERE setting_key = ?').get('notes_generation');
  const generation = Number(row?.settingValue);
  return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
}

function noteQuotaPeriodStart(accountCreatedAt, now) {
  const registeredAt = Number(accountCreatedAt);
  if (!Number.isSafeInteger(registeredAt) || registeredAt > now) return now - NOTE_CREATION_WINDOW_MS;
  return registeredAt + Math.floor((now - registeredAt) / NOTE_CREATION_WINDOW_MS) * NOTE_CREATION_WINDOW_MS;
}

function validNoteFields(body) {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const text = typeof body.body === 'string' ? body.body : '';
  if (title.length > 120) return { error: 'Заголовок должен быть не длиннее 120 символов.' };
  if (text.length > 40_000) return { error: 'Заметка слишком длинная: максимум 40 000 символов.' };
  return { title, body: text };
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  let session = readSession(req, res);

  const publicShareAttachmentMatch = url.pathname.match(/^\/api\/shared\/([A-Za-z0-9_-]{22})\/attachments\/(\d+)$/);
  if (method === 'GET' && publicShareAttachmentMatch) {
    const attachmentId = Number(publicShareAttachmentMatch[2]);
    if (!Number.isSafeInteger(attachmentId)) return json(res, 404, { error: 'Файл не найден.' });
    const attachment = db.prepare(`
      SELECT a.storage_name AS storageName, a.original_name AS originalName
      FROM notes n JOIN note_attachments a ON a.note_id = n.id
      WHERE n.share_token = ? AND a.id = ?
    `).get(publicShareAttachmentMatch[1], attachmentId);
    if (!attachment) return json(res, 404, { error: 'Файл не найден или ссылка на заметку отключена.' });
    return streamAttachment(res, attachment);
  }

  const publicShareMatch = url.pathname.match(/^\/api\/shared\/([A-Za-z0-9_-]{22})$/);
  if (method === 'GET' && publicShareMatch) {
    const sharedNote = db.prepare(`
      SELECT n.id, n.title, n.body, n.created_at AS createdAt,
        n.updated_at AS updatedAt, u.username AS sharedBy
      FROM notes n JOIN users u ON u.id = n.user_id
      WHERE n.share_token = ?
    `).get(publicShareMatch[1]);
    if (!sharedNote) return json(res, 404, { error: 'Эта ссылка больше не действует или заметка не найдена.' });
    const attachments = db.prepare('SELECT id, original_name AS originalName, size_bytes AS sizeBytes, uploaded_at AS uploadedAt FROM note_attachments WHERE note_id = ? ORDER BY uploaded_at DESC, id DESC').all(sharedNote.id);
    const { id, ...note } = sharedNote;
    return json(res, 200, { note: { ...note, attachments } });
  }

  if (method === 'GET' && url.pathname === '/api/session') {
    if (!session) session = createSession(res);
    const user = session.user_id ? db.prepare('SELECT id, email, username, role, can_upload_files AS canUploadFiles FROM users WHERE id = ?').get(session.user_id) : null;
    return json(res, 200, { authenticated: Boolean(user), user: user ? publicUser(user) : null, csrfToken: session.csrf_token });
  }

  if (method === 'GET' && url.pathname === '/api/stats') {
    if (session?.user_id) return json(res, 403, { error: 'В рабочем пространстве доступна только личная статистика.' });
    const { start, end } = localDayBounds(requestedTimeZone(url));
    const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
    const noteStats = db.prepare('SELECT COUNT(*) AS total, COUNT(CASE WHEN created_at >= ? AND created_at < ? THEN 1 END) AS createdToday FROM notes').get(start, end);
    return json(res, 200, { userCount, notesCreatedToday: noteStats.createdToday, notesTotal: noteStats.total });
  }

  if (method === 'GET' && url.pathname === '/api/stats/personal') {
    if (!session?.user_id) return json(res, 401, { error: 'Войдите, чтобы посмотреть личную статистику.' });
    const { start, end } = localDayBounds(requestedTimeZone(url));
    const noteStats = db.prepare(`
      SELECT COUNT(*) AS total,
        COUNT(CASE WHEN created_at >= ? AND created_at < ? THEN 1 END) AS createdToday,
        COUNT(CASE WHEN created_at < ? AND updated_at >= ? AND updated_at < ? THEN 1 END) AS editedToday
      FROM notes WHERE user_id = ?
    `).get(start, end, start, start, end, Number(session.user_id));
    return json(res, 200, { notesTotal: noteStats.total, notesCreatedToday: noteStats.createdToday, notesEditedToday: noteStats.editedToday });
  }

  if (method === 'GET' && url.pathname === '/api/captcha') {
    if (!session) session = createSession(res);
    if (session.user_id) return json(res, 403, { error: 'Капча нужна только для регистрации.' });
    const ip = req.socket.remoteAddress || 'unknown';
    if (!rateLimit(`captcha:${ip}`, 30, 15 * 60 * 1000)) return json(res, 429, { error: 'Слишком много новых задач. Подождите и попробуйте снова.' });
    return json(res, 200, { ...makeCaptcha(session), csrfToken: session.csrf_token });
  }

  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    if (!session) return json(res, 403, { error: 'Сессия завершилась. Войдите снова.', code: 'SESSION_EXPIRED' });
    if (!ensureCsrf(req, session)) return json(res, 403, { error: 'Токен сессии изменился.', code: 'CSRF_MISMATCH' });
  }

  if (method === 'POST' && url.pathname === '/api/password-reset/request') {
    const data = await readJson(req);
    const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (!emailPattern.test(email) || email.length > 254) return json(res, 400, { error: 'Введите корректный email.' });
    if (!passwordMailer || !passwordResetUrl('configuration-check')) {
      return json(res, 503, { error: 'Восстановление пароля пока не настроено. Обратитесь к администратору.' });
    }

    const genericResponse = { message: 'Если аккаунт с таким email существует, мы отправили ссылку для восстановления.' };
    const requestIp = clientIp(req) || req.socket.remoteAddress || 'unknown';
    const emailKey = loginRateKey('password-reset-email', email);
    const ipKey = loginRateKey('password-reset-ip', requestIp);
    const now = Date.now();
    if (loginBlockUntil([emailKey, ipKey], now) > now) return json(res, 202, genericResponse);
    const emailBlockedUntil = recordLoginFailure(emailKey, 6, now);
    const ipBlockedUntil = recordLoginFailure(ipKey, 20, now);
    if (emailBlockedUntil > now || ipBlockedUntil > now) return json(res, 202, genericResponse);

    db.prepare('DELETE FROM password_reset_tokens WHERE expires_at <= ? OR (used_at IS NOT NULL AND used_at <= ?)').run(now, now - 24 * 60 * 60 * 1000);
    const user = db.prepare('SELECT id, email FROM users WHERE email = ? AND banned_at IS NULL').get(email);
    if (user) {
      db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, Number(user.id));
      const token = crypto.randomBytes(32).toString('base64url');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      db.prepare('INSERT INTO password_reset_tokens(user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)').run(Number(user.id), tokenHash, now, now + PASSWORD_RESET_TOKEN_TTL_MS);
      const resetUrl = passwordResetUrl(token);
      void sendPasswordResetEmail(user.email, resetUrl).catch((error) => {
        db.prepare('DELETE FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL').run(tokenHash);
        console.error(`Password reset email delivery failed (${String(error.code || 'SMTP_ERROR').slice(0, 48)}).`);
      });
    }
    return json(res, 202, genericResponse);
  }

  if (method === 'POST' && url.pathname === '/api/password-reset/complete') {
    const data = await readJson(req);
    const token = typeof data.token === 'string' ? data.token : '';
    const password = typeof data.password === 'string' ? data.password : '';
    const passwordConfirmation = typeof data.passwordConfirmation === 'string' ? data.passwordConfirmation : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return json(res, 400, { error: 'Ссылка восстановления недействительна или истекла.' });
    if (!passwordPattern.test(password)) return json(res, 400, { error: 'Пароль должен содержать от 8 до 256 символов.' });
    if (password !== passwordConfirmation) return json(res, 400, { error: 'Пароли не совпадают.' });

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const reset = db.prepare('SELECT id, user_id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').get(tokenHash, now);
      if (!reset) {
        db.exec('ROLLBACK');
        return json(res, 400, { error: 'Ссылка восстановления недействительна или истекла.' });
      }
      const salt = crypto.randomBytes(16);
      const passwordHash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
      db.prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?').run(passwordHash, salt.toString('hex'), Number(reset.user_id));
      db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, Number(reset.user_id));
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(Number(reset.user_id));
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* Transaction may already be closed. */ }
      throw error;
    }
    const nextSession = rotateSession(res, session, null);
    return json(res, 200, { ok: true, csrfToken: nextSession.csrf_token });
  }

  if (method === 'POST' && (url.pathname === '/api/register' || url.pathname === '/api/login')) {
    const isRegister = url.pathname === '/api/register';
    const registrationBucketKey = `register:${req.socket.remoteAddress || 'unknown'}`;
    if (isRegister && !rateLimit(registrationBucketKey, 6)) return json(res, 429, { error: 'Слишком много попыток регистрации. Подождите и попробуйте снова.' });
    const data = await readJson(req);

    if (isRegister) {
      const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
      const username = typeof data.username === 'string' ? data.username.trim() : '';
      const password = typeof data.password === 'string' ? data.password : '';
      const passwordConfirmation = typeof data.passwordConfirmation === 'string' ? data.passwordConfirmation : '';
      if (!emailPattern.test(email) || email.length > 254) return json(res, 400, { error: 'Введите корректный email.' });
      if (!usernamePattern.test(username)) return json(res, 400, { error: 'Логин: 3–24 символа, латинские буквы, цифры и знак _.' });
      if (!passwordPattern.test(password)) return json(res, 400, { error: 'Пароль должен содержать от 8 до 256 символов.' });
      if (password !== passwordConfirmation) return json(res, 400, { error: 'Пароли не совпадают.' });

      if (!consumeCaptcha(session, data.captchaChallengeId, data.captchaAnswer)) return json(res, 400, { error: 'Ответ неверный или срок действия задачи истёк. Получите новую задачу.' });

      const salt = crypto.randomBytes(16);
      const passwordHash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
      const registrationIp = clientIp(req) || null;
      const registrationLocation = await registrationCountry(registrationIp);
      let insert;
      try {
        insert = db.prepare('INSERT INTO users(email, username, password_hash, password_salt, created_at, registration_country, registration_country_code, registration_ip, last_login_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(email, username, passwordHash, salt.toString('hex'), Date.now(), registrationLocation.country, registrationLocation.countryCode, registrationIp, registrationIp);
      } catch (error) {
        if (String(error.message).includes('UNIQUE')) return json(res, 409, { error: 'Этот email или логин уже занят.' });
        throw error;
      }
      const user = db.prepare('SELECT id, email, username, role, can_upload_files AS canUploadFiles FROM users WHERE id = ?').get(Number(insert.lastInsertRowid));
      const nextSession = rotateSession(res, session, Number(user.id));
      return json(res, 201, { user: publicUser(user), csrfToken: nextSession.csrf_token });
    }

    const identifier = typeof data.identifier === 'string' ? data.identifier.trim() : '';
    const password = typeof data.password === 'string' ? data.password : '';
    if (identifier.length > 254 || password.length > 256) return json(res, 400, { error: 'Проверьте логин и пароль.' });
    const requestIp = clientIp(req) || req.socket.remoteAddress || 'unknown';
    const user = db.prepare('SELECT id, email, username, role, can_upload_files AS canUploadFiles, password_hash, password_salt, banned_at FROM users WHERE username = ? OR email = ?').get(identifier, identifier.toLowerCase());
    if (user && user.banned_at !== null) return json(res, 403, { error: 'Аккаунт заблокирован. Обратитесь к администратору.' });
    const accountAttemptKey = loginRateKey('account', user ? `user:${Number(user.id)}` : identifier);
    const ipAttemptKey = loginRateKey('ip', requestIp);
    const attemptKeys = [accountAttemptKey, ipAttemptKey];
    const now = Date.now();
    const blockedUntil = loginBlockUntil(attemptKeys, now);
    if (blockedUntil > now) {
      res.setHeader('Retry-After', String(Math.ceil((blockedUntil - now) / 1000)));
      return json(res, 429, { error: 'Слишком много неверных попыток входа. Попробуйте позже.', retryAfter: Math.ceil((blockedUntil - now) / 1000) });
    }
    const candidateSalt = user ? Buffer.from(user.password_salt, 'hex') : DUMMY_LOGIN_SALT;
    const expectedHash = user ? user.password_hash : DUMMY_LOGIN_HASH;
    const candidate = crypto.scryptSync(password, candidateSalt, 64, { N: 16384, r: 8, p: 1 });
    const authenticated = Boolean(user) && sameToken(candidate.toString('hex'), expectedHash);
    if (!authenticated) {
      const ipBlockedUntil = recordLoginFailure(ipAttemptKey, LOGIN_IP_LIMIT, Date.now());
      const accountBlockedUntil = recordLoginFailure(accountAttemptKey, LOGIN_ACCOUNT_LIMIT, Date.now());
      const blockedUntil = Math.max(ipBlockedUntil, accountBlockedUntil);
      if (blockedUntil) {
        res.setHeader('Retry-After', String(Math.ceil((blockedUntil - Date.now()) / 1000)));
        return json(res, 429, { error: 'Слишком много неверных попыток входа. Попробуйте позже.', retryAfter: Math.ceil((blockedUntil - Date.now()) / 1000) });
      }
      return json(res, 401, { error: 'Неверный логин или пароль.' });
    }
    clearLoginFailures(attemptKeys);
    db.prepare('UPDATE users SET last_login_ip = ? WHERE id = ?').run(clientIp(req) || null, Number(user.id));
    const nextSession = rotateSession(res, session, Number(user.id));
    return json(res, 200, { user: publicUser(user), csrfToken: nextSession.csrf_token });
  }

  if (method === 'POST' && url.pathname === '/api/logout') {
    const nextSession = rotateSession(res, session, null);
    return json(res, 200, { ok: true, csrfToken: nextSession.csrf_token });
  }

  if (url.pathname.startsWith('/api/admin/')) {
    if (!session?.user_id) return json(res, 401, { error: 'Войдите, чтобы открыть админку.' });
    const administrator = db.prepare('SELECT id, role FROM users WHERE id = ? AND banned_at IS NULL').get(session.user_id);
    if (!administrator || administrator.role !== 'superadmin') return json(res, 403, { error: 'Недостаточно прав.' });

    if (method === 'GET' && url.pathname === '/api/admin/users') {
      const users = db.prepare('SELECT id, username, email, role, can_upload_files AS canUploadFiles, created_at AS createdAt, banned_at AS bannedAt, registration_country AS registrationCountry, registration_country_code AS registrationCountryCode, registration_ip AS registrationIP, last_login_ip AS lastLoginIP FROM users ORDER BY created_at DESC, id DESC').all();
      return json(res, 200, { users });
    }

    if (method === 'GET' && url.pathname === '/api/admin/settings') {
      return json(res, 200, { weeklyNoteLimit: getWeeklyNoteLimit(), weeklyNoteWindowDays: 7 });
    }

    if (method === 'PUT' && url.pathname === '/api/admin/settings/weekly-note-limit') {
      const data = await readJson(req);
      const weeklyNoteLimit = data.weeklyNoteLimit;
      if (!Number.isSafeInteger(weeklyNoteLimit) || weeklyNoteLimit < 0 || weeklyNoteLimit > MAX_WEEKLY_NOTE_LIMIT) {
        return json(res, 400, { error: `Лимит должен быть целым числом от 0 до ${MAX_WEEKLY_NOTE_LIMIT}.` });
      }
      db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value').run('weekly_note_limit', String(weeklyNoteLimit));
      return json(res, 200, { weeklyNoteLimit });
    }

    const banMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/ban$/);
    if (banMatch && (method === 'POST' || method === 'DELETE')) {
      const userId = Number(banMatch[1]);
      if (!Number.isSafeInteger(userId)) return json(res, 400, { error: 'Неверный номер пользователя.' });
      if (userId === Number(administrator.id)) return json(res, 400, { error: 'Нельзя заблокировать собственный аккаунт.' });
      const target = db.prepare('SELECT id, banned_at AS bannedAt FROM users WHERE id = ?').get(userId);
      if (!target) return json(res, 404, { error: 'Пользователь не найден.' });
      if (method === 'POST') {
        db.prepare('UPDATE users SET banned_at = COALESCE(banned_at, ?) WHERE id = ?').run(Date.now(), userId);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        return json(res, 200, { banned: true });
      }
      db.prepare('UPDATE users SET banned_at = NULL WHERE id = ?').run(userId);
      return json(res, 200, { banned: false });
    }

    const uploadAccessMatch = url.pathname.match(/^\/api\/admin\/users\/(\d+)\/file-access$/);
    if (uploadAccessMatch && (method === 'POST' || method === 'DELETE')) {
      const userId = Number(uploadAccessMatch[1]);
      if (!Number.isSafeInteger(userId)) return json(res, 400, { error: 'Неверный номер пользователя.' });
      const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
      if (!target) return json(res, 404, { error: 'Пользователь не найден.' });
      if (target.role === 'superadmin') return json(res, 400, { error: 'У суперадминистратора это право всегда включено.' });
      const canUploadFiles = method === 'POST';
      db.prepare('UPDATE users SET can_upload_files = ? WHERE id = ?').run(canUploadFiles ? 1 : 0, userId);
      return json(res, 200, { canUploadFiles });
    }
  }

  if (url.pathname.startsWith('/api/account/')) {
    if (!session || !session.user_id) return json(res, 401, { error: 'Войдите, чтобы открыть настройки аккаунта.' });
    const userId = Number(session.user_id);
    if (method === 'GET' && url.pathname === '/api/account/files') {
      const files = db.prepare(`
        SELECT a.id, a.note_id AS noteId, n.title AS noteTitle,
          a.original_name AS originalName, a.size_bytes AS sizeBytes,
          a.uploaded_at AS uploadedAt
        FROM note_attachments a JOIN notes n ON n.id = a.note_id
        WHERE n.user_id = ?
        ORDER BY a.uploaded_at DESC, a.id DESC
      `).all(userId);
      return json(res, 200, {
        files,
        storageUsedBytes: userAttachmentUsage(userId),
        storageLimitBytes: MAX_USER_ATTACHMENT_BYTES
      });
    }

    const accountFileMatch = url.pathname.match(/^\/api\/account\/files\/(\d+)$/);
    if (accountFileMatch && method === 'DELETE') {
      const attachmentId = Number(accountFileMatch[1]);
      if (!Number.isSafeInteger(attachmentId)) return json(res, 400, { error: 'Неверный номер файла.' });
      const attachment = db.prepare(`
        SELECT a.id, a.note_id AS noteId, a.storage_name AS storageName
        FROM note_attachments a JOIN notes n ON n.id = a.note_id
        WHERE a.id = ? AND n.user_id = ?
      `).get(attachmentId, userId);
      if (!attachment) return json(res, 404, { error: 'Файл не найден.' });
      db.prepare('DELETE FROM note_attachments WHERE id = ?').run(attachmentId);
      if (/^[a-f0-9]{64}$/.test(attachment.storageName)) {
        try { fs.unlinkSync(path.join(ATTACHMENT_DIR, attachment.storageName)); } catch {}
      }
      return json(res, 200, {
        ok: true,
        noteId: Number(attachment.noteId),
        storageUsedBytes: userAttachmentUsage(userId),
        storageLimitBytes: MAX_USER_ATTACHMENT_BYTES
      });
    }
  }

  if (url.pathname.startsWith('/api/notes')) {
    if (!session || !session.user_id) return json(res, 401, { error: 'Войдите, чтобы открыть заметки.' });
    const userId = Number(session.user_id);

    const attachmentsMatch = url.pathname.match(/^\/api\/notes\/(\d+)\/attachments$/);
    if (attachmentsMatch) {
      const noteId = Number(attachmentsMatch[1]);
      if (!Number.isSafeInteger(noteId)) return json(res, 400, { error: 'Неверный номер заметки.' });
      const ownedNote = db.prepare('SELECT id FROM notes WHERE id = ? AND user_id = ?').get(noteId, userId);
      if (!ownedNote) return json(res, 404, { error: 'Заметка не найдена.' });

      if (method === 'GET') {
        const attachments = db.prepare('SELECT id, original_name AS originalName, size_bytes AS sizeBytes, uploaded_at AS uploadedAt FROM note_attachments WHERE note_id = ? ORDER BY uploaded_at DESC, id DESC').all(noteId);
        return json(res, 200, { attachments });
      }

      if (method === 'POST') {
        const user = db.prepare('SELECT role, can_upload_files AS canUploadFiles FROM users WHERE id = ? AND banned_at IS NULL').get(userId);
        if (!user || (user.role !== 'superadmin' && !user.canUploadFiles)) return json(res, 403, { error: 'У вас нет права прикреплять файлы.' });
        const originalName = attachmentFileName(req);
        const usedBytesBeforeUpload = userAttachmentUsage(userId);
        const remainingBytes = MAX_USER_ATTACHMENT_BYTES - usedBytesBeforeUpload;
        if (remainingBytes <= 0) {
          req.resume();
          return json(res, 413, { error: 'Лимит хранилища 50 МБ исчерпан. Удалите файл в настройках аккаунта, чтобы освободить место.' });
        }
        const uploadLimit = Math.min(MAX_ATTACHMENT_BYTES, remainingBytes);
        const limitMessage = remainingBytes < MAX_ATTACHMENT_BYTES
          ? 'Файл не помещается в оставшееся место. Удалите файлы в настройках аккаунта.'
          : 'Файл больше 10 МБ.';
        const buffer = await readAttachment(req, uploadLimit, limitMessage);
        if (userAttachmentUsage(userId) + buffer.length > MAX_USER_ATTACHMENT_BYTES) {
          return json(res, 413, { error: 'Лимит хранилища 50 МБ превышен. Удалите файл в настройках аккаунта, чтобы освободить место.' });
        }
        const rawContentType = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase();
        const contentType = rawContentType.length <= 120 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(rawContentType) ? rawContentType : 'application/octet-stream';
        const storageName = crypto.randomBytes(32).toString('hex');
        const uploadedAt = Date.now();
        const storagePath = path.join(ATTACHMENT_DIR, storageName);
        fs.writeFileSync(storagePath, buffer, { flag: 'wx', mode: 0o600 });
        let result;
        try {
          result = db.prepare('INSERT INTO note_attachments(note_id, storage_name, original_name, content_type, size_bytes, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)').run(noteId, storageName, originalName, contentType, buffer.length, uploadedAt);
        } catch (error) {
          try { fs.unlinkSync(storagePath); } catch {}
          throw error;
        }
        return json(res, 201, {
          attachment: { id: Number(result.lastInsertRowid), originalName, sizeBytes: buffer.length, uploadedAt },
          storageUsedBytes: userAttachmentUsage(userId),
          storageLimitBytes: MAX_USER_ATTACHMENT_BYTES
        });
      }
    }

    const attachmentMatch = url.pathname.match(/^\/api\/notes\/(\d+)\/attachments\/(\d+)$/);
    if (attachmentMatch && (method === 'GET' || method === 'DELETE')) {
      const noteId = Number(attachmentMatch[1]);
      const attachmentId = Number(attachmentMatch[2]);
      if (!Number.isSafeInteger(noteId) || !Number.isSafeInteger(attachmentId)) return json(res, 400, { error: 'Неверный номер файла.' });
      const ownedNote = db.prepare('SELECT id FROM notes WHERE id = ? AND user_id = ?').get(noteId, userId);
      if (!ownedNote) return json(res, 404, { error: 'Заметка не найдена.' });
      const attachment = db.prepare('SELECT id, storage_name AS storageName, original_name AS originalName, size_bytes AS sizeBytes FROM note_attachments WHERE id = ? AND note_id = ?').get(attachmentId, noteId);
      if (!attachment) return json(res, 404, { error: 'Файл не найден.' });

      if (method === 'DELETE') {
        db.prepare('DELETE FROM note_attachments WHERE id = ? AND note_id = ?').run(attachmentId, noteId);
        if (/^[a-f0-9]{64}$/.test(attachment.storageName)) {
          try { fs.unlinkSync(path.join(ATTACHMENT_DIR, attachment.storageName)); } catch {}
        }
        return json(res, 200, {
          ok: true,
          noteId,
          storageUsedBytes: userAttachmentUsage(userId),
          storageLimitBytes: MAX_USER_ATTACHMENT_BYTES
        });
      }

      return streamAttachment(res, attachment);
    }

    if (method === 'GET' && url.pathname === '/api/notes') {
      const notes = db.prepare('SELECT id, client_id AS clientId, title, body, created_at AS createdAt, updated_at AS updatedAt, share_token AS shareToken FROM notes WHERE user_id = ? ORDER BY updated_at DESC, id DESC').all(userId);
      return json(res, 200, { notes, notesGeneration: getNotesGeneration(), notesClearedAt: Number(db.prepare('SELECT setting_value AS settingValue FROM app_settings WHERE setting_key = ?').get('notes_cleared_at')?.settingValue) || 0 });
    }

    if (method === 'POST' && url.pathname === '/api/notes') {
      const data = await readJson(req);
      const fields = validNoteFields(data);
      if (fields.error) return json(res, 400, { error: fields.error });
      const clientId = typeof data.clientId === 'string' ? data.clientId.toLowerCase() : null;
      if (data.clientId !== undefined && (typeof data.clientId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(data.clientId)))
        return json(res, 400, { error: 'Неверный ID заметки.' });
      if (!fields.title && !fields.body.trim()) return json(res, 400, { error: 'Добавьте заголовок или текст заметки.' });
      let transactionOpen = false;
      try {
        db.exec('BEGIN IMMEDIATE');
        transactionOpen = true;
        const account = db.prepare('SELECT role, created_at AS createdAt, banned_at AS bannedAt FROM users WHERE id = ?').get(userId);
        if (!account || account.bannedAt !== null) {
          db.exec('ROLLBACK');
          transactionOpen = false;
          return json(res, 403, { error: 'Аккаунт недоступен.' });
        }

        const now = Date.now();
        const notesGeneration = getNotesGeneration();
        if (notesGeneration > 0 && (Number(data.notesGeneration) !== notesGeneration)) {
          db.exec('ROLLBACK');
          transactionOpen = false;
          return json(res, 409, { error: 'Заметки были очищены. Обновите страницу или приложение перед созданием новых.', code: 'NOTES_RESET_UPDATE_REQUIRED', notesGeneration });
        }
        if (clientId) {
          const existing = db.prepare('SELECT id FROM notes WHERE user_id = ? AND client_id = ?').get(userId, clientId);
          if (existing) {
            db.exec('COMMIT');
            transactionOpen = false;
            const note = db.prepare('SELECT id, client_id AS clientId, title, body, created_at AS createdAt, updated_at AS updatedAt, share_token AS shareToken FROM notes WHERE id = ? AND user_id = ?').get(existing.id, userId);
            return json(res, 200, { note, duplicate: true, notesGeneration });
          }
        }
        if (account.role !== 'superadmin') {
          const limit = getWeeklyNoteLimit();
          if (limit > 0) {
            const periodStart = noteQuotaPeriodStart(account.createdAt, now);
            const resetAt = periodStart + NOTE_CREATION_WINDOW_MS;
            const used = Number(db.prepare('SELECT COUNT(*) AS total FROM note_creation_events WHERE user_id = ? AND created_at >= ? AND created_at < ?').get(userId, periodStart, resetAt).total);
            if (used >= limit) {
              db.exec('ROLLBACK');
              transactionOpen = false;
              const resetDate = new Date(resetAt).toISOString().slice(0, 16).replace('T', ' ');
              return json(res, 429, {
                error: `Лимит ${limit} заметок исчерпан. Он сбросится ${resetDate} UTC.`,
                code: 'WEEKLY_NOTE_LIMIT',
                limit,
                used,
                resetsAt: resetAt
              });
            }
          }
        }

        const result = db.prepare('INSERT INTO notes(user_id, client_id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, clientId, fields.title, fields.body, now, now);
        db.prepare('INSERT INTO note_creation_events(user_id, created_at) VALUES (?, ?)').run(userId, now);
        db.exec('COMMIT');
        transactionOpen = false;
        const note = db.prepare('SELECT id, client_id AS clientId, title, body, created_at AS createdAt, updated_at AS updatedAt, share_token AS shareToken FROM notes WHERE id = ? AND user_id = ?').get(Number(result.lastInsertRowid), userId);
        return json(res, 201, { note, notesGeneration });
      } catch (error) {
        if (transactionOpen) db.exec('ROLLBACK');
        throw error;
      }
    }

    const shareMatch = url.pathname.match(/^\/api\/notes\/(\d+)\/share$/);
    if (shareMatch && (method === 'POST' || method === 'DELETE')) {
      const noteId = Number(shareMatch[1]);
      if (!Number.isSafeInteger(noteId)) return json(res, 400, { error: 'Неверный номер заметки.' });
      const ownedNote = db.prepare('SELECT share_token AS shareToken FROM notes WHERE id = ? AND user_id = ?').get(noteId, userId);
      if (!ownedNote) return json(res, 404, { error: 'Заметка не найдена.' });
      if (method === 'POST') {
        const shareToken = ownedNote.shareToken || crypto.randomBytes(16).toString('base64url');
        if (!ownedNote.shareToken) db.prepare('UPDATE notes SET share_token = ? WHERE id = ? AND user_id = ?').run(shareToken, noteId, userId);
        return json(res, 200, { shared: true, shareToken });
      }
      db.prepare('UPDATE notes SET share_token = NULL WHERE id = ? AND user_id = ?').run(noteId, userId);
      return json(res, 200, { shared: false });
    }

    const match = url.pathname.match(/^\/api\/notes\/(\d+)$/);
    if (match && method === 'PUT') {
      const noteId = Number(match[1]);
      if (!Number.isSafeInteger(noteId)) return json(res, 400, { error: 'Неверный номер заметки.' });
      const data = await readJson(req);
      const fields = validNoteFields(data);
      if (fields.error) return json(res, 400, { error: fields.error });
      if (!fields.title && !fields.body.trim()) return json(res, 400, { error: 'Добавьте заголовок или текст заметки.' });
      const result = db.prepare('UPDATE notes SET title = ?, body = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(fields.title, fields.body, Date.now(), noteId, userId);
      if (!result.changes) return json(res, 404, { error: 'Заметка не найдена.' });
      const note = db.prepare('SELECT id, client_id AS clientId, title, body, created_at AS createdAt, updated_at AS updatedAt, share_token AS shareToken FROM notes WHERE id = ? AND user_id = ?').get(noteId, userId);
      return json(res, 200, { note });
    }

    if (match && method === 'DELETE') {
      const noteId = Number(match[1]);
      if (!Number.isSafeInteger(noteId)) return json(res, 400, { error: 'Неверный номер заметки.' });
      const attachments = db.prepare('SELECT a.storage_name AS storageName FROM note_attachments a JOIN notes n ON n.id = a.note_id WHERE a.note_id = ? AND n.user_id = ?').all(noteId, userId);
      const result = db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').run(noteId, userId);
      if (!result.changes) return json(res, 404, { error: 'Заметка не найдена.' });
      for (const attachment of attachments) {
        if (/^[a-f0-9]{64}$/.test(attachment.storageName)) {
          try { fs.unlinkSync(path.join(ATTACHMENT_DIR, attachment.storageName)); } catch {}
        }
      }
      return json(res, 200, {
        ok: true,
        storageUsedBytes: userAttachmentUsage(userId),
        storageLimitBytes: MAX_USER_ATTACHMENT_BYTES
      });
    }
  }

  return json(res, 404, { error: 'Маршрут не найден.' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.apk': 'application/vnd.android.package-archive' };

async function handler(req, res) {
  setSecurityHeaders(res);
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (BASE_PATH) {
      if (url.pathname === BASE_PATH) {
        res.writeHead(308, { Location: `${BASE_PATH}/${url.search}` });
        return res.end();
      }
      if (!url.pathname.startsWith(`${BASE_PATH}/`)) return json(res, 404, { error: 'Страница не найдена.' });
      url.pathname = url.pathname.slice(BASE_PATH.length) || '/';
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    const allowed = new Map([['/', 'index.html'], ['/styles.css', 'styles.css'], ['/app.js', 'app.js'], ['/shared.js', 'shared.js'], ['/shared.html', 'shared.html'], ['/favicon.svg', 'favicon.svg'], ['/personal-notes-android.apk', 'personal-notes-android.apk'], ['/personal-notes-android-v1.1.0.apk', 'personal-notes-android-v1.1.0.apk'], ['/personal-notes-android-v1.2.0.apk', 'personal-notes-android-v1.2.0.apk'], ['/personal-notes-android-v1.3.0.apk', 'personal-notes-android-v1.3.0.apk'], ['/personal-notes-android-v1.4.0.apk', 'personal-notes-android-v1.4.0.apk'], ['/personal-notes-android-v1.5.0.apk', 'personal-notes-android-v1.5.0.apk'], ['/personal-notes-android-v1.6.0.apk', 'personal-notes-android-v1.6.0.apk'], ['/personal-notes-android-v1.7.0.apk', 'personal-notes-android-v1.7.0.apk'], ['/personal-notes-android-v1.8.0.apk', 'personal-notes-android-v1.8.0.apk'], ['/personal-notes-android-v1.9.0.apk', 'personal-notes-android-v1.9.0.apk'], ['/personal-notes-android-v1.9.1.apk', 'personal-notes-android-v1.9.1.apk'], ['/android-update.json', 'android-update.json']]);
    const sharedPage = /^\/s\/[A-Za-z0-9_-]{22}$/.test(url.pathname);
    const fileName = sharedPage ? 'shared.html' : allowed.get(url.pathname);
    if (!fileName) return json(res, 404, { error: 'Страница не найдена.' });
    const filePath = path.join(PUBLIC_DIR, fileName);
    let content = fs.readFileSync(filePath);
    if (path.extname(filePath) === '.html') {
      content = Buffer.from(content.toString('utf8').replaceAll('__APP_BASE_PATH__', BASE_PATH));
    }
    if (sharedPage) res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    if (fileName.endsWith('.apk')) res.setHeader('Content-Disposition', `attachment; filename="${path.basename(fileName)}"`);
    const cacheControl = fileName === 'android-update.json' ? 'no-store, no-cache, must-revalidate' : 'no-cache';
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)], 'Cache-Control': cacheControl });
    res.end(content);
  } catch (error) {
    if (res.headersSent) return res.end();
    const status = Number(error.status) || 500;
    json(res, status, { error: status === 500 ? 'Не удалось обработать запрос.' : error.message });
  }
}

http.createServer(handler).listen(PORT, HOST, () => {
  console.log(`Личные заметки доступны: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});
