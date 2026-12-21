import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { pool } from './pg.js';

const MIGRATION_LOCK_ID = 72839104;

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export function computeChecksum(sql: string): string {
  // Normalize line endings so CRLF/LF differences across OSes do not trigger false mismatches.
  const normalized = sql.replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export async function runMigrations(
  targetPool: Pool = pool,
  migrationsDir: string = path.resolve(process.cwd(), 'migrations'),
): Promise<MigrationResult> {
  const entries = await readdir(migrationsDir);
  const files = entries.filter((name) => name.endsWith('.sql')).sort();

  const client = await targetPool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query('BEGIN');
    // Transaction-scoped lock prevents concurrent runners from racing and releases on commit/rollback.
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const existingResult = await client.query<{
      filename: string;
      checksum: string;
    }>('SELECT filename, checksum FROM schema_migrations');
    const existingByName = new Map(
      existingResult.rows.map((row) => [row.filename, row.checksum]),
    );

    for (const filename of files) {
      const fullPath = path.join(migrationsDir, filename);
      const sql = await readFile(fullPath, 'utf8');
      const checksum = computeChecksum(sql);

      const recordedChecksum = existingByName.get(filename);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== checksum) {
          throw new Error(
            `Migration "${filename}" was modified after being applied (checksum mismatch)`,
          );
        }
        skipped.push(filename);
        continue;
      }

      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
        [filename, checksum],
      );
      applied.push(filename);
    }

    await client.query('COMMIT');
    return { applied, skipped };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
