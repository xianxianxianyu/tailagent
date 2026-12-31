export const WORKSPACE_DB_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('home', 'project')),
  repo_path TEXT,
  default_branch TEXT,
  chat_session_id TEXT NOT NULL,
  director_session_id TEXT,
  config_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  title TEXT NOT NULL,
  intent TEXT NOT NULL,
  status TEXT NOT NULL,
  chat_room_id TEXT,
  playbook_id TEXT,
  autonomy_policy_json TEXT,
  fix_rounds INTEGER NOT NULL DEFAULT 0,
  active_plan_id TEXT,
  active_plan_hash TEXT,
  worktree_id TEXT,
  coder_session_id TEXT,
  reviewer_session_id TEXT,
  verifier_session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  run_id TEXT,
  parent_session_id TEXT,
  agent_type TEXT NOT NULL CHECK (agent_type IN (
    'chat', 'director', 'planner', 'researcher', 'reviewer', 'verifier', 'coder', 'writer', 'media'
  )),
  workdir TEXT NOT NULL,
  omp_session_path TEXT NOT NULL,
  semantic_state TEXT NOT NULL,
  physical_state TEXT NOT NULL,
  title TEXT NOT NULL,
  todo_json TEXT,
  summary TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  token_in INTEGER NOT NULL DEFAULT 0,
  token_out INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  run_id TEXT NOT NULL,
  path TEXT UNIQUE NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  active_writer_session_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'merged', 'pending_gc', 'deleted')),
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_worktrees_single_writer
  ON worktrees(path) WHERE active_writer_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  planner_session_id TEXT NOT NULL,
  spec_md TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_confirm', 'approved', 'superseded', 'rejected')),
  approved_by TEXT,
  approved_at INTEGER,
  revision_note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  uri TEXT NOT NULL,
  file_path TEXT NOT NULL,
  digest_sha256 TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS human_interventions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'plan_confirm', 'ask_form', 'direct_steer', 'abort')),
  payload_json TEXT NOT NULL,
  decision_json TEXT,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  consumed_by_director_at INTEGER
);

CREATE TABLE IF NOT EXISTS archive_entries (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('merged', 'delivered', 'abandoned', 'failed')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  decisions_json TEXT NOT NULL,
  artifact_uris_json TEXT NOT NULL,
  archived_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS archive_entries_fts USING fts5(
  title,
  summary,
  decisions_json,
  content='archive_entries',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS trg_archive_entries_ai AFTER INSERT ON archive_entries BEGIN
  INSERT INTO archive_entries_fts(rowid, title, summary, decisions_json)
  VALUES (new.rowid, new.title, new.summary, new.decisions_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_entries_ad AFTER DELETE ON archive_entries BEGIN
  INSERT INTO archive_entries_fts(archive_entries_fts, rowid, title, summary, decisions_json)
  VALUES ('delete', old.rowid, old.title, old.summary, old.decisions_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_archive_entries_au AFTER UPDATE ON archive_entries BEGIN
  INSERT INTO archive_entries_fts(archive_entries_fts, rowid, title, summary, decisions_json)
  VALUES ('delete', old.rowid, old.title, old.summary, old.decisions_json);
  INSERT INTO archive_entries_fts(rowid, title, summary, decisions_json)
  VALUES (new.rowid, new.title, new.summary, new.decisions_json);
END;

CREATE TABLE IF NOT EXISTS case_law (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  playbook_id TEXT,
  pattern_title TEXT NOT NULL,
  symptom TEXT NOT NULL,
  rule_md TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  ttsr_exported INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS case_law_hits (
  case_id TEXT NOT NULL REFERENCES case_law(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  hit_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, run_id)
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'brain_to_brain', 'automation')),
  owner_workspace_id TEXT NOT NULL,
  participants_json TEXT NOT NULL,
  max_hops INTEGER NOT NULL DEFAULT 6,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS room_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('human', 'session', 'trigger', 'system')),
  sender_id TEXT NOT NULL,
  message_type TEXT NOT NULL DEFAULT 'chat',
  mentions_json TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT,
  structured_payload_json TEXT,
  hop_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_room_messages_room_seq ON room_messages(room_id, seq);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL,
  target_room_mode TEXT NOT NULL CHECK (target_room_mode IN ('existing', 'fresh')),
  target_room_id TEXT,
  bound_role TEXT NOT NULL CHECK (bound_role IN ('chat', 'director')),
  playbook_id TEXT,
  max_hops INTEGER NOT NULL DEFAULT 6,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trigger_runs (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  dedupe_key TEXT UNIQUE NOT NULL,
  correlation_id TEXT NOT NULL,
  hop_count INTEGER NOT NULL DEFAULT 0,
  room_id TEXT,
  room_message_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'fired',
  fired_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_decisions (
  id TEXT PRIMARY KEY,
  workspace_slug TEXT NOT NULL,
  run_id TEXT,
  room_id TEXT,
  playbook_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN (
    'plan_confirm', 'merge_to_main', 'git_push', 'deploy',
    'delete_data', 'external_action', 'retry_exhausted', 'product_choice'
  )),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  pick TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  risk TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  chosen_option TEXT,
  resolution_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pending_decisions_status
  ON pending_decisions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_decisions_workspace
  ON pending_decisions(workspace_slug, status);
`;
