/** Migrations ordonnées. Ne jamais modifier une entrée publiée : en ajouter une. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT, repo_path TEXT NOT NULL,
    contract TEXT NOT NULL, config TEXT NOT NULL, revision INTEGER NOT NULL,
    usage TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
    type TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX events_session ON events(session_id, seq);
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
  -- La purge supprime d'abord la session : un effacement partiel du journal reste impossible.
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    WHEN EXISTS (SELECT 1 FROM sessions WHERE id = OLD.session_id)
    BEGIN SELECT RAISE(ABORT, 'journal en ajout seul'); END;
  CREATE TABLE messages (
    session_id TEXT NOT NULL, idx INTEGER NOT NULL, message TEXT NOT NULL,
    PRIMARY KEY (session_id, idx)
  ) STRICT;
  CREATE TABLE actions (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER NOT NULL, call_id TEXT,
    tool TEXT NOT NULL, arguments TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL,
    attempt INTEGER NOT NULL, outcome TEXT, UNIQUE (session_id, call_id)
  ) STRICT;
  CREATE TABLE blobs (hash TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT;
  CREATE TABLE revisions (
    session_id TEXT NOT NULL, number INTEGER NOT NULL, tree TEXT NOT NULL, action_id TEXT,
    PRIMARY KEY (session_id, number)
  ) STRICT;
  CREATE TABLE evidence (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
    profile TEXT NOT NULL, targets TEXT NOT NULL, outcome TEXT NOT NULL
  ) STRICT;
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, description TEXT NOT NULL,
    status TEXT NOT NULL, remaining_uses INTEGER NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE pilot (slot INTEGER PRIMARY KEY CHECK (slot = 1), pid INTEGER NOT NULL, session_id TEXT NOT NULL) STRICT;
  `,
  `
  CREATE TABLE facts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, content TEXT NOT NULL,
    source TEXT NOT NULL, source_path TEXT, source_hash TEXT,
    validated_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL
  ) STRICT;
  CREATE VIRTUAL TABLE facts_fts USING fts5(content, content='facts', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
  CREATE TRIGGER facts_ai AFTER INSERT ON facts BEGIN
    INSERT INTO facts_fts(rowid, content) VALUES (NEW.id, NEW.content); END;
  CREATE TRIGGER facts_ad AFTER DELETE ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, content) VALUES ('delete', OLD.id, OLD.content); END;
  CREATE TRIGGER facts_au AFTER UPDATE ON facts BEGIN
    INSERT INTO facts_fts(facts_fts, rowid, content) VALUES ('delete', OLD.id, OLD.content);
    INSERT INTO facts_fts(rowid, content) VALUES (NEW.id, NEW.content); END;
  `,
];
