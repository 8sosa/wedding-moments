'use strict';
// Postgres everywhere: Neon on Vercel (DATABASE_URL), embedded PGlite for local dev/tests.
const path = require('path');
const fs = require('fs');

let q; // (text, params) => Promise<rows[]>
function init() {
  if (q) return q;
  if (process.env.DATABASE_URL) {
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(process.env.DATABASE_URL);
    q = async (text, params = []) => sql.query(text, params);
  } else {
    const { PGlite } = require('@electric-sql/pglite');
    const dir = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'pg');
    fs.mkdirSync(dir, { recursive: true });
    const pg = new PGlite(dir);
    q = async (text, params = []) => (await pg.query(text, params)).rows;
  }
  return q;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events(
    id TEXT PRIMARY KEY, admin_token TEXT UNIQUE NOT NULL, couple TEXT NOT NULL,
    event_date TEXT, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS media(
    id TEXT PRIMARY KEY, event_id TEXT NOT NULL, guest TEXT NOT NULL, guest_dir TEXT NOT NULL,
    type TEXT NOT NULL, url TEXT UNIQUE NOT NULL, thumb_url TEXT NOT NULL,
    duration DOUBLE PRECISION, bytes BIGINT, created_at BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS media_event ON media(event_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS generated(
    event_id TEXT NOT NULL, kind TEXT NOT NULL, url TEXT, status TEXT NOT NULL DEFAULT 'idle',
    error TEXT, updated_at BIGINT NOT NULL, PRIMARY KEY(event_id, kind))`
];
let ready;
async function query(text, params) {
  const run = init();
  if (!ready) ready = (async () => { for (const s of SCHEMA) await run(s); })();
  await ready;
  return run(text, params);
}
module.exports = { query };
