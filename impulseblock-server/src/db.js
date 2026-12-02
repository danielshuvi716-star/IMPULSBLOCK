import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const LOCK_MS = 48 * 3600 * 1000;

// "now" in ms, computed inside SQLite — used by triggers so the lock does not
// depend on any application code path.
const SQL_NOW = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  addColumns(db);
  return db;
}

// Additive column migrations (safe to run on every open).
function addColumns(db) {
  const cols = {
    clients: {
      mdm_provider: "TEXT DEFAULT ''",
      mdm_profile_id: "TEXT DEFAULT ''",     // the lockdown profile applied to the device
      mdm_status: "TEXT DEFAULT 'unknown'",  // managed | unmanaged | unknown
      mdm_last_seen: 'INTEGER',              // device last check-in (from MDM)
      mdm_checked_at: 'INTEGER',             // when we last polled the MDM
      mdm_error: "TEXT DEFAULT ''"
    }
  };
  for (const [table, defs] of Object.entries(cols)) {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
    for (const [name, def] of Object.entries(defs))
      if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  }
}

function migrate(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','agent')),
    pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '', platform TEXT NOT NULL CHECK (platform IN ('android','ios')),
    contact TEXT DEFAULT '', mdm TEXT DEFAULT '', mdm_device_id TEXT DEFAULT '',
    dns_provider TEXT DEFAULT 'Control D', dns_profile_id TEXT DEFAULT '', dns_resolver_id TEXT DEFAULT '',
    notes TEXT DEFAULT '', onboarding TEXT NOT NULL DEFAULT '{}', clean_since INTEGER,
    client_token TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS client_cats (
    client_id TEXT NOT NULL REFERENCES clients(id), cat TEXT NOT NULL,
    blocked INTEGER NOT NULL CHECK (blocked IN (0,1)), updated_at INTEGER NOT NULL,
    sync_status TEXT NOT NULL DEFAULT 'pending', sync_error TEXT DEFAULT '', synced_at INTEGER,
    PRIMARY KEY (client_id, cat)
  );
  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES clients(id), cat TEXT NOT NULL,
    reason TEXT DEFAULT '', source TEXT NOT NULL CHECK (source IN ('client','team')), created_by TEXT,
    created_at INTEGER NOT NULL, unlock_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','executed','cancelled')),
    confirmed_at INTEGER, confirmed_by TEXT, closed_at INTEGER, closed_by TEXT,
    notified_ready INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_cat ON requests(client_id, cat) WHERE status = 'pending';
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL,
    client_id TEXT, action TEXT NOT NULL, detail TEXT DEFAULT '', prev_hash TEXT NOT NULL, hash TEXT NOT NULL
  );

  /* ===== Time-lock enforced by the database itself ===== */

  -- A request must always carry a full 48h cooldown from its creation.
  CREATE TRIGGER IF NOT EXISTS lock_min_cooldown BEFORE INSERT ON requests
  WHEN NEW.unlock_at < NEW.created_at + ${LOCK_MS} OR NEW.created_at > ${SQL_NOW} + 60000
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: cooldown must be at least 48h'); END;

  -- Timing fields are immutable once written.
  CREATE TRIGGER IF NOT EXISTS lock_immutable_times BEFORE UPDATE OF created_at, unlock_at, client_id, cat ON requests
  WHEN NEW.created_at IS NOT OLD.created_at OR NEW.unlock_at IS NOT OLD.unlock_at
    OR NEW.client_id IS NOT OLD.client_id OR NEW.cat IS NOT OLD.cat
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: request timing is immutable'); END;

  -- Closed requests cannot be reopened.
  CREATE TRIGGER IF NOT EXISTS lock_no_reopen BEFORE UPDATE OF status ON requests
  WHEN OLD.status <> 'pending' AND NEW.status IS NOT OLD.status
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: closed request cannot change'); END;

  -- Execution only after unlock time and after a fresh confirmation given after the cooldown.
  CREATE TRIGGER IF NOT EXISTS lock_execute BEFORE UPDATE OF status ON requests
  WHEN NEW.status = 'executed' AND (
    ${SQL_NOW} < OLD.unlock_at OR NEW.confirmed_at IS NULL OR NEW.confirmed_at < OLD.unlock_at)
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: not yet unlockable'); END;

  -- A confirmation can only be recorded after the cooldown ended.
  CREATE TRIGGER IF NOT EXISTS lock_confirm BEFORE UPDATE OF confirmed_at ON requests
  WHEN NEW.confirmed_at IS NOT NULL AND (${SQL_NOW} < OLD.unlock_at OR NEW.confirmed_at < OLD.unlock_at)
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: confirmation only after cooldown'); END;

  -- A category can go from blocked to open ONLY right after a request for it was executed.
  CREATE TRIGGER IF NOT EXISTS lock_unblock BEFORE UPDATE OF blocked ON client_cats
  WHEN OLD.blocked = 1 AND NEW.blocked = 0 AND NOT EXISTS (
    SELECT 1 FROM requests r WHERE r.client_id = NEW.client_id AND r.cat = NEW.cat
      AND r.status = 'executed' AND r.closed_at >= ${SQL_NOW} - 60000)
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: unblock requires an executed request'); END;

  CREATE TRIGGER IF NOT EXISTS lock_no_delete_cat BEFORE DELETE ON client_cats
  WHEN OLD.blocked = 1 BEGIN SELECT RAISE(ABORT, 'TIMELOCK: cannot delete an active block'); END;
  CREATE TRIGGER IF NOT EXISTS lock_no_delete_req BEFORE DELETE ON requests
  BEGIN SELECT RAISE(ABORT, 'TIMELOCK: requests are permanent'); END;

  -- Audit log is append-only.
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'AUDIT: append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'AUDIT: append-only'); END;
  `);
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
