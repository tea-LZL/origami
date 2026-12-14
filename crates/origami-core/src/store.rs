//! Local store: one global SQLite database (WAL) with app-owned keys
//! (ADR-0001), an FTS5 index over all messages, the outbox queue, and
//! per-folder sync checkpoints (ADR-0003).
//!
//! `Store` is `Clone` (shared `Arc<Mutex<Connection>>`); call it from
//! blocking contexts (`spawn_blocking`) — the sync engine already is one.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json;

use crate::message::ParsedMessage;
use crate::model::{
    Address, Correspondent, Envelope, EnvelopeSource, Flag, KeywordCount, Mailbox, MailboxRole,
    OutboxEntry, OutboxOp, SavedSearch, SyncState,
};
use crate::rules::{Rule, RuleAction, MAX_RULES};
use crate::{private_fs, Error, Result};

type LogicalCacheIdentity = (
    String,
    Option<String>,
    String,
    String,
    String,
    Option<String>,
    i64,
);

const SCHEMA_V1: &str = "
CREATE TABLE accounts (
    id         TEXT PRIMARY KEY,
    config_id  TEXT NOT NULL UNIQUE,
    name       TEXT NOT NULL,
    email      TEXT NOT NULL
);

CREATE TABLE folders (
    id         TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    role       TEXT NOT NULL DEFAULT 'other',
    UNIQUE(account_id, name)
);

CREATE TABLE sync_state (
    folder_id       TEXT PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
    uid_validity    INTEGER NOT NULL DEFAULT 0,
    highest_modseq  INTEGER NOT NULL DEFAULT 0,
    last_uid        INTEGER NOT NULL DEFAULT 0,
    last_sync_at    INTEGER
);

CREATE TABLE messages (
    id             TEXT PRIMARY KEY,
    folder_id      TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    server_uid     INTEGER NOT NULL,
    message_id     TEXT,
    thread_id      TEXT,
    subject        TEXT NOT NULL DEFAULT '',
    from_json      TEXT NOT NULL DEFAULT '[]',
    to_json        TEXT NOT NULL DEFAULT '[]',
    date           TEXT,
    received_at    INTEGER,
    size           INTEGER NOT NULL DEFAULT 0,
    flags_json     TEXT NOT NULL DEFAULT '[]',
    has_attachment INTEGER NOT NULL DEFAULT 0,
    blob_hash      TEXT,
    indexed_at     INTEGER,
    UNIQUE(folder_id, server_uid)
);
CREATE INDEX idx_messages_folder ON messages(folder_id, server_uid DESC);
CREATE INDEX idx_messages_received_at ON messages(received_at);

CREATE VIRTUAL TABLE messages_fts USING fts5(
    subject, from_text, to_text, body,
    tokenize = 'porter unicode61'
);

CREATE TABLE outbox (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    op_json    TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
";

fn delete_folder_rows(conn: &Connection, folder_id: &str) -> rusqlite::Result<()> {
    // FTS5 is maintained manually, so foreign-key cascades cannot remove
    // its rows when the owning folder is deleted.
    conn.execute(
        "DELETE FROM messages_fts WHERE rowid IN
           (SELECT rowid FROM messages WHERE folder_id = ?1)",
        params![folder_id],
    )?;
    conn.execute("DELETE FROM folders WHERE id = ?1", params![folder_id])?;
    Ok(())
}

/// Origami's local database. Cheap to clone, safe to share across tasks.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// Set when a corrupt database was quarantined/restored at open.
    recovery: Option<String>,
}

/// A locally known message that is eligible for background body prefetch.
#[derive(Debug, Clone)]
pub struct PrefetchCandidate {
    pub envelope: Envelope,
    pub mailbox: String,
}

/// Current `PRAGMA user_version` written by the last migration.
const SCHEMA_VERSION: u32 = 18;

/// A composer draft's link to its server copy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftRemote {
    pub account_id: String,
    pub mailbox: String,
    pub uid: u32,
    /// UIDVALIDITY generation the UID belongs to; deleting a UID from another
    /// generation can remove an unrelated message.
    pub uid_validity: Option<u32>,
}

/// Outcome of reconciling server-linked composer drafts after a Drafts sync.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DraftReconcile {
    /// Clean local rows deleted because their server draft vanished.
    pub deleted: u32,
    /// Rows with local edits detached from the dead remote (kept locally).
    pub detached: u32,
}

/// Whether a previous process left committed WAL frames (unclean shutdown).
fn wal_is_dirty(path: &Path) -> bool {
    let mut sidecar = path.as_os_str().to_os_string();
    sidecar.push("-wal");
    std::fs::metadata(PathBuf::from(sidecar))
        .map(|metadata| metadata.len() > 0)
        .unwrap_or(false)
}

/// Above this size a crash-triggered integrity check runs in the background so
/// startup is not blocked by a full scan of a large mail cache. The check is
/// not skipped: it still runs, and a failure forces a synchronous check (with
/// the normal recovery path) on the next launch.
const SYNC_QUICK_CHECK_MAX_BYTES: u64 = 512 * 1024 * 1024;

/// Marker written when a deferred check finds a problem; the next launch then
/// runs the check synchronously even for a large database.
fn force_check_marker(path: &Path) -> PathBuf {
    let mut marker = path.as_os_str().to_os_string();
    marker.push(".needs-check");
    PathBuf::from(marker)
}

/// A check that would scan more than `limit` bytes is deferred unless it is
/// forced (recovery retry or a marker from a failed background check).
fn should_defer_integrity_check(
    needs_check: bool,
    forced: bool,
    marker: bool,
    db_size: u64,
    limit: u64,
) -> bool {
    needs_check && !forced && !marker && db_size > limit
}

/// Run `quick_check` off the startup path on its own read-only connection.
/// Corruption writes the marker so the next launch recovers synchronously.
fn spawn_deferred_integrity_check(path: PathBuf) {
    std::thread::spawn(move || {
        let result = Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .and_then(|conn| conn.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0)));
        match result {
            Ok(problem) if problem.eq_ignore_ascii_case("ok") => {}
            Ok(problem) => {
                tracing::error!(?path, %problem, "background database integrity check failed");
                let _ = std::fs::write(force_check_marker(&path), b"1");
            }
            Err(error) if is_corruption(&error) => {
                tracing::error!(?path, %error, "background database integrity check found corruption");
                let _ = std::fs::write(force_check_marker(&path), b"1");
            }
            Err(error) => {
                // Busy/locked/IO errors are not corruption; do not force recovery.
                tracing::warn!(?path, %error, "background database integrity check could not run");
            }
        }
    });
}

fn is_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(ffi_error, _)
            if matches!(
                ffi_error.code,
                rusqlite::ffi::ErrorCode::DatabaseCorrupt
                    | rusqlite::ffi::ErrorCode::NotADatabase
            )
    )
}

/// Open the database, running `PRAGMA quick_check` only when a previous run
/// left WAL frames or a schema migration is pending. A corrupt database is
/// quarantined (never silently deleted) and the newest pre-migration backup is
/// restored when possible. Busy/locked/IO errors are propagated, not treated as
/// corruption.
fn open_integrity_checked(path: &Path) -> Result<(Connection, Option<String>)> {
    let mut attempts = 0u8;
    let mut force_check = false;
    let mut recovery = None;
    loop {
        attempts += 1;
        let conn = Connection::open(path)?;
        // Must precede the integrity read; a concurrent writer may hold the DB.
        conn.busy_timeout(std::time::Duration::from_secs(5))?;

        let version: u32 = match conn.pragma_query_value(None, "user_version", |row| row.get(0)) {
            Ok(version) => version,
            Err(error) if is_corruption(&error) => {
                drop(conn);
                recovery = Some(recover_database(path, &error.to_string(), attempts)?);
                force_check = true;
                continue;
            }
            Err(error) => return Err(error.into()),
        };

        let marker = force_check_marker(path);
        let marker_present = marker.exists();
        let forced = force_check || marker_present;
        let check = forced || wal_is_dirty(path) || (version > 0 && version < SCHEMA_VERSION);
        if !check {
            return Ok((conn, recovery));
        }
        let db_size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        if should_defer_integrity_check(
            check,
            forced,
            marker_present,
            db_size,
            SYNC_QUICK_CHECK_MAX_BYTES,
        ) {
            tracing::info!(
                ?path,
                db_size,
                "deferring database integrity check past startup"
            );
            spawn_deferred_integrity_check(path.to_path_buf());
            return Ok((conn, recovery));
        }

        let problem = match conn.query_row("PRAGMA quick_check", [], |row| row.get::<_, String>(0))
        {
            Ok(result) if result.eq_ignore_ascii_case("ok") => {
                if marker_present {
                    let _ = std::fs::remove_file(&marker);
                }
                return Ok((conn, recovery));
            }
            Ok(result) => result,
            Err(error) if is_corruption(&error) => error.to_string(),
            Err(error) => return Err(error.into()),
        };
        drop(conn);

        recovery = Some(recover_database(path, &problem, attempts)?);
        force_check = true;
        if attempts >= 3 {
            return Err(Error::Backend(format!(
                "database remains corrupt after recovery: {problem}"
            )));
        }
    }
}

/// Quarantine the corrupt database and restore the newest backup if this is the
/// first recovery attempt. Returns a user-facing notice.
fn recover_database(path: &Path, problem: &str, attempt: u8) -> Result<String> {
    quarantine_corrupt_db(path, problem)?;
    if attempt == 1 && restore_newest_backup(path)? {
        return Ok(format!(
            "Local database was corrupt ({problem}); a pre-migration backup was restored. Server resync may be required."
        ));
    }
    Ok(format!(
        "Local database was corrupt ({problem}); it was quarantined and a fresh database created. Server resync may be required."
    ))
}

fn quarantine_corrupt_db(path: &Path, reason: &str) -> Result<()> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("db.sqlite3");
    let target = path.with_file_name(format!("{name}.corrupt-{stamp}"));
    if path.exists() {
        std::fs::rename(path, &target)?;
    }
    for sidecar in ["-wal", "-shm"] {
        let mut source = path.as_os_str().to_os_string();
        source.push(sidecar);
        let source = PathBuf::from(source);
        if source.exists() {
            let mut destination = target.as_os_str().to_os_string();
            destination.push(sidecar);
            std::fs::rename(&source, PathBuf::from(destination))?;
        }
    }
    tracing::warn!(
        ?path,
        ?target,
        reason,
        "quarantined corrupt SQLite database"
    );
    Ok(())
}

fn restore_newest_backup(path: &Path) -> Result<bool> {
    let Some(parent) = path.parent() else {
        return Ok(false);
    };
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Ok(false);
    };
    let prefix = format!("{name}.bak-v");
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(parent)? {
        let entry = entry?;
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        if !file_name.starts_with(&prefix) {
            continue;
        }
        let metadata = entry.metadata()?;
        if !metadata.is_file() {
            continue;
        }
        let modified = metadata.modified().unwrap_or(std::time::UNIX_EPOCH);
        if newest
            .as_ref()
            .is_none_or(|(newest_modified, _)| modified > *newest_modified)
        {
            newest = Some((modified, entry.path()));
        }
    }
    let Some((_, backup)) = newest else {
        return Ok(false);
    };
    if let Err(error) = std::fs::copy(&backup, path) {
        tracing::warn!(?backup, %error, "could not restore database backup; starting fresh");
        return Ok(false);
    }
    private_fs::secure_existing_file(path)?;
    tracing::warn!(?backup, "restored database backup after corruption");
    Ok(true)
}

fn backup_before_migration(conn: &Connection, path: &Path, version: u32) -> Result<()> {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Ok(());
    };
    let backup = path.with_file_name(format!("{name}.bak-v{version}"));
    if backup.exists() {
        return Ok(());
    }
    // VACUUM INTO produces a consistent copy (including committed WAL frames)
    // even though the source connection is still open.
    conn.execute("VACUUM INTO ?1", params![backup.to_string_lossy()])?;
    private_fs::secure_existing_file(&backup)?;
    tracing::info!(
        ?backup,
        from_version = version,
        "database backup before migration"
    );
    Ok(())
}

