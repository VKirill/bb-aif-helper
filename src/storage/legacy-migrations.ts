/** Frozen SQLite statements for `bb.storage.migrate` (20 entries, byte-for-byte from commit 2ed987f). */

const pr5StrictMigrations = [
  'CREATE TABLE strict_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, base_root TEXT NOT NULL, base_sha TEXT NOT NULL, current_package TEXT)',
  'CREATE TABLE strict_run_plan_packages (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_reviews (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_acceptances (id TEXT PRIMARY KEY, package_id TEXT NOT NULL UNIQUE REFERENCES strict_run_plan_packages(id), review_id TEXT NOT NULL UNIQUE REFERENCES strict_run_reviews(id), value TEXT NOT NULL)',
  'CREATE TABLE strict_run_progress (package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), task_id TEXT NOT NULL, PRIMARY KEY (package_id, task_id))',
  'CREATE TABLE strict_run_change_requests (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES strict_run_plan_packages(id), value TEXT NOT NULL)',
  'ALTER TABLE strict_runs ADD COLUMN host_id TEXT',
  'ALTER TABLE strict_runs ADD COLUMN block_reason TEXT',
  'CREATE TABLE strict_run_baselines (acceptance_id TEXT NOT NULL REFERENCES strict_run_acceptances(id), task_id TEXT NOT NULL, probe TEXT NOT NULL, baseline TEXT NOT NULL, PRIMARY KEY (acceptance_id, task_id))',
  'CREATE TABLE strict_run_leases (key TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES strict_runs(id), attempt INTEGER NOT NULL, value TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT, reason TEXT, UNIQUE(run_id, attempt))',
  "CREATE UNIQUE INDEX strict_run_active_lease ON strict_run_leases (run_id) WHERE state <> 'revoked'",
];

export const legacyMigrations: string[] = ['CREATE TABLE IF NOT EXISTS status_cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS local_versions (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS project_modes (project_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
    ...Array<string>(11).fill('SELECT 1')];

const handoffMigration = `
CREATE TABLE handoff_modes (threadId TEXT PRIMARY KEY, mode TEXT NOT NULL);
CREATE TABLE handoff_runs (id TEXT PRIMARY KEY, threadId TEXT NOT NULL, active INTEGER NOT NULL, value TEXT NOT NULL);
CREATE UNIQUE INDEX handoff_active_thread ON handoff_runs(threadId) WHERE active=1;
CREATE TABLE handoff_settings (runId TEXT PRIMARY KEY REFERENCES handoff_runs, value TEXT NOT NULL);
CREATE TABLE handoff_messages (threadId TEXT NOT NULL, messageId TEXT NOT NULL, runId TEXT NOT NULL REFERENCES handoff_runs, value TEXT NOT NULL, PRIMARY KEY(threadId,messageId));
CREATE TABLE handoff_versions (runId TEXT NOT NULL REFERENCES handoff_runs, kind TEXT NOT NULL, version TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(runId,kind,version));
CREATE TABLE handoff_tasks (runId TEXT NOT NULL REFERENCES handoff_runs, taskId TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(runId,taskId));
CREATE TABLE handoff_attempts (id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES handoff_runs, role TEXT NOT NULL, taskId TEXT,
  round INTEGER NOT NULL, planVersion TEXT, candidate TEXT, state TEXT NOT NULL, requested TEXT NOT NULL, effective TEXT, reportedModel TEXT, fallback TEXT,
  environmentId TEXT NOT NULL, resume TEXT NOT NULL, threadId TEXT, turnId TEXT, sessionId TEXT, requestId TEXT, message TEXT NOT NULL, reason TEXT,
  FOREIGN KEY(runId,taskId) REFERENCES handoff_tasks(runId,taskId), CHECK(role <> 'coder' OR taskId IS NOT NULL));
CREATE UNIQUE INDEX handoff_active_coder ON handoff_attempts(runId,taskId) WHERE role='coder' AND state IN ('reserved','sent','uncertain');
CREATE UNIQUE INDEX handoff_attempt_turn ON handoff_attempts(threadId,turnId) WHERE turnId IS NOT NULL;
CREATE TABLE handoff_results (attemptId TEXT PRIMARY KEY REFERENCES handoff_attempts, value TEXT NOT NULL);
CREATE TABLE handoff_events (runId TEXT NOT NULL REFERENCES handoff_runs, eventId TEXT NOT NULL, revision INTEGER NOT NULL, decision TEXT NOT NULL, basis TEXT NOT NULL,
  PRIMARY KEY(runId,eventId), UNIQUE(runId,revision));
CREATE TABLE handoff_finding_events (runId TEXT NOT NULL REFERENCES handoff_runs, findingId TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(runId,findingId,revision));
CREATE TABLE handoff_reservations (hostId TEXT NOT NULL, path TEXT NOT NULL, runId TEXT NOT NULL REFERENCES handoff_runs, PRIMARY KEY(hostId,path));`;

