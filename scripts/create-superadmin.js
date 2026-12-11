'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const email = (process.env.SUPERADMIN_EMAIL || 'des@local.test').trim().toLowerCase();
const username = (process.env.SUPERADMIN_LOGIN || 'DeS').trim();
const password = process.env.SUPERADMIN_PASSWORD || '';

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error('Укажите корректный SUPERADMIN_EMAIL.');
if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) throw new Error('Логин должен содержать 3–24 латинских символа, цифры или _.');
if (password.length < 8 || password.length > 256) throw new Error('Пароль должен содержать от 8 до 256 символов.');

const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, '..', 'notes.sqlite'));
db.exec(`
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
`);
const columns = db.prepare('PRAGMA table_info(users)').all();
if (!columns.some((column) => column.name === 'role')) db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'superadmin'))");
if (!columns.some((column) => column.name === 'banned_at')) db.exec('ALTER TABLE users ADD COLUMN banned_at INTEGER');
if (!columns.some((column) => column.name === 'registration_country')) db.exec('ALTER TABLE users ADD COLUMN registration_country TEXT');
if (!columns.some((column) => column.name === 'registration_country_code')) db.exec('ALTER TABLE users ADD COLUMN registration_country_code TEXT');
if (!columns.some((column) => column.name === 'registration_ip')) db.exec('ALTER TABLE users ADD COLUMN registration_ip TEXT');
if (!columns.some((column) => column.name === 'last_login_ip')) db.exec('ALTER TABLE users ADD COLUMN last_login_ip TEXT');
if (!columns.some((column) => column.name === 'can_upload_files')) db.exec('ALTER TABLE users ADD COLUMN can_upload_files INTEGER NOT NULL DEFAULT 0');

const collision = db.prepare('SELECT id, username, email, role FROM users WHERE username = ? OR email = ?').get(username, email);
if (collision) {
  if (collision.role === 'superadmin' && collision.username.toLowerCase() === username.toLowerCase() && collision.email.toLowerCase() === email) {
    console.log(`Суперадминистратор ${collision.username} уже создан.`);
    db.close();
    process.exit(0);
  }
  throw new Error('Логин или email уже занят другой учётной записью; запись не изменена.');
}

const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
db.prepare('INSERT INTO users(email, username, password_hash, password_salt, role, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(email, username, hash, salt.toString('hex'), 'superadmin', Date.now());
console.log(`Создан супер администратор ${username} (${email}).`);
db.close();
