import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Каждая миграция выполняется один раз. Выпущенные миграции не меняются: добавляйте новые в конец.
const MIGRATIONS = [`
  CREATE TABLE user (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE session (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE job (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    pay_type TEXT NOT NULL CHECK (pay_type IN ('salary','hourly','shift')),
    currency TEXT NOT NULL,
    start_date TEXT NOT NULL,
    weekdays_mask INTEGER NOT NULL,
    advance_day INTEGER,
    payday_day INTEGER NOT NULL,
    payday_offset INTEGER NOT NULL CHECK (payday_offset IN (0,1)),
    default_start INTEGER, default_end INTEGER,
    default_break INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX job_user ON job(user_id);
  CREATE TABLE rate (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    effective_from TEXT NOT NULL,
    UNIQUE (job_id, effective_from)
  );
  CREATE TABLE work_entry (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    work_date TEXT NOT NULL,
    start_min INTEGER, end_min INTEGER,
    break_min INTEGER NOT NULL DEFAULT 0 CHECK (break_min >= 0),
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX entry_job_date ON work_entry(job_id, work_date);
  CREATE TABLE period_override (
    job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    period TEXT NOT NULL,
    working_days INTEGER NOT NULL CHECK (working_days BETWEEN 1 AND 31),
    PRIMARY KEY (job_id, period)
  );
  CREATE TABLE adjustment (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('bonus','deduction')),
    category TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixed','percent')),
    value INTEGER NOT NULL CHECK (value > 0),
    period_from TEXT NOT NULL, period_to TEXT,
    comment TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX adjustment_job ON adjustment(job_id, period_from);
  CREATE TABLE payment (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES job(id) ON DELETE CASCADE,
    period TEXT NOT NULL, paid_date TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    kind TEXT NOT NULL, method TEXT NOT NULL
  );
  CREATE INDEX payment_job ON payment(job_id, period);
`];

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let i = version; i < MIGRATIONS.length; i++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
  return db;
}

// fn должна быть синхронной.
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
