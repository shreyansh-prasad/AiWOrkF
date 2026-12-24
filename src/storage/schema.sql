-- AI Brain Operational State Schema
-- Compatible with Node.js node:sqlite DatabaseSync and SQLite 3.47+

-- Projects: High-level contexts for tasks
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  repository_path TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Tasks: Units of work assigned to Antigravity
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN', 'CLAIMED', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  priority INTEGER NOT NULL DEFAULT 50,
  claimed_by TEXT,
  claimed_at INTEGER,
  lease_expires_at INTEGER,
  completed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_lease ON tasks(lease_expires_at) WHERE status = 'CLAIMED';

-- Consultations: Requests for Claude's reasoning expertise
CREATE TABLE IF NOT EXISTS consultations (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  question TEXT NOT NULL,
  context_snapshot TEXT,
  provider TEXT NOT NULL DEFAULT 'claude',
  status TEXT NOT NULL DEFAULT 'READY_FOR_CLAUDE' CHECK(status IN ('READY_FOR_CLAUDE', 'CLAIMED_BY_CLAUDE', 'ANSWERED', 'READY_FOR_ANTIGRAVITY', 'APPLIED', 'REJECTED')),
  claimed_by TEXT,
  claimed_at INTEGER,
  lease_expires_at INTEGER,
  lease_token INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  not_before INTEGER NOT NULL DEFAULT 0,
  response_text TEXT,
  response_metadata TEXT,
  answered_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_consultations_status ON consultations(status);
CREATE INDEX IF NOT EXISTS idx_consultations_task ON consultations(task_id);
CREATE INDEX IF NOT EXISTS idx_consultations_lease ON consultations(lease_expires_at) WHERE status = 'CLAIMED_BY_CLAUDE';

-- Per-Provider Dispatch Lanes (replaces single global extension lock)
CREATE TABLE IF NOT EXISTS provider_lanes (
  provider TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'READY' CHECK(state IN ('READY', 'BUSY', 'COOLDOWN', 'NEEDS_HUMAN')),
  cooldown_until INTEGER,
  last_error TEXT,
  quota_json TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Chat Sessions & Rotation Tracking (mirrors Antigravity grouping + turn limits)
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account_id TEXT,
  group_key TEXT,
  chat_url TEXT,
  turn_count INTEGER NOT NULL DEFAULT 1,
  est_tokens INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Obsidian Vault File Hash Cache (incremental FTS5 indexing)
CREATE TABLE IF NOT EXISTS vault_file_hashes (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Task Attempts: Execution history for debugging and learning
CREATE TABLE IF NOT EXISTS task_attempts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_name TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  outcome TEXT CHECK(outcome IN ('SUCCESS', 'FAILURE', 'ABANDONED', NULL)),
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_attempts_task ON task_attempts(task_id);

-- Execution Reports: Verified terminal outputs from Antigravity
CREATE TABLE IF NOT EXISTS execution_reports (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  consultation_id TEXT REFERENCES consultations(id) ON DELETE SET NULL,
  agent_name TEXT NOT NULL,
  command_or_action TEXT NOT NULL,
  stdout_output TEXT,
  stderr_output TEXT,
  exit_code INTEGER,
  files_changed TEXT,
  synced_to_obsidian INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_reports_task ON execution_reports(task_id);
CREATE INDEX IF NOT EXISTS idx_reports_consultation ON execution_reports(consultation_id);
CREATE INDEX IF NOT EXISTS idx_reports_sync ON execution_reports(synced_to_obsidian) WHERE synced_to_obsidian = 0;

-- Memory Updates: Staged knowledge for Obsidian approval
CREATE TABLE IF NOT EXISTS memory_updates (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK(source_type IN ('TASK', 'CONSULTATION', 'EXECUTION', 'MANUAL')),
  source_id TEXT,
  proposed_path TEXT NOT NULL,
  content TEXT NOT NULL,
  frontmatter TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPROVED', 'REJECTED')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  reviewed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_memory_status ON memory_updates(status);

-- Idempotency Keys: Prevent duplicate operations
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  operation_type TEXT NOT NULL,
  result_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);

-- FTS5 Virtual Table: Full-text search for tasks
CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
  title,
  description,
  content='tasks',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

-- FTS5 Triggers for tasks
CREATE TRIGGER IF NOT EXISTS tasks_fts_insert AFTER INSERT ON tasks BEGIN
  INSERT INTO tasks_fts(rowid, title, description)
  VALUES (new.rowid, new.title, new.description);
END;

CREATE TRIGGER IF NOT EXISTS tasks_fts_update AFTER UPDATE ON tasks BEGIN
  UPDATE tasks_fts SET title = new.title, description = new.description WHERE rowid = new.rowid;
END;

CREATE TRIGGER IF NOT EXISTS tasks_fts_delete AFTER DELETE ON tasks BEGIN
  DELETE FROM tasks_fts WHERE rowid = old.rowid;
END;

-- FTS5 Virtual Table: Full-text search for Obsidian notes (populated externally)
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
  note_path UNINDEXED,
  heading UNINDEXED,
  content,
  tokenize='porter unicode61'
);

-- Chat Threads: Tracks continuous multi-turn chat sessions, role awareness & health state
CREATE TABLE IF NOT EXISTS chat_threads (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  provider TEXT DEFAULT 'claude',
  model TEXT,
  workspace TEXT,
  role TEXT DEFAULT 'author',
  state TEXT DEFAULT 'healthy',
  chat_url TEXT,
  manifest_json TEXT,
  last_mode TEXT,
  last_error_class TEXT,
  tokens_est INTEGER DEFAULT 0,
  consecutive_fail INTEGER DEFAULT 0,
  turn_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'ACTIVE',
  project_id TEXT,
  lineage_id TEXT,
  parent_thread_id TEXT,
  account_alias TEXT,
  handoff_sha256 TEXT,
  rotation_reason TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_chat_threads_task ON chat_threads(task_id);

-- Project Decisions Ledger: Anti-hallucination decision records (imports land as 'proposed')
CREATE TABLE IF NOT EXISTS project_decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  slot TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed', 'accepted', 'rejected', 'superseded')),
  source_handoff_id TEXT,
  source_thread_id TEXT,
  source_quote TEXT,
  supersedes_id TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_project_decisions_proj ON project_decisions(project_id, status, created_at DESC);

-- Routing Audit Log: Tracks scope routing, lineage rotations, and fail-closed blocks
CREATE TABLE IF NOT EXISTS routing_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  scope TEXT NOT NULL,
  provider TEXT,
  thread_id TEXT,
  lineage_id TEXT,
  action TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_routing_audit_proj ON routing_audit(project_id, created_at DESC);

-- Pod Cache: Local SHA-256 idempotency cache for stateless task pods
CREATE TABLE IF NOT EXISTS pod_cache (
  cache_key TEXT PRIMARY KEY,
  response_text TEXT NOT NULL,
  metadata TEXT,
  hit_count INTEGER DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pod_cache_expires ON pod_cache(expires_at);

-- ============================================================================
-- Senior Software Engineering Rigor Tables (Staff Architecture Pipeline)
-- ============================================================================

-- Slices: Independently mergeable vertical task slices in a DAG
CREATE TABLE IF NOT EXISTS slices (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  path_allowlist TEXT NOT NULL,              -- JSON array of file globs
  max_files INTEGER NOT NULL DEFAULT 8,
  max_loc INTEGER NOT NULL DEFAULT 300,
  declared_interface_changes TEXT,           -- JSON object of interface modifications
  branch TEXT,
  head_commit TEXT,
  author_session_id TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'in_progress', 'gated', 'merged', 'failed', 'escalated')),
  fix_attempts INTEGER NOT NULL DEFAULT 0 CHECK(fix_attempts <= 3),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_slices_task ON slices(task_id);
CREATE INDEX IF NOT EXISTS idx_slices_state ON slices(state);

-- Slice Edges: Directed Acyclic Graph (DAG) dependencies between slices
CREATE TABLE IF NOT EXISTS slice_edges (
  slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE,
  depends_on TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE,
  PRIMARY KEY (slice_id, depends_on),
  CHECK(slice_id <> depends_on)
);

-- Gate Runs: Immutable logs recorded ONLY by the Runner Engine (prevents agent self-grading)
CREATE TABLE IF NOT EXISTS gate_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slice_id TEXT NOT NULL REFERENCES slices(id) ON DELETE CASCADE,
  gate_id TEXT NOT NULL,                     -- G01..G12
  commit_sha TEXT NOT NULL,
  author_session_id TEXT,
  verifier_session_id TEXT NOT NULL,
  author_model TEXT,
  verifier_model TEXT,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output_hash TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK(passed IN (0, 1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_gate_runs_slice ON gate_runs(slice_id);
CREATE INDEX IF NOT EXISTS idx_gate_runs_gate ON gate_runs(gate_id);

-- Evidence Ledger: Cryptographic proof of task correctness (SHA-256 output hashes at pinned commits)
CREATE TABLE IF NOT EXISTS evidence_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  slice_id TEXT REFERENCES slices(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK(kind IN (
    'red_test_failing', 'green_test_passing', 'full_suite', 'mutation_report',
    'interface_diff', 'blast_radius', 'migration_rehearsal', 'rollback_rehearsal',
    'benchmark', 'review', 'post_merge_smoke'
  )),
  commit_sha TEXT NOT NULL,
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output_hash TEXT NOT NULL,
  artifact_path TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_evidence_task ON evidence_ledger(task_id);
CREATE INDEX IF NOT EXISTS idx_evidence_slice ON evidence_ledger(slice_id);
CREATE INDEX IF NOT EXISTS idx_evidence_commit ON evidence_ledger(commit_sha);

-- Invariants: System invariants that must never be violated without explicit ADR
CREATE TABLE IF NOT EXISTS invariants (
  id TEXT PRIMARY KEY,                       -- e.g. INV-0001
  statement TEXT NOT NULL,
  scope TEXT NOT NULL,                       -- Module / domain boundary
  severity TEXT NOT NULL CHECK(severity IN ('critical', 'high', 'medium')),
  check_kind TEXT NOT NULL CHECK(check_kind IN ('test', 'property', 'assertion', 'lint', 'runtime_monitor', 'aspirational')),
  check_ref TEXT,                            -- Test ID or command that enforces this invariant
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'deprecated', 'superseded')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_invariants_status ON invariants(status);
CREATE INDEX IF NOT EXISTS idx_invariants_severity ON invariants(severity);

-- Inbound Reverse Handoffs: Conversations initiated in Claude Web / Gemini Neon handed to Antigravity
CREATE TABLE IF NOT EXISTS inbound_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  project_name TEXT NOT NULL,
  target_workspace TEXT NOT NULL,
  is_new_project INTEGER NOT NULL DEFAULT 0 CHECK(is_new_project IN (0, 1)),
  provider TEXT NOT NULL CHECK(provider IN ('claude', 'gemini')),
  chat_url TEXT,
  is_ephemeral_source INTEGER NOT NULL DEFAULT 0 CHECK(is_ephemeral_source IN (0, 1)),
  title TEXT NOT NULL,
  transcript_json TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'READY_FOR_ANTIGRAVITY' CHECK(status IN ('READY_FOR_ANTIGRAVITY', 'CLAIMED', 'QA_APPROVED', 'QA_COMPLETE', 'COMPLETED', 'FAILED')),
  seed_consultation_id TEXT,
  qa_status TEXT DEFAULT 'PENDING_USER_CONFIRMATION',
  handoff_file_path TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_handoffs_workspace ON inbound_handoffs(target_workspace, status);

-- FTS5 Episodic Failure & Experience Memory (stores failures, fixes, outcomes; rebuilt idempotently in db.js/fts.js)
CREATE TABLE IF NOT EXISTS error_episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '[]',
  files_text TEXT NOT NULL DEFAULT '',
  error_signature TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  avoid_pattern TEXT NOT NULL,
  project_id TEXT,
  git_remote TEXT,
  outcome TEXT NOT NULL DEFAULT 'failure' CHECK(outcome IN ('success', 'failure', 'partial')),
  score REAL NOT NULL DEFAULT 0.0,
  action TEXT NOT NULL DEFAULT '',
  fixed_by TEXT,
  signature TEXT,
  source TEXT NOT NULL DEFAULT 'runtime',
  call_key TEXT,
  run_id TEXT,
  superseded_by INTEGER,
  repeat_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_error_episodes_created ON error_episodes(created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  files_text,
  error_signature,
  root_cause,
  avoid_pattern,
  action,
  fixed_by,
  content='error_episodes',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON error_episodes BEGIN
  INSERT INTO episodes_fts(rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
  VALUES (new.id, new.files_text, new.error_signature, new.root_cause, new.avoid_pattern, COALESCE(new.action, ''), COALESCE(new.fixed_by, ''));
END;

CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON error_episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
  VALUES ('delete', old.id, old.files_text, old.error_signature, old.root_cause, old.avoid_pattern, COALESCE(old.action, ''), COALESCE(old.fixed_by, ''));
END;

CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON error_episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
  VALUES ('delete', old.id, old.files_text, old.error_signature, old.root_cause, old.avoid_pattern, COALESCE(old.action, ''), COALESCE(old.fixed_by, ''));
  INSERT INTO episodes_fts(rowid, files_text, error_signature, root_cause, avoid_pattern, action, fixed_by)
  VALUES (new.id, new.files_text, new.error_signature, new.root_cause, new.avoid_pattern, COALESCE(new.action, ''), COALESCE(new.fixed_by, ''));
END;