const postHandoffMigrations = [
    'CREATE TABLE handoff_profiles (scope TEXT NOT NULL, owner TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,owner))',
    `CREATE TABLE handoff_thread_research (threadId TEXT PRIMARY KEY, value TEXT NOT NULL);
     INSERT INTO handoff_profiles(scope,owner,value)
       SELECT 'project',id,'{"explore":true,"grilling":true}' FROM (
         SELECT project_id AS id FROM project_modes UNION SELECT owner FROM handoff_profiles WHERE scope='project'
         UNION SELECT json_extract(mode,'$.projectId') FROM handoff_modes
         UNION SELECT json_extract(value,'$.projectId') FROM handoff_runs
       ) WHERE id IS NOT NULL ON CONFLICT(scope,owner) DO UPDATE SET value=json_patch(excluded.value,handoff_profiles.value);
     UPDATE handoff_settings SET value=json_set(value,'$.explore',json('true'),'$.grilling',json('true'),'$.exploreModel',json_extract(value,'$.planner'));
     UPDATE handoff_modes SET mode=json_set(mode,'$.settings.explore',json('true'),'$.settings.grilling',json('true'),
       '$.settings.exploreModel',json_extract(mode,'$.settings.planner')) WHERE json_type(mode,'$.settings')='object';`,
    'CREATE TABLE handoff_drafts(id TEXT PRIMARY KEY, projectId TEXT NOT NULL, value TEXT NOT NULL, threadId TEXT UNIQUE, createdAt INTEGER NOT NULL, error TEXT)',
    `ALTER TABLE handoff_drafts ADD COLUMN route TEXT NOT NULL DEFAULT 'draft';
     ALTER TABLE handoff_drafts ADD COLUMN admitted INTEGER NOT NULL DEFAULT 0;
     UPDATE handoff_drafts SET admitted=1 WHERE error IS NOT NULL OR threadId IN (
       SELECT threadId FROM handoff_modes UNION SELECT threadId FROM handoff_runs
     );`,
    `CREATE TABLE IF NOT EXISTS workflow_modes (scope_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, mode TEXT NOT NULL, updated_at INTEGER NOT NULL);
     INSERT OR IGNORE INTO workflow_modes (scope_key, project_id, mode, updated_at)
       SELECT 'project:' || project_id, project_id, CASE WHEN enabled = 1 THEN 'aif' ELSE 'off' END, updated_at FROM project_modes;`,
];

/** Return the exact 20 frozen migration statements expected by `bb.storage.migrate`. */
export function frozenPluginMigrations(hasStrictRuns: boolean): string[] {
  const baseMigrations = hasStrictRuns
    ? [...legacyMigrations.slice(0, 3), ...pr5StrictMigrations]
    : legacyMigrations;
  return [...baseMigrations, handoffMigration, ...postHandoffMigrations];
}
