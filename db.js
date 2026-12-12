const fs = require('node:fs');
const path = require('node:path');

const usePostgres = Boolean(process.env.DATABASE_URL);

let pgPool = null;
let sqliteDb = null;

function toPgPlaceholders(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

async function init() {
  if (usePostgres) {
    const { Pool } = require('pg');
    const isLocal =
      process.env.DATABASE_URL.includes('localhost') ||
      process.env.DATABASE_URL.includes('127.0.0.1');

    pgPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: isLocal ? false : { rejectUnauthorized: false }
    });

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS exams (
        id SERIAL PRIMARY KEY,
        title TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        duration_minutes INTEGER NOT NULL DEFAULT 30,
        max_strikes INTEGER NOT NULL DEFAULT 3,
        require_seb BOOLEAN NOT NULL DEFAULT FALSE,
        shuffle_questions BOOLEAN NOT NULL DEFAULT TRUE,
        shuffle_options BOOLEAN NOT NULL DEFAULT TRUE,
        allow_look_down BOOLEAN NOT NULL DEFAULT TRUE,
        questions_json TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE exams ADD COLUMN IF NOT EXISTS allow_look_down BOOLEAN NOT NULL DEFAULT TRUE;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL,
        student_name TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        submitted_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'in_progress',
        question_order_json TEXT NOT NULL,
        answers_json TEXT NOT NULL DEFAULT '{}',
        score DOUBLE PRECISION,
        total INTEGER NOT NULL,
        strike_count INTEGER NOT NULL DEFAULT 0,
        user_agent TEXT
      );

      ALTER TABLE sessions ALTER COLUMN score TYPE DOUBLE PRECISION;

      CREATE TABLE IF NOT EXISTS violations (
        id SERIAL PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        detail TEXT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    console.log('Connected to PostgreSQL database');
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dataDir = path.join(__dirname, 'data');
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    sqliteDb = new DatabaseSync(path.join(dataDir, 'exam.db'));
    sqliteDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS exams (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        duration_minutes INTEGER NOT NULL DEFAULT 30,
        max_strikes INTEGER NOT NULL DEFAULT 3,
        require_seb INTEGER NOT NULL DEFAULT 0,
        shuffle_questions INTEGER NOT NULL DEFAULT 1,
        shuffle_options INTEGER NOT NULL DEFAULT 1,
        allow_look_down INTEGER NOT NULL DEFAULT 1,
        questions_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
        student_id TEXT NOT NULL,
        student_name TEXT NOT NULL,
        started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        submitted_at TEXT,
        status TEXT NOT NULL DEFAULT 'in_progress',
        question_order_json TEXT NOT NULL,
        answers_json TEXT NOT NULL DEFAULT '{}',
        score DOUBLE PRECISION,
        total INTEGER NOT NULL,
        strike_count INTEGER NOT NULL DEFAULT 0,
        user_agent TEXT
      );

      ALTER TABLE sessions ALTER COLUMN score TYPE DOUBLE PRECISION;

      CREATE TABLE IF NOT EXISTS violations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        detail TEXT NOT NULL,
        timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
    try {
      sqliteDb.exec('ALTER TABLE exams ADD COLUMN allow_look_down INTEGER NOT NULL DEFAULT 1');
    } catch {
      // column already exists
    }
    console.log('Using local SQLite database (set DATABASE_URL for PostgreSQL on Render)');
  }
}

async function query(sql, params = []) {
  if (usePostgres) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return res.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

async function get(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0];
}

async function run(sql, params = []) {
  if (usePostgres) {
    const res = await pgPool.query(toPgPlaceholders(sql), params);
    return { rows: res.rows, rowCount: res.rowCount };
  }
  const stmt = sqliteDb.prepare(sql);
  if (/^\s*INSERT\b/i.test(sql) && /\bRETURNING\b/i.test(sql)) {
    const row = stmt.get(...params);
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  const info = stmt.run(...params);
  return { rows: [], rowCount: info.changes, lastInsertRowid: info.lastInsertRowid };
}

module.exports = { init, query, get, run, usePostgres };
