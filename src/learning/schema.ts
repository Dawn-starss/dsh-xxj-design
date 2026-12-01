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