impl Store {
    /// Open (and migrate) the database at `path`.
    ///
    /// A corrupt database is quarantined (never silently deleted), and the
    /// newest pre-migration backup is restored when one exists. Before a
    /// schema migration, `VACUUM INTO` writes a consistent backup so a failed
    /// upgrade is recoverable.
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            private_fs::create_private_dir(parent)?;
        }
        let (conn, recovery) = open_integrity_checked(path)?;
        private_fs::secure_existing_file(path)?;
        let version: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version > SCHEMA_VERSION {
            return Err(Error::Backend(format!(
                "database schema v{version} is newer than this build (v{SCHEMA_VERSION})"
            )));
        }
        if version > 0 && version < SCHEMA_VERSION {
            if let Err(error) = backup_before_migration(&conn, path, version) {
                // Disk-full/locked backups must not block startup; the
                // original database is still intact until the migration runs.
                tracing::warn!(?path, %error, "pre-migration database backup failed; continuing");
            }
        }
        let mut store = Self::init(conn)?;
        store.recovery = recovery;
        // SQLite creates WAL sidecars with the process umask; tighten them too.
        for sidecar in ["-wal", "-shm", "-journal"] {
            let mut name = path.as_os_str().to_os_string();
            name.push(sidecar);
            private_fs::secure_existing_file(&PathBuf::from(name))?;
        }
        Ok(store)
    }

    /// In-memory database for tests.
    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "busy_timeout", 5000_i64)?;
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            recovery: None,
        };
        store.migrate()?;
        Ok(store)
    }

    /// User-facing notice when the database was quarantined/restored at open.
    pub fn recovery_notice(&self) -> Option<&str> {
        self.recovery.as_deref()
    }

    fn conn(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| Error::Backend("store lock poisoned".into()))
    }

    fn migrate(&self) -> Result<()> {
        let mut conn = self.conn()?;
        let version: u32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version < 1 {
            conn.execute_batch(SCHEMA_V1)?;
            conn.pragma_update(None, "user_version", 1)?;
        }
        if version < 2 {
            // The column may already exist from a partial upgrade that
            // crashed before the user_version bump took effect.
            let has_col: bool = conn
                .prepare(
                    "SELECT 1 FROM pragma_table_info('messages') WHERE name = 'keywords_json'",
                )?
                .exists([])?;
            if !has_col {
                conn.execute_batch(
                    "ALTER TABLE messages ADD COLUMN keywords_json TEXT NOT NULL DEFAULT '[]';",
                )?;
            }
            conn.pragma_update(None, "user_version", 2)?;
        }
        if version < 3 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS drafts (
                    id         TEXT PRIMARY KEY,
                    draft_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    remote_hash TEXT,
                    remote_uid_validity INTEGER
                );",
            )?;
            conn.pragma_update(None, "user_version", 3)?;
        }
        if version < 4 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS saved_searches (
                    id         TEXT PRIMARY KEY,
                    name       TEXT NOT NULL,
                    query      TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );",
            )?;
            conn.pragma_update(None, "user_version", 4)?;
        }
        if version < 5 {
            for (column, definition) in [
                ("account_id", "TEXT"),
                ("remote_mailbox", "TEXT"),
                ("remote_uid", "INTEGER"),
            ] {
                let exists: bool = conn
                    .prepare(&format!(
                        "SELECT 1 FROM pragma_table_info('drafts') WHERE name = '{column}'"
                    ))?
                    .exists([])?;
                if !exists {
                    conn.execute_batch(&format!(
                        "ALTER TABLE drafts ADD COLUMN {column} {definition};"
                    ))?;
                }
            }
            conn.pragma_update(None, "user_version", 5)?;
        }
        if version < 6 {
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS message_cache (
                    message_id  TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
                    parsed_json TEXT NOT NULL,
                    cached_at   INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_outbox_account_id ON outbox(account_id, id);",
            )?;
            conn.pragma_update(None, "user_version", 6)?;
        }
        if version < 7 {
            let has_col: bool = conn
                .prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'received_at'")?
                .exists([])?;
            if !has_col {
                conn.execute_batch("ALTER TABLE messages ADD COLUMN received_at INTEGER;")?;
            }

            let existing_dates: Vec<(String, Option<String>)> = {
                let mut stmt = conn.prepare("SELECT id, date FROM messages")?;
                let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for (message_id, date) in existing_dates {
                if let Some(received_at) = received_at_from_date(date.as_deref()) {
                    conn.execute(
                        "UPDATE messages SET received_at = ?2 WHERE id = ?1",
                        params![message_id, received_at],
                    )?;
                }
            }
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_messages_received_at
                   ON messages(received_at);",
            )?;
            conn.pragma_update(None, "user_version", 7)?;
        }
        if version < 8 {
            // The display MIME parser previously allowed a text/plain
            // alternative to occupy the cached HTML field before the real
            // text/html section was visited. Parsed metadata is disposable;
            // invalidate it once so existing messages are rebuilt with the
            // corrected section selection. Full RFC 822 blobs are separate
            // and remain available for local reparsing.
            conn.execute("DELETE FROM message_cache", [])?;
            conn.pragma_update(None, "user_version", 8)?;
        }
        if version < 9 {
            // Terminal failure state for poisoned outbox ops (NULL = active).
            let has_col: bool = conn
                .prepare("SELECT 1 FROM pragma_table_info('outbox') WHERE name = 'failed_at'")?
                .exists([])?;
            if !has_col {
                conn.execute("ALTER TABLE outbox ADD COLUMN failed_at INTEGER", [])?;
            }
            conn.pragma_update(None, "user_version", 9)?;
        }
        if version < 10 {
            // Folder subscriptions (user choice; default subscribed).
            let has_col: bool = conn
                .prepare("SELECT 1 FROM pragma_table_info('folders') WHERE name = 'subscribed'")?
                .exists([])?;
            if !has_col {
                conn.execute(
                    "ALTER TABLE folders ADD COLUMN subscribed INTEGER NOT NULL DEFAULT 1",
                    [],
                )?;
            }
            conn.pragma_update(None, "user_version", 10)?;
        }
        if version < 11 {
            // Paged envelope scans order each folder by received time and
            // hydrate label copies by Message-ID; both need an index.
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_messages_folder_received
                   ON messages(folder_id, received_at DESC);
                 CREATE INDEX IF NOT EXISTS idx_messages_message_id
                   ON messages(message_id);",
            )?;
            conn.pragma_update(None, "user_version", 11)?;
        }
        if version < 12 {
            // Copy hydration matches normalized Message-IDs and batches
            // no-Message-ID candidates by size.
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_messages_message_id_normalized
                   ON messages(lower(trim(trim(message_id), '<>')));
                 CREATE INDEX IF NOT EXISTS idx_messages_size
                   ON messages(size);",
            )?;
            conn.pragma_update(None, "user_version", 12)?;
        }
        if version < 13 {
            // Unread-only pages filter in SQL. The partial index keeps the
            // scan proportional to unread mail instead of the folder size,
            // so mostly-read accounts (the common case) stay instant.
            conn.execute_batch(
                r#"CREATE INDEX IF NOT EXISTS idx_messages_unread_scan
                     ON messages(folder_id, received_at DESC)
                     WHERE instr(flags_json, '"Seen"') = 0;"#,
            )?;
            conn.pragma_update(None, "user_version", 13)?;
        }
        if version < 14 {
            // Search previously indexed only messages whose body had been
            // fetched, so a fresh mailbox searched almost nothing. Index
            // subject/from/to for every message; existing rows keep their
            // body text and only missing rows are backfilled.
            let tx = conn.transaction()?;
            {
                let mut read = tx.prepare(
                    "SELECT m.rowid, m.subject, m.from_json, m.to_json
                       FROM messages m
                      WHERE NOT EXISTS
                            (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid)",
                )?;
                let rows = read
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                        ))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                drop(read);
                let mut insert = tx.prepare(
                    "INSERT INTO messages_fts (rowid, subject, from_text, to_text, body)
                     VALUES (?1, ?2, ?3, ?4, '')",
                )?;
                for (rowid, subject, from_json, to_json) in rows {
                    insert.execute(params![
                        rowid,
                        subject,
                        address_text(&from_json),
                        address_text(&to_json)
                    ])?;
                }
            }
            tx.commit()?;
            conn.pragma_update(None, "user_version", 14)?;
        }
        if version < 15 {
            // Ordered local auto-filing rules. Conditions use the search
            // grammar; actions are the offline-safe filing/flag verbs.
            conn.execute_batch(
                r#"CREATE TABLE IF NOT EXISTS rules (
                     id           TEXT PRIMARY KEY,
                     name         TEXT NOT NULL,
                     position     INTEGER NOT NULL,
                     enabled      INTEGER NOT NULL DEFAULT 1,
                     stop         INTEGER NOT NULL DEFAULT 0,
                     match_query  TEXT NOT NULL,
                     actions_json TEXT NOT NULL,
                     created_at   INTEGER NOT NULL,
                     updated_at   INTEGER NOT NULL
                   );
                   CREATE INDEX IF NOT EXISTS idx_rules_position ON rules(position);
                   CREATE TABLE IF NOT EXISTS rule_applications (
                     rule_id     TEXT NOT NULL,
                     message_key TEXT NOT NULL,
                     applied_at  INTEGER NOT NULL,
                     PRIMARY KEY (rule_id, message_key)
                   );
                   CREATE INDEX IF NOT EXISTS idx_rule_applications_age
                     ON rule_applications(applied_at);"#,
            )?;
            conn.pragma_update(None, "user_version", 15)?;
        }
        if version < 16 {
            // Hash of the snapshot last uploaded for a linked server draft:
            // reconciliation deletes clean orphans and detaches dirty ones.
            let has_col: bool = conn
                .prepare("SELECT 1 FROM pragma_table_info('drafts') WHERE name = 'remote_hash'")?
                .exists([])?;
            if !has_col {
                conn.execute("ALTER TABLE drafts ADD COLUMN remote_hash TEXT", [])?;
            }
            conn.pragma_update(None, "user_version", 16)?;
        }
        if version < 17 {
            // UIDVALIDITY generation of a linked draft's remote UID. A UID is
            // only safe to delete while this still matches the server's
            // current generation; a renumbering makes the old UID ambiguous.
            let has_col: bool = conn
                .prepare(
                    "SELECT 1 FROM pragma_table_info('drafts')
                      WHERE name = 'remote_uid_validity'",
                )?
                .exists([])?;
            if !has_col {
                conn.execute(
                    "ALTER TABLE drafts ADD COLUMN remote_uid_validity INTEGER",
                    [],
                )?;
            }
            conn.pragma_update(None, "user_version", 17)?;
        }
        if version < 18 {
            // One composer row per server draft: two concurrent adoptions must
            // not both link the same (account, mailbox, UID). Detach duplicate
            // links first (keeping the oldest row) so existing databases can
            // build the partial unique index.
            conn.execute_batch(
                "UPDATE drafts SET account_id = NULL, remote_mailbox = NULL,
                     remote_uid = NULL, remote_hash = NULL,
                     remote_uid_validity = NULL
                  WHERE account_id IS NOT NULL
                    AND remote_mailbox IS NOT NULL
                    AND remote_uid IS NOT NULL
                    AND rowid NOT IN (
                        SELECT MIN(rowid) FROM drafts
                         WHERE account_id IS NOT NULL
                           AND remote_mailbox IS NOT NULL
                           AND remote_uid IS NOT NULL
                         GROUP BY account_id, remote_mailbox, remote_uid
                    );
                 CREATE UNIQUE INDEX IF NOT EXISTS drafts_remote_link
                     ON drafts(account_id, remote_mailbox, remote_uid)
                  WHERE account_id IS NOT NULL
                    AND remote_mailbox IS NOT NULL
                    AND remote_uid IS NOT NULL;",
            )?;
            conn.pragma_update(None, "user_version", 18)?;
        }
        Ok(())
    }

    // --------------------------------------------------------------
    // Accounts & folders
    // --------------------------------------------------------------

    /// Upsert an account by its config id; returns the app-owned UUID.
    pub fn upsert_account(&self, config_id: &str, name: &str, email: &str) -> Result<String> {
        let conn = self.conn()?;
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM accounts WHERE config_id = ?1",
                params![config_id],
                |r| r.get(0),
            )
            .optional()?
        {
            conn.execute(
                "UPDATE accounts SET name = ?2, email = ?3 WHERE id = ?1",
                params![id, name, email],
            )?;
            return Ok(id);
        }
        let id = uuid::Uuid::now_v7().to_string();
        conn.execute(
            "INSERT INTO accounts (id, config_id, name, email) VALUES (?1, ?2, ?3, ?4)",
            params![id, config_id, name, email],
        )?;
        Ok(id)
    }

    /// Read-only lookup of an existing account's app-owned id. Status polling
    /// uses this so an idle client never rewrites the accounts table.
    pub fn account_db_id(&self, config_id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        let id = conn
            .query_row(
                "SELECT id FROM accounts WHERE config_id = ?1",
                params![config_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(id)
    }

    /// Delete every row an account owns, in one transaction.
    ///
    /// The `accounts` delete cascades through folders, messages,
    /// `message_cache`, and `sync_state`. FTS rows must be removed first
    /// because the index is maintained by hand, and `outbox`/`drafts` have no
    /// foreign key. Drafts are detached from the removed account instead of
    /// deleted so unsent composer text survives.
    ///
    /// Returns the account's distinct blob hashes so the caller can delete the
    /// bodies that no remaining message references. `account_id` is `None`
    /// when the account never synced; drafts are still detached.
    pub fn delete_account_data(
        &self,
        config_id: &str,
        account_id: Option<&str>,
    ) -> Result<Vec<String>> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let hashes = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT m.blob_hash
                   FROM messages m
                   JOIN folders f ON f.id = m.folder_id
                  WHERE f.account_id = ?1 AND m.blob_hash IS NOT NULL",
            )?;
            let rows = stmt.query_map(params![account_id], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        // FTS5 rows reference message rowids directly; foreign-key cascades
        // cannot reach them.
        tx.execute(
            "DELETE FROM messages_fts WHERE rowid IN
               (SELECT m.rowid FROM messages m
                  JOIN folders f ON f.id = m.folder_id
                 WHERE f.account_id = ?1)",
            params![account_id],
        )?;
        // The outbox keys on the app-owned UUID and has no foreign key.
        tx.execute(
            "DELETE FROM outbox WHERE account_id = ?1",
            params![account_id],
        )?;
        // Composer drafts key on the config id and have no foreign key. Keep
        // the text but drop the dead server link.
        tx.execute(
            "UPDATE drafts SET account_id = NULL, remote_mailbox = NULL,
                 remote_uid = NULL, remote_hash = NULL, remote_uid_validity = NULL
              WHERE account_id = ?1",
            params![config_id],
        )?;
        tx.execute("DELETE FROM accounts WHERE id = ?1", params![account_id])?;
        tx.commit()?;
        Ok(hashes)
    }

    /// Whether any retained message still points at a blob body.
    pub fn blob_referenced(&self, hash: &str) -> Result<bool> {
        let conn = self.conn()?;
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE blob_hash = ?1)",
            params![hash],
            |row| row.get(0),
        )?)
    }

    /// Run the store's integrity invariants (no orphan rows, no missing index
    /// entries). Used by tests and diagnostics.
    pub fn assert_invariants(&self) -> Result<()> {
        let conn = self.conn()?;
        assert_store_invariants(&conn)
    }

    /// Upsert a folder by (account, name); returns the app-owned UUID.
    pub fn upsert_folder(&self, account_id: &str, name: &str, role: MailboxRole) -> Result<String> {
        let conn = self.conn()?;
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM folders WHERE account_id = ?1 AND name = ?2",
                params![account_id, name],
                |r| r.get(0),
            )
            .optional()?
        {
            // Role detection can improve between syncs (e.g. Gmail's
            // `[Gmail]/Bin` trash). Refresh the stored role so an existing
            // folder is reclassified instead of staying `other` forever.
            conn.execute(
                "UPDATE folders SET role = ?2 WHERE id = ?1 AND role != ?2",
                params![id, role.as_str()],
            )?;
            return Ok(id);
        }
        let id = uuid::Uuid::now_v7().to_string();
        conn.execute(
            "INSERT INTO folders (id, account_id, name, role) VALUES (?1, ?2, ?3, ?4)",
            params![id, account_id, name, role.as_str()],
        )?;
        // Fresh folder → fresh sync checkpoint row.
        conn.execute(
            "INSERT OR IGNORE INTO sync_state (folder_id) VALUES (?1)",
            params![id],
        )?;
        Ok(id)
    }

    /// List folders of an account with live message counts.
    /// Total unread messages across every account (tray badge).
    pub fn total_unread(&self) -> Result<u32> {
        let conn = self.conn()?;
        let count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE flags_json NOT LIKE '%\"Seen\"%'",
            [],
            |row| row.get(0),
        )?;
        u32::try_from(count).map_err(|_| Error::Backend("unread count exceeds u32".into()))
    }

    /// Toggle a folder's subscription (local preference; the IMAP call is
    /// made by the command layer).
    pub fn set_folder_subscribed(&self, folder_id: &str, subscribed: bool) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE folders SET subscribed = ?2 WHERE id = ?1",
            params![folder_id, subscribed as i64],
        )?;
        Ok(())
    }

    pub fn list_folders(&self, account_id: &str) -> Result<Vec<Mailbox>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT f.id, f.name, f.role, f.subscribed,
                    (SELECT COUNT(*) FROM messages m WHERE m.folder_id = f.id),
                    (SELECT COUNT(*) FROM messages m WHERE m.folder_id = f.id
                       AND m.flags_json NOT LIKE '%\"Seen\"%')
               FROM folders f WHERE f.account_id = ?1 ORDER BY f.name",
        )?;
        let rows = stmt.query_map(params![account_id], |r| {
            Ok(Mailbox {
                id: r.get(0)?,
                account_id: account_id.to_string(),
                name: r.get(1)?,
                role: r.get::<_, String>(2)?.parse().unwrap_or(MailboxRole::Other),
                subscribed: r.get::<_, i64>(3)? != 0,
                total: r.get::<_, i64>(4)? as u32,
                unread: r.get::<_, i64>(5)? as u32,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Envelopes sharing a thread id across every folder of the account —
    /// powers the cross-folder conversation view. Newest first.
    pub fn thread_envelopes(&self, account_id: &str, thread_id: &str) -> Result<Vec<Envelope>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, f.account_id
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
              WHERE f.account_id = ?1 AND m.thread_id = ?2
              ORDER BY COALESCE(m.received_at, 0) DESC, m.rowid DESC",
        )?;
        let rows = stmt.query_map(params![account_id, thread_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<i64>>(9)?,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, String>(12)?,
                r.get::<_, i64>(13)?,
                r.get::<_, String>(14)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (
                id,
                mailbox_id,
                uid,
                message_id,
                thread_id,
                subject,
                from_json,
                to_json,
                date,
                received_at,
                size,
                flags_json,
                keywords_json,
                has_att,
                _account_id,
            ) = row?;
            out.push(Envelope {
                id,
                mailbox_id: mailbox_id.clone(),
                subject,
                from: serde_json::from_str(&from_json).unwrap_or_default(),
                to: serde_json::from_str(&to_json).unwrap_or_default(),
                date,
                received_at,
                flags: serde_json::from_str(&flags_json).unwrap_or_default(),
                keywords: serde_json::from_str(&keywords_json).unwrap_or_default(),
                has_attachment: has_att != 0,
                size: size as u32,
                server_uid: Some(uid as u32),
                message_id,
                thread_id,
                sources: vec![EnvelopeSource {
                    mailbox_id,
                    server_uid: uid as u32,
                }],
            });
        }
        Ok(out)
    }

    /// Count logical messages across physical folders without counting a
    /// provider label copy more than once. Uses one full scan rather than the
    /// paged open path, which would otherwise hydrate copies chunk by chunk.
    pub fn logical_envelope_counts(&self, folder_ids: &[String]) -> Result<(u32, u32)> {
        if folder_ids.is_empty() {
            return Ok((0, 0));
        }
        let conn = self.conn()?;
        let placeholders = vec!["?"; folder_ids.len()].join(", ");
        let statement = format!(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, f.account_id, m.rowid
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
              WHERE m.folder_id IN ({placeholders})
              ORDER BY m.received_at DESC, m.rowid DESC"
        );
        let binds = folder_ids
            .iter()
            .map(|folder_id| Value::Text(folder_id.clone()))
            .collect::<Vec<_>>();
        let mut stmt = conn.prepare_cached(&statement)?;
        let rows = stmt.query_map(params_from_iter(binds), read_envelope_row)?;
        let mut physical = Vec::new();
        for row in rows {
            let row = row?;
            physical.push((row.account_id, row.envelope));
        }
        let logical = deduplicate_envelopes(physical);
        let unread = logical
            .iter()
            .filter(|envelope| !envelope.flags.contains(&Flag::Seen))
            .count();
        Ok((logical.len() as u32, unread as u32))
    }

    /// Remove folders that were not present in a successful remote listing.
    /// Returns the names removed so callers can refresh selected-folder state.
    pub fn remove_folders_not_in(
        &self,
        account_id: &str,
        remote_names: &[String],
    ) -> Result<Vec<String>> {
        let remote_names: HashSet<&str> = remote_names.iter().map(String::as_str).collect();
        let stale: Vec<(String, String)> = {
            let conn = self.conn()?;
            let mut stmt = conn.prepare("SELECT id, name FROM folders WHERE account_id = ?1")?;
            let rows = stmt.query_map(params![account_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };

        let stale: Vec<(String, String)> = stale
            .into_iter()
            .filter(|(_, name)| !remote_names.contains(name.as_str()))
            .collect();
        let conn = self.conn()?;
        for (folder_id, _) in &stale {
            delete_folder_rows(&conn, folder_id)?;
        }
        Ok(stale.into_iter().map(|(_, name)| name).collect())
    }

    pub fn folder_id(&self, account_id: &str, name: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT id FROM folders WHERE account_id = ?1 AND name = ?2",
                params![account_id, name],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn rename_folder(&self, folder_id: &str, name: &str) -> Result<()> {
        self.conn()?.execute(
            "UPDATE folders SET name = ?2 WHERE id = ?1",
            params![folder_id, name],
        )?;
        Ok(())
    }

    pub fn delete_folder(&self, folder_id: &str) -> Result<()> {
        let conn = self.conn()?;
        delete_folder_rows(&conn, folder_id)?;
        Ok(())
    }

    /// Resolve a folder UUID to (account_db_id, folder name).
    pub fn folder_account_and_name(&self, folder_id: &str) -> Result<Option<(String, String)>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT account_id, name FROM folders WHERE id = ?1",
                params![folder_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?)
    }

    pub fn folder_role(&self, folder_id: &str) -> Result<Option<MailboxRole>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT role FROM folders WHERE id = ?1",
                params![folder_id],
                |row| {
                    Ok(row
                        .get::<_, String>(0)?
                        .parse()
                        .unwrap_or(MailboxRole::Other))
                },
            )
            .optional()?)
    }

    /// Resolve an account UUID to its config id (TOML key).
    pub fn account_config_id(&self, account_db_id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT config_id FROM accounts WHERE id = ?1",
                params![account_db_id],
                |r| r.get(0),
            )
            .optional()?)
    }

    // --------------------------------------------------------------
    // Sync state
    // --------------------------------------------------------------

    pub fn sync_state(&self, folder_id: &str) -> Result<Option<SyncState>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT uid_validity, highest_modseq, last_uid
                   FROM sync_state WHERE folder_id = ?1",
                params![folder_id],
                |r| {
                    Ok(SyncState {
                        uid_validity: r.get::<_, i64>(0)? as u32,
                        highest_modseq: r.get::<_, i64>(1)? as u64,
                        last_uid: r.get::<_, i64>(2)? as u32,
                    })
                },
            )
            .optional()?)
    }

    pub fn set_sync_state(&self, folder_id: &str, state: &SyncState) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO sync_state (folder_id, uid_validity, highest_modseq, last_uid, last_sync_at)
             VALUES (?1, ?2, ?3, ?4, unixepoch())
             ON CONFLICT(folder_id) DO UPDATE SET
               uid_validity = excluded.uid_validity,
               highest_modseq = excluded.highest_modseq,
               last_uid = excluded.last_uid,
               last_sync_at = excluded.last_sync_at",
            params![
                folder_id,
                state.uid_validity as i64,
                state.highest_modseq as i64,
                state.last_uid as i64
            ],
        )?;
        Ok(())
    }

    // --------------------------------------------------------------
    // Messages
    // --------------------------------------------------------------

    /// Remove all messages of a folder (UIDVALIDITY-flip path, ADR-0003 §1).
    pub fn clear_folder_messages(&self, folder_id: &str) -> Result<u64> {
        let conn = self.conn()?;
        // Keep the FTS index consistent.
        conn.execute(
            "DELETE FROM messages_fts WHERE rowid IN
               (SELECT rowid FROM messages WHERE folder_id = ?1)",
            params![folder_id],
        )?;
        let n = conn.execute(
            "DELETE FROM messages WHERE folder_id = ?1",
            params![folder_id],
        )?;
        Ok(n as u64)
    }

    /// Insert or update an envelope keyed by (folder, server_uid).
    /// Returns `(message_uuid, inserted)`.
    pub fn upsert_envelope(&self, folder_id: &str, envelope: &Envelope) -> Result<(String, bool)> {
        let conn = self.conn()?;
        let server_uid = envelope
            .server_uid
            .ok_or_else(|| Error::Backend("envelope without server_uid".into()))?;
        let flags_json = serde_json::to_string(&envelope.flags)
            .map_err(|e| Error::Backend(format!("flags json: {e}")))?;
        let keywords_json = serde_json::to_string(&envelope.keywords)
            .map_err(|e| Error::Backend(format!("keywords json: {e}")))?;
        let from_json = serde_json::to_string(&envelope.from)
            .map_err(|e| Error::Backend(format!("from json: {e}")))?;
        let to_json = serde_json::to_string(&envelope.to)
            .map_err(|e| Error::Backend(format!("to json: {e}")))?;
        let received_at = envelope
            .received_at
            .or_else(|| received_at_from_date(envelope.date.as_deref()));
        let from_text = address_text(&from_json);
        let to_text = address_text(&to_json);

        if let Some(id) = conn
            .query_row(
                "SELECT id FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            conn.execute(
                "UPDATE messages SET subject = ?3, from_json = ?4, to_json = ?5,
                   date = ?6, received_at = ?13, size = ?7, flags_json = ?8,
                   keywords_json = ?10, message_id = ?9, thread_id = ?11,
                   has_attachment = ?12
                 WHERE id = ?1 AND folder_id = ?2",
                params![
                    id,
                    folder_id,
                    envelope.subject,
                    from_json,
                    to_json,
                    envelope.date,
                    envelope.size as i64,
                    flags_json,
                    envelope.message_id,
                    keywords_json,
                    envelope.thread_id,
                    envelope.has_attachment as i64,
                    received_at,
                ],
            )?;
            let rowid: i64 = conn.query_row(
                "SELECT rowid FROM messages WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )?;
            refresh_fts_metadata(&conn, rowid, &envelope.subject, &from_text, &to_text)?;
            return Ok((id, false));
        }

        let id = uuid::Uuid::now_v7().to_string();
        conn.execute(
            "INSERT INTO messages
               (id, folder_id, server_uid, message_id, thread_id, subject, from_json, to_json,
                 date, received_at, size, flags_json, keywords_json, has_attachment)
              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                id,
                folder_id,
                server_uid as i64,
                envelope.message_id,
                envelope.thread_id,
                envelope.subject,
                from_json,
                to_json,
                envelope.date,
                received_at,
                envelope.size as i64,
                flags_json,
                keywords_json,
                envelope.has_attachment as i64,
            ],
        )?;
        refresh_fts_metadata(
            &conn,
            conn.last_insert_rowid(),
            &envelope.subject,
            &from_text,
            &to_text,
        )?;
        Ok((id, true))
    }

    /// Upsert a page of envelopes in one SQLite transaction. Initial syncs
    /// otherwise pay a connection lock and transaction cost for every row.
    pub fn upsert_envelopes(&self, folder_id: &str, envelopes: &[Envelope]) -> Result<u32> {
        if envelopes.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO messages
                   (id, folder_id, server_uid, message_id, thread_id, subject, from_json, to_json,
                    date, received_at, size, flags_json, keywords_json, has_attachment)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(folder_id, server_uid) DO UPDATE SET
                   message_id = excluded.message_id,
                   thread_id = excluded.thread_id,
                   subject = excluded.subject,
                   from_json = excluded.from_json,
                   to_json = excluded.to_json,
                   date = excluded.date,
                   received_at = excluded.received_at,
                   size = excluded.size,
                   flags_json = excluded.flags_json,
                   keywords_json = excluded.keywords_json,
                   has_attachment = excluded.has_attachment
                 RETURNING rowid",
            )?;
            for envelope in envelopes {
                let server_uid = envelope
                    .server_uid
                    .ok_or_else(|| Error::Backend("envelope without server_uid".into()))?;
                let id = uuid::Uuid::now_v7().to_string();
                let flags_json = serde_json::to_string(&envelope.flags)
                    .map_err(|error| Error::Backend(format!("flags json: {error}")))?;
                let keywords_json = serde_json::to_string(&envelope.keywords)
                    .map_err(|error| Error::Backend(format!("keywords json: {error}")))?;
                let from_json = serde_json::to_string(&envelope.from)
                    .map_err(|error| Error::Backend(format!("from json: {error}")))?;
                let to_json = serde_json::to_string(&envelope.to)
                    .map_err(|error| Error::Backend(format!("to json: {error}")))?;
                let received_at = envelope
                    .received_at
                    .or_else(|| received_at_from_date(envelope.date.as_deref()));
                let rowid: i64 = stmt.query_row(
                    params![
                        id,
                        folder_id,
                        server_uid as i64,
                        envelope.message_id,
                        envelope.thread_id,
                        envelope.subject,
                        from_json,
                        to_json,
                        envelope.date,
                        received_at,
                        envelope.size as i64,
                        flags_json,
                        keywords_json,
                        envelope.has_attachment as i64,
                    ],
                    |row| row.get(0),
                )?;
                // Index metadata now so search works before any body is
                // fetched; a later body index replaces this row and keeps it.
                refresh_fts_metadata(
                    &tx,
                    rowid,
                    &envelope.subject,
                    &address_text(&from_json),
                    &address_text(&to_json),
                )?;
            }
        }
        crate::crash_point("envelopes-before-commit");
        tx.commit()?;
        Ok(envelopes.len() as u32)
    }

    /// Replace the flag set of a known message. Returns false when the
    /// message is unknown OR the flags were already as given (the write
    /// is skipped in that case, keeping sync stats meaningful).
    pub fn update_flags(&self, folder_id: &str, server_uid: u32, flags: &[Flag]) -> Result<bool> {
        let conn = self.conn()?;
        let flags_json =
            serde_json::to_string(flags).map_err(|e| Error::Backend(format!("flags json: {e}")))?;
        let n = conn.execute(
            "UPDATE messages SET flags_json = ?3
             WHERE folder_id = ?1 AND server_uid = ?2 AND flags_json != ?3",
            params![folder_id, server_uid as i64, flags_json],
        )?;
        Ok(n > 0)
    }

    /// Apply a same-folder flag batch in one transaction: partial batches
    /// are never visible.
    pub fn update_flags_batch(&self, folder_id: &str, updates: &[(u32, Vec<Flag>)]) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for (server_uid, flags) in updates {
            let flags_json = serde_json::to_string(flags)
                .map_err(|e| Error::Backend(format!("flags json: {e}")))?;
            tx.execute(
                "UPDATE messages SET flags_json = ?3
                 WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, *server_uid as i64, flags_json],
            )?;
        }
        crate::crash_point("flags-before-commit");
        tx.commit()?;
        Ok(())
    }

    /// Flag sets of the messages in a folder that are not `\Seen`, oldest
    /// server UID first. Feeds a folder-wide mark-read without paging.
    pub fn unseen_flags(&self, folder_id: &str) -> Result<Vec<(u32, Vec<Flag>)>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT server_uid, flags_json FROM messages
              WHERE folder_id = ?1 AND flags_json NOT LIKE '%\"Seen\"%'
              ORDER BY server_uid ASC",
        )?;
        let rows = stmt.query_map(params![folder_id], |row| {
            Ok((row.get::<_, i64>(0)? as u32, row.get::<_, String>(1)?))
        })?;
        let mut unseen = Vec::new();
        for row in rows {
            let (server_uid, flags_json) = row?;
            unseen.push((
                server_uid,
                serde_json::from_str(&flags_json).unwrap_or_default(),
            ));
        }
        Ok(unseen)
    }

    /// Apply a same-folder keyword batch in one transaction: partial batches
    /// are never visible.
    pub fn update_keywords_batch(
        &self,
        folder_id: &str,
        updates: &[(u32, Vec<String>)],
    ) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for (server_uid, keywords) in updates {
            let keywords_json = serde_json::to_string(keywords)
                .map_err(|e| Error::Backend(format!("keywords json: {e}")))?;
            tx.execute(
                "UPDATE messages SET keywords_json = ?3
                 WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, *server_uid as i64, keywords_json],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Apply a flag (and optional keyword) change and queue its outbox op in
    /// one transaction, so a crash can never leave a changed message without
    /// its replay entry.
    pub fn update_flags_with_outbox(
        &self,
        account_id: &str,
        folder_id: &str,
        mailbox: &str,
        server_uid: u32,
        flags: &[Flag],
        keywords: Option<&[String]>,
    ) -> Result<i64> {
        let mut conn = self.conn()?;
        let flags_json =
            serde_json::to_string(flags).map_err(|e| Error::Backend(format!("flags json: {e}")))?;
        let op = OutboxOp::StoreFlags {
            mailbox: mailbox.to_string(),
            server_uid,
            flags: flags.to_vec(),
            keywords: keywords.map(|keywords| keywords.to_vec()),
        };
        let op_json = serde_json::to_string(&op)
            .map_err(|e| Error::Backend(format!("outbox op json: {e}")))?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE messages SET flags_json = ?3
             WHERE folder_id = ?1 AND server_uid = ?2",
            params![folder_id, server_uid as i64, flags_json],
        )?;
        if let Some(keywords) = keywords {
            let keywords_json = serde_json::to_string(keywords)
                .map_err(|e| Error::Backend(format!("keywords json: {e}")))?;
            tx.execute(
                "UPDATE messages SET keywords_json = ?3
                 WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64, keywords_json],
            )?;
        }
        tx.execute(
            "INSERT INTO outbox (account_id, op_json, created_at)
             VALUES (?1, ?2, unixepoch())",
            params![account_id, op_json],
        )?;
        let id = tx.last_insert_rowid();
        crate::crash_point("flags-outbox-before-commit");
        tx.commit()?;
        Ok(id)
    }

    /// Apply flag changes for many messages and queue their outbox replays in
    /// one transaction, so a folder-wide offline action cannot leave changed
    /// messages without replay entries or emit one event per message.
    pub fn update_flags_batch_with_outbox(
        &self,
        account_id: &str,
        folder_id: &str,
        mailbox: &str,
        updates: &[(u32, Vec<Flag>)],
    ) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for (server_uid, flags) in updates {
            let flags_json = serde_json::to_string(flags)
                .map_err(|e| Error::Backend(format!("flags json: {e}")))?;
            tx.execute(
                "UPDATE messages SET flags_json = ?3
                 WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, *server_uid as i64, flags_json],
            )?;
            let op = OutboxOp::StoreFlags {
                mailbox: mailbox.to_string(),
                server_uid: *server_uid,
                flags: flags.clone(),
                keywords: None,
            };
            let op_json = serde_json::to_string(&op)
                .map_err(|e| Error::Backend(format!("outbox op json: {e}")))?;
            tx.execute(
                "INSERT INTO outbox (account_id, op_json, created_at)
                 VALUES (?1, ?2, unixepoch())",
                params![account_id, op_json],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Replace user-defined IMAP keywords for one message.
    pub fn update_keywords(
        &self,
        folder_id: &str,
        server_uid: u32,
        keywords: &[String],
    ) -> Result<bool> {
        let conn = self.conn()?;
        let keywords_json = serde_json::to_string(keywords)
            .map_err(|e| Error::Backend(format!("keywords json: {e}")))?;
        let n = conn.execute(
            "UPDATE messages SET keywords_json = ?3
             WHERE folder_id = ?1 AND server_uid = ?2 AND keywords_json != ?3",
            params![folder_id, server_uid as i64, keywords_json],
        )?;
        Ok(n > 0)
    }

    /// Delete a message by server UID (expunge/move-away events).
    pub fn delete_message_by_uid(&self, folder_id: &str, server_uid: u32) -> Result<bool> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM messages_fts WHERE rowid IN
               (SELECT rowid FROM messages WHERE folder_id = ?1 AND server_uid = ?2)",
            params![folder_id, server_uid as i64],
        )?;
        let n = conn.execute(
            "DELETE FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
            params![folder_id, server_uid as i64],
        )?;
        Ok(n > 0)
    }

    /// Delete a same-folder UID batch in one transaction: partial batches
    /// are never visible.
    pub fn delete_messages_by_uids(&self, folder_id: &str, server_uids: &[u32]) -> Result<u32> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let mut deleted = 0u32;
        for server_uid in server_uids {
            tx.execute(
                "DELETE FROM messages_fts WHERE rowid IN
                   (SELECT rowid FROM messages WHERE folder_id = ?1 AND server_uid = ?2)",
                params![folder_id, *server_uid as i64],
            )?;
            deleted += tx.execute(
                "DELETE FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, *server_uid as i64],
            )? as u32;
        }
        tx.commit()?;
        Ok(deleted)
    }

    /// Flush the WAL on shutdown so the next launch finds a checkpointed
    /// database and skips the integrity scan. A busy checkpoint (a reader still
    /// holding a snapshot) is retried briefly instead of being ignored.
    pub fn shutdown_flush(&self) -> Result<()> {
        let conn = self.conn()?;
        let mut last = (0i64, 0i64);
        for attempt in 0..20 {
            let (busy, log, checkpointed): (i64, i64, i64) =
                conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?;
            if busy == 0 {
                return Ok(());
            }
            last = (log, checkpointed);
            if attempt < 19 {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        Err(Error::Backend(format!(
            "WAL checkpoint stayed busy ({} of {} frames checkpointed)",
            last.1, last.0
        )))
    }

    /// Highest server UID stored for a folder (0 when empty).
    pub fn max_server_uid(&self, folder_id: &str) -> Result<u32> {
        let conn = self.conn()?;
        let max: Option<i64> = conn.query_row(
            "SELECT MAX(server_uid) FROM messages WHERE folder_id = ?1",
            params![folder_id],
            |r| r.get(0),
        )?;
        Ok(max.unwrap_or(0) as u32)
    }

    /// All server UIDs currently stored for a folder, in ascending order.
    pub fn message_uids(&self, folder_id: &str) -> Result<Vec<u32>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT server_uid FROM messages
             WHERE folder_id = ?1 ORDER BY server_uid ASC",
        )?;
        let rows = stmt.query_map(params![folder_id], |row| row.get::<_, i64>(0))?;
        rows.map(|row| row.map(|uid| uid as u32).map_err(Into::into))
            .collect()
    }

    /// All cached messages in a folder as `(server_uid, id)` for a rule pass.
    pub fn folder_message_ids(&self, folder_id: &str) -> Result<Vec<(u32, String)>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT server_uid, id FROM messages
             WHERE folder_id = ?1 ORDER BY server_uid ASC",
        )?;
        let rows = stmt.query_map(params![folder_id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (uid, id) = row?;
            out.push((uid as u32, id));
        }
        Ok(out)
    }

    /// Expand a logical special-use folder into its physical source folders.
    pub fn folder_source_ids(&self, folder_id: &str) -> Result<Vec<String>> {
        let conn = self.conn()?;
        let Some((account_id, role)) = conn
            .query_row(
                "SELECT account_id, role FROM folders WHERE id = ?1",
                params![folder_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
        else {
            return Ok(Vec::new());
        };

        if role != MailboxRole::Sent.as_str() {
            return Ok(vec![folder_id.to_string()]);
        }

        let mut stmt = conn.prepare(
            "SELECT id FROM folders
              WHERE account_id = ?1 AND role = ?2
              ORDER BY name",
        )?;
        let rows = stmt.query_map(params![account_id, role], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<String>>>()
            .map_err(Into::into)
    }

    /// Page envelopes from one local folder, newest first by server-received
    /// date, with rowid only providing deterministic ordering for ties.
    pub fn list_envelopes(
        &self,
        folder_id: &str,
        page: u32,
        page_size: u32,
    ) -> Result<Vec<Envelope>> {
        self.list_envelopes_in_folders(&[folder_id.to_string()], page, page_size, false)
    }

    /// Page envelopes from multiple physical folders as one logical view.
    ///
    /// The scan stops once the requested page is covered. Provider labels are
    /// separate IMAP rows, so copies that sort outside the window are hydrated
    /// by logical identity before the page is sliced; one logical message
    /// never occupies several page slots.
    ///
    /// When `unread_only` is true, filter after logical dedupe (unread if any
    /// retained copy lacks Seen) and before skip/take, so label copies keep
    /// their merged `sources`.
    pub fn list_envelopes_in_folders(
        &self,
        folder_ids: &[String],
        page: u32,
        page_size: u32,
        unread_only: bool,
    ) -> Result<Vec<Envelope>> {
        if folder_ids.is_empty() || page_size == 0 {
            return Ok(Vec::new());
        }

        let conn = self.conn()?;
        // Every chunk of one page must see the same snapshot; otherwise a
        // cross-process write between chunks could shift LIMIT/OFFSET.
        let tx = conn.unchecked_transaction()?;
        let page = page.max(1) as usize;
        let page_size = page_size as usize;
        let start = (page - 1).saturating_mul(page_size);
        let target = start.saturating_add(page_size);

        // Scan only far enough to fill the requested page. Copies that sort
        // after the window (provider labels can carry different timestamps)
        // are hydrated by logical identity below, so sources and the merged
        // Seen state stay complete without reading the whole folder.
        let mut candidates: Vec<(String, Envelope)> = Vec::new();
        let mut groups: HashMap<String, Vec<usize>> = HashMap::new();
        let mut claimed_mailboxes: HashMap<String, HashSet<String>> = HashMap::new();
        let mut consumed_sources: HashSet<(String, u32)> = HashSet::new();
        let mut scanner = EnvelopeScanner::new(
            &tx,
            folder_ids,
            (target / folder_ids.len()).saturating_add(1),
            unread_only,
        );
        // Copy hydration accumulates across chunks so deep pages never repeat
        // the same folder-wide lookups.
        let mut copies_by_key: HashMap<String, Vec<(String, Envelope)>> = HashMap::new();
        let mut loaded_message_ids: HashSet<String> = HashSet::new();
        let mut loaded_sizes: HashSet<u32> = HashSet::new();

        loop {
            // Read only what the page still needs; when an unread filter
            // consumed the window, keep scanning in small batches.
            let limit = if candidates.len() >= target {
                64
            } else {
                target
                    .saturating_sub(candidates.len())
                    .clamp(1, ENVELOPE_SCAN_CHUNK)
            };
            let mut chunk = Vec::with_capacity(limit);
            for _ in 0..limit {
                match scanner.next()? {
                    Some(row) => chunk.push(row),
                    None => break,
                }
            }
            if chunk.is_empty() {
                break;
            }

            // One indexed lookup covers every candidate in this chunk; label
            // copies outside the window arrive with it.
            let chunk_ids = chunk
                .iter()
                .filter_map(|row| normalized_message_id(&row.envelope))
                .collect::<Vec<_>>();
            let chunk_sizes = chunk
                .iter()
                .filter(|row| normalized_message_id(&row.envelope).is_none())
                .map(|row| row.envelope.size)
                .collect::<Vec<_>>();
            load_copies_into(
                &tx,
                &chunk_ids,
                &chunk_sizes,
                &mut loaded_message_ids,
                &mut loaded_sizes,
                &mut copies_by_key,
            )?;

            for row in chunk {
                let account_id = row.account_id;
                let envelope = row.envelope;
                let Some(uid) = envelope.server_uid else {
                    continue;
                };
                let source = (envelope.mailbox_id.clone(), uid);
                if consumed_sources.contains(&source) {
                    continue;
                }
                let mailbox_id = envelope.mailbox_id.clone();
                let key = envelope.logical_id(&account_id);
                let existing = groups.get(&key).and_then(|indices| {
                    indices.iter().copied().find(|index| {
                        !candidates[*index]
                            .1
                            .sources
                            .iter()
                            .any(|source| source.mailbox_id == mailbox_id)
                    })
                });
                if let Some(index) = existing {
                    merge_envelope_sources(&mut candidates[index].1, envelope);
                    claimed_mailboxes.entry(key).or_default().insert(mailbox_id);
                    consumed_sources.insert(source);
                    continue;
                }

                let mut candidate = envelope;
                let mut claimed = claimed_mailboxes.remove(&key).unwrap_or_default();
                let copies = copies_by_key.get(&key).map(Vec::as_slice);
                hydrate_logical_candidate(folder_ids, &key, &mut candidate, &mut claimed, copies)?;
                for source in &candidate.sources {
                    consumed_sources.insert((source.mailbox_id.clone(), source.server_uid));
                }
                claimed_mailboxes.insert(key.clone(), claimed);
                let index = candidates.len();
                candidates.push((account_id, candidate));
                groups.entry(key).or_default().push(index);
            }

            let ready = if unread_only {
                candidates
                    .iter()
                    .filter(|(_, envelope)| !envelope.flags.contains(&Flag::Seen))
                    .count()
            } else {
                candidates.len()
            };
            if ready >= target {
                break;
            }
        }

        let mut logical = candidates.into_iter().map(|(_, envelope)| envelope);
        let page = if unread_only {
            logical
                .filter(|envelope| !envelope.flags.contains(&Flag::Seen))
                .skip(start)
                .take(page_size)
                .collect()
        } else {
            logical.by_ref().skip(start).take(page_size).collect()
        };
        tx.commit()?;
        Ok(page)
    }

    /// Bound the parsed-display cache: drop rows older than `max_age_days`
    /// (by message received time, falling back to cache time), then keep only
    /// the newest `max_rows`. `message_cache` is a pure cache — blobs, FTS,
    /// and envelope rows are untouched. Returns the number of rows deleted.
    pub fn evict_display_cache(&self, max_rows: u32, max_age_days: u32) -> Result<u32> {
        let conn = self.conn()?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| Error::Backend(format!("system clock before Unix epoch: {error}")))?
            .as_secs() as i64;
        let cutoff = now - i64::from(max_age_days) * 24 * 60 * 60;
        let aged = conn.execute(
            "DELETE FROM message_cache WHERE message_id IN (
                 SELECT c.message_id FROM message_cache c
                 JOIN messages m ON m.id = c.message_id
                 WHERE COALESCE(m.received_at, c.cached_at) < ?1)",
            params![cutoff],
        )?;
        let capped = conn.execute(
            "DELETE FROM message_cache WHERE message_id IN (
                 SELECT c.message_id FROM message_cache c
                 JOIN messages m ON m.id = c.message_id
                 ORDER BY COALESCE(m.received_at, c.cached_at) DESC
                 LIMIT -1 OFFSET ?1)",
            params![max_rows],
        )?;
        Ok((aged + capped) as u32)
    }

    /// List recent messages whose display data is not cached locally.
    ///
    /// The received timestamp is populated from the normalized message date
    /// during envelope sync and persisted separately so this query stays
    /// indexed and does not need to parse RFC 822 dates on every sync cycle.
    pub fn recent_uncached_messages(
        &self,
        account_id: &str,
        since: i64,
        limit: u32,
        prefer_folder_id: Option<&str>,
    ) -> Result<Vec<PrefetchCandidate>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, f.name
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
               LEFT JOIN message_cache c ON c.message_id = m.id
              WHERE f.account_id = ?1
                AND m.received_at >= ?2
                AND m.blob_hash IS NULL
                AND c.message_id IS NULL
             ORDER BY
               CASE
                 WHEN ?3 IS NOT NULL AND m.folder_id = ?3 THEN 0
                 WHEN f.role = 'inbox' THEN 1
                 WHEN f.role IN ('sent', 'drafts', 'archive') THEN 2
                 ELSE 3
               END,
               m.received_at DESC, m.rowid DESC
              LIMIT ?4",
        )?;
        let rows = stmt.query_map(
            params![account_id, since, prefer_folder_id, limit as i64],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, Option<i64>>(9)?,
                    r.get::<_, i64>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, String>(12)?,
                    r.get::<_, i64>(13)?,
                    r.get::<_, String>(14)?,
                ))
            },
        )?;
        let mut candidates = Vec::new();
        for row in rows {
            let (
                id,
                mailbox_id,
                uid,
                message_id,
                thread_id,
                subject,
                from_json,
                to_json,
                date,
                received_at,
                size,
                flags_json,
                keywords_json,
                has_attachment,
                mailbox,
            ) = row?;
            candidates.push(PrefetchCandidate {
                envelope: Envelope {
                    id,
                    mailbox_id: mailbox_id.clone(),
                    subject,
                    from: serde_json::from_str(&from_json).unwrap_or_default(),
                    to: serde_json::from_str(&to_json).unwrap_or_default(),
                    date,
                    received_at,
                    flags: serde_json::from_str(&flags_json).unwrap_or_default(),
                    keywords: serde_json::from_str(&keywords_json).unwrap_or_default(),
                    has_attachment: has_attachment != 0,
                    size: size as u32,
                    server_uid: Some(uid as u32),
                    message_id,
                    thread_id,
                    sources: vec![EnvelopeSource {
                        mailbox_id,
                        server_uid: uid as u32,
                    }],
                },
                mailbox,
            });
        }
        Ok(candidates)
    }

    /// Look up one envelope using the folder/UID unique index.
    pub fn get_envelope(&self, folder_id: &str, server_uid: u32) -> Result<Option<Envelope>> {
        let conn = self.conn()?;
        let row = conn
            .query_row(
                "SELECT id, message_id, thread_id, subject, from_json, to_json, date,
                        received_at, size, flags_json, keywords_json, has_attachment
                   FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, Option<i64>>(7)?,
                        r.get::<_, i64>(8)?,
                        r.get::<_, String>(9)?,
                        r.get::<_, String>(10)?,
                        r.get::<_, i64>(11)?,
                    ))
                },
            )
            .optional()?;

        Ok(row.map(
            |(
                id,
                message_id,
                thread_id,
                subject,
                from_json,
                to_json,
                date,
                received_at,
                size,
                flags_json,
                keywords_json,
                has_attachment,
            )| Envelope {
                id,
                mailbox_id: folder_id.to_string(),
                subject,
                from: serde_json::from_str(&from_json).unwrap_or_default(),
                to: serde_json::from_str(&to_json).unwrap_or_default(),
                date,
                received_at,
                flags: serde_json::from_str(&flags_json).unwrap_or_default(),
                keywords: serde_json::from_str(&keywords_json).unwrap_or_default(),
                has_attachment: has_attachment != 0,
                size: size as u32,
                server_uid: Some(server_uid),
                message_id,
                thread_id,
                sources: vec![EnvelopeSource {
                    mailbox_id: folder_id.to_string(),
                    server_uid,
                }],
            },
        ))
    }

    /// Load one logical envelope from its physical folder/UID references.
    /// Missing references are ignored because a provider may expunge one
    /// label between the list and the open operation.
    pub fn get_envelope_from_sources(
        &self,
        sources: &[EnvelopeSource],
    ) -> Result<Option<Envelope>> {
        let mut logical = None;
        for source in sources {
            let Some(envelope) = self.get_envelope(&source.mailbox_id, source.server_uid)? else {
                continue;
            };
            if let Some(existing) = logical.as_mut() {
                merge_envelope_sources(existing, envelope);
            } else {
                logical = Some(envelope);
            }
        }
        Ok(logical)
    }

    /// Page all account Inbox folders as one local view.
    pub fn list_unified_inbox(
        &self,
        page: u32,
        page_size: u32,
        unread_only: bool,
    ) -> Result<Vec<Envelope>> {
        if page_size == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT id FROM folders WHERE role = 'inbox'")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let folder_ids = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        drop(conn);
        self.list_envelopes_in_folders(&folder_ids, page, page_size, unread_only)
    }

    /// Record the blob hash of a fetched body and index the message in FTS.
    pub fn set_body(
        &self,
        folder_id: &str,
        server_uid: u32,
        blob_hash: &str,
        body_text: &str,
    ) -> Result<()> {
        let conn = self.conn()?;
        let rowid: Option<i64> = conn
            .query_row(
                "SELECT rowid FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |r| r.get(0),
            )
            .optional()?;
        let Some(rowid) = rowid else {
            return Err(Error::Backend(format!(
                "message uid {server_uid} not found in folder {folder_id}"
            )));
        };
        conn.execute(
            "UPDATE messages SET blob_hash = ?1, indexed_at = unixepoch() WHERE rowid = ?2",
            params![blob_hash, rowid],
        )?;
        // Reindex: replace any stale FTS row, then index metadata + body.
        conn.execute("DELETE FROM messages_fts WHERE rowid = ?1", params![rowid])?;
        let (subject, from_json, to_json): (String, String, String) = conn.query_row(
            "SELECT subject, from_json, to_json FROM messages WHERE rowid = ?1",
            params![rowid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let from_text = address_text(&from_json);
        let to_text = address_text(&to_json);
        conn.execute(
            "INSERT INTO messages_fts (rowid, subject, from_text, to_text, body)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![rowid, subject, from_text, to_text, body_text],
        )?;
        Ok(())
    }

    /// Atomically persist a fetched body, its FTS row, parsed MIME cache, and
    /// derived threading/attachment metadata.
    pub fn set_body_and_cache(
        &self,
        folder_id: &str,
        server_uid: u32,
        blob_hash: &str,
        parsed: &ParsedMessage,
        thread_id: &str,
    ) -> Result<()> {
        let parsed_json = serde_json::to_string(parsed)
            .map_err(|error| Error::Backend(format!("parsed message json: {error}")))?;
        let body_text = crate::message::body_text_for_index(parsed);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let rowid: Option<i64> = tx
            .query_row(
                "SELECT rowid FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |row| row.get(0),
            )
            .optional()?;
        let Some(rowid) = rowid else {
            return Err(Error::Backend(format!(
                "message uid {server_uid} not found in folder {folder_id}"
            )));
        };
        tx.execute(
            "UPDATE messages SET blob_hash = ?1, indexed_at = unixepoch(),
                                has_attachment = ?2, thread_id = ?3
              WHERE rowid = ?4",
            params![
                blob_hash,
                (!parsed.attachments.is_empty()) as i64,
                thread_id,
                rowid
            ],
        )?;
        tx.execute("DELETE FROM messages_fts WHERE rowid = ?1", params![rowid])?;
        let (subject, from_json, to_json): (String, String, String) = tx.query_row(
            "SELECT subject, from_json, to_json FROM messages WHERE rowid = ?1",
            params![rowid],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        tx.execute(
            "INSERT INTO messages_fts (rowid, subject, from_text, to_text, body)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                rowid,
                subject,
                address_text(&from_json),
                address_text(&to_json),
                body_text
            ],
        )?;
        let message_id: String = tx.query_row(
            "SELECT id FROM messages WHERE rowid = ?1",
            params![rowid],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO message_cache (message_id, parsed_json, cached_at)
             VALUES (?1, ?2, unixepoch())
             ON CONFLICT(message_id) DO UPDATE SET
               parsed_json = excluded.parsed_json,
               cached_at = excluded.cached_at",
            params![message_id, parsed_json],
        )?;
        crate::crash_point("body-before-commit");
        tx.commit()?;
        Ok(())
    }

    /// Cache the normalized parsed representation for a fetched message.
    pub fn set_parsed_message(
        &self,
        folder_id: &str,
        server_uid: u32,
        parsed: &ParsedMessage,
    ) -> Result<()> {
        let parsed_json = serde_json::to_string(parsed)
            .map_err(|error| Error::Backend(format!("parsed message json: {error}")))?;
        let conn = self.conn()?;
        let message_id: String = conn
            .query_row(
                "SELECT id FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| {
                Error::Backend(format!(
                    "message uid {server_uid} not found in folder {folder_id}"
                ))
            })?;
        conn.execute(
            "INSERT INTO message_cache (message_id, parsed_json, cached_at)
             VALUES (?1, ?2, unixepoch())
             ON CONFLICT(message_id) DO UPDATE SET
               parsed_json = excluded.parsed_json,
               cached_at = excluded.cached_at",
            params![message_id, parsed_json],
        )?;
        Ok(())
    }

    /// Cache display-only MIME data and index its available text without
    /// claiming that a complete RFC 822 blob exists locally.
    pub fn set_parsed_message_and_index(
        &self,
        folder_id: &str,
        server_uid: u32,
        parsed: &ParsedMessage,
        thread_id: &str,
    ) -> Result<()> {
        let parsed_json = serde_json::to_string(parsed)
            .map_err(|error| Error::Backend(format!("parsed message json: {error}")))?;
        let body_text = crate::message::body_text_for_index(parsed);
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let rowid: Option<i64> = tx
            .query_row(
                "SELECT rowid FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |row| row.get(0),
            )
            .optional()?;
        let Some(rowid) = rowid else {
            return Err(Error::Backend(format!(
                "message uid {server_uid} not found in folder {folder_id}"
            )));
        };
        tx.execute(
            "UPDATE messages SET has_attachment = ?1, thread_id = ?2,
                                indexed_at = unixepoch()
              WHERE rowid = ?3",
            params![(!parsed.attachments.is_empty()) as i64, thread_id, rowid],
        )?;
        tx.execute("DELETE FROM messages_fts WHERE rowid = ?1", params![rowid])?;
        let (subject, from_json, to_json): (String, String, String) = tx.query_row(
            "SELECT subject, from_json, to_json FROM messages WHERE rowid = ?1",
            params![rowid],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        tx.execute(
            "INSERT INTO messages_fts (rowid, subject, from_text, to_text, body)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                rowid,
                subject,
                address_text(&from_json),
                address_text(&to_json),
                body_text
            ],
        )?;
        let message_id: String = tx.query_row(
            "SELECT id FROM messages WHERE rowid = ?1",
            params![rowid],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO message_cache (message_id, parsed_json, cached_at)
             VALUES (?1, ?2, unixepoch())
             ON CONFLICT(message_id) DO UPDATE SET
               parsed_json = excluded.parsed_json,
               cached_at = excluded.cached_at",
            params![message_id, parsed_json],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Read cached normalized message data without touching the blob store.
    pub fn parsed_message(
        &self,
        folder_id: &str,
        server_uid: u32,
    ) -> Result<Option<ParsedMessage>> {
        let conn = self.conn()?;
        let json: Option<String> = conn
            .query_row(
                "SELECT c.parsed_json
                   FROM message_cache c
                   JOIN messages m ON m.id = c.message_id
                  WHERE m.folder_id = ?1 AND m.server_uid = ?2",
                params![folder_id, server_uid as i64],
                |row| row.get(0),
            )
            .optional()?;
        json.map(|value| {
            serde_json::from_str(&value)
                .map_err(|error| Error::Backend(format!("parsed message cache: {error}")))
        })
        .transpose()
    }

    /// Read cached display data from any physical copy of the same logical
    /// message before a caller falls back to the network. Copies in the same
    /// physical folder are intentionally excluded because duplicate Message-ID
    /// rows in one folder are not safe to merge.
    pub fn parsed_message_for_logical_message(
        &self,
        folder_id: &str,
        server_uid: u32,
    ) -> Result<Option<ParsedMessage>> {
        if let Some(parsed) = self.parsed_message(folder_id, server_uid)? {
            return Ok(Some(parsed));
        }
        let conn = self.conn()?;
        let identity: Option<LogicalCacheIdentity> = conn
            .query_row(
                "SELECT f.account_id, m.message_id, m.subject, m.from_json, m.to_json,
                        m.date, m.size
                   FROM messages m
                   JOIN folders f ON f.id = m.folder_id
                  WHERE m.folder_id = ?1 AND m.server_uid = ?2",
                params![folder_id, server_uid as i64],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .optional()?;
        let Some((account_id, message_id, subject, from_json, to_json, date, size)) = identity
        else {
            return Ok(None);
        };

        let json: Option<String> = conn
            .query_row(
                "SELECT c.parsed_json
                   FROM message_cache c
                   JOIN messages m ON m.id = c.message_id
                   JOIN folders f ON f.id = m.folder_id
                  WHERE f.account_id = ?1
                    AND m.folder_id != ?2
                    AND (
                        (?3 IS NOT NULL AND m.message_id = ?3 AND m.subject = ?4
                         AND m.from_json = ?5 AND m.to_json = ?6 AND m.size = ?7)
                        OR
                        (?3 IS NULL AND m.subject = ?4 AND m.from_json = ?5
                         AND m.to_json = ?6 AND m.date IS ?8 AND m.size = ?7)
                    )
                  ORDER BY c.cached_at DESC
                  LIMIT 1",
                params![
                    account_id, folder_id, message_id, subject, from_json, to_json, size, date,
                ],
                |row| row.get(0),
            )
            .optional()?;
        json.map(|value| {
            serde_json::from_str(&value)
                .map_err(|error| Error::Backend(format!("parsed message cache: {error}")))
        })
        .transpose()
    }

    /// Reflect parsed MIME metadata in the envelope list without changing
    /// server-owned flags or the cached body.
    pub fn set_has_attachment(
        &self,
        folder_id: &str,
        server_uid: u32,
        has_attachment: bool,
    ) -> Result<()> {
        self.conn()?.execute(
            "UPDATE messages SET has_attachment = ?3
              WHERE folder_id = ?1 AND server_uid = ?2",
            params![folder_id, server_uid as i64, has_attachment as i64],
        )?;
        Ok(())
    }

    /// Blob hash of a message body, if fetched.
    pub fn blob_hash(&self, folder_id: &str, server_uid: u32) -> Result<Option<String>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT blob_hash FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |r| r.get(0),
            )
            .optional()?
            .flatten())
    }

    /// Set the computed thread id of a message.
    pub fn set_thread_id(&self, message_uuid: &str, thread_id: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE messages SET thread_id = ?2 WHERE id = ?1",
            params![message_uuid, thread_id],
        )?;
        Ok(())
    }

    /// Look up the app-owned UUID of a message by (folder, server_uid).
    pub fn message_uuid(&self, folder_id: &str, server_uid: u32) -> Result<Option<(String,)>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT id FROM messages WHERE folder_id = ?1 AND server_uid = ?2",
                params![folder_id, server_uid as i64],
                |r| Ok((r.get::<_, String>(0)?,)),
            )
            .optional()?)
    }

    /// Search envelope metadata plus indexed bodies with lightweight
    /// `field:value` filters.
    pub fn search(&self, query: &str, limit: u32) -> Result<Vec<Envelope>> {
        self.search_page(query, 1, limit)
    }

    /// `Rule` mode differs from user search in one way: a bare token never
    /// matches body text, because new arrivals have no indexed body yet.
    /// Field filters (`from:`, `subject:`, `to:`) are identical in both modes.
    fn search_where_mode(query: &str, mode: SearchMode) -> (String, Vec<Value>) {
        let mut sql = String::new();
        let mut values = Vec::<Value>::new();
        for token in query.split_whitespace() {
            let (field, value) = token.split_once(':').unwrap_or(("", token));
            let like = || Value::Text(like_pattern(value));
            match field.to_ascii_lowercase().as_str() {
                // Metadata and bodies share one FTS index, so these filters
                // use prefix queries instead of scanning the message table.
                "from" if !value.is_empty() => {
                    sql.push_str(
                        " AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)",
                    );
                    values.push(Value::Text(fts_prefix_query(Some("from_text"), value)));
                }
                "to" if !value.is_empty() => {
                    sql.push_str(
                        " AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)",
                    );
                    values.push(Value::Text(fts_prefix_query(Some("to_text"), value)));
                }
                "subject" if !value.is_empty() => {
                    sql.push_str(
                        " AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)",
                    );
                    values.push(Value::Text(fts_prefix_query(Some("subject"), value)));
                }
                // A bare `from:`/`to:`/`subject:` matches everything, as the
                // old empty LIKE pattern did.
                "from" | "to" | "subject" => {}
                "label" | "tag" => {
                    sql.push_str(" AND m.keywords_json LIKE ? ESCAPE '\\'");
                    values.push(like());
                }
                "account" => {
                    sql.push_str(" AND (a.name LIKE ? ESCAPE '\\' OR a.email LIKE ? ESCAPE '\\')");
                    values.push(like());
                    values.push(like());
                }
                "folder" => {
                    sql.push_str(" AND f.name LIKE ? ESCAPE '\\'");
                    values.push(like());
                }
                "is" if value.eq_ignore_ascii_case("unread") => {
                    sql.push_str(" AND m.flags_json NOT LIKE '%\"Seen\"%'");
                }
                "is" if value.eq_ignore_ascii_case("read") => {
                    sql.push_str(" AND m.flags_json LIKE '%\"Seen\"%'");
                }
                "is" if value.eq_ignore_ascii_case("starred") => {
                    sql.push_str(" AND m.flags_json LIKE '%\"Flagged\"%'");
                }
                "has" if value.eq_ignore_ascii_case("attachment") => {
                    sql.push_str(" AND m.has_attachment = 1");
                }
                _ => {
                    sql.push_str(
                        " AND m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)",
                    );
                    values.push(Value::Text(match mode {
                        SearchMode::Page => fts_prefix_query(None, token),
                        SearchMode::Rule => fts_prefix_query_metadata(token),
                    }));
                }
            }
        }
        (sql, values)
    }

    /// Count every message the search query matches (same clauses as
    /// `search_page`, no pagination).
    pub fn search_count(&self, query: &str) -> Result<u32> {
        self.search_count_mode(query, SearchMode::Page)
    }

    fn search_count_mode(&self, query: &str, mode: SearchMode) -> Result<u32> {
        let conn = self.conn()?;
        let (clauses, values) = Self::search_where_mode(query, mode);
        let sql = format!(
            "SELECT COUNT(*)
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
               JOIN accounts a ON a.id = f.account_id
              WHERE 1 = 1{clauses}"
        );
        let count: i64 = conn.query_row(&sql, params_from_iter(values), |row| row.get(0))?;
        u32::try_from(count).map_err(|_| Error::Backend("search count exceeds u32".into()))
    }

    /// Search one page of envelope metadata plus indexed bodies.
    pub fn search_page(&self, query: &str, page: u32, page_size: u32) -> Result<Vec<Envelope>> {
        self.search_page_mode(query, page, page_size, SearchMode::Page)
    }

    fn search_page_mode(
        &self,
        query: &str,
        page: u32,
        page_size: u32,
        mode: SearchMode,
    ) -> Result<Vec<Envelope>> {
        let conn = self.conn()?;
        let page_size = page_size.max(1);
        let (clauses, values) = Self::search_where_mode(query, mode);
        let mut sql = format!(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, a.id
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
               JOIN accounts a ON a.id = f.account_id
              WHERE 1 = 1{clauses}"
        );
        sql.push_str(" ORDER BY m.received_at DESC, m.rowid DESC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, Option<String>>(8)?,
                r.get::<_, Option<i64>>(9)?,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, String>(12)?,
                r.get::<_, i64>(13)?,
                r.get::<_, String>(14)?,
            ))
        })?;
        let mut physical = Vec::new();
        for row in rows {
            let (
                id,
                folder_id,
                uid,
                message_id,
                thread_id,
                subject,
                from_json,
                to_json,
                date,
                received_at,
                size,
                flags_json,
                keywords_json,
                has_attachment,
                account_id,
            ) = row?;
            physical.push((
                account_id,
                Envelope {
                    id,
                    mailbox_id: folder_id.clone(),
                    subject,
                    from: serde_json::from_str(&from_json).unwrap_or_default(),
                    to: serde_json::from_str(&to_json).unwrap_or_default(),
                    date,
                    received_at,
                    flags: serde_json::from_str(&flags_json).unwrap_or_default(),
                    keywords: serde_json::from_str(&keywords_json).unwrap_or_default(),
                    has_attachment: has_attachment != 0,
                    size: size as u32,
                    server_uid: Some(uid as u32),
                    message_id,
                    thread_id,
                    sources: vec![EnvelopeSource {
                        mailbox_id: folder_id,
                        server_uid: uid as u32,
                    }],
                },
            ));
        }

        let logical = deduplicate_envelopes(physical);
        let offset = page.max(1).saturating_sub(1).saturating_mul(page_size) as usize;
        Ok(logical
            .into_iter()
            .skip(offset)
            .take(page_size as usize)
            .collect())
    }

    pub fn list_saved_searches(&self) -> Result<Vec<SavedSearch>> {
        let conn = self.conn()?;
        let mut stmt =
            conn.prepare("SELECT id, name, query FROM saved_searches ORDER BY created_at, name")?;
        let rows = stmt.query_map([], |row| {
            Ok(SavedSearch {
                id: row.get(0)?,
                name: row.get(1)?,
                query: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn save_search(&self, name: &str, query: &str) -> Result<SavedSearch> {
        let id = uuid::Uuid::now_v7().to_string();
        self.conn()?.execute(
            "INSERT INTO saved_searches (id, name, query, created_at)
             VALUES (?1, ?2, ?3, unixepoch())",
            params![id, name, query],
        )?;
        Ok(SavedSearch {
            id,
            name: name.to_string(),
            query: query.to_string(),
        })
    }

    pub fn delete_saved_search(&self, id: &str) -> Result<()> {
        self.conn()?
            .execute("DELETE FROM saved_searches WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Distinct IMAP keywords with how many local messages carry each one.
    pub fn list_keywords(&self) -> Result<Vec<KeywordCount>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT json_each.value, COUNT(*)
               FROM messages, json_each(messages.keywords_json)
              WHERE json_each.value IS NOT NULL
                AND json_each.value != ''
              GROUP BY json_each.value
              ORDER BY json_each.value COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(KeywordCount {
                name: row.get(0)?,
                count: row.get::<_, i64>(1)? as u32,
            })
        })?;
        let tags = rows.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(tags
            .into_iter()
            .filter(|tag| !is_protocol_keyword(&tag.name))
            .collect())
    }

    /// Preview a rule condition with exactly the compiler the arrival
    /// evaluator uses, so a preview can never count body-only matches that a
    /// new message cannot have.
    pub fn rule_preview(&self, query: &str, limit: u32) -> Result<(u32, Vec<Envelope>)> {
        let total = self.search_count_mode(query, SearchMode::Rule)?;
        let rows = self.search_page_mode(query, 1, limit.clamp(1, 50), SearchMode::Rule)?;
        Ok((total, rows))
    }

    /// Messages from `ids` that match a rule condition. `since` restricts a
    /// bulk pass to the recent window.
    pub fn rule_matching_ids(
        &self,
        query: &str,
        ids: &[String],
        since: Option<i64>,
    ) -> Result<Vec<String>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let (clauses, clauses_values) = Self::search_where_mode(query, SearchMode::Rule);
        let placeholders = vec!["?"; ids.len()].join(", ");
        let mut sql = format!(
            "SELECT m.id
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
               JOIN accounts a ON a.id = f.account_id
              WHERE m.id IN ({placeholders})"
        );
        let mut values = ids
            .iter()
            .map(|id| Value::Text(id.clone()))
            .collect::<Vec<_>>();
        if let Some(since) = since {
            sql.push_str(" AND COALESCE(m.received_at, 0) >= ?");
            values.push(Value::Integer(since));
        }
        sql.push_str(&clauses);
        values.extend(clauses_values);
        let conn = self.conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Server UID to local message id for a page that was just upserted.
    pub fn message_ids_for_uids(
        &self,
        folder_id: &str,
        uids: &[u32],
    ) -> Result<Vec<(u32, String, i64)>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; uids.len()].join(", ");
        let sql = format!(
            "SELECT server_uid, id, COALESCE(received_at, 0)
               FROM messages
              WHERE folder_id = ?1 AND server_uid IN ({placeholders})
              ORDER BY server_uid"
        );
        let mut values = vec![Value::Text(folder_id.to_string())];
        values.extend(uids.iter().map(|uid| Value::Integer(*uid as i64)));
        let conn = self.conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), |row| {
            Ok((
                row.get::<_, i64>(0)? as u32,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Account, server mailbox name, and role for one local folder id.
    pub fn folder_identity(
        &self,
        folder_id: &str,
    ) -> Result<Option<(String, String, MailboxRole)>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT account_id, name, role FROM folders WHERE id = ?1",
                params![folder_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?
                            .parse()
                            .unwrap_or(MailboxRole::Other),
                    ))
                },
            )
            .optional()?)
    }

    // --------------------------------------------------------------
    // Rules
    // --------------------------------------------------------------

    pub fn list_rules(&self) -> Result<Vec<Rule>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, position, enabled, stop, match_query, actions_json,
                    created_at, updated_at
               FROM rules
              ORDER BY position, created_at, id",
        )?;
        let rows = stmt.query_map([], |row| {
            let actions_json: String = row.get(6)?;
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, String>(5)?,
                actions_json,
                row.get::<_, i64>(7)?,
                row.get::<_, i64>(8)?,
            ))
        })?;
        let mut rules = Vec::new();
        for row in rows {
            let (
                id,
                name,
                position,
                enabled,
                stop,
                match_query,
                actions_json,
                created_at,
                updated_at,
            ) = row?;
            let actions: Vec<RuleAction> = serde_json::from_str(&actions_json)
                .map_err(|error| Error::Backend(format!("rule actions json: {error}")))?;
            rules.push(Rule {
                id,
                name,
                position,
                enabled: enabled != 0,
                stop: stop != 0,
                match_query,
                actions,
                created_at,
                updated_at,
            });
        }
        Ok(rules)
    }

    pub fn save_rule(&self, rule: &Rule) -> Result<()> {
        rule.validate()?;
        let conn = self.conn()?;
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM rules WHERE id = ?1)",
            params![rule.id],
            |row| row.get(0),
        )?;
        if !exists {
            let count: i64 = conn.query_row("SELECT COUNT(*) FROM rules", [], |row| row.get(0))?;
            if count >= MAX_RULES as i64 {
                return Err(Error::Config(format!(
                    "at most {MAX_RULES} rules can be saved"
                )));
            }
        }
        let actions_json = serde_json::to_string(&rule.actions)
            .map_err(|error| Error::Backend(format!("rule actions json: {error}")))?;
        conn.execute(
            "INSERT INTO rules
               (id, name, position, enabled, stop, match_query, actions_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               position = excluded.position,
               enabled = excluded.enabled,
               stop = excluded.stop,
               match_query = excluded.match_query,
               actions_json = excluded.actions_json,
               updated_at = excluded.updated_at",
            params![
                rule.id,
                rule.name.trim(),
                rule.position,
                rule.enabled as i64,
                rule.stop as i64,
                rule.match_query.trim(),
                actions_json,
                rule.created_at,
                rule.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn delete_rule(&self, id: &str) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM rules WHERE id = ?1", params![id])?;
        tx.execute(
            "DELETE FROM rule_applications WHERE rule_id = ?1",
            params![id],
        )?;
        // Keep positions contiguous so later inserts never collide.
        let ids = {
            let mut stmt = tx.prepare("SELECT id FROM rules ORDER BY position, created_at, id")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (position, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE rules SET position = ?2 WHERE id = ?1",
                params![id, position as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reorder_rules(&self, ids: &[String]) -> Result<()> {
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        for (position, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE rules SET position = ?2, updated_at = unixepoch() WHERE id = ?1",
                params![id, position as i64],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Whether a filing rule already handled this logical message. The
    /// destination copy inserted after an outbox move must not run the rule a
    /// second time and start a move loop between overlapping rules.
    pub fn rule_applied(&self, rule_id: &str, message_key: &str) -> Result<bool> {
        let conn = self.conn()?;
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM rule_applications
                            WHERE rule_id = ?1 AND message_key = ?2)",
            params![rule_id, message_key],
            |row| row.get(0),
        )?)
    }

    pub fn record_rule_application(&self, rule_id: &str, message_key: &str) -> Result<()> {
        self.conn()?.execute(
            "INSERT OR IGNORE INTO rule_applications (rule_id, message_key, applied_at)
             VALUES (?1, ?2, unixepoch())",
            params![rule_id, message_key],
        )?;
        Ok(())
    }

    pub fn prune_rule_applications(&self, before: i64) -> Result<u32> {
        let deleted = self.conn()?.execute(
            "DELETE FROM rule_applications WHERE applied_at < ?1",
            params![before],
        )?;
        Ok(deleted as u32)
    }

    /// Frequently seen senders and recipients for compose completion, with
    /// outgoing (Sent-To) contacts ranked first so the empty-field suggestion
    /// list behaves like an address book rather than a newsletter index.
    pub fn list_correspondents(&self, limit: u32) -> Result<Vec<Correspondent>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT m.from_json, m.to_json, COALESCE(m.received_at, 0),
                    CASE WHEN f.role = 'sent' THEN 1 ELSE 0 END
               FROM messages m JOIN folders f ON f.id = m.folder_id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)? != 0,
            ))
        })?;
        let mut contacts: HashMap<String, (Option<String>, u32, i64, u32)> = HashMap::new();
        for row in rows {
            let (from_json, to_json, seen_at, sent_folder) = row?;
            for (json, outgoing) in [(from_json, false), (to_json, true)] {
                for address in serde_json::from_str::<Vec<Address>>(&json).unwrap_or_default() {
                    if address.addr.trim().is_empty() {
                        continue;
                    }
                    let key = address.addr.to_ascii_lowercase();
                    let entry =
                        contacts
                            .entry(key)
                            .or_insert((address.name.clone(), 0, seen_at, 0));
                    if entry.0.is_none() && address.name.is_some() {
                        entry.0 = address.name;
                    }
                    entry.1 += 1;
                    entry.2 = entry.2.max(seen_at);
                    if outgoing && sent_folder {
                        entry.3 += 1;
                    }
                }
            }
        }
        let mut contacts: Vec<_> = contacts
            .into_iter()
            .map(
                |(addr, (name, message_count, last_seen, sent_count))| Correspondent {
                    name,
                    addr,
                    message_count,
                    last_seen,
                    sent_count,
                },
            )
            .collect();
        contacts.sort_by(|a, b| {
            b.sent_count
                .cmp(&a.sent_count)
                .then_with(|| b.last_seen.cmp(&a.last_seen))
                .then_with(|| b.message_count.cmp(&a.message_count))
                .then_with(|| a.addr.cmp(&b.addr))
        });
        contacts.truncate(limit as usize);
        Ok(contacts)
    }

    // --------------------------------------------------------------
    // Outbox
    // --------------------------------------------------------------

    pub fn save_draft(&self, id: &str, draft_json: &str) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "INSERT INTO drafts (id, draft_json, updated_at) VALUES (?1, ?2, unixepoch())
             ON CONFLICT(id) DO UPDATE SET draft_json = excluded.draft_json,
                 updated_at = excluded.updated_at",
            params![id, draft_json],
        )?;
        Ok(())
    }

    pub fn load_draft(&self, id: &str) -> Result<Option<String>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT draft_json FROM drafts WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn list_drafts(&self) -> Result<Vec<(String, String)>> {
        let conn = self.conn()?;
        let mut stmt =
            conn.prepare("SELECT id, draft_json FROM drafts ORDER BY updated_at DESC, rowid DESC")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn delete_draft(&self, id: &str) -> Result<()> {
        self.conn()?
            .execute("DELETE FROM drafts WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn draft_remote(&self, id: &str) -> Result<Option<DraftRemote>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT account_id, remote_mailbox, remote_uid, remote_uid_validity
                   FROM drafts
                  WHERE id = ?1 AND account_id IS NOT NULL
                    AND remote_mailbox IS NOT NULL AND remote_uid IS NOT NULL",
                params![id],
                |row| {
                    Ok(DraftRemote {
                        account_id: row.get(0)?,
                        mailbox: row.get(1)?,
                        uid: row.get::<_, i64>(2)? as u32,
                        uid_validity: row.get::<_, Option<i64>>(3)?.map(|value| value as u32),
                    })
                },
            )
            .optional()?)
    }

    /// The local composer row linked to a server draft, if any.
    pub fn draft_by_remote(
        &self,
        account_id: &str,
        mailbox: &str,
        uid: u32,
    ) -> Result<Option<(String, String)>> {
        let conn = self.conn()?;
        Ok(conn
            .query_row(
                "SELECT id, draft_json FROM drafts
                  WHERE account_id = ?1 AND remote_mailbox = ?2 AND remote_uid = ?3",
                params![account_id, mailbox, uid as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    /// Reconcile a composer row linked to one server UID that a Drafts sync
    /// confirmed vanished. Called only for UIDs that were local and are now
    /// absent from the server, so a concurrently uploaded draft that has not
    /// been fetched yet is never mistaken for a deleted one.
    ///
    /// A clean row (snapshot equals the last uploaded hash) is deleted; a row
    /// with local edits is detached from the dead remote and kept.
    pub fn reconcile_vanished_draft(
        &self,
        account_id: &str,
        mailbox: &str,
        uid: u32,
    ) -> Result<DraftReconcile> {
        let conn = self.conn()?;
        let row: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT id, draft_json, remote_hash FROM drafts
                  WHERE account_id = ?1 AND remote_mailbox = ?2 AND remote_uid = ?3",
                params![account_id, mailbox, uid as i64],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((id, json, remote_hash)) = row else {
            return Ok(DraftReconcile::default());
        };
        let clean = remote_hash
            .as_deref()
            .is_some_and(|hash| crate::blob::hex_sha256(json.as_bytes()) == hash);
        let mut result = DraftReconcile::default();
        if clean {
            conn.execute("DELETE FROM drafts WHERE id = ?1", params![id])?;
            result.deleted = 1;
        } else {
            conn.execute(
                "UPDATE drafts SET account_id = NULL, remote_mailbox = NULL,
                    remote_uid = NULL, remote_hash = NULL,
                    remote_uid_validity = NULL WHERE id = ?1",
                params![id],
            )?;
            result.detached = 1;
        }
        Ok(result)
    }

    /// Detach remote links whose UIDVALIDITY generation is no longer current.
    /// Links whose stored generation equals `current_validity` remain valid,
    /// so a draft uploaded just before (or between) syncs is not orphaned. A
    /// missing server generation keeps the conservative detach-everything
    /// behavior. Local drafts are always kept and re-uploaded.
    pub fn detach_remote_drafts(
        &self,
        account_id: &str,
        mailbox: &str,
        current_validity: Option<u32>,
    ) -> Result<u32> {
        let updated = self.conn()?.execute(
            "UPDATE drafts SET account_id = NULL, remote_mailbox = NULL,
                 remote_uid = NULL, remote_hash = NULL,
                 remote_uid_validity = NULL
              WHERE account_id = ?1 AND remote_mailbox = ?2
                AND (?3 IS NULL OR remote_uid_validity IS NULL
                     OR remote_uid_validity != ?3)",
            params![
                account_id,
                mailbox,
                current_validity.map(|value| value as i64)
            ],
        )?;
        Ok(updated as u32)
    }

    pub fn set_draft_remote(
        &self,
        id: &str,
        account_id: &str,
        mailbox: &str,
        uid: u32,
        remote_hash: Option<&str>,
        uid_validity: Option<u32>,
    ) -> Result<()> {
        self.conn()?.execute(
            "UPDATE drafts SET account_id = ?2, remote_mailbox = ?3,
                 remote_uid = ?4, remote_hash = ?5, remote_uid_validity = ?6
              WHERE id = ?1",
            params![
                id,
                account_id,
                mailbox,
                uid as i64,
                remote_hash,
                uid_validity.map(|value| value as i64)
            ],
        )?;
        Ok(())
    }

    /// Atomically remove a successfully-sent queue row and enqueue its Sent
    /// copy. A crash before the commit leaves both (the message may resend,
    /// never silently loses the Sent copy); a crash after leaves neither the
    /// send row nor a missing copy.
    pub fn finish_send_with_append(
        &self,
        account_id: &str,
        entry_id: i64,
        raw_base64: &str,
    ) -> Result<()> {
        let op = OutboxOp::AppendSent {
            raw_base64: raw_base64.to_string(),
        };
        let op_json = serde_json::to_string(&op)
            .map_err(|e| Error::Backend(format!("append-sent op json: {e}")))?;
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO outbox (account_id, op_json, created_at)
             VALUES (?1, ?2, unixepoch())",
            params![account_id, op_json],
        )?;
        tx.execute(
            "DELETE FROM outbox WHERE id = ?1 AND account_id = ?2",
            params![entry_id, account_id],
        )?;
        crate::crash_point("sent-copy-queued-before-commit");
        tx.commit()?;
        Ok(())
    }

    pub fn outbox_add(&self, account_id: &str, op: &OutboxOp) -> Result<i64> {
        let conn = self.conn()?;
        let op_json = serde_json::to_string(op)
            .map_err(|e| Error::Backend(format!("outbox op json: {e}")))?;
        conn.execute(
            "INSERT INTO outbox (account_id, op_json, created_at)
             VALUES (?1, ?2, unixepoch())",
            params![account_id, op_json],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn outbox_list(&self, account_id: &str) -> Result<Vec<OutboxEntry>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, account_id, op_json, created_at, attempts, last_error, failed_at
               FROM outbox WHERE account_id = ?1 ORDER BY id",
        )?;
        let rows = stmt.query_map(params![account_id], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<i64>>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, account_id, op_json, created_at, attempts, last_error, failed_at) = row?;
            let op: OutboxOp = serde_json::from_str(&op_json)
                .map_err(|e| Error::Backend(format!("outbox op parse: {e}")))?;
            out.push(OutboxEntry {
                id,
                account_id,
                op,
                created_at,
                attempts: attempts as u32,
                last_error,
                failed_at,
            });
        }
        Ok(out)
    }

    /// Count messages the offline-cache worker can actually fetch for one
    /// account. The size/UID filters mirror `fetch_display_candidates`, so a
    /// message it will always skip cannot keep the worker polling forever.
    pub fn uncached_display_count(
        &self,
        account_id: &str,
        since: i64,
        max_size: u32,
    ) -> Result<u32> {
        let count: i64 = self.conn()?.query_row(
            "SELECT COUNT(*)
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
               LEFT JOIN message_cache c ON c.message_id = m.id
              WHERE f.account_id = ?1
                AND m.received_at >= ?2
                AND m.blob_hash IS NULL
                AND c.message_id IS NULL
                AND m.server_uid IS NOT NULL
                AND m.size <= ?3",
            params![account_id, since, max_size as i64],
            |row| row.get(0),
        )?;
        u32::try_from(count).map_err(|_| Error::Backend("uncached count exceeds u32".into()))
    }

    pub fn outbox_count(&self, account_id: &str) -> Result<u32> {
        let count: i64 = self.conn()?.query_row(
            "SELECT COUNT(*) FROM outbox WHERE account_id = ?1 AND failed_at IS NULL",
            params![account_id],
            |row| row.get(0),
        )?;
        u32::try_from(count).map_err(|_| Error::Backend("outbox count exceeds u32".into()))
    }

    /// Cheap "does this account have anything to replay?" probe. The sync
    /// wake path only needs existence, not the decrypted and parsed queue.
    pub fn outbox_has_pending(&self, account_id: &str) -> Result<bool> {
        let pending: bool = self.conn()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE account_id = ?1 AND failed_at IS NULL)",
            params![account_id],
            |row| row.get(0),
        )?;
        Ok(pending)
    }

    /// Whether one outbox row is still active (queued, not terminally failed).
    /// A point lookup for the double-send race guard, which must not re-read
    /// and re-parse the whole queue for every queued message.
    pub fn outbox_entry_pending(&self, id: i64) -> Result<bool> {
        let pending: bool = self.conn()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM outbox WHERE id = ?1 AND failed_at IS NULL)",
            params![id],
            |row| row.get(0),
        )?;
        Ok(pending)
    }

    /// Terminal-failed rows; the Outbox entry points surface these so a fully
    /// poisoned outbox stays reachable (with per-row Retry).
    pub fn outbox_failed_count(&self, account_id: &str) -> Result<u32> {
        let count: i64 = self.conn()?.query_row(
            "SELECT COUNT(*) FROM outbox WHERE account_id = ?1 AND failed_at IS NOT NULL",
            params![account_id],
            |row| row.get(0),
        )?;
        u32::try_from(count).map_err(|_| Error::Backend("outbox count exceeds u32".into()))
    }

    pub fn outbox_remove(&self, id: i64) -> Result<()> {
        let conn = self.conn()?;
        conn.execute("DELETE FROM outbox WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn outbox_mark_failed(&self, id: i64, error: &str) -> Result<()> {
        let conn = self.conn()?;
        // Errors can embed credentials from protocol chatter; never persist them.
        let redacted = crate::redact::redact_secrets(error);
        conn.execute(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ?2 WHERE id = ?1",
            params![id, redacted],
        )?;
        Ok(())
    }

    /// Move an op to the terminal failed state (poison: never auto-retried).
    pub fn outbox_fail_permanent(&self, id: i64, error: &str) -> Result<()> {
        let conn = self.conn()?;
        let redacted = crate::redact::redact_secrets(error);
        conn.execute(
            "UPDATE outbox SET failed_at = unixepoch(), last_error = ?2 WHERE id = ?1",
            params![id, redacted],
        )?;
        Ok(())
    }

    /// Reopen a terminal-failed op for retry (explicit user action).
    pub fn outbox_reopen(&self, id: i64) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE outbox SET failed_at = NULL, attempts = 0, last_error = NULL WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    /// Delete a terminal-failed op the user no longer wants retried. Pending
    /// ops are never discarded.
    pub fn outbox_discard_failed(&self, id: i64) -> Result<()> {
        let conn = self.conn()?;
        conn.execute(
            "DELETE FROM outbox WHERE id = ?1 AND failed_at IS NOT NULL",
            params![id],
        )?;
        Ok(())
    }
}

