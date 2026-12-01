import type { DatabaseSync } from 'node:sqlite'

export interface LearningMigration {
  readonly version: number
  readonly name: string
  up(database: DatabaseSync): void
}

export const learningMigrations: readonly LearningMigration[] = [
  {
    version: 1,
    name: 'initial-learning-storage',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        );

        CREATE TABLE prompt_runs (
          id TEXT PRIMARY KEY,
          input_hash TEXT NOT NULL UNIQUE,
          prompt_json TEXT NOT NULL,
          model TEXT,
          version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE generation_runs (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          prompt_run_id TEXT,
          seed INTEGER,
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          usage_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX generation_runs_product_id_idx ON generation_runs(product_id);

        CREATE TABLE design_preferences (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (scope, key)
        );

        CREATE TABLE appearance_ledger (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          direction_id TEXT NOT NULL,
          choice TEXT NOT NULL CHECK (choice IN ('selected', 'rejected', 'shortlisted')),
          reason TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE direction_choices (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          selected INTEGER NOT NULL CHECK (selected IN (0, 1)),
          feedback TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE style_feedback (
          id TEXT PRIMARY KEY,
          asset_id TEXT NOT NULL,
          style_id TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'needs-work')),
          score REAL,
          note TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE learning_events (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT,
          event_type TEXT NOT NULL CHECK (event_type IN ('direction-choice', 'generation', 'review', 'feedback', 'edit')),
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
    },
  },
  {
    version: 2,
    name: 'preference-weights-per-value',
    up(database) {
      database.exec(`
        ALTER TABLE design_preferences RENAME TO design_preferences_v1;
        CREATE TABLE design_preferences (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          weight REAL NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (scope, key, value)
        );
        INSERT INTO design_preferences
          (id, scope, key, value, weight, created_at, updated_at)
        SELECT id, scope, key, value, weight, created_at, updated_at
        FROM design_preferences_v1;
        DROP TABLE design_preferences_v1;
      `)
    },
  },
  {
    version: 3,
    name: 'direction-choice-style-id',
    up(database) {
      database.exec('ALTER TABLE direction_choices ADD COLUMN direction_id TEXT')
    },
  },
  {
    version: 4,
    name: 'prompt-run-audit',
    up(database) {
      database.exec('ALTER TABLE prompt_runs ADD COLUMN audit_json TEXT')
    },
  },
  {
    version: 5,
    name: 'prompt-audit-versions-and-generation-attempts',
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS prompt_audit_versions (
          id TEXT PRIMARY KEY,
          input_hash TEXT NOT NULL,
          prompt_run_id TEXT NOT NULL,
          audit_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (prompt_run_id) REFERENCES prompt_runs(id)
        );
        CREATE INDEX IF NOT EXISTS prompt_audit_versions_input_hash_idx
          ON prompt_audit_versions(input_hash);

        CREATE TABLE IF NOT EXISTS generation_attempts (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          prompt_audit_id TEXT,
          generation_id TEXT,
          attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
          status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
          usage_json TEXT NOT NULL,
          error_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (prompt_audit_id) REFERENCES prompt_audit_versions(id)
        );
        CREATE INDEX IF NOT EXISTS generation_attempts_asset_id_idx
          ON generation_attempts(asset_id, attempt_number);

        INSERT OR IGNORE INTO prompt_audit_versions
          (id, input_hash, prompt_run_id, audit_json, created_at, updated_at)
        SELECT json_extract(audit_json, '$.id'), input_hash, id, audit_json, created_at, updated_at
        FROM prompt_runs
        WHERE json_type(audit_json) = 'object'
          AND json_type(audit_json, '$.id') = 'text'
          AND length(json_extract(audit_json, '$.id')) > 0;
      `)
    },
  },
]

export function applyLearningSchema(database: DatabaseSync): void {
  database.exec('BEGIN IMMEDIATE')
  try {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `)
    const row = database.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null } | undefined
    const currentVersion = row?.version ?? 0
    for (const migration of learningMigrations) {
      if (migration.version > currentVersion) {
        migration.up(database)
        database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, new Date().toISOString())
      }
    }
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}
