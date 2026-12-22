import { existsSync } from 'node:fs';
import { Pool } from 'pg';

async function main(): Promise<void> {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    connectionTimeoutMillis: 5000,
  });

  try {
    const [overCapRes, loadMismatchRes, multiAcceptRes] = await Promise.all([
      pool.query<{ user_id: string; capacity: number; active_load: number }>(
        `SELECT user_id, capacity, active_load
         FROM riders
         WHERE active_load > capacity OR active_load < 0`,
      ),
      pool.query<{
        user_id: string;
        active_load: number;
        expected_load: number;
      }>(
        `SELECT r.user_id, r.active_load, COALESCE(o.assigned_count, 0)::int AS expected_load
         FROM riders r
         LEFT JOIN (
           SELECT rider_id, COUNT(*)::int AS assigned_count
           FROM orders
           WHERE rider_id IS NOT NULL
             AND status NOT IN ('DELIVERED', 'CANCELLED')
           GROUP BY rider_id
         ) o ON o.rider_id = r.user_id
         WHERE r.active_load <> COALESCE(o.assigned_count, 0)`,
      ),
      pool.query<{ order_id: string; accepted_count: number }>(
        `SELECT order_id, COUNT(*)::int AS accepted_count
         FROM offers
         WHERE status = 'ACCEPTED'
         GROUP BY order_id
         HAVING COUNT(*) > 1`,
      ),
    ]);

    const ok =
      overCapRes.rows.length === 0 &&
      loadMismatchRes.rows.length === 0 &&
      multiAcceptRes.rows.length === 0;

    console.log(
      JSON.stringify(
        {
          ok,
          riders_over_capacity: overCapRes.rows,
          active_load_mismatches: loadMismatchRes.rows,
          orders_with_multiple_accepted_offers: multiAcceptRes.rows,
        },
        null,
        2,
      ),
    );

    if (!ok) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

void main();