const ENVELOPE_SCAN_CHUNK: usize = 512;

struct ScannedEnvelope {
    rowid: i64,
    account_id: String,
    envelope: Envelope,
}

impl ScannedEnvelope {
    fn order_key(&self) -> (i64, i64) {
        (self.envelope.received_at.unwrap_or(i64::MIN), self.rowid)
    }
}

fn read_envelope_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScannedEnvelope> {
    let id: String = row.get(0)?;
    let mailbox_id: String = row.get(1)?;
    let uid: i64 = row.get(2)?;
    let from_json: String = row.get(6)?;
    let to_json: String = row.get(7)?;
    let flags_json: String = row.get(11)?;
    let keywords_json: String = row.get(12)?;
    let has_att: i64 = row.get(13)?;
    let account_id: String = row.get(14)?;
    Ok(ScannedEnvelope {
        rowid: row.get(15)?,
        account_id,
        envelope: Envelope {
            id,
            mailbox_id: mailbox_id.clone(),
            subject: row.get(5)?,
            from: serde_json::from_str(&from_json).unwrap_or_default(),
            to: serde_json::from_str(&to_json).unwrap_or_default(),
            date: row.get(8)?,
            received_at: row.get(9)?,
            flags: serde_json::from_str(&flags_json).unwrap_or_default(),
            keywords: serde_json::from_str(&keywords_json).unwrap_or_default(),
            has_attachment: has_att != 0,
            size: row.get::<_, i64>(10)? as u32,
            server_uid: Some(uid as u32),
            message_id: row.get(3)?,
            thread_id: row.get(4)?,
            sources: vec![EnvelopeSource {
                mailbox_id,
                server_uid: uid as u32,
            }],
        },
    })
}

