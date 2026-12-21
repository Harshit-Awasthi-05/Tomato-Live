import { existsSync } from 'node:fs';
import bcrypt from 'bcrypt';
import type { Pool } from 'pg';
import { z } from 'zod';
import { closePg, pool as defaultPool } from './pg.js';

const seedEnvSchema = z.object({
  ADMIN_EMAIL: z.string().trim().toLowerCase().email('ADMIN_EMAIL must be a valid email'),
  ADMIN_PASSWORD: z
    .string()
    .min(8, 'ADMIN_PASSWORD must be at least 8 characters')
    .refine((val) => Buffer.byteLength(val, 'utf8') <= 72, {
      message: 'ADMIN_PASSWORD must be at most 72 bytes',
    }),
});

export interface SeedAdminResult {
  status: 'created' | 'already_exists';
  email: string;
}

export async function seedAdmin(
  email: string,
  password: string,
  targetPool: Pool = defaultPool,
): Promise<SeedAdminResult> {
  const existing = await targetPool.query<{ id: string; role: string }>(
    'SELECT id, role FROM users WHERE email = $1',
    [email],
  );

  const row = existing.rows[0];
  if (row) {
    if (row.role !== 'admin') {
      throw new Error(
        `User "${email}" already exists with role "${row.role}" (expected "admin")`,
      );
    }
    return { status: 'already_exists', email };
  }

  const passwordHash = await bcrypt.hash(password, 10);
  await targetPool.query(
    `INSERT INTO users (role, name, email, password_hash)
     VALUES ('admin', 'Admin', $1, $2)`,
    [email, passwordHash],
  );
  return { status: 'created', email };
}

async function main(): Promise<void> {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const parsed = seedEnvSchema.safeParse({
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Missing or invalid admin seed env: ${details}`);
  }

  try {
    const result = await seedAdmin(
      parsed.data.ADMIN_EMAIL,
      parsed.data.ADMIN_PASSWORD,
    );
    if (result.status === 'created') {
      console.log(`Seeded admin user: ${result.email}`);
    } else {
      console.log(`Admin user already exists: ${result.email}`);
    }
  } finally {
    await closePg();
  }
}

const isCliEntry =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('seed-admin.ts') ||
    process.argv[1].endsWith('seed-admin.js'));

if (isCliEntry) {
  main().catch((err: unknown) => {
    console.error(
      'Admin seed failed:',
      err instanceof Error ? err.message : String(err),
    );
    process.exit(1);
  });
}
