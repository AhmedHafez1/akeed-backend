# Local database

Local development runs its own Supabase stack in Docker: Postgres, login (Auth),
file storage and Studio. Nothing here reaches production.

## Start

Docker Desktop must be running. From `akeed-backend/`:

```powershell
npx supabase@3.5.0 start -x realtime,edge-runtime,logflare,vector,imgproxy,supavisor
```

The first time, and after a reset, build the app's tables:

```powershell
node scripts/local-db-migrate.cjs
```

After that, the backend applies new migrations itself when it boots.

## Environment values

Every local Supabase stack uses the same fixed addresses and keys. Print the
secret key with `npx supabase@3.5.0 status`.

Backend env file:

```text
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
MIGRATION_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
SUPABASE_URL=http://127.0.0.1:54321
SUPABASE_SERVICE_ROLE_KEY=<secret key>
```

Frontend `.env.local`:

```text
NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:54321
NEXT_PUBLIC_SUPABASE_ANON_KEY=sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH
```

## What is different from production

- The database starts empty: sign up with email and password to get an account.
  Google sign-in is not set up locally.
- Only the WhatsApp templates that migrations create are present.
- Emails that Auth sends are caught at <http://127.0.0.1:54324>.
- Browse the data in Studio at <http://127.0.0.1:54323>.

## Stop and reset

`stop` keeps the data:

```powershell
npx supabase@3.5.0 stop
```

`db reset` erases the local data. Run the migrate script again afterwards:

```powershell
npx supabase@3.5.0 db reset
```

`supabase/migrations/` holds only the schema that predates `drizzle/`. Add new
schema changes to `drizzle/`.