struct FolderCursor {
    folder_id: String,
    row_offset: usize,
    buffer: std::collections::VecDeque<ScannedEnvelope>,
    exhausted: bool,
}

/// Merge per-folder indexed scans into one global newest-first stream. This
/// keeps the LIMIT local to each folder so SQLite never sorts the whole table.
struct EnvelopeScanner<'a> {
    conn: &'a Connection,
    cursors: Vec<FolderCursor>,
    batch: usize,
    unread_only: bool,
}

impl<'a> EnvelopeScanner<'a> {
    fn new(conn: &'a Connection, folder_ids: &[String], batch: usize, unread_only: bool) -> Self {
        Self {
            conn,
            cursors: folder_ids
                .iter()
                .map(|folder_id| FolderCursor {
                    folder_id: folder_id.clone(),
                    row_offset: 0,
                    buffer: std::collections::VecDeque::new(),
                    exhausted: false,
                })
                .collect(),
            batch: batch.clamp(1, ENVELOPE_SCAN_CHUNK),
            unread_only,
        }
    }

    fn next(&mut self) -> Result<Option<ScannedEnvelope>> {
        let mut refilled = false;
        for cursor in &mut self.cursors {
            if cursor.buffer.is_empty() && !cursor.exhausted {
                let rows = scan_folder_chunk(
                    self.conn,
                    &cursor.folder_id,
                    self.batch,
                    cursor.row_offset,
                    self.unread_only,
                )?;
                cursor.row_offset = cursor.row_offset.saturating_add(rows.len());
                if rows.is_empty() {
                    cursor.exhausted = true;
                } else {
                    cursor.buffer.extend(rows);
                    refilled = true;
                }
            }
        }
        if refilled {
            // Sparse unread pages refill repeatedly; grow the stride instead
            // of issuing many tiny folder scans.
            self.batch = self.batch.saturating_mul(2).min(ENVELOPE_SCAN_CHUNK);
        }

        let next = self
            .cursors
            .iter()
            .enumerate()
            .filter_map(|(index, cursor)| cursor.buffer.front().map(|row| (index, row.order_key())))
            .max_by_key(|(_, key)| *key)
            .map(|(index, _)| index);
        let Some(index) = next else {
            return Ok(None);
        };
        Ok(self.cursors[index].buffer.pop_front())
    }
}

