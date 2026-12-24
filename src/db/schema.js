// Выполняется при каждом запуске, поэтому все команды должны быть безопасны для повтора.
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS user (
    id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS session (
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id), expires_at INTEGER NOT NULL)`,
  'CREATE TABLE IF NOT EXISTS attempt (key TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL)',
  `CREATE TABLE IF NOT EXISTS job (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES user(id), name TEXT NOT NULL,
    pay_type TEXT NOT NULL CHECK (pay_type IN ('salary','hourly','shift')),
    currency TEXT NOT NULL, start_date TEXT NOT NULL, weekdays_mask INTEGER NOT NULL,
    advance_day INTEGER, payday_day INTEGER NOT NULL,
    payday_offset INTEGER NOT NULL CHECK (payday_offset IN (0,1)),
    default_start INTEGER, default_end INTEGER, default_break INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1)`,
  'CREATE INDEX IF NOT EXISTS job_user ON job(user_id)',
  `CREATE TABLE IF NOT EXISTS rate (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES job(id),
    amount INTEGER NOT NULL CHECK (amount > 0), effective_from TEXT NOT NULL,
    UNIQUE (job_id, effective_from))`,
  `CREATE TABLE IF NOT EXISTS work_entry (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES job(id), work_date TEXT NOT NULL,
    start_min INTEGER, end_min INTEGER,
    break_min INTEGER NOT NULL DEFAULT 0 CHECK (break_min >= 0), note TEXT NOT NULL DEFAULT '')`,
  'CREATE INDEX IF NOT EXISTS entry_job_date ON work_entry(job_id, work_date)',
  `CREATE TABLE IF NOT EXISTS period_override (
    job_id TEXT NOT NULL REFERENCES job(id), period TEXT NOT NULL,
    working_days INTEGER NOT NULL CHECK (working_days BETWEEN 1 AND 31), PRIMARY KEY (job_id, period))`,
  `CREATE TABLE IF NOT EXISTS adjustment (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES job(id),
    kind TEXT NOT NULL CHECK (kind IN ('bonus','deduction')), category TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('fixed','percent')), value INTEGER NOT NULL CHECK (value > 0),
    period_from TEXT NOT NULL, period_to TEXT, comment TEXT NOT NULL DEFAULT '')`,
  'CREATE INDEX IF NOT EXISTS adjustment_job ON adjustment(job_id, period_from)',
  `CREATE TABLE IF NOT EXISTS payment (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES job(id),
    period TEXT NOT NULL, paid_date TEXT NOT NULL, amount INTEGER NOT NULL CHECK (amount > 0),
    kind TEXT NOT NULL, method TEXT NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS payment_job ON payment(job_id, period)',
].map((sql) => [sql]);

export const JOB_TABLES = ['rate', 'work_entry', 'period_override', 'adjustment', 'payment'];
