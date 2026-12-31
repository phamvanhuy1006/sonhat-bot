// The one door to PostgreSQL. Services call q / one / tx; nothing else touches the driver.
// - q(sql, params) -> rows, one(sql, params) -> first row or null.
// - tx(fn): runs fn inside one transaction. Every q / one called while fn runs (also inside other services) goes through
//   that transaction (AsyncLocalStorage), so a service function can be reused inside a bigger transaction unchanged.
// - The backend is a pg Pool in the bot, a PGlite instance in tests (useBackend).
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// makeDb() = one independent database handle (its own backend, transaction context and health flag). The module's own exports are the
// default handle: the main database.
function makeDb() {
  const als = new AsyncLocalStorage();
  let backend = null; // { query(sql, params) -> { rows }, transaction(fn(client)) }
  // Did the last round trip reach the server? A query that fails for a connection reason (not an SQL error) sets it false; a probe
  // every RECHECK_MS then sets it back. isConnected() reads it, so /health and the dashboard see an outage.
  let healthy = false;
  let recheck = null;
  const RECHECK_MS = 15 * 1000;

  function useBackend(b) {
    backend = b;
    healthy = Boolean(b);
  }

  // SQLSTATE codes are 5 characters (class 08 = connection exception, 57P0x = server shutting down); anything else (ECONNRESET, a
  // timeout, "Connection terminated") means the server was not reached.
  function isConnectionError(err) {
    const code = err && typeof err.code === 'string' ? err.code : '';
    if (/^[0-9A-Z]{5}$/.test(code) && !code.startsWith('E')) return code.startsWith('08') || code.startsWith('57P0');
    return true;
  }

  function noteResult(ok) {
    if (ok) {
      healthy = true;
      return;
    }
    healthy = false;
    if (recheck || !backend) return;
    recheck = setInterval(() => {
      if (!backend) return;
      backend.query('select 1', []).then(() => {
        healthy = true;
        clearInterval(recheck);
        recheck = null;
      }, () => {});
    }, RECHECK_MS);
    if (recheck.unref) recheck.unref();
  }

  // pg Pool -> backend. int8 (ids, count(*)) comes back as a JS number: every id and count here fits easily.
  function poolBackend(pool) {
    require('pg').types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
    return {
      pool,
      query: (sql, params) => pool.query(sql, params),
      exec: (sql) => pool.query(sql), // several statements, no parameters
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('begin');
          const out = await fn(client);
          await client.query('commit');
          return out;
        } catch (err) {
          await client.query('rollback').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
      end: () => pool.end(),
    };
  }

  // PGlite (tests) -> backend.
  function pgliteBackend(db) {
    return {
      db,
      query: (sql, params) => db.query(sql, params),
      exec: (sql) => db.exec(sql),
      transaction: (fn) => db.transaction((t) => fn(t)),
      end: () => db.close(),
    };
  }

  function current() {
    const client = als.getStore();
    if (client) return client;
    if (!backend) throw new Error('database not connected');
    return backend;
  }

  async function q(sql, params = []) {
    try {
      const rows = (await current().query(sql, params)).rows;
      if (!healthy) noteResult(true);
      return rows;
    } catch (err) {
      if (backend && isConnectionError(err)) noteResult(false);
      throw err;
    }
  }

  async function one(sql, params = []) {
    return (await q(sql, params))[0] || null;
  }

  // A nested tx joins the outer one.
  function tx(fn) {
    if (als.getStore()) return fn();
    if (!backend) throw new Error('database not connected');
    return backend.transaction((client) => als.run(client, fn));
  }

  const UNIQUE_VIOLATION = '23505';
  const isUniqueViolation = (err) => !!err && err.code === UNIQUE_VIOLATION;

  // 24-hex ids for rows whose id rides in Discord customIds (wars, events, gate requests, letters): same shape as the old
  // Mongo ids, so buttons on older messages keep working. 4 bytes of time + 8 random bytes.
  function newId(now = Date.now()) {
    const t = Math.floor(now / 1000).toString(16).padStart(8, '0').slice(-8);
    return t + crypto.randomBytes(8).toString('hex');
  }
  const isId = (id) => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);

  const SCHEMA_FILE = path.join(__dirname, '..', 'db', 'schema.sql');

  // Creates the tables when the database is empty (a fresh service or a test database). Never alters existing tables.
  // Changes to a database made from an older schema.sql, idempotent (run on every start).
  const MIGRATIONS = [
    'alter table game_characters drop column if exists power', // Lực chiến dropped (2026-10-22)
    'alter table game_characters add column if not exists returned_at timestamptz', // roster status (2026-10-22)
    "alter table game_characters add column if not exists old_names text[] not null default '{}'",
    'alter table war_events add column if not exists open_pinged_at timestamptz', // the registration-open role ping (2026-11-04)
    'alter table game_characters add column if not exists game_uid text', // in-game character ID (2026-10-28)
    'alter table game_characters add column if not exists game_uid_by text', // who typed the ID: null = manager / gate (2026-10-29)
    'alter table gate_requests add column if not exists game_uid text',
    "alter table gate_requests add column if not exists target text not null default 'war'", // the guild picked at the gate: 'war' | 'branch'
    "create unique index if not exists gate_requests_pending_uid on gate_requests (guild_id, game_uid) where status = 'pending' and game_uid is not null",
    'create unique index if not exists game_characters_uid on game_characters (guild_id, game_uid) where game_uid is not null',
    'alter table guild_events add column if not exists source_message_id text', // events opened from a post in the watched channel (2026-11-18)
    'create unique index if not exists guild_events_source on guild_events (guild_id, source_message_id) where source_message_id is not null',
    'alter table guild_events alter column start_at drop not null', // an event opened from a post without a time (2026-11-19)
    'alter table guild_events alter column deadline_at drop not null',
    'alter table attendance_entries add column if not exists round smallint not null default 1', // an evening with two rounds (2026-11-26)
    'alter table game_characters add column if not exists note text', // the managers' note from the 📊 Báo cáo page (2026-11-27)
    'alter table game_characters add column if not exists note_by text',
    'alter table game_characters add column if not exists note_at timestamptz',
    `do $$ begin
       if not exists (select 1 from pg_constraint where conname = 'attendance_entries_pkey' and array_length(conkey, 1) = 3) then
         alter table attendance_entries drop constraint if exists attendance_entries_pkey;
         alter table attendance_entries add primary key (war_id, round, seen_name);
       end if;
     end $$`,
    // The game has 8 classes: "Huyền Cơ" (玄机) was missing from the default list. A guild still on the old seven-class
    // default gets it appended once (idempotent: afterwards the list no longer equals the old default, so a re-run does
    // nothing). A guild that already trims / renames classes keeps its deliberate choice untouched.
    `update guilds set settings = jsonb_set(settings, '{classes}', (settings->'classes') || '["Huyền Cơ"]'::jsonb)
       where settings->'classes' = '["Thiết Y","Tố Vấn","Huyết Hà","Thần Tương","Toái Mộng","Cửu Linh","Long Ngâm"]'::jsonb`,
    // War events are told apart by stored kind (war / scrim) and side (main / branch), with a unique key per kind+side+start.
    "alter table war_events add column if not exists kind text not null default 'war'", // 2026-12-15
    "alter table war_events add column if not exists side text not null default 'main'",
    `do $$ begin
       if not exists (select 1 from pg_constraint where conname = 'war_events_kind_check' and conrelid = 'war_events'::regclass) then
         alter table war_events add constraint war_events_kind_check check (kind in ('war', 'scrim'));
       end if;
       if not exists (select 1 from pg_constraint where conname = 'war_events_side_check' and conrelid = 'war_events'::regclass) then
         alter table war_events add constraint war_events_side_check check (side in ('main', 'branch'));
       end if;
     end $$`,
    "update war_events set kind = 'scrim' where kind = 'war' and title like 'Scrim %'",
    "update war_events set side = 'branch' where side = 'main' and title like 'Bang nhánh %'",
    'alter table war_events drop constraint if exists war_events_guild_id_start_at_key',
    'create unique index if not exists war_events_guild_kind_side_start on war_events (guild_id, kind, side, start_at)',
    // Registrations may hold a reserve list: the first <capacity> people join, the rest wait as 'reserve'.
    `do $$ begin
       if not exists (select 1 from pg_constraint where conname = 'registrations_status_check' and conrelid = 'registrations'::regclass
                        and pg_get_constraintdef(oid) like '%reserve%') then
         alter table registrations drop constraint if exists registrations_status_check;
         alter table registrations add constraint registrations_status_check check (status in ('join', 'absent', 'reserve'));
       end if;
     end $$`,
    'alter table guilds add column if not exists ticket_seq int not null default 0', // reward/support tickets (2026-12-30)
    `create table if not exists tickets (
       id char(24) primary key check (id ~ '^[0-9a-f]{24}$'),
       guild_id text not null references guilds (id) on delete cascade,
       no int not null,
       kind text not null check (kind in ('reward', 'sponsor', 'support')),
       status text not null default 'open' check (status in ('open', 'closed')),
       channel_id text,
       message_id text,
       creator_id text not null,
       created_at timestamptz not null default now(),
       confirmed_at timestamptz,
       amount_vnd integer,
       closed_at timestamptz,
       closed_by text,
       unique (guild_id, no)
     )`,
    'alter table tickets add column if not exists amount_vnd integer', // sponsor tickets: amount received (2026-12-30)
    'alter table tickets add column if not exists forum_post_id text', // staff-only record post in the TICKET HỖ TRỢ forum (2027-01-01)
    "create unique index if not exists tickets_one_open on tickets (guild_id, creator_id) where status = 'open'",
    'create index if not exists tickets_guild_status on tickets (guild_id, status, created_at desc)',
  ];

  async function ensureSchema() {
    const row = await one("select to_regclass('public.guilds') as t");
    if (row && row.t) {
      for (const sql of MIGRATIONS) await q(sql);
      return false;
    }
    const c = current();
    const sql = fs.readFileSync(SCHEMA_FILE, 'utf8');
    await (c.exec ? c.exec(sql) : c.query(sql));
    return true;
  }

  // pg Pool from .env (PG_URL + PG_CA), checked with one round trip.
  async function connectPg({ max = 5 } = {}) {
    const { pgPool } = require('../config/pg');
    const b = poolBackend(pgPool(max));
    try {
      await b.query('select 1');
    } catch (err) {
      await b.end().catch(() => {}); // a failed attempt must not leave its pool behind (the boot retries until the network is up)
      throw err;
    }
    useBackend(b);
    return b;
  }

  // Local dev without a PostgreSQL server: a PGlite database in `dir` (persisted to disk). Same SQL surface.
  async function connectLocal({ dir } = {}) {
    const { PGlite, types } = require('@electric-sql/pglite');
    if (dir) fs.mkdirSync(path.resolve(dir), { recursive: true });
    const instance = new PGlite(dir || undefined, { parsers: { [types.INT8]: (v) => (v === null ? null : Number(v)) } });
    await instance.waitReady;
    const b = pgliteBackend(instance);
    await b.query('select 1');
    useBackend(b);
    return b;
  }

  async function disconnectPg() {
    const b = backend;
    backend = null;
    healthy = false;
    if (recheck) clearInterval(recheck);
    recheck = null;
    if (b && b.end) await b.end();
  }

  const ping = () => q('select 1');
  const isConnected = () => !!backend && healthy;


  return { q, one, tx, useBackend, poolBackend, pgliteBackend, connectPg, connectLocal, disconnectPg, ensureSchema, ping, isConnected, newId, isId, isUniqueViolation, UNIQUE_VIOLATION };
}

const main = makeDb();
module.exports = { ...main, makeDb };
