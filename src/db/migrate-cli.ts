import { runMigrations } from './migrate.js';
import { closePg } from './pg.js';

async function main(): Promise<void> {
  try {
    const result = await runMigrations();
    if (result.applied.length === 0) {
      console.log('No new migrations to apply.');
    } else {
      console.log(`Applied migrations: ${result.applied.join(', ')}`);
    }
  } finally {
    await closePg();
  }
}

main().catch((err: unknown) => {
  console.error(
    'Migration failed:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
