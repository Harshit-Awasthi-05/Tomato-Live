import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeChecksum, runMigrations } from '../../src/db/migrate.js';

function createMockPool(
  existingRows: Array<{ filename: string; checksum: string }> = [],
  failOnSql?: string,
) {
  const queries: Array<{ text: string; params?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (text: string, params?: unknown[]) => {
      queries.push({ text, params });
      if (text.startsWith('SELECT filename, checksum FROM schema_migrations')) {
        return { rows: existingRows };
      }
      if (failOnSql && text.includes(failOnSql)) {
        throw new Error('simulated SQL failure');
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };

  const pool = {
    connect: vi.fn(async () => client as unknown as PoolClient),
  };

  return { pool: pool as unknown as Pool, client, queries };
}

describe('runMigrations (unit)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies migrations in lexicographical order and records checksums', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tomato-mig-'));
    tempDirs.push(dir);
    await writeFile(path.join(dir, '002_second.sql'), 'SELECT 2;');
    await writeFile(path.join(dir, '001_first.sql'), 'SELECT 1;');

    const { pool, client, queries } = createMockPool();
    const result = await runMigrations(pool, dir);

    expect(result.applied).toEqual(['001_first.sql', '002_second.sql']);
    expect(result.skipped).toEqual([]);
    expect(queries.some((q) => q.text.includes('pg_advisory_xact_lock'))).toBe(
      true,
    );
    expect(queries.at(-1)?.text).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('fails loudly if an applied migration checksum has changed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tomato-mig-'));
    tempDirs.push(dir);
    await writeFile(path.join(dir, '001_first.sql'), 'SELECT 1; -- edited');

    const { pool, client, queries } = createMockPool([
      { filename: '001_first.sql', checksum: computeChecksum('SELECT 1;') },
    ]);

    await expect(runMigrations(pool, dir)).rejects.toThrow(/checksum mismatch/);
    expect(queries.at(-1)?.text).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back on SQL failure', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tomato-mig-'));
    tempDirs.push(dir);
    await writeFile(path.join(dir, '001_bad.sql'), 'BROKEN SQL;');

    const { pool, client, queries } = createMockPool([], 'BROKEN SQL');
    await expect(runMigrations(pool, dir)).rejects.toThrow(
      'simulated SQL failure',
    );
    expect(queries.at(-1)?.text).toBe('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
