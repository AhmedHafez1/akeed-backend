// Builds the schema of the local Supabase database (see docs/LOCAL_DATABASE.md).
//
// The boot migrator applies every pending migration in one transaction, which
// Postgres rejects on an empty database: a later migration uses an enum value
// that an earlier one added. This applies one transaction per migration and
// records each one the way the boot migrator does.
//
// The address is fixed to the local stack, so this can never reach a real
// database.
const path = require('node:path');
const postgres = require('postgres');
const { readMigrationFiles } = require('drizzle-orm/migrator');

const LOCAL_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

async function main() {
  const sql = postgres(LOCAL_URL, { max: 1, onnotice: () => {} });
  try {
    await sql`create schema if not exists drizzle`;
    await sql`create table if not exists drizzle.__drizzle_migrations
      (id serial primary key, hash text not null, created_at bigint)`;
    const [last] = await sql`select created_at from drizzle.__drizzle_migrations
      order by created_at desc limit 1`;
    const pending = readMigrationFiles({
      migrationsFolder: path.resolve(__dirname, '../drizzle'),
    }).filter((m) => !last || Number(last.created_at) < m.folderMillis);

    for (const migration of pending) {
      await sql.begin(async (tx) => {
        for (const statement of migration.sql) await tx.unsafe(statement);
        await tx`insert into drizzle.__drizzle_migrations (hash, created_at)
          values (${migration.hash}, ${migration.folderMillis})`;
      });
    }
    console.log(`Applied ${pending.length} migrations.`);
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
