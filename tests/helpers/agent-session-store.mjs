// An OpenClaw agent session store, as openclaw@2026.9.1 lays it out on disk, for the
// suites that check what reconcile does to a chat's own model pick.
//
// OpenClaw keeps session rows in per-agent SQLite at
// <state dir>/agents/<agentId>/agent/openclaw-agent.sqlite. The DDL below is copied verbatim
// from that release's OPENCLAW_AGENT_SCHEMA_SQL (agent schema 19): the tables a session row
// touches (session_nodes, its session_windows and the conversations table the windows
// reference) plus the triggers on session_nodes. The triggers matter most: any write to
// entry_json or updated_at drops entry_valid to 0. The gateway refuses to start on a row
// left there ("invalid persisted session row requires repair").

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const SCHEMA_2026_9_1 = `
CREATE TABLE IF NOT EXISTS schema_meta (
  meta_key TEXT NOT NULL PRIMARY KEY,
  role TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  agent_id TEXT,
  app_version TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS session_nodes (
  session_key TEXT NOT NULL PRIMARY KEY,
  current_session_id TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  entry_valid INTEGER NOT NULL DEFAULT 0 CHECK (entry_valid IN (-1, 0, 1)),
  updated_at INTEGER NOT NULL,
  status TEXT CHECK (status IS NULL OR status IN ('running', 'done', 'failed', 'killed', 'timeout')),
  created_at INTEGER,
  created_via TEXT CHECK (created_via IS NULL OR created_via IN ('operator', 'spawn', 'channel', 'cron', 'talk', 'run', 'plugin', 'internal')),
  created_actor_type TEXT CHECK (created_actor_type IS NULL OR created_actor_type IN ('human', 'agent', 'system')),
  created_actor_id TEXT,
  owner_actor_type TEXT,
  owner_actor_id TEXT,
  owner_assigned_by_type TEXT,
  owner_assigned_by_id TEXT,
  owner_assigned_at INTEGER,
  project_id TEXT,
  parent_session_key TEXT,
  spawned_by TEXT,
  fork_source_session_key TEXT,
  fork_source_session_id TEXT,
  fork_source_entry_id TEXT,
  label TEXT,
  display_name TEXT,
  category TEXT,
  icon TEXT,
  pinned_at INTEGER,
  archived_at INTEGER,
  last_read_at INTEGER,
  last_interaction_at INTEGER,
  last_activity_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS session_key_contract (
  id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  main_key TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

INSERT OR IGNORE INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0);

CREATE TRIGGER IF NOT EXISTS session_nodes_entry_valid_after_insert
AFTER INSERT ON session_nodes
BEGIN
  UPDATE session_nodes SET entry_valid = 0 WHERE session_key = NEW.session_key;
END;

CREATE TRIGGER IF NOT EXISTS session_nodes_entry_valid_after_entry_update
AFTER UPDATE OF entry_json ON session_nodes
BEGIN
  UPDATE session_nodes SET entry_valid = 0 WHERE session_key = NEW.session_key;
END;

CREATE TRIGGER IF NOT EXISTS session_nodes_entry_valid_after_identity_update
AFTER UPDATE OF current_session_id, updated_at ON session_nodes
BEGIN
  UPDATE session_nodes SET entry_valid = 0 WHERE session_key = NEW.session_key;
END;

CREATE TABLE IF NOT EXISTS session_windows (
  session_id TEXT NOT NULL PRIMARY KEY,
  session_key TEXT NOT NULL,
  previous_session_id TEXT,
  reason TEXT CHECK (reason IS NULL OR reason IN ('initial', 'reset', 'rollover', 'fork', 'rewind', 'switch', 'recovery', 'compaction')),
  session_scope TEXT NOT NULL DEFAULT 'conversation' CHECK (session_scope IN ('conversation', 'shared-main', 'group', 'channel')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  transcript_updated_at INTEGER DEFAULT NULL,
  transcript_observed_at INTEGER DEFAULT NULL,
  session_entry_provenance INTEGER NOT NULL DEFAULT 0 CHECK (session_entry_provenance IN (0, 1)),
  acp_owned INTEGER NOT NULL DEFAULT 0 CHECK (acp_owned IN (0, 1)),
  plugin_owner_id TEXT,
  hook_external_content_source TEXT CHECK (hook_external_content_source IS NULL OR hook_external_content_source IN ('gmail', 'webhook')),
  started_at INTEGER,
  ended_at INTEGER,
  status TEXT CHECK (status IS NULL OR status IN ('running', 'done', 'failed', 'killed', 'timeout')),
  chat_type TEXT CHECK (chat_type IS NULL OR chat_type IN ('direct', 'group', 'channel')),
  channel TEXT,
  account_id TEXT,
  primary_conversation_id TEXT,
  model_provider TEXT,
  model TEXT,
  agent_harness_id TEXT,
  parent_session_key TEXT,
  spawned_by TEXT,
  display_name TEXT,
  FOREIGN KEY (session_key) REFERENCES session_nodes(session_key) ON DELETE CASCADE,
  FOREIGN KEY (primary_conversation_id) REFERENCES conversations(conversation_id) ON DELETE SET NULL
) STRICT;

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT NOT NULL PRIMARY KEY,
  channel TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'group', 'channel')),
  peer_id TEXT NOT NULL,
  delivery_target TEXT NOT NULL,
  parent_conversation_id TEXT,
  thread_id TEXT,
  native_channel_id TEXT,
  native_direct_user_id TEXT,
  label TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`;