fn scan_folder_chunk(
    conn: &Connection,
    folder_id: &str,
    limit: usize,
    offset: usize,
    unread_only: bool,
) -> Result<Vec<ScannedEnvelope>> {
    // Push the unread filter into SQL. Without it a sparse-unread page scans
    // every envelope in the folder and hydrates label copies for rows that
    // are then discarded (hundreds of ms at 20k rows; enough to stall the
    // UI thread).
    let sql = if unread_only {
        r#"SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                  m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                  m.keywords_json, m.has_attachment, f.account_id, m.rowid
             FROM messages m
             JOIN folders f ON f.id = m.folder_id
            WHERE m.folder_id = ?
              AND instr(m.flags_json, '"Seen"') = 0
            ORDER BY m.received_at DESC, m.rowid DESC
            LIMIT ? OFFSET ?"#
    } else {
        r#"SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                  m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                  m.keywords_json, m.has_attachment, f.account_id, m.rowid
             FROM messages m
             JOIN folders f ON f.id = m.folder_id
            WHERE m.folder_id = ?
            ORDER BY m.received_at DESC, m.rowid DESC
            LIMIT ? OFFSET ?"#
    };
    let mut stmt = conn.prepare_cached(sql)?;
    let rows = stmt.query_map(
        params![folder_id, limit as i64, offset as i64],
        read_envelope_row,
    )?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn normalized_message_id(envelope: &Envelope) -> Option<String> {
    envelope
        .message_id
        .as_deref()
        .map(crate::model::normalize_message_id)
        .filter(|value| !value.is_empty())
}

/// Load every physical copy needed by one scan chunk, keyed by logical
/// identity. Message-ID lookups are folder-scoped and normalized; no-ID
/// messages are fetched once per size and cached across chunks.
fn load_copies_into(
    conn: &Connection,
    message_ids: &[String],
    sizes: &[u32],
    loaded_message_ids: &mut HashSet<String>,
    loaded_sizes: &mut HashSet<u32>,
    copies: &mut HashMap<String, Vec<(String, Envelope)>>,
) -> Result<()> {
    let missing_ids = message_ids
        .iter()
        .filter(|message_id| !loaded_message_ids.contains(*message_id))
        .cloned()
        .collect::<HashSet<_>>();
    if !missing_ids.is_empty() {
        let id_placeholders = vec!["?"; missing_ids.len()].join(", ");
        let statement = format!(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, f.account_id, m.rowid
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
              WHERE lower(trim(trim(m.message_id), '<>')) IN ({id_placeholders})
              ORDER BY m.received_at DESC, m.rowid DESC"
        );
        let binds = missing_ids
            .iter()
            .map(|id| Value::Text(id.clone()))
            .collect::<Vec<_>>();
        let mut stmt = conn.prepare_cached(&statement)?;
        let rows = stmt.query_map(params_from_iter(binds), read_envelope_row)?;
        for row in rows {
            push_copy(copies, row?);
        }
        loaded_message_ids.extend(missing_ids);
    }

    let missing_sizes = sizes
        .iter()
        .copied()
        .filter(|size| !loaded_sizes.contains(size))
        .collect::<HashSet<_>>();
    if !missing_sizes.is_empty() {
        let size_placeholders = vec!["?"; missing_sizes.len()].join(", ");
        let statement = format!(
            "SELECT m.id, m.folder_id, m.server_uid, m.message_id, m.thread_id, m.subject,
                    m.from_json, m.to_json, m.date, m.received_at, m.size, m.flags_json,
                    m.keywords_json, m.has_attachment, f.account_id, m.rowid
               FROM messages m
               JOIN folders f ON f.id = m.folder_id
              WHERE (m.message_id IS NULL
                     OR lower(trim(trim(m.message_id), '<>')) = '')
                AND m.size IN ({size_placeholders})
              ORDER BY m.received_at DESC, m.rowid DESC"
        );
        let binds = missing_sizes
            .iter()
            .map(|size| Value::Integer(i64::from(*size)))
            .collect::<Vec<_>>();
        let mut stmt = conn.prepare_cached(&statement)?;
        let rows = stmt.query_map(params_from_iter(binds), read_envelope_row)?;
        for row in rows {
            push_copy(copies, row?);
        }
        loaded_sizes.extend(missing_sizes);
    }

    Ok(())
}

fn push_copy(copies: &mut HashMap<String, Vec<(String, Envelope)>>, row: ScannedEnvelope) {
    let key = row.envelope.logical_id(&row.account_id);
    copies
        .entry(key)
        .or_default()
        .push((row.account_id, row.envelope));
}

/// Pull copies of one logical message that sorted outside the page window.
/// Only the first copy from each other mailbox is merged, matching the
/// one-source-per-mailbox rule used by `deduplicate_envelopes`; later
/// same-mailbox duplicates remain separate logical envelopes.
fn hydrate_logical_candidate(
    folder_ids: &[String],
    key: &str,
    candidate: &mut Envelope,
    claimed_mailboxes: &mut HashSet<String>,
    copies: Option<&[(String, Envelope)]>,
) -> Result<()> {
    if let Some(copies) = copies {
        for (row_account, incoming) in copies {
            merge_hydrated_copy(
                candidate,
                key,
                folder_ids,
                claimed_mailboxes,
                row_account,
                incoming.clone(),
            );
        }
    }
    Ok(())
}

fn merge_hydrated_copy(
    candidate: &mut Envelope,
    key: &str,
    folder_ids: &[String],
    claimed_mailboxes: &mut HashSet<String>,
    row_account: &str,
    incoming: Envelope,
) {
    if !folder_ids.iter().any(|id| id == &incoming.mailbox_id) {
        return;
    }
    if incoming.logical_id(row_account) != key {
        return;
    }
    let mailbox_id = incoming.mailbox_id.clone();
    if candidate
        .sources
        .iter()
        .any(|source| source.mailbox_id == mailbox_id)
    {
        return;
    }
    if claimed_mailboxes.contains(&mailbox_id) {
        return;
    }
    merge_envelope_sources(candidate, incoming);
    claimed_mailboxes.insert(mailbox_id);
}

fn deduplicate_envelopes(physical: Vec<(String, Envelope)>) -> Vec<Envelope> {
    let mut logical: Vec<Envelope> = Vec::new();
    let mut groups = HashMap::<String, Vec<usize>>::new();

    for (account_id, envelope) in physical {
        let key = envelope.logical_id(&account_id);
        let matching_group = groups.get(&key).and_then(|indices| {
            indices.iter().copied().find(|index| {
                !logical[*index].sources.iter().any(|existing| {
                    envelope
                        .sources
                        .iter()
                        .any(|incoming| incoming.mailbox_id == existing.mailbox_id)
                })
            })
        });
        if let Some(index) = matching_group {
            merge_envelope_sources(&mut logical[index], envelope);
        } else {
            let index = logical.len();
            logical.push(envelope);
            groups.entry(key).or_default().push(index);
        }
    }

    logical
}

fn merge_envelope_sources(existing: &mut Envelope, incoming: Envelope) {
    let all_sources = existing
        .sources
        .iter()
        .chain(incoming.sources.iter())
        .cloned()
        .collect::<HashSet<_>>();
    existing.sources = all_sources.into_iter().collect();
    existing.sources.sort_by(|left, right| {
        left.mailbox_id
            .cmp(&right.mailbox_id)
            .then_with(|| left.server_uid.cmp(&right.server_uid))
    });

    let all_seen = existing.flags.contains(&Flag::Seen) && incoming.flags.contains(&Flag::Seen);
    for flag in incoming.flags {
        if flag != Flag::Seen && !existing.flags.contains(&flag) {
            existing.flags.push(flag);
        }
    }
    if all_seen {
        if !existing.flags.contains(&Flag::Seen) {
            existing.flags.push(Flag::Seen);
        }
    } else {
        existing.flags.retain(|flag| *flag != Flag::Seen);
    }

    for keyword in incoming.keywords {
        if !existing.keywords.contains(&keyword) {
            existing.keywords.push(keyword);
        }
    }
    existing.keywords.sort();
    existing.has_attachment |= incoming.has_attachment;
}

/// Flatten stored address JSON into searchable text.
fn address_text(json: &str) -> String {
    let addrs: Vec<crate::model::Address> = serde_json::from_str(json).unwrap_or_default();
    addrs
        .into_iter()
        .map(|a| match a.name {
            Some(name) => format!("{name} <{}>", a.addr),
            None => a.addr,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// FTS5 prefix query for one search token. Quoting keeps arbitrary user input
/// (operators, punctuation, quotes) from changing the query grammar.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SearchMode {
    Page,
    Rule,
}

/// Server-managed IMAP keywords are not user tags. Keep them searchable via
/// `label:` but out of the tag catalog and rule label picker.
fn is_protocol_keyword(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    name.starts_with("$mailflagbit")
        || matches!(
            name.as_str(),
            "junk"
                | "nonjunk"
                | "notjunk"
                | "$junk"
                | "$notjunk"
                | "$phishing"
                | "$forwarded"
                | "$mdnsent"
                | "$spam"
                | "$notspam"
        )
}

/// FTS query restricted to envelope metadata; rule mode must not match body
/// text that does not exist for a newly arrived message.
fn fts_prefix_query_metadata(value: &str) -> String {
    let escaped = value.replace('"', "\"\"");
    format!("(subject:\"{escaped}\"* OR from_text:\"{escaped}\"* OR to_text:\"{escaped}\"*)")
}

fn fts_prefix_query(column: Option<&str>, value: &str) -> String {
    let escaped = value.replace('"', "\"\"");
    match column {
        Some(column) => format!("{column}:\"{escaped}\"*"),
        None => format!("\"{escaped}\"*"),
    }
}

/// Keep one message's FTS metadata row current while preserving any indexed
/// body. Returns false when the metadata was already identical.
fn refresh_fts_metadata(
    conn: &Connection,
    rowid: i64,
    subject: &str,
    from_text: &str,
    to_text: &str,
) -> Result<bool> {
    let existing: Option<(String, String, String, String)> = conn
        .query_row(
            "SELECT subject, from_text, to_text, body FROM messages_fts WHERE rowid = ?1",
            params![rowid],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()?;
    if let Some((old_subject, old_from, old_to, _)) = &existing {
        if old_subject == subject && old_from == from_text && old_to == to_text {
            return Ok(false);
        }
    }
    conn.execute("DELETE FROM messages_fts WHERE rowid = ?1", params![rowid])?;
    let body = existing.map(|(_, _, _, body)| body).unwrap_or_default();
    conn.execute(
        "INSERT INTO messages_fts (rowid, subject, from_text, to_text, body)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![rowid, subject, from_text, to_text, body],
    )?;
    Ok(true)
}

fn received_at_from_date(date: Option<&str>) -> Option<i64> {
    date.and_then(mail_parser::DateTime::parse_rfc822)
        .map(|value| value.to_timestamp())
}

fn like_pattern(value: &str) -> String {
    format!(
        "%{}%",
        value
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    )
}

/// Test/debug invariant check: no orphan message rows and no FTS rows
/// pointing at deleted messages. Physical-source retention is guaranteed by
/// the row model itself (a source IS a row) and pinned by the dedupe tests.
pub fn assert_store_invariants(conn: &Connection) -> Result<()> {
    let orphan_messages: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages m
          LEFT JOIN folders f ON f.id = m.folder_id
         WHERE f.id IS NULL",
        [],
        |row| row.get(0),
    )?;
    if orphan_messages > 0 {
        return Err(Error::Backend(format!(
            "{orphan_messages} messages reference missing folders"
        )));
    }
    let orphan_fts: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages_fts f
          LEFT JOIN messages m ON m.rowid = f.rowid
         WHERE m.rowid IS NULL",
        [],
        |row| row.get(0),
    )?;
    if orphan_fts > 0 {
        return Err(Error::Backend(format!(
            "{orphan_fts} fts rows reference missing messages"
        )));
    }
    // Under-indexing: a fetched body (blob present) must always be searchable.
    let under_indexed: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages m
         WHERE m.blob_hash IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid)",
        [],
        |row| row.get(0),
    )?;
    if under_indexed > 0 {
        return Err(Error::Backend(format!(
            "{under_indexed} fetched messages are missing from the search index"
        )));
    }
    // Every message carries indexed metadata, so free-text search covers the
    // whole mailbox instead of only messages whose body has been fetched.
    let unindexed: i64 = conn.query_row(
        "SELECT COUNT(*) FROM messages m
         WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid)",
        [],
        |row| row.get(0),
    )?;
    if unindexed > 0 {
        return Err(Error::Backend(format!(
            "{unindexed} messages are missing from the search index"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Address, Envelope, Flag, MailboxRole};

    fn make_envelope(uid: u32, subject: &str) -> Envelope {
        Envelope {
            id: format!("msg-{uid}"),
            mailbox_id: String::new(),
            subject: subject.to_string(),
            from: vec![Address {
                name: None,
                addr: "a@example.org".into(),
            }],
            to: vec![],
            date: None,
            received_at: None,
            flags: vec![],
            keywords: vec![],
            has_attachment: false,
            size: 10,
            server_uid: Some(uid),
            message_id: Some(format!("<m{uid}@example.org>")),
            thread_id: Some(format!("<m{uid}@example.org>")),
            sources: Vec::new(),
        }
    }

    fn fixture() -> (Store, String, String) {
        let store = Store::open_in_memory().unwrap();
        let account = store
            .upsert_account("test", "Test", "t@example.org")
            .unwrap();
        let folder = store
            .upsert_folder(&account, "INBOX", MailboxRole::Inbox)
            .unwrap();
        for uid in [1u32, 2, 3] {
            let mut envelope = make_envelope(uid, &format!("m{uid}"));
            envelope.mailbox_id = folder.clone();
            store.upsert_envelope(&folder, &envelope).unwrap();
        }
        (store, account, folder)
    }

    fn flags_of(store: &Store, folder: &str, uid: u32) -> Vec<Flag> {
        store
            .list_envelopes(folder, 1, 10)
            .unwrap()
            .into_iter()
            .find(|envelope| envelope.server_uid == Some(uid))
            .unwrap()
            .flags
    }

    #[test]
    fn list_drafts_returns_newest_first_with_ids() {
        let store = Store::open_in_memory().unwrap();
        store.save_draft("a", "{\"v\":1}").unwrap();
        store.save_draft("b", "{\"v\":2}").unwrap();

        let rows = store.list_drafts().unwrap();

        assert_eq!(
            rows.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(),
            vec!["b", "a"]
        );
        assert_eq!(rows[0].1, "{\"v\":2}");
    }

    #[test]
    fn multi_row_writes_atomic() {
        let (store, _account, folder) = fixture();
        store
            .conn()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER boom BEFORE UPDATE ON messages
                 WHEN NEW.server_uid = 2 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
            )
            .unwrap();

        let updates = vec![
            (1u32, vec![Flag::Seen]),
            (2, vec![Flag::Seen]),
            (3, vec![Flag::Seen]),
        ];
        assert!(store.update_flags_batch(&folder, &updates).is_err());
        assert_eq!(
            flags_of(&store, &folder, 1),
            Vec::<Flag>::new(),
            "first row must roll back with the failed batch"
        );
    }

    #[test]
    fn flag_and_outbox_write_is_atomic() {
        let (store, account, folder) = fixture();
        store
            .conn()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER boom BEFORE INSERT ON outbox
                 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
            )
            .unwrap();

        assert!(store
            .update_flags_with_outbox(&account, &folder, "INBOX", 1, &[Flag::Seen], None)
            .is_err());
        assert_eq!(
            flags_of(&store, &folder, 1),
            Vec::<Flag>::new(),
            "flag change must roll back when the outbox row fails"
        );
    }

    #[test]
    fn delete_batch_is_atomic() {
        let (store, _account, folder) = fixture();
        store
            .conn()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER boom BEFORE DELETE ON messages
                 WHEN OLD.server_uid = 2 BEGIN SELECT RAISE(ABORT, 'boom'); END;",
            )
            .unwrap();

        assert!(store
            .delete_messages_by_uids(&folder, &[1u32, 2, 3])
            .is_err());
        assert_eq!(
            store.list_envelopes(&folder, 1, 10).unwrap().len(),
            3,
            "first delete must roll back with the failed batch"
        );
    }

    #[test]
    fn foreign_keys_enforced() {
        let (store, _account, _folder) = fixture();
        let err = store.conn().unwrap().execute(
            "INSERT INTO messages (id, folder_id, server_uid) VALUES ('x', 'missing-folder', 1)",
            [],
        );
        assert!(err.is_err(), "orphan folder reference must be rejected");
    }

    #[test]
    fn physical_sources_never_orphaned() {
        let (store, account, folder) = fixture();
        // A second physical copy of logical message "<m1@example.org>".
        let folder2 = store
            .upsert_folder(&account, "Archive", MailboxRole::Archive)
            .unwrap();
        let mut copy = make_envelope(1, "m1");
        copy.mailbox_id = folder2.clone();
        copy.id = "msg-1b".into();
        store.upsert_envelope(&folder2, &copy).unwrap();

        // Both physical copies show when the query spans both folders.
        let merged = store
            .list_envelopes_in_folders(&[folder.clone(), folder2.clone()], 1, 10, false)
            .unwrap()
            .into_iter()
            .find(|envelope| envelope.message_id.as_deref() == Some("<m1@example.org>"))
            .expect("logical message present");
        assert_eq!(merged.sources.len(), 2, "both physical copies retained");

        store.delete_message_by_uid(&folder2, 1).unwrap();
        let merged = store
            .list_envelopes_in_folders(&[folder.clone(), folder2.clone()], 1, 10, false)
            .unwrap()
            .into_iter()
            .find(|envelope| envelope.message_id.as_deref() == Some("<m1@example.org>"))
            .unwrap();
        assert_eq!(merged.sources.len(), 1, "surviving source retained");
        assert_eq!(merged.sources[0].mailbox_id, folder);
    }

    #[test]
    fn assert_store_invariants_clean_on_fixture() {
        let (store, _account, folder) = fixture();
        assert_store_invariants(&store.conn().unwrap()).unwrap();
        let _ = folder;
    }
    #[test]
    fn corrupt_database_is_quarantined_and_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        std::fs::write(&path, b"definitely not a sqlite database").unwrap();

        let store = Store::open(&path).expect("recover from a corrupt database");
        assert!(
            store.recovery_notice().is_some(),
            "recovery is surfaced to the caller"
        );
        drop(store);

        assert!(path.exists(), "a fresh database was created");
        let quarantined = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("db.sqlite3.corrupt-")
            });
        assert!(quarantined, "the corrupt file was preserved, not deleted");
    }

    #[test]
    fn deferred_check_policy_keeps_affordable_checks_synchronous() {
        let limit = 512 * 1024 * 1024;
        assert!(
            should_defer_integrity_check(true, false, false, 2_000_000_000, limit),
            "a large crash-triggered check is deferred"
        );
        assert!(
            !should_defer_integrity_check(true, true, false, 2_000_000_000, limit),
            "a forced check (recovery retry or marker) is never deferred"
        );
        assert!(
            !should_defer_integrity_check(true, false, true, 2_000_000_000, limit),
            "a marker left by a failed background check forces the next check"
        );
        assert!(
            !should_defer_integrity_check(true, false, false, 10_000_000, limit),
            "a small database is checked synchronously"
        );
        assert!(
            !should_defer_integrity_check(false, false, false, 2_000_000_000, limit),
            "no trigger means no check at all"
        );
    }

    #[test]
    fn shutdown_flush_truncates_the_wal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        let store = Store::open(&path).unwrap();
        store
            .conn()
            .unwrap()
            .execute_batch(
                "CREATE TABLE flush_probe (value INTEGER);
                 INSERT INTO flush_probe VALUES (1);",
            )
            .unwrap();
        assert!(wal_is_dirty(&path), "a write leaves committed WAL frames");

        store.shutdown_flush().expect("checkpoint on shutdown");

        assert!(
            !wal_is_dirty(&path),
            "shutdown leaves the WAL checkpointed, so the next launch skips quick_check"
        );
    }

    #[test]
    fn successful_check_clears_the_force_check_marker() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        std::fs::write(&path, b"definitely not a sqlite database").unwrap();
        std::fs::write(force_check_marker(&path), b"1").unwrap();

        let store = Store::open(&path).expect("recover from a corrupt database");
        assert!(store.recovery_notice().is_some(), "recovery is surfaced");
        drop(store);

        assert!(
            !force_check_marker(&path).exists(),
            "a completed check clears the marker instead of forcing every launch"
        );
    }

    #[test]
    fn migration_creates_a_pre_upgrade_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        {
            let _store = Store::open(&path).unwrap();
        }
        {
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "user_version", 12).unwrap();
        }

        let store = Store::open(&path).unwrap();
        let version: u32 = store
            .conn()
            .unwrap()
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION, "migration ran");
        assert!(
            dir.path().join("db.sqlite3.bak-v12").exists(),
            "pre-migration backup exists"
        );
    }
    #[test]
    fn locked_database_is_not_quarantined() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite3");
        {
            let _store = Store::open(&path).unwrap();
        }
        {
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "user_version", 12).unwrap();
        }

        // A rollback-journal exclusive lock blocks readers, unlike WAL.
        let holder = Connection::open(&path).unwrap();
        holder
            .pragma_update(None, "journal_mode", "DELETE")
            .unwrap();
        holder
            .busy_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        holder.execute_batch("BEGIN EXCLUSIVE").unwrap();

        let open_path = path.clone();
        let opener = std::thread::spawn(move || Store::open(&open_path));
        std::thread::sleep(std::time::Duration::from_millis(150));
        holder.execute_batch("COMMIT").unwrap();
        drop(holder);

        let opened = opener.join().unwrap();
        if let Err(error) = opened {
            panic!("a locked database must wait, not be quarantined: {error}");
        }
        let quarantined = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("db.sqlite3.corrupt-")
            });
        assert!(!quarantined, "SQLITE_BUSY is not corruption");
    }
}