/** Where OpenClaw keeps one agent's session store under the data (state) dir. */
export const agentStorePath = (dataDir, agentId = "main") =>
  path.join(dataDir, "agents", agentId, "agent", "openclaw-agent.sqlite");

/**
 * Write an agent store holding `sessions` ({ [sessionKey]: entry }), the way the gateway's
 * entry writer leaves it: entry_json is the entry, entry_valid is 1 and the current
 * window projects the entry's runtime model. `userVersion` stands in for another release.
 */
export function writeAgentStore(dataDir, sessions, { agentId = "main", userVersion = 19 } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const file = agentStorePath(dataDir, agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA_2026_9_1);
    db.exec(`PRAGMA user_version = ${userVersion};`);
    db.prepare(
      "INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at) VALUES ('primary', 'agent', ?, ?, '2026.9.1', 0, 0)",
    ).run(userVersion, agentId);
    for (const [key, entry] of Object.entries(sessions)) {
      db.prepare(
        "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
      ).run(key, entry.sessionId, JSON.stringify(entry), entry.updatedAt);
      db.prepare("UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ?").run(key);
      db.prepare(
        "INSERT INTO session_windows (session_id, session_key, created_at, updated_at, model_provider, model) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(entry.sessionId, key, entry.updatedAt, entry.updatedAt, entry.modelProvider ?? null, entry.model ?? null);
    }
  } finally {
    db.close();
  }
  return file;
}

/**
 * Read every session row back: the parsed entry, the raw JSON, entry_valid, the row's
 * updated_at and the current window's runtime-model projection.
 */
export function readAgentStore(dataDir, { agentId = "main" } = {}) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(agentStorePath(dataDir, agentId));
  try {
    const rows = db
      .prepare(
        `SELECT n.session_key, n.entry_json, n.entry_valid, n.updated_at,
                w.model_provider AS window_model_provider, w.model AS window_model
           FROM session_nodes AS n
           LEFT JOIN session_windows AS w
             ON w.session_id = n.current_session_id AND w.session_key = n.session_key
          ORDER BY n.session_key`,
      )
      .all();
    return Object.fromEntries(
      rows.map((row) => [
        row.session_key,
        {
          entry: JSON.parse(row.entry_json),
          json: row.entry_json,
          entryValid: row.entry_valid,
          updatedAt: row.updated_at,
          window: { modelProvider: row.window_model_provider, model: row.window_model },
        },
      ]),
    );
  } finally {
    db.close();
  }
}
