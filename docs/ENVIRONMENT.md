# Environment Management

This project uses `dotenv` and NestJS `ConfigModule` to manage environment variables across different stages (development, production, etc.).

## Environment Files

We use a hierarchical approach to environment files:

- **`.env`**: The default fallback configuration. Used if `NODE_ENV` is not set.
- **`.env.development`**: Used when `NODE_ENV=development`.
- **`.env.production`**: Used when `NODE_ENV=production` (create this from `.env.production.example`).

## How to Switch Environments

### Development

To run in development mode (which is the default if you don't set NODE_ENV, but explicit is better):

1. Ensure you have a `.env.development` file (copied from `.env` or created with proper secrets).
2. Set `NODE_ENV=development` in your shell or script.

**PowerShell:**

```powershell
$env:NODE_ENV="development"
npm run start:dev
```

**Bash/Zsh:**

```bash
export NODE_ENV=development
npm run start:dev
```

### Production

1. Create `.env.production` using `.env.production.example`.
2. Populate it with your production secrets.
3. Build and run:

```bash
export NODE_ENV=production
npm run build
npm run start:prod
```

### Deploying on Railway

The production `akeed-backend` service is set up for deploys without dropped requests. These settings live in the Railway service settings, not in the repository:

- **Start command `node dist/src/main`.** The build keeps the `src/` folder because `scripts/` compiles alongside it. Node receives `SIGTERM` itself, so the shutdown hooks stop the queue workers, close the HTTP server and return database connections. `npm start` (`nest start`) is slower to boot, and npm takes the signal instead.
- **Healthcheck `/api/health`, timeout 180 s.** Traffic moves to a new deployment only after this answers 200. Migrations run before the server listens, and the endpoint answers 503 while the database is unreachable.
- **Overlap 20 s.** The old deployment keeps serving for 20 s after the new one passes its healthcheck.
- **Draining 30 s.** The old deployment has 30 s between `SIGTERM` and `SIGKILL` to finish in-flight requests and jobs. It logs `app-shutdown` when it starts.

Without a healthcheck, Railway routes traffic as soon as the container starts, before the port is open, and callers get 502 "connection refused".

## Database Connection

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | required | Runtime queries. Direct Postgres and session connections use port 5432. Port 6543 uses transaction pooling with prepared statements off. |
| `DATABASE_TLS_CA` | unset | Supabase CA in PEM format, multiline or with literal `\n`. Supplying it requires verified TLS for the pool, diagnostics, watchdog and migrations. Use the DNS hostnames from Supabase. Unset preserves existing URL settings. |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` | Migrations take a session-scoped advisory lock the transaction pooler cannot hold; point this at the session pooler (port 5432). |
| `DATABASE_POOL_MAX` | `10` | Connections per backend process. On the session pooler the total across every process and tool must stay below the project's `pool_size`. |
| `DATABASE_IDLE_TIMEOUT_SECONDS` | `20` | How long an idle pooled connection stays open. Preserve the default during attribution. After measuring setup overhead and churn, transaction-pool deployments can opt in to `300`; session-pool deployments must continue releasing server slots promptly. |
| `DATABASE_LATENCY_PROBE` | `true` | Set to `false` to skip the `database-latency-probe` log line written once after boot (never written under `NODE_ENV=test`). |
| `DATABASE_CONNECT_TIMEOUT_SECONDS` | `10` | Time allowed to open a pooled connection, TLS and authentication included. |
| `DATABASE_MAX_LIFETIME_SECONDS` | `900` | Age at which a pooled connection is replaced. The driver retires it only after its current statement settles, so this recycles healthy connections and cannot free a stuck one. |
| `DATABASE_QUERY_TIMEOUT_MS` | `15000` | Deadline for one application statement, time queued for a pool connection included. The caller gets `DATABASE_TIMEOUT` and the driver is asked to cancel the statement. |
| `DATABASE_READ_TIMEOUT_MS` | `5000` | Deadline for the first run of a plain read outside a transaction. On a miss the read runs once more with `DATABASE_QUERY_TIMEOUT_MS`, on a replaced pool when the old one is stuck, so one stuck connection costs a read about this long. When unset and `DATABASE_QUERY_TIMEOUT_MS` is lower, it follows that value; set explicitly it must be at most `DATABASE_QUERY_TIMEOUT_MS`. |
| `DATABASE_TRANSACTION_TIMEOUT_MS` | `60000` | Deadline for a whole transaction, `BEGIN` to `COMMIT`. Must be at least `DATABASE_QUERY_TIMEOUT_MS`. |
| `DATABASE_PING_TIMEOUT_MS` | `3000` | Deadline for `select 1` in `/api/health` and in the pool watchdog. Must be shorter than `DATABASE_POOL_WATCHDOG_INTERVAL_MS`. |
| `DATABASE_POOL_WATCHDOG` | `true` | Set to `false` to turn the pool watchdog off. It never runs under `NODE_ENV=test`. |
| `DATABASE_POOL_WATCHDOG_INTERVAL_MS` | `5000` | Time between watchdog pings, counted from the end of the previous one. |
| `DATABASE_POOL_WATCHDOG_FAILURES` | `4` | Consecutive pings that miss `DATABASE_PING_TIMEOUT_MS` before the watchdog checks with a fresh connection, then replaces the pool or exits. |
| `DATABASE_POOL_RECYCLE` | `true` | Set to `false` to stop replacing stuck pool connections in process; a stuck pool then always ends the process. It never runs under `NODE_ENV=test`. |
| `DATABASE_POOL_RECYCLE_DEADLINES` | `3` | Statement or transaction deadlines within `DATABASE_POOL_RECYCLE_WINDOW_MS` that replace the pool when a fresh connection answers. |
| `DATABASE_POOL_RECYCLE_WINDOW_MS` | `60000` | Window in which those deadlines are counted. |
| `DATABASE_POOL_RECYCLE_COOLDOWN_MS` | `60000` | Minimum time between pool replacements. A pool found stuck within it ends the process instead. |

The detached probe uses one temporary client with a maximum of one connection, a 10-second connection timeout and a 15-second measurement deadline, then closes it. It reports median simple-protocol latency (`simpleMs`), median parameterized latency (`extendedMs`), their difference (`protocolOverheadMs`) and a known-cold first sample (`firstSampleMs`). The cold sample includes setup and driver type discovery; its difference from the warm median is diagnostic, not an isolated TCP-handshake measurement. Parameterized statements require two round trips with prepared statements disabled. The application pool's connection and lifetime bounds are the `DATABASE_CONNECT_TIMEOUT_SECONDS` and `DATABASE_MAX_LIFETIME_SECONDS` settings above.

### Deadlines and the pool watchdog

The Supabase transaction pooler can stop answering on a connection that stays open, and the driver waits on an open connection indefinitely. Every wait therefore has a client-side deadline. Connection setup has `DATABASE_CONNECT_TIMEOUT_SECONDS`. Each statement has `DATABASE_QUERY_TIMEOUT_MS`, and each transaction has `DATABASE_TRANSACTION_TIMEOUT_MS`. A missed statement or transaction deadline rejects the caller with `DatabaseTimeoutError` and logs a `database-deadline` warning with its `scope`, the issuing `caller` (function name, or file and line), the `statement` (its verb and first table, such as `select integrations`; never its values) and, inside a request, its `requestId`. A missed transaction rejects its caller once the pool-replacement decision below settles, so a caller that runs it again gets the replacement pool. The Meta webhook intake does that: its transaction has an 8 s deadline and runs once more after a miss, which is safe because events dedupe on their hash and customer messages on Meta's message id. A plain `select` outside a transaction, one that takes no row or advisory locks and moves no sequence, has the shorter `DATABASE_READ_TIMEOUT_MS` deadline and is instead run once more, with `DATABASE_QUERY_TIMEOUT_MS`, after the pool-replacement decision below settles, so a stuck connection does not fail the read; that warning has `outcome: retry`, and a second miss rejects. Transactions, writes, CTEs and locking reads are never retried. An HTTP request that does not handle the error answers 503 with code `DATABASE_TIMEOUT`. The outcome is unknown, as after a dropped connection: a write may still commit, so retries rely on the existing idempotency keys. These are client-side bounds and need nothing from the pooler. The server's own `statement_timeout` is unchanged.

A deadline frees the caller, not the connection. The driver keeps a connection until its statement settles, so a stuck connection stays stuck until the pool is replaced.

Replacing the pool swaps in a new driver client behind the same handle: the next statement opens fresh connections. Statements and transactions already running keep the old client for up to `DATABASE_TRANSACTION_TIMEOUT_MS`, then its sockets are destroyed, which rejects anything still waiting on them. Outside a transaction, two kinds of waiting statement move to the new client at once instead: a plain read, and any statement the driver had not yet sent. Each move logs `database-pool-reissue` with `kind` `read` or `unsent-write`. A write already sent stays, because it may have run. Each replacement logs `database-pool-recycle` with its `trigger` and the new `generation`, and `database-pool-recycle-drained` when the old client has ended. Replacements are at least `DATABASE_POOL_RECYCLE_COOLDOWN_MS` apart. Two triggers replace the pool:

- **Missed deadlines:** when `DATABASE_POOL_RECYCLE_DEADLINES` statement or transaction deadlines fall within `DATABASE_POOL_RECYCLE_WINDOW_MS`, a new single-connection client pings the database. If it answers, the pool is replaced, after a `database-deadline-burst` warning with `reason: pool-partly-stuck`. If it does not, the database is down; the burst is logged with `reason: database-unreachable` and the pool stays. Slow queries on a healthy database can trigger a replacement too; statements already running finish.
- **The pool watchdog**, when every connection is stuck.

The pool watchdog works as follows. Every `DATABASE_POOL_WATCHDOG_INTERVAL_MS` it runs `select 1` through the application pool against `DATABASE_PING_TIMEOUT_MS`. Each miss logs a `database-pool-watchdog` warning with `reason: timeout` and the running `consecutive` count. An error that comes back resets the count, because the driver is still talking to something. After `DATABASE_POOL_WATCHDOG_FAILURES` consecutive misses it pings once through a new single-connection client:

- **The fresh client answers:** the database is fine and the pool is stuck. When a replacement is allowed, the watchdog logs `database-pool-wedged` with `processAction: recycle`, replaces the pool and keeps checking. Within the cooldown of the last replacement (or with `DATABASE_POOL_RECYCLE=false`) it logs `database-pool-wedged` at fatal level with `processAction: exit` and `severity: critical`, then exits with code 1 without a graceful shutdown, because that would wait on the same connections. The platform restarts the instance, and queue jobs left active are retried.
- **The fresh client fails too:** the database or the network is down, and a restart would not help. The watchdog logs `database-pool-watchdog` with `reason: database-unreachable` and `severity: critical`, then keeps checking.

`/api/health` pings the same pool against `DATABASE_PING_TIMEOUT_MS` and answers 503 when the ping errors or misses the deadline, so it no longer stays open while requests hang.

HTTP responses carry numeric `Server-Timing` fields: `auth` (when authentication was attempted), `handler`, `total`, `db`, `dbmax`, `dbq` and `dbconn`. Guard failures and handler errors are covered; preflights report zero counters. Database duration includes pool wait and sums concurrent statements, so it can exceed wall time. Counts cover application statements, including nested savepoints' statements, but exclude driver-issued transaction-control/type-discovery SQL. New connection generations are observed at first statement use after opening or closing; the process-wide delta covers the request's time window and may appear in overlapping requests. It is not exclusive request ownership.

The `onboarding-state-read`, `verifications-list-read` and `verifications-overview-read` logs include the same database counters. The latter two report `sourcesMs`, `pageMs` and `enrichMs`. The list also reports `pageKind` (first or continuation), `includeContext` and `returnedRows`. Keep logs free of tenant identities, SQL, credentials, cursors and payloads. `DATABASE_LATENCY_PROBE=false` disables the boot measurement; it never runs under `NODE_ENV=test`.

### Measuring dashboard traffic

`GET /api/verifications` includes totals, capacity and permissions by default. Only requests with a valid continuation cursor and `include_context=false` omit `total_count` and `page_context`. The confirmations table loads 30 rows at a time and refreshes up to 90 in one request. Each refresh starts at the first page and follows the new cursors. Deploy the API first so older clients continue to receive all fields.

Compare seven complete UTC days before and after deployment. Record daily order and webhook counts, dashboard requests, rows per request, total `dbQueryCount`, errors and p95 duration. Compare Supabase Database and Shared Pooler Egress together, both per day and per order. Use Railway inbound bytes from ports 5432 and 6543 as a separate cross-check. Exclude days with incomplete reporting or a database route change. Check webhook backlogs, message failures and database timeouts before attributing a drop to the release.

### Activating verified database TLS

Use the project CA from Supabase database settings and DNS hostnames for both the runtime and migration URLs. Validate a separate connection with the same CA and a read-only query before rollout. Set `DATABASE_TLS_CA` for the backend and check that both migrations and the application pool connect. Confirm the new application sessions have `ssl = true` in `pg_stat_ssl` joined to `pg_stat_activity` by PID. Only enable server-side SSL enforcement once all clients have been verified. Check the hostname and CA if verification fails.

## Database Migrations

Drizzle Kit also respects the environment. To run migrations against a specific environment, ensure the variables are set before running the command, or rely on `drizzle.config.ts` loading logic.

```bash
# Push to development DB
export NODE_ENV=development
npm run db:push
```

## Shopify OAuth

- Configure the following variables for Shopify OAuth:
  - `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET`
  - `SHOPIFY_SCOPES` (e.g., `read_orders,write_orders`). The COD deposit order-edit path also needs `write_order_edits` and Shopify permission to apply discounts. The merchant handoff path uses the order metafield through `write_orders`.
  - `SHOPIFY_API_VERSION` (e.g., `2026-01`)
  - `SHOPIFY_PRODUCT_EDIT_PILOT_ORG_IDS` (comma-separated organization UUIDs, or `*` for every store; blank by default). Allows product edits and COD total review for eligible Shopify customers when Automatic mode is enabled. Product edits keep the order's original shipping charge and need no extra Shopify scope. Removing an organization from the list disables product edits for it.
  - `API_URL` (base URL used for OAuth callback and webhook addresses)
  - `SHOPIFY_REDIRECT_URI` (usually `${API_URL}/api/auth/shopify/callback`)
  - `SHOPIFY_TOKEN_ENCRYPTION_KEY` (required, AES-256-GCM key used to encrypt `integrations.access_token` and the refresh token in `shopify_offline_credentials` at rest; supported formats: 32-byte UTF-8, 64-char hex, or base64-encoded 32-byte key. It also encrypts outbound webhook signing secrets in `outbound_webhook_endpoints`; rotating this key makes stored webhook secrets unreadable until each merchant rotates theirs)

### Expiring offline tokens

Every install asks Shopify for an expiring offline token: a 1-hour access token and a 90-day refresh token that rotates on each use. Akeed renews the access token before an Admin API call when it ends within 5 minutes. A background job (every 15 minutes) renews refresh tokens that end within 14 days. Stores installed before expiring tokens move in batches.

| Variable | Use |
| --- | --- |
| `SHOPIFY_TOKEN_MIGRATION_ENABLED` | `true` or `false` (default). Moves installed stores still on a non-expiring token to an expiring one, a batch per run. It also lets a store move when the merchant opens Akeed. |
| `SHOPIFY_TOKEN_MIGRATION_BATCH_SIZE` | Stores moved per run. Default `10`, at most `100`. |
| `SHOPIFY_TOKEN_MIGRATION_SHOPS` | Optional comma-separated shop domains. When set, only these stores move (a canary). |
| `SHOPIFY_TOKEN_REFRESH_JOB_ENABLED` | `true` (default) or `false`. Renews refresh tokens that end within 14 days, so stores that make no Admin API calls keep access. |

A store whose refresh Shopify refuses is marked `reauth_required` and makes no more Admin API calls until the merchant opens Akeed, which acquires a new pair. `scripts/sql/shopify-offline-credential-status.sql` counts stores by credential state.

## Supabase Email Confirmation

- Add each deployed localized dashboard URL (for example, `https://app.example.com/en/dashboard` and `https://app.example.com/ar/dashboard`) to the Supabase Auth redirect allow list.
- Standalone signup passes the localized dashboard as `emailRedirectTo`. Confirmed users receive a Supabase session there, and the standalone auth gate provisions their organization before protected APIs run.
- Accounts that have not confirmed their email do not receive an organization record.

## Shopify Billing

- Configure billing behavior explicitly with:
  - `SHOPIFY_BILLING_REQUIRED`:
    - `true`: app must create a Shopify subscription during onboarding.
    - `false`: billing step is skipped and onboarding is marked complete.
  - `SHOPIFY_BILLING_SKIP_CUSTOM_APP_ERROR`:
    - `true`: if Shopify returns `Custom apps cannot use the Billing API`, onboarding continues without billing.
    - `false`: the same condition returns an API error.
  - `SHOPIFY_BILLING_CURRENCY` (e.g., `USD`)
  - `SHOPIFY_BILLING_TEST_MODE`:
    - `true`: creates test subscriptions (recommended outside production billing tests).
    - `false`: creates real charges (only for production billing validation).
  - `SHOPIFY_APP_PRICING_MODE`: `legacy` (default) retains Billing API checkout, `paused` pauses new paid checkout during the switch, and `hosted` sends merchants to Shopify's plan selection page. Keep the Partner API credentials configured in `paused` after hosted subscriptions exist so subscription reads can continue.
  - `SHOPIFY_PARTNER_ID`: numeric Partner Dashboard account ID from the Partner Dashboard URL. `SHOPIFY_PARTNER_APP_GID`: the app identifier in `gid://shopify/App/1234` format.
  - `SHOPIFY_PARTNER_API_ACCESS_TOKEN`: backend-only Partner API client token with Manage apps permission. Configure it together with both Partner IDs for subscription reads. The Partner API client is pinned to `2026-10` independently of `SHOPIFY_API_VERSION`.
  - `SHOPIFY_APP_HANDLE`: the app handle used in Shopify's hosted plan selection link (the part after `/apps/` in the Shopify Admin URL, not the App Store listing slug). All four values above are required in `hosted` mode.
  - `SHOPIFY_OVERAGE_ENABLED`: `false` (default) or `true`. Turns on extra messages past the included allowance, billed through the `extra-message` usage meter on the Shopify plans. Off, no store can reserve an extra message.
  - `SHOPIFY_OVERAGE_PILOT_SHOPS`: the shops that may use extra messages while `SHOPIFY_OVERAGE_ENABLED=true`, as comma-separated `*.myshopify.com` domains, or `*` for every shop. Empty means none.
  - `SHOPIFY_OVERAGE_REPORT_DELAY_MINUTES`: how long a sent extra message waits before it is reported to Shopify (default `30`, at most `240`), so a late failure usually arrives first and nothing has to be reversed. A message sent within 15 minutes of the end of the store's Shopify billing cycle is reported sooner, so it lands in that cycle.
  - `SHOPIFY_APP_EVENTS_API_VERSION`: the Shopify App Events API version that extra messages are reported to (default `2026-10`). Reports authenticate with `SHOPIFY_API_KEY` and `SHOPIFY_API_SECRET` through Shopify's client-credentials token.
  - `POST /api/onboarding/billing` requires `planId` and maps to built-in plans:
    - `starter`: free, 40 WhatsApp confirmations (60 for stores that claimed it before the allowance change) (no Shopify charge, onboarding auto-completes; one-time claim per store and per merchant WhatsApp number).
    - `lite`: `$3.99`/month, 150 messages in low-cost countries, 120 by default, and 60 in Kuwait.
    - `basic`: `$9.99`/month, 400 messages in low-cost countries, 300 by default, and 150 in Kuwait. Basic subscriptions activated before December 2, 2026 at 07:30 UTC keep a minimum of 300.
    - `pro`: `$22.99`/month, 1,500 messages in low-cost countries, 800 by default, and 400 in Kuwait. Pro subscriptions activated before `PRO_SCALE_ALLOWANCE_EFFECTIVE_AT` keep a minimum of 1,000.
    - `business`: public-facing Scale plan, `$49.99`/month, 4,000 messages in Algeria, Colombia, Egypt, India and Türkiye, 3,000 in Brazil, Iraq and Mexico, 2,000 by default, and 1,000 in Kuwait. Scale subscriptions activated before `PRO_SCALE_ALLOWANCE_EFFECTIVE_AT` keep a minimum of 2,500.
  - Plans do not include usage-based Shopify billing line items. When the included limit is reached, sending stops until renewal or upgrade.
  - `FREE_PLAN_CLAIM_PHONE_KEY`: secret key (at least 32 characters) for the HMAC-SHA256 hash of the merchant's WhatsApp number that each Starter claim keeps. Required outside development and tests, where a fixed local key is used. Generate it once (for example `openssl rand -hex 32`) and never change it: a new key makes every stored hash stop matching, so every number could claim Starter again. `npm run backfill:free-plan-claim-phones` hashes the numbers of claims made before this check and must run with the same key.
  - `CUSTOMER_PHONE_HASH_KEY`: secret key (at least 32 characters, different from `FREE_PLAN_CLAIM_PHONE_KEY`) for the HMAC-SHA256 hash of each customer's phone in customer history (`customer_order_outcomes`). Required outside development and tests, where a fixed local key is used. Generate it once (for example `openssl rand -hex 32`) and never change it: a new key splits every customer's history, since new orders would no longer match the old hashes.

## Standalone Account Activation

Standalone accounts do not wait for staff approval.

- Email verification is the only gate. Supabase issues no session until the address is confirmed, and Standalone provisioning (`POST /api/organizations`) requires that session, so the Supabase project's **Confirm email** setting must stay on. The backend does not re-check confirmation itself.
- Provisioning opens the credit account `active` and posts the one-time `free_grant` of `STANDALONE_FREE_GRANT` credits (default 40, one Akeed message each) in the same transaction as the organization and source, with the owner as `actor_id` and reason `signup_auto_activation`. This happens in both billing modes, so switching `STANDALONE_CREDIT_BILLING_ENABLED` on later never strands an account without credits. An EasyOrders or WooCommerce connect does the same through `provisionSourceBilling`, with the member who connected the store as `actor_id`; `usesPrepaidCredits` (`src/shared/billing/credit-eligibility.ts`) is the one list of credit-billed platforms.
- `STANDALONE_CREDIT_BILLING_ENABLED` still decides metering. While it is `true`, provisioning writes no Starter/`not_required` entitlement and sends consume credits. While it is `false`, provisioning writes that entitlement and the credit ledger is bookkeeping only.
- The grant is exactly-once at the database boundary: the ledger key is `standalone-free-grant:<orgId>:v1`, and `credit_ledger_free_grant_key` allows one `free_grant` row per organization. Retried or concurrent provisioning never grants twice. Never delete a committed grant or reset merchant history as a rollback.
- Migration `0035_standalone_auto_activation.sql` activates accounts left `pending_approval`, posts their grant (reason `auto_activation_backfill`), then drops `approved_by`/`approved_at`/`approval_reason` and the `pending_approval` status. It aborts, naming the organizations, if any pending account has a native source, native billing history, or other than exactly one owner. Escalate conflicts; never edit data ad hoc to make it pass.

### Standalone source eligibility and support policy

Standalone provisioning is eligible only for a confirmed Supabase user without a membership, or for a staff-approved organization that has no commerce source. A retry may reuse the organization's existing active Standalone source. The operation must preserve the authenticated user's deterministic first-membership selection and may create only an owner membership for a new organization.

An organization is not eligible when it owns any Shopify or other native commerce source, including an inactive historical source. It is also not eligible when it has multiple active sources or other ambiguous ownership. Support must not deactivate, replace, relabel, or convert a source to make provisioning pass. Source switching and implicit legacy repair are outside the Standalone MVP.

Before migration or staff approval, report legacy multiple-active-source conflicts with:

```sql
SELECT
  org_id,
  COUNT(*) FILTER (WHERE is_active) AS active_source_count,
  ARRAY_AGG(id ORDER BY created_at) FILTER (WHERE is_active) AS active_source_ids,
  ARRAY_AGG(platform_type ORDER BY created_at) FILTER (WHERE is_active) AS active_platforms
FROM integrations
GROUP BY org_id
HAVING COUNT(*) FILTER (WHERE is_active) > 1
ORDER BY org_id;
```

Migration `0026_standalone_source_provisioning.sql` deliberately aborts while these conflicts exist. Record the reported organization and source identifiers; never continue by editing application data ad hoc.

Any exceptional intervention requires an approved support or migration ticket, named operator, reason, timestamp, and before/after source snapshots. Use a separately reviewed migration or runbook with explicit rollback. Rollback means disabling credit approval or reverting the application release while retaining organizations, memberships, integrations, entitlements, audit rows, and usage history; it does not mean deleting or converting sources.

## Standalone Paymob Billing

`STANDALONE_CREDIT_BILLING_ENABLED` is the single switch. While it is `false` the deployment is dark: `UsageAccountingRouter.mode()` keeps Standalone sources on the periodic plan, no `PAYMOB_*` value is read, and the merchant billing APIs refuse a purchase with `BILLING_DISABLED`. Nothing about the credit tables changes, so a rollback is the same switch in reverse — holds already taken settle through credits, because settlement follows the `accounting_mode` persisted on each dispatch rather than the flag.

Setting it to `true` makes every variable below required and validated at startup (the one exception is the wallet id in `test` mode, see its row). Validation is deliberately strict: a placeholder value, a hostname that reads as a sandbox in `live` mode, credentials or a query string in a URL, or a key whose embedded `test`/`live` marker disagrees with `PAYMOB_MODE` all abort boot rather than reaching a payment.

| Variable | Notes |
| --- | --- |
| `PAYMOB_MODE` | `test` or `live`. Live requires public HTTPS hostnames throughout. |
| `PAYMOB_BASE_URL` | Paymob API origin. Every outbound call is built from this; there is no hard-coded host. |
| `PAYMOB_CALLBACK_URL` | Processed callback. The pathname **must** be `/api/webhooks/payments/paymob`, which is where the controller is mounted. |
| `PAYMOB_RETURN_URL` | Prefer the locale-less Standalone `/billing/return` URL so `NEXT_LOCALE` restores locale. Akeed appends only `purchaseRef`; the redirect is context only and never grants credits. |
| `PAYMOB_SECRET_KEY` | Server-only. Sent as `Authorization: Token <secret>` to the Intention API (checkout). |
| `PAYMOB_API_KEY` | Server-only. The account's legacy API key (Dashboard → Settings → API Key), the same in test and live. Transaction inquiry is a legacy endpoint that answers the secret key with 401, so Akeed mints an `auth_token` from this key at `/api/auth/tokens`, reuses it for 50 minutes and sends it in the inquiry body. A value that matches or looks like the secret or public key aborts boot. |
| `PAYMOB_HMAC_SECRET` | Server-only. Verifies the processed callback. |
| `PAYMOB_PUBLIC_KEY` | Reaches the browser inside the hosted checkout URL. |
| `PAYMOB_CARD_INTEGRATION_ID` | Online card integration: the numeric id from Developers → Payment Integrations (e.g. `5911539`). Digit-only ids are sent to Paymob as numbers — a string would be looked up as an integration *name* — so leading zeros and values beyond the safe-integer range are rejected at startup. The same rule applies to the wallet id. |
| `PAYMOB_WALLET_INTEGRATION_ID` | Mobile wallet (Vodafone Cash). Must differ from the card integration. Required in `live`. In `test` it may be left empty: Paymob enables wallets per account on request, so a sandbox can run card-only — checkout then offers only the card integration and a callback naming any other integration is quarantined. |
| `PAYMOB_CHECKOUT_EXPIRATION_SECONDS` | Intention lifetime; also the local `checkout_expires_at`. |

Pricing is server-owned and never read from a request: `STANDALONE_CREDIT_PRICE_MINOR` (100 piastres: one stored credit, which is one Akeed message; an own-number message costs half), `STANDALONE_PURCHASE_MIN` (100), `STANDALONE_PURCHASE_MAX` (5000), `STANDALONE_PURCHASE_STEP` (50), `STANDALONE_LOW_BALANCE_THRESHOLD` (10). Startup rejects a min/max that are not ordered multiples of the step, or a maximum total that would overflow the integer money columns.

### Billing integrity reconciliation

The dedicated `billing-reconciliation` BullMQ queue runs one worker at a time. It registers a nightly scheduler for 02:30 Africa/Cairo and also accepts immediate jobs after staff settlement entry or an operator-requested run. These settings are validated at startup:

| Variable | Default | Notes |
| --- | ---: | --- |
| `STANDALONE_BILLING_SCHEDULED_INQUIRY_ENABLED` | `false` | Enables Paymob inquiries made by scheduled jobs only. The existing staff inquiry remains available. |
| `STANDALONE_BILLING_RECONCILIATION_REPORT_ONLY` | `true` | Persists comparisons and findings without changing purchase or credit state. |
| `STANDALONE_BILLING_RECONCILIATION_CRON` | `30 2 * * *` | Five-field nightly schedule. |
| `STANDALONE_BILLING_RECONCILIATION_TIMEZONE` | `Africa/Cairo` | IANA timezone used by BullMQ. |
| `STANDALONE_BILLING_RECONCILIATION_BATCH_SIZE` | `50` | Keyset page size, capped at 100. |
| `STANDALONE_BILLING_RECONCILIATION_LOOKBACK_DAYS` | `7` | Recent settled/refunded/disputed purchase window. Stale or flagged purchases are checked regardless of age. |
| `STANDALONE_BILLING_STALE_PENDING_MINUTES` | `30` | Grace period after checkout expiry before a pending purchase is flagged. |
| `STANDALONE_BILLING_BACKLOG_ALERT_COUNT` | `25` | Open-finding count threshold. |
| `STANDALONE_BILLING_BACKLOG_ALERT_AGE_MINUTES` | `120` | Oldest-open-finding threshold. |
| `STANDALONE_BILLING_PAYMOB_SLOW_MS` | `5000` | Slow inquiry threshold. |
| `STANDALONE_BILLING_PAYMOB_ERROR_RATE_PERCENT` | `20` | Provider degradation threshold. |
| `STANDALONE_BILLING_PAYMOB_ERROR_RATE_MIN_ATTEMPTS` | `5` | Minimum sample before the error-rate alert applies. |

Keep the two safety switches at their defaults for the initial deploy. Local invariants, settlement comparisons, product/finance metrics, health checks, and retention cleanup continue even while scheduled provider inquiry is disabled.

### Handling secrets

- `PAYMOB_SECRET_KEY`, `PAYMOB_API_KEY` and `PAYMOB_HMAC_SECRET` are server-only and never leave the process. The structured logger redacts them by key name, and provider error bodies are reduced to a name and message before they are logged.
- The hosted-checkout URL embeds the intention client secret in its query, so the whole URL is a credential. It is returned once to the merchant who created the purchase, never persisted, never logged, and never present in any list or detail response. An idempotent replay of the same `Idempotency-Key` therefore answers `checkoutUrl: null` with `CHECKOUT_URL_ALREADY_ISSUED`; a fresh attempt needs a fresh key.
- Akeed stores no PAN, CVV, wallet credential or reusable token. Card metadata that arrives on a callback is redacted from logs and only its hash is persisted.

### Callback configuration

Configure the processed callback on **both** the card and the mobile-wallet integration records in the Paymob dashboard, pointing at `PAYMOB_CALLBACK_URL`. The per-intention `notification_url` is sent as well, but Paymob documents it as card-only, so the dashboard setting is what makes wallet callbacks arrive.

Do not enable Vodafone Cash traffic until a wallet callback has been captured in sandbox. Its payload shape is unverified, and the HMAC field order is a provider contract detail — see `src/infrastructure/spokes/paymob/fixtures/README.md` for the capture procedure. The response (browser) callback is never authority for a grant; only the verified processed callback is.

### Recovery

A checkout whose response was lost leaves the purchase `pending` with `reconciliation_required`. Polling `GET /api/billing/purchases/:reference` triggers a rate-limited inquiry against the same reference, and the inquiry result flows through the same ingestion path as a callback with the same fingerprint — so whichever arrives second is a proven replay and cannot grant twice. A purchase is marked `expired` only when an inquiry confirms no success; a missing callback alone never expires one.

## Standalone Billing Operations (staff console)

Staff inspect and reconcile Standalone credit accounts under `/api/admin/standalone-billing` (see the [operations runbook](STANDALONE_BILLING_OPERATIONS_RUNBOOK.md)). Every route already requires `ADMIN_CONTROL_TOWER_ENABLED`, the Supabase `akeed_role = admin` claim and, with `ADMIN_REQUIRE_AAL2`, an MFA session. Writes need two more settings:

| Variable | Notes |
| --- | --- |
| `STANDALONE_BILLING_OPERATIONS_ENABLED` | `true` or `false` (default). While `false`, staff can list, open and preview accounts but every apply, dispatch resolution, inquiry and provider-evidence route answers `403 STANDALONE_BILLING_OPERATIONS_DISABLED`. |
| `STANDALONE_BILLING_OPERATOR_IDS` | Comma-separated Supabase user ids of the staff allowed to write. Required, and each entry must be a UUID, whenever the switch is `true`; startup fails otherwise. Staff not listed get `403 STANDALONE_BILLING_OPERATOR_REQUIRED`. |

Roll out read-only first (switch off), name operators only after a recovery drill, and roll back by turning the switch off. Nothing is deleted on rollback: ledger entries, purchases, provider events and audit rows all stay.

## Standalone Bulk Order Import

`/api/order-imports` lets a Standalone owner or admin upload a CSV or XLSX file of orders. The behavior is documented in `BULK_ORDER_IMPORT.md`. Every route is hidden behind one switch, and the limits bound the cost of a single upload (the file is held in memory and parsed in the request). Each limit can be lowered; startup fails if one is raised past its default.

| Variable | Notes |
| --- | --- |
| `STANDALONE_BULK_IMPORT_ENABLED` | `true` or `false` (default). While `false`, every import route answers `403 IMPORT_DISABLED`. Rollback is turning it off; the import tables stay. |
| `BULK_IMPORT_PILOT_ORG_IDS` | Pilot allow-list, checked together with `STANDALONE_BULK_IMPORT_ENABLED`: a comma-separated list of organization UUIDs (a malformed entry fails startup). While it has entries, every other organization is treated as if the flag were off (`403 IMPORT_DISABLED`, and no "Import from file" action), with stop still allowed. Empty (default) means every Standalone organization, which is general availability. Batches already releasing finish whatever the list says. Rollback for one merchant: remove its UUID. |
| `BULK_IMPORT_MAX_ROWS` | Non-empty data rows per file, 1–100 (default 100). Above it: `422 IMPORT_ROW_LIMIT_EXCEEDED`. A value above 100 fails boot validation. |
| `BULK_IMPORT_MAX_COLUMNS` | Columns per file, 1–100 (default 100). Above it: `422 IMPORT_COLUMN_LIMIT_EXCEEDED`. |
| `BULK_IMPORT_MAX_OPEN_DRAFTS` | Unexpired drafts per organization, 1–20 (default 3). A new upload first deletes the uploader's own drafts, so only other members' drafts count. One more: `409 IMPORT_TOO_MANY_DRAFTS`. |
| `BULK_IMPORT_MAX_FILE_BYTES` | Upload size, 1024–5242880 (default 5 MB). Enforced while the body streams in: `413 IMPORT_FILE_TOO_LARGE`. |
| `BULK_IMPORT_MAX_UNCOMPRESSED_BYTES` | Total inflated size of an XLSX package, 1–50 MB (default 50 MB). Counted while inflating, so a zip bomb is stopped early: `422 IMPORT_FILE_UNREADABLE`. |
| `BULK_IMPORT_PARSE_TIMEOUT_MS` | Budget for reading one file, 1000–20000 (default 20000). Exceeding it answers `422 IMPORT_FILE_UNREADABLE`. |
| `BULK_IMPORT_MAX_ORDER_AGE_DAYS` | Oldest order date an import confirms, in days before today in the store timezone, 1–90 (default 7). Older rows are `excluded` with `ORDER_TOO_OLD`. Pilot default; revisit against pilot data. |
| `BULK_IMPORT_RELEASE_PER_MINUTE` | First messages an organization's releasing imports send per minute, shared by all of them, 1–120 (default 20). The release job ticks every 30 s and releases `ceil(rate × 0.5)` held orders per tick. A conservative default, not a Meta threshold. Manual and Shopify orders never pass through it. |
| `BULK_IMPORT_QUOTE_SECRET` | HMAC secret that signs the start quote (`GET /:id/start-quote`), so `POST /:id/start` can prove the count and balance the merchant saw. At least 32 characters; required while `STANDALONE_BULK_IMPORT_ENABLED=true`, otherwise startup fails. Rotating it only invalidates quotes younger than 10 minutes (`409 IMPORT_QUOTE_STALE`, the dialog re-quotes). |

## Server Order API

`POST /api/v1/orders` accepts orders from a merchant's own server, authenticated by an integration API key. These variables bound what the route can cost; none is required, and startup fails on a value outside its range.

| Variable | Notes |
| --- | --- |
| `ORDER_API_RATE_LIMIT_PER_INTEGRATION` | Requests a minute for one integration, 1–6000 (default 60). Counted by integration, not by key, so rotating or adding keys does not raise it. Above it: `429 API_RATE_LIMITED` with `Retry-After` (seconds). |
| `ORDER_API_RATE_LIMIT_GLOBAL` | Authenticated requests a minute across all integrations, 1–60000 (default 300). Counted only for requests the integration limit let through. Above it: `429 API_RATE_LIMITED`. |
| `ORDER_API_RATE_LIMIT_PRE_AUTH_PER_IP` | Requests a minute from one client address, counted before the key is checked, 1–120000 (default 600). It bounds traffic with a bad or missing key. The app does not set `trust proxy`, so behind a proxy every client shares one address and this is a ceiling for the whole route; keep it at or above the global limit. |
| `ORDER_API_MAX_BODY_BYTES` | Largest request body under `/api/v1`, 1024–102400 (default 32768). Checked while the body is read, before authentication, validation or ingestion: `413 API_PAYLOAD_TOO_LARGE`. |

The limits must satisfy per-integration ≤ global ≤ pre-auth, otherwise startup fails. All three count requests in a 60-second window; a blocked bucket stays blocked for 60 seconds. They are separate from verification usage, which the readiness gates own. The route skips the app-wide 60-a-minute IP throttler.

The counters live in memory, which is correct for one backend instance. Do not run a second API instance before moving the throttler to Redis-backed storage.

Every `/api/v1/orders` error answers `{code, message, correlationId}` (validation failures add `fieldErrors`), and every response carries `X-Correlation-Id`. A client may send its own `X-Correlation-Id` (8–64 letters, digits, `.`, `_` or `-`); any other value is replaced. Support triage starts from that ID: ask the integrator for it, then filter the backend log for `"action":"order-api-request"` and the ID. The line holds the integration, the key prefix, the outcome code, the HTTP status, the duration and the order ID, and never the key, the body or customer data.

## EasyOrders Connection

The authorized connection of an EasyOrders store, its order-webhook ingestion and its remote status writes. Each has its own switch, off by default. Setup, health, disconnect and reconnect add no variable: connect and reconnect follow the connect switch and the pilot list, while disconnect and the health read work with everything off, so turning the feature off never traps a merchant in a connection.

| Variable | Notes |
| --- | --- |
| `EASYORDERS_CONNECT_ENABLED` | `true` or `false` (default). While `false`, `POST /api/easyorders/install` and the install callback answer `404 EASYORDERS_CONNECT_UNAVAILABLE`, the status endpoint reports `unavailable`, and signup cannot create a source-less organization (`409 SOURCE_CONNECT_UNAVAILABLE`) unless another connectable source (`WOOCOMMERCE_CONNECT_ENABLED`) is on. Rollback is turning it off; connected integrations and both EasyOrders tables stay. |
| `EASYORDERS_PILOT_ORG_IDS` | Optional pilot allow-list: a comma-separated list of organization UUIDs (a malformed entry fails startup). Empty (default) means any organization may start an install or have a callback honoured; a populated list restricts access to listed organizations. Removing a UUID stops new installs for that organization; an existing connection is not removed. |
| `EASYORDERS_PUBLIC_API_BASE_URL` | Required when enabled. Public base of this API, used to build the install callback URL and the two webhook URLs. Must be `https` outside development (the API key travels through the seller's browser to it). No trailing slash, query or fragment. |
| `EASYORDERS_APP_BASE_URL` | Required when enabled. Public base of the web app: the post-install redirect (`/<locale>/onboarding`) and the app icon. Same rules as above. |
| `EASYORDERS_INGESTION_ENABLED` | `true` or `false` (default). While `false`, `POST /webhooks/easyorders/orders/:token` and `.../status/:token` answer `404` and store nothing. Independent of the connect switch, so a store can be connected and checked before its orders are accepted. Rollback is turning it off; events already queued are still processed. |
| `EASYORDERS_OUTCOME_SYNC_ENABLED` | `true` or `false` (default). While `false` the EasyOrders outcome adapter has no capability: no order status is ever read from or written to EasyOrders, every outcome is recorded as `unsupported` in `commerce_outcome_syncs`, and the merchant's cancel action is not offered. Rollback is turning it off; a retry already queued then records `unsupported` and stops. Turn it on last of the three switches. |
| `SHOPIFY_TOKEN_ENCRYPTION_KEY` | Already required for Shopify. It also encrypts the EasyOrders API key and webhook secrets, so startup fails when EasyOrders connect, ingestion or outcome sync is enabled without it. |

The frontend shows the source picker on signup only when `NEXT_PUBLIC_EASYORDERS_CONNECT_ENABLED=true`. Turn the backend switch on first: an account that picked EasyOrders while the backend switch is off gets a normal Standalone organization.

EasyOrders requests are limited to 30 a minute per integration (at most 20 of them order lookups, so outcome writes keep headroom), counted in memory: correct for one backend instance, like the other throttlers. An outcome costs two requests, three when a lost answer forces a read-back. Outcome retries run on the `commerce-outcome-sync` BullMQ queue, which needs Redis like the other queues. An order that fails while the queue is down is recovered by the webhook reconciler, which is off unless `WEBHOOK_RECONCILIATION_ENABLED=true`.

`WEBHOOK_RETENTION_ENABLED` (default `true`) keeps the hourly `webhook-events-retention` job that deletes `webhook_events` rows no reader needs after 48 hours (see [webhook event retention](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#webhook-event-retention)). `false` removes the schedule; nothing else changes.

The install callback is called by the seller's browser from `https://app.easy-orders.net`. Its CORS answer is fixed to that origin in `src/shared/config/route-scoped-cors.config.ts` and ignores `CORS_ALLOWED_ORIGINS`.

## WooCommerce Connection

The application-authentication connection of a WooCommerce store, its signed order-webhook ingestion and its outcome writes to the store. Each has its own switch, off by default. Setup, health, the connection check, re-enable and disconnect add no variable.

| Variable | Notes |
| --- | --- |
| `WOOCOMMERCE_CONNECT_ENABLED` | `true` or `false` (default). While `false`, `POST /api/woocommerce/install` and the install callback answer `404 WOOCOMMERCE_CONNECT_UNAVAILABLE` and the status endpoint reports `unavailable`. Signup can create a source-less organization while this switch or `EASYORDERS_CONNECT_ENABLED` is on. Rollback is turning it off; connected integrations and both WooCommerce tables stay. |
| `WOOCOMMERCE_PILOT_ORG_IDS` | Optional pilot allow-list: a comma-separated list of organization UUIDs (a malformed entry fails startup). Empty (default) means any organization may start an install or have a callback honoured; a populated list restricts access to listed organizations. |
| `WOOCOMMERCE_PUBLIC_API_BASE_URL` | Required when enabled. Public base of this API, used to build the install callback URL and the webhook delivery URL Akeed registers in the store. Must be `https` outside development (the store posts the new API keys to it). No trailing slash, query or fragment. |
| `WOOCOMMERCE_APP_BASE_URL` | Required when enabled. Public base of the web app: the `return_url` the store sends the merchant back to (`/<locale>/onboarding`). Same rules as above. |
| `WOOCOMMERCE_INGESTION_ENABLED` | `true` or `false` (default). While `false`, `POST /api/woocommerce/webhooks/:token` answers `404 WOOCOMMERCE_INGESTION_UNAVAILABLE` to every order delivery and stores nothing; the ping on a known token is still answered `200`. Independent of the connect switch. Rollback is turning it off; events already queued are still processed. |
| `WOOCOMMERCE_OUTCOME_SYNC_ENABLED` | `true` or `false` (default). While `false` the WooCommerce outcome adapter has no capability: no order is ever read from or written to a store, every outcome is recorded as `unsupported` in `commerce_outcome_syncs`, and the merchant's cancel action is not offered. Independent of the other two switches. Rollback is turning it off; a retry already queued then records `unsupported` and stops. Turn it on last of the three switches. |
| `SHOPIFY_TOKEN_ENCRYPTION_KEY` | Already required for Shopify. It also encrypts the WooCommerce consumer key, consumer secret and webhook secret, so startup fails when WooCommerce connect, ingestion or outcome sync is enabled without it. |

The frontend offers WooCommerce on signup only when `NEXT_PUBLIC_WOOCOMMERCE_CONNECT_ENABLED=true`. Turn the backend switch on first.

Every request Akeed sends to a store goes through the restricted outbound client (`src/shared/http/restricted-http.ts`): HTTPS on port 443, public addresses only, no redirects, 10 seconds and a capped response. It has no setting. The install callback is expected from the store's server and has no route-scoped CORS entry.

WooCommerce has no request budget: no rate limit is documented, and Akeed sends two or three requests per outcome (a read, a write, and a note for a confirmation; one more read when an answer is lost). A `429` or `503` from the store's host is retried, and its `Retry-After` is honored through the outcome retry policy. Outcome retries run on the `commerce-outcome-sync` BullMQ queue, which needs Redis like the other queues.

WooCommerce disables a webhook after five consecutive answers that are not `2xx`. While `WOOCOMMERCE_INGESTION_ENABLED` is `false` every order delivery is such an answer, so turn ingestion on before any organization connects. A store connected earlier needs its webhooks re-enabled (Settings → order source, or `POST /api/woocommerce/connection/webhooks/enable`) once ingestion is on. Orders placed in between are not imported later.

## WhatsApp (Meta) Configuration

- Use global Meta Cloud API credentials for sending and webhook verification:
  - `WA_PHONE_NUMBER_ID`
  - `WA_ACCESS_TOKEN`
  - `WA_VERIFY_TOKEN`
  - `META_APP_SECRET`
- `WA_BUSINESS_ACCOUNT_ID` (the WhatsApp Business Account ID, numeric) is
  required only when `WHATSAPP_TEMPLATE_SYNC_ENABLED=true`; startup fails
  without it then. Sending and message webhooks never read it. See
  [WhatsApp templates](#whatsapp-templates) below.

`META_GRAPH_API_VERSION` sets the Graph API version for every Meta call:
message sends, templates and the Conversions API. It defaults to `v26.0`.
Startup fails on a value that doesn't look like `v26.0`. Read Meta's changelog
and run the send characterization spec before changing it.

`META_WEBHOOK_DURABLE_ENABLED` decides how `POST /webhooks/whatsapp` runs. With
`true`, each signed POST is stored and answered, then processed on the
`meta-webhook-processing` queue with retries. With `false` or unset, it's
processed inside the request. The worker, sweep and purge run either way, so
stored events still drain. Startup fails on any other value. See
[Integrations, webhooks and automation](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md).

`CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS` (default `7`) is how far back a
customer message that quotes no order may reach for the latest confirmation
or reminder sent to that customer from the same number. Explicit quotes are
not limited by it. Startup fails on anything but a whole number from 1 to 30.
See Customer messages in
[Integrations, webhooks and automation](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md).

`META_APP_SECRET` is the App Secret from the Meta app dashboard (App settings >
Basic). It signs every inbound webhook. **If it does not match, the signature
guard rejects every delivery, read and reply callback**, and the symptom is not
an error the merchant can see — verifications simply sit at `sent` forever with
`confirmed_at` null. `validateEnv` (`src/shared/config/env-validation.ts`)
therefore refuses to boot when any of these are missing, or when
`META_APP_SECRET` is still the `.env.example` placeholder outside development.

The Meta app must also have the **`messages`** webhook field subscribed —
delivery/read statuses and inbound customer replies both arrive on that one
field. To tell the failure modes apart, grep the backend log for:

- `meta-webhook-request-received` — Meta reached this host at all.
- `meta-signature-verify` with `outcome: failure` — reached us and was rejected
  (wrong `META_APP_SECRET`).
- `whatsapp-webhook-receive` with `messageCount` / `statusCount` — accepted, and
  how much of each kind arrived.

### WhatsApp templates

Template sync, template webhooks and the send guardrail. Every
switch is off by default. With all of them off, any template active in Akeed
is sent, whatever Meta says about it.

| Variable | Notes |
| --- | --- |
| `WHATSAPP_TEMPLATE_SYNC_ENABLED` | `true` or `false` (default). Turns on the 6-hourly sync from Meta (BullMQ queue `whatsapp-template-sync`), the on-demand sync and the template webhooks. Needs `WA_BUSINESS_ACCOUNT_ID`, and a `WA_ACCESS_TOKEN` with the `whatsapp_business_management` permission. While `false`, template webhooks are acknowledged and ignored, and the schedule is removed. Turning it off keeps the last snapshot. |
| `WHATSAPP_TEMPLATE_GUARDRAIL_ENABLED` | `true` or `false` (default). A send uses only a template that is active in Akeed **and** approved at Meta; otherwise the language default, otherwise the send is skipped as `template_unavailable` (nothing is sent and no usage is taken). It acts only once this environment has synced at least once: before the first successful sync, sends behave as with the switch off. Rollback is turning it off. |
| `WHATSAPP_TEMPLATE_OPERATIONS_ENABLED` | `true` or `false` (default). While `false`, every template write under `/api/admin/templates`, the on-demand sync included, answers `403 WHATSAPP_TEMPLATE_OPERATIONS_DISABLED`. The writes are drafts (`/drafts`, `/drafts/:id`, `/drafts/validate`), submission to Meta (`/drafts/:id/submit`, `/drafts/:id/reconcile`), a text edit (`/:key/edit`), `/:key/activate`, `/:key/deactivate`, `/:key/set-default` and `/:key/retire`, and the image twins (`/image-twins`, `/image-twins/activate`). Turning it off is the rollback: templates already approved and active keep sending. `GET /api/admin/session` reports `template_operations.enabled` and `.operator`, so the admin UI hides the controls. |
| `WHATSAPP_TEMPLATE_OPERATOR_IDS` | Comma-separated Supabase user ids of the staff allowed to write templates. Empty (the default) means every staff member may write while operations are on. When IDs are listed, staff not listed get `403 WHATSAPP_TEMPLATE_OPERATOR_REQUIRED`. Startup fails on an entry that is not a UUID. |
| `META_APP_ID` | The Meta app's numeric ID (App settings › Basic). Needed only by **Create missing twins** in Admin › Templates (`POST /api/admin/templates/image-twins`), which uploads the sample image Meta reviews an image-header template with. Without it that action answers `503 WHATSAPP_TEMPLATE_IMAGE_TWIN_NOT_CONFIGURED`. It is also required while `WHATSAPP_OWN_NUMBER_CONNECT_ENABLED=true` (see [Merchant own WhatsApp number](#merchant-own-whatsapp-number)). Startup fails on a value that is not digits. |
| `WHATSAPP_TEMPLATE_TEST_PHONES` | Comma-separated staff phone numbers a template test may be sent to from the admin Templates page, in international format (`+201001234567`; a leading `00` and spaces, dashes or brackets are accepted). Empty (the default) keeps staff test sends off: `403 WHATSAPP_TEMPLATE_TEST_SEND_DISABLED`. A number not on the list gets `403 WHATSAPP_TEMPLATE_TEST_PHONE_NOT_ALLOWED`. Startup fails on an entry that is not an international number. Set it per environment: a test goes out from that environment's own sender. A test send also needs `WHATSAPP_TEMPLATE_OPERATIONS_ENABLED` and a named operator. |

Rollout, per environment, dev first:

1. Subscribe the Meta app's webhook to `message_template_status_update`,
   `message_template_quality_update` and `template_category_update`, next to
   `messages` (see below).
2. Set `WA_BUSINESS_ACCOUNT_ID`, turn on `WHATSAPP_TEMPLATE_SYNC_ENABLED`, and
   run one sync (`POST /api/admin/templates/sync` as an operator). Read the
   result: every registry template should be `approved`, with nothing
   `missing`.
3. Turn on `WHATSAPP_TEMPLATE_GUARDRAIL_ENABLED` last.

Rollback: turn off the guardrail to send any active template again; turn off
sync to stop reading Meta (the last snapshot stays). Nothing is deleted. The
[template support runbook](WHATSAPP_TEMPLATE_SUPPORT_RUNBOOK.md)
has the steps for support.

Logs to grep:

- `whatsapp-template-sync` — each run, with counts or a neutral `errorCode`
  (`rate_limited`, `auth_failed`, `permission_denied`, `provider_error`,
  `network`, `not_configured`, `too_many_pages`, `persistence_failed`).
  `GET /api/admin/templates/sync/runs` lists the last 20 runs.
- `whatsapp-template-alert` — staff alerts, with `alertCode`
  `template_unavailable` (critical: a template in use can no longer be sent),
  `template_recategorized` (critical: Meta moved, or will move, a template in
  use out of `utility`; it keeps being sent), `template_text_changed`
  (attention: the text at Meta differs from the last snapshot) or
  `template_sync_failed` (attention). A line names the template key, its
  state and how many active stores send it; never template text or customer
  data.
- `whatsapp-template-test-send` — each staff test send, with the staff user
  and the template key; never the phone number or the text. An accepted test
  also writes one `admin_access_audit` row, `whatsapp-templates.test-send`.
- `meta-template-webhook` — a template delivery that was skipped, with
  `reason` `wrong_account`, `malformed` or `template_sync_disabled`.
- `meta-template-create`, `meta-template-edit` — each create or edit sent to
  Meta, with a neutral `errorCode`, `ambiguous`, Meta's numeric
  code, the HTTP status and Meta's trace reference; never the token, the URL
  or the template text. `ambiguous: true` means Meta may have applied the
  request: nothing is sent again until an operator runs "Check at Meta".
- `whatsapp-template-draft-create`, `whatsapp-template-submit`,
  `whatsapp-template-reconcile`, `whatsapp-template-edit`,
  `whatsapp-template-activate`, `whatsapp-template-deactivate`,
  `whatsapp-template-set_default`, `whatsapp-template-retire` — each staff
  write, with the staff user, the request ID and the template key.

Every template write also records one `admin_access_audit` row in the same
transaction as the write, with `action` one of
`whatsapp-templates.draft.create`, `.draft.update`, `.draft.discard`,
`.submit`, `.reconcile`, `.edit`, `.activate`, `.deactivate`, `.set-default`
or `.retire`. Its metadata holds the template key, the flags before and
after, the replacement key, how many stores moved and Meta's reference;
never template text.

Before the first real submission in an environment: sync must have run, so
the registry holds Meta's review status. Activate, set default and the
replacement for a retire all need `approved`.

The admin store list shows `template_unavailable` per store: critical when no
template can be sent for a language the store sends in, attention when a
template it sends is not approved or was re-categorized and the default stands
in.

### Meta app webhook fields

Subscribe these fields in **App Dashboard > WhatsApp > Configuration**, in both
the dev and the prod app:

| Field | Needed for |
| --- | --- |
| `messages` | Delivery and read statuses, button taps and replies. |
| `message_template_status_update` | Template review status: approved, paused, disabled, rejected and the rest. |
| `message_template_quality_update` | Template quality score. |
| `template_category_update` | Scheduled and completed re-categorizations. |

The three template fields need the `whatsapp_business_management` permission,
and the app must be subscribed to the WhatsApp Business Account
(`POST /{WABA_ID}/subscribed_apps`). They arrive on the same callback URL and
are signed with the same `META_APP_SECRET`. `message_template_components_update`
is not read: a sync detects changed text. If it is subscribed, it is
acknowledged and ignored.

### Customer-message improvements

One switch per improvement, each `true` or `false` (default), each read on
its own. With every switch off the Meta payload is the one the
characterization suite pins on every path. Rollback for any item is
turning its switch off. Enable one at a time, dev first, and compare its
template metrics (Admin › Templates) before enabling the next.

| Variable | Item | What `true` does |
| --- | --- | --- |
| `WHATSAPP_REMINDER_TEMPLATE_ENABLED` | a | The Message tab offers a reminder style per language, among active `cod_reminder` templates. A store that chose one sends it as the reminder; a store that chose none sends its first-send template. A chosen reminder that cannot be sent falls back to the language's reminder default, then to the first-send template, recorded on the dispatch as `template_fallback_reason = reminder_unavailable`. |
| `WHATSAPP_ACKNOWLEDGMENT_ENABLED` | b | Offers paid Akeed-number thank-you messages in Settings › Message. Only stores with `acknowledgment_enabled = true` send one free-form text after a customer confirms or cancels (a button or a recognized typed answer), in the language and dialect of the verification's latest send. Never after a merchant cancellation, an automatic `no_reply` or a test order. Needs the `ack_confirmed` and `ack_canceled` texts. Merchant-number thank-yous follow their connection preference and the own-number sending switch instead. |
| `WHATSAPP_UNRESOLVED_REPLY_NUDGE_ENABLED` | c | A typed reply to an open verification's message that Akeed could not read gets one free-form nudge, at most once per verification. The reply is stored in `verification_reply_events` without its text; this is stored only while the switch is on. A reply without `context.id` gets nothing. Needs the `unresolved_reply_nudge` texts. |
| `WHATSAPP_ARABIC_STYLE_AUTO_ENABLED` | d | The Message tab offers `auto` as the Arabic style. A store on `auto` sends the Egyptian style to `+20`, the Gulf style to `+966`, `+971`, `+973`, `+974`, `+965` and `+968`, and the standard style to every other Arabic code. A mapped style that cannot be sent falls back to the Arabic default with `auto_style_unavailable`. Turning it off sends the store's stored Arabic style again. |
| `WHATSAPP_LOCALIZED_FALLBACKS_ENABLED` | e | A missing customer or store name is filled from the `fallback_customer_name` and `fallback_store_name` texts of the send's language, not `Customer` and `Akeed Store`. A missing text keeps the old word for that value and logs `message_text_unavailable`, so add all four texts first. |
| `WHATSAPP_AMOUNT_FORMATTING_ENABLED` | f | The `total` value is written per language and currency (`1,250.00 ج.م`, `EGP 1,250.00`), with the currency's minor units and Western digits. The amount itself never changes. |
| `WHATSAPP_SNAPSHOT_PREVIEW_ENABLED` | g | The Settings preview and the onboarding test phone are built from the template text Meta returned at the last sync. A template without a snapshot keeps the stored preview. The staff text check on Admin › Templates follows it: for a template previewed from the snapshot it reports only differences in what is sent, not the stored preview's wording. |

Akeed-number thank-you messages are opt-in per integration and off for all new and existing
stores. Each accepted Akeed-number acknowledgment uses one normal billable message: two
merchant-visible credits for prepaid stores, or one plan message. The global
switch is an availability control and never opts a store in. Acknowledgments
reserve capacity through a linked `acknowledgment` dispatch; a confirmed
non-send releases it and a valid delivery failure reverses it. Ambiguous
sends remain reserved for audited reconciliation and are never resent.
Nudges remain free and write no billing dispatch. They are recorded in
`verification_service_messages`, once per verification and kind, claimed
before the send. Each is sent once and never retried. Outside the 24-hour
customer service window, or when Meta answers `131047`, it is a recorded skip
(`outside_window`, `window_closed`), not a failure. The texts are managed by
the template operators under `/api/admin/message-texts` (same
`WHATSAPP_TEMPLATE_OPERATIONS_ENABLED` and `WHATSAPP_TEMPLATE_OPERATOR_IDS`).

### Shipping notifications

| Variable | Default | What it does |
| --- | --- | --- |
| `SHIPPING_NOTIFICATIONS_ENABLED` | `false` | `true` turns shipping notifications on for the platforms that have a shipping event source (Shopify). Each store still opts in. `false`: `GET /api/settings` omits the shipping fields, `PATCH /api/settings` refuses them with `SETTINGS_SHIPPING_NOTIFICATIONS_UNAVAILABLE`, and `orders/updated` deliveries are acknowledged without being stored. Any value other than `true`, `false` or empty stops the boot. |
| `SHIPPING_TRACKING_LINK_BASE_URL` | unset | The site origin of the Shipped message's **Track order** button, for example `https://getakeed.com`: the button opens `<origin>/t/<code>`. An HTTPS origin with no path, query, fragment or trailing slash; required when `SHIPPING_NOTIFICATIONS_ENABLED=true`. Unset, Shipped drafts cannot be submitted (`WHATSAPP_TEMPLATE_TRACKING_LINK_UNCONFIGURED`). The origin is written into each Shipped template when it is submitted, and Meta fixes it on approval: changing it later does not change approved templates, so their buttons keep opening the old origin until new templates are submitted and approved. |

A store's settings are `shipping_notifications_enabled` (off by default),
`shipping_fulfillment_trigger_enabled` (on by default) and `shipping_tags`
(empty by default, at most 10 tags of 1-40 characters, none starting with
`Akeed:`). Tags that differ only in case or spacing are saved once.

### COD deposit requests

| Variable | Default | What it does |
| --- | --- | --- |
| `DEPOSIT_REQUESTS_ENABLED` | `false` | `true` lets eligible stores ask customers for a deposit after they confirm a cash-on-delivery order. Each store still switches it on. Only Shopify stores whose country is Egypt can use it; the country is resolved as for the Basic allowance (allowance country, then the merchant's WhatsApp number, then the shop country). Outside that, and while the switch is `false`, `GET /api/settings` omits `deposit`, `PATCH /api/settings` refuses it with `SETTINGS_DEPOSIT_UNAVAILABLE`, and no order is asked for a deposit. Any value other than `true`, `false` or empty stops the boot. |

A store's deposit settings live in `integration_deposit_settings`: off by
default, a fixed amount or a percentage of the order total (rounded up to a
whole currency unit), an optional minimum order total, the account holder
name and an InstaPay link (`https://ipn.eg/...`) and/or a wallet number.
When a customer confirms a qualifying order, the order moves to
`awaiting_deposit` and the deposit request replaces the thank-you message,
billed as one message.

Turning the switch back to `false` stops new requests, receipt intake, deposit replies, automatic cancellation of unpaid deposits and order-change tracking. Orders already waiting keep their records, stay in Needs action, and can still be accepted, waived, handed off or cancelled. A store's own switch stops only its new requests. Operations, the Shopify tags and the `akeed.cod_deposit` order field are in the [COD deposit support runbook](COD_DEPOSIT_SUPPORT_RUNBOOK.md).

Before enabling receipts, provision the `deposit-receipts` Supabase Storage bucket as private in the target environment. It needs no anonymous or authenticated client policy. The backend uses the configured Supabase service-role key to upload and delete opaque receipt objects and issue 60-second download URLs after checking the merchant's organization. Use a 5 MB file size limit and allow `image/jpeg`, `image/png`, `image/webp`, and `application/pdf`. The app checks bucket privacy before accessing it.

### Merchant own WhatsApp number

A merchant can connect its own WhatsApp number. Its connection, signup tickets
and per-number templates are stored in `whatsapp_connections`,
`whatsapp_connect_tickets` and `whatsapp_connection_templates`. Only the API
reads them: row-level security is on and nothing is granted to `anon` or
`authenticated`. The business token and registration PIN are stored only as
`v1:` ciphertext under `SHOPIFY_TOKEN_ENCRYPTION_KEY`, and anything else in
those columns is treated as no credential. Only a ticket's SHA-256 is stored.

Both switches are off by default, each is read on its own, and they apply to
every organization. No organization allow-list is required:

| Variable | Notes |
| --- | --- |
| `WHATSAPP_OWN_NUMBER_CONNECT_ENABLED` | `true` or `false` (default). Offers connecting a number. Needs `META_EMBEDDED_SIGNUP_CONFIG_ID`, `META_APP_ID`, `WHATSAPP_CONNECT_PAGE_BASE_URL` and `SHOPIFY_TOKEN_ENCRYPTION_KEY`; startup fails without them. Signup also uses `META_APP_SECRET`. |
| `WHATSAPP_OWN_NUMBER_SENDING_ENABLED` | `true` or `false` (default). The kill switch: `false` resolves new confirmation messages to Akeed and stops already-claimed merchant retries before HTTP, preserving their recorded sender. It also stops merchant-number thank-yous, which never fall back. Leaves connections as they are. Enabled template sends require an active, healthy connection and the exact approved UTILITY text template; free-form thank-yous require the connection preference and an open service window. Needs `SHOPIFY_TOKEN_ENCRYPTION_KEY`. Keep disabled until sender-aware billing, fallback, activation and live checks are ready. |
| `WHATSAPP_OWN_NUMBER_TEMPLATE_SUBMIT_INTERVAL_MS` | Optional, default `2000`, `0` to `60000`. Akeed's pause between two template submissions to one merchant's account. Meta documents no creation limit; this only spreads the requests out. Startup fails on a value out of range. |
| `WHATSAPP_OWN_NUMBER_TEMPLATE_BATCH_SIZE` | Optional, default `10`, `1` to `50`. Template submissions per setup or sync run before it yields and queues the next. Startup fails on a value out of range. |
| `META_EMBEDDED_SIGNUP_CONFIG_ID` | The numeric Embedded Signup configuration ID (Facebook Login for Business › Configurations). Required while connect is on; ignored while it is off. Startup fails on a value that is not digits. |
| `WHATSAPP_CONNECT_PAGE_BASE_URL` | The web app's origin that hosts the connect page, for example `https://getakeed.com`: no trailing slash, path, query or fragment, and HTTPS except `http://localhost` or `http://127.0.0.1`. Connect links are built from it, never from the request. Its `/{locale}/whatsapp/connect` pages must be in the Meta app's Allowed domains and Valid OAuth redirect URIs. Required while connect is on; a malformed value fails startup. |

Any value other than `true` or `false` in a switch fails startup. With both
switches off, none of the other variables is needed. Meta webhooks are
processed whatever the switches say, and so are setup and template sync for a
connection that already exists: sending off never marks a number ready.

`GET /api/whatsapp-sender` (any signed-in member) answers what the connect
screen needs, with `Cache-Control: no-store`: `available` is `true` only while
connect is on with valid signup settings, and only then are `appId` and
`configId` set, and `canConnect` is `true` for the owner. Otherwise it is
`{ "available": false, "appId": null, "configId": null, "canConnect": false }`.
It never returns a credential. Changing a connection is for the organization's
owner only (`403 WHATSAPP_CONNECTION_OWNER_REQUIRED`).

Connecting runs in three requests, each answered with `Cache-Control: no-store`:

1. `POST /api/whatsapp-sender/connect-ticket` `{ "locale": "ar" }` (owner,
   session auth) answers `{ connectUrl, expiresAt }`. The link is
   `WHATSAPP_CONNECT_PAGE_BASE_URL/{locale}/whatsapp/connect?ticket=...` and
   lives 10 minutes; issuing one retires the organization's older unused
   tickets.
2. `POST /api/whatsapp-connect/claim` `{ "ticket" }` (no session) spends that
   ticket once and answers a 30-minute signup ticket with `appId`,
   `configId` and `graphApiVersion`. The page removes the ticket from its
   address before loading Meta's SDK.
3. `POST /api/whatsapp-connect/complete` `{ signupTicket, code, wabaIds?,
   phoneNumberId?, isOnBusinessApp? }` (no session) spends the signup ticket,
   exchanges the code at `/oauth/access_token` (never retried), inspects the
   token with `/debug_token` under the app token, and reads the account's
   `/phone_numbers`. The token must be valid, issued to `META_APP_ID`, and
   hold `whatsapp_business_management` and `whatsapp_business_messaging` on
   the same account. Ids from the page only narrow that choice; with more than
   one candidate and no single hint nothing is saved. The connection is saved
   in state `connecting` with the token encrypted, and the answer is
   `{ state, displayPhoneNumber, signupPath }`.

Claim and complete recheck the switch, the pilot list, the member's owner
role and the existing connection. A signup replaces only a `connecting` or
`disconnected` connection. Codes: `WHATSAPP_CONNECT_INVALID_REQUEST` (400),
`WHATSAPP_CONNECT_TICKET_INVALID` (401, unknown, expired or used, never which),
`WHATSAPP_CONNECTION_OWNER_REQUIRED` (403), `WHATSAPP_CONNECT_UNAVAILABLE`
(404), `WHATSAPP_CONNECTION_EXISTS` and `WHATSAPP_NUMBER_ALREADY_CONNECTED`
(409), `WHATSAPP_SIGNUP_CODE_REJECTED`, `WHATSAPP_SIGNUP_TOKEN_UNVERIFIED`,
`WHATSAPP_SIGNUP_ASSET_UNVERIFIED` and `WHATSAPP_SIGNUP_ASSET_AMBIGUOUS` (422),
`WHATSAPP_SIGNUP_PROVIDER_UNAVAILABLE` (503). After a failed completion the
merchant starts again from settings. Logs carry the step, the code and Meta's
numeric error code, never a ticket, code, token or Meta's error text.

### Merchant-number thank-you preference

`GET /api/whatsapp-sender/connection` includes `thankYouEnabled` in its
connection object. `PATCH /api/whatsapp-sender/connection` accepts exactly
`{ "thankYouEnabled": true }` or `{ "thankYouEnabled": false }` and returns
the saved `{ thankYouEnabled }`. Both responses are `no-store`. Session
authentication supplies the organization; owners and admins can update the
preference, viewers cannot. The preference defaults on, survives reconnects,
and can be updated with the connect and sending switches off.

Codes: `WHATSAPP_CONNECTION_SETTINGS_INVALID` (400, including non-boolean,
missing or unknown fields), `WHATSAPP_CONNECTION_WRITE_REQUIRED` (403), and
`WHATSAPP_CONNECTION_NOT_FOUND` (404). Connection changes such as signup and
disconnect remain owner-only.

Merchant-number thank-yous ignore `WHATSAPP_ACKNOWLEDGMENT_ENABLED` and the
integration's paid opt-in. They require `WHATSAPP_OWN_NUMBER_SENDING_ENABLED`
and the receiving connection to remain active, healthy and enabled. They
use no Akeed credits or plan capacity and are attempted once, within the
existing 24-hour service window. Meta may charge the merchant separately.
They are turned on or off in the WhatsApp settings tab.

## Meta Ad Conversions (Conversions API)

The public site reports ad conversions to a Meta Pixel. The browser Pixel
(frontend `NEXT_PUBLIC_META_PIXEL_ID`) sends `PageView`, `InstallClick` and
`CompleteRegistration`; the backend sends `CompleteRegistration` again through
the Conversions API with the same `event_id`, so Meta counts it once.

| Variable | Notes |
| --- | --- |
| `META_PIXEL_ID` | The Pixel (dataset) ID, digits only. It must be the same Pixel the frontend uses in that environment: production on production, the dev Pixel locally and on preview. Startup fails on a value that is not digits. |
| `META_CAPI_ACCESS_TOKEN` | A Conversions API access token for that Pixel (Events Manager > the Pixel > Settings > Generate access token). Secret: set it on the backend host only, never in the frontend. Without it, or without `META_PIXEL_ID`, nothing is sent and startup logs `meta_conversions_config` with `outcome: skipped`. |
| `META_TEST_EVENT_CODE` | Optional. While set, every server event carries this code and shows under Events Manager > Test events. Remove it after testing. |

`POST /api/marketing-events/complete-registration` is public, because a new
account usually has no session until its email is confirmed. It always answers
`202 { accepted: true }` and reports in the background. It sends only for an
account that exists in Supabase and was created in the last 15 minutes, once per
account per process; the email is read from the account (never from the
request), normalised and SHA-256 hashed, with the hashed user ID as
`external_id`. A failure never reaches signup. Logs:
`complete_registration_report` (`skipped` with `reason` `disabled`,
`unknown_user`, `stale_user` or `duplicate`) and `meta_conversions_send`
(`success` with `fbtraceId`, or `failure` with the Graph error code).

## Merchant Logo Header

A merchant uploads a logo in **Settings**. Akeed stores it with a 1200x628 banner built from it, in a public Supabase Storage bucket, and records both URLs on the store. Each message whose template has an approved image twin is sent with the banner as its header. Every store with a saved logo sends it, whatever its plan or billing, unless staff switch that store off (`PATCH /api/admin/stores/:integrationId/logo-header`, audited as `store.logo-header.set`). Without a saved logo or a twin, or with the switch off, the text template goes out as before. Registering a twin is in the [WhatsApp template support runbook](WHATSAPP_TEMPLATE_SUPPORT_RUNBOOK.md#10-image-header-twins-for-the-logo-header).

| Variable | Notes |
| --- | --- |
| `MERCHANT_LOGO_BUCKET` | Supabase Storage bucket id (default `merchant-logos`). Create it once per environment as a **public** bucket: Meta downloads the banner from its URL. The backend writes to it with `SUPABASE_SERVICE_ROLE_KEY` and never creates or reconfigures it. A malformed id fails startup. |

Each saved logo gets new file names (`<integrationId>/<hash>-logo.png` and `-banner.jpg`), so Meta never serves a cached old banner. The replaced files are removed after the store points at the new ones; a failed removal is logged as `merchant-logo-cleanup` and leaves an unused file behind.

## Usage Alerts and Blocked Orders

When a store's plan allowance or prepaid credits run out, new orders are kept at status `blocked` instead of being sent. Akeed emails the merchant at 80%, 95% and 100% of a plan allowance (once per billing period), and when credits fall to `STANDALONE_LOW_BALANCE_THRESHOLD` or run out (once per incident, until the balance recovers). Blocked orders are resumed after a credit purchase, a plan change, an active Shopify subscription, or the allowance reset, which a sweep on the `capacity-recovery` queue checks every 10 minutes. The workflow is in [ORDER_CONFIRMATION_WORKFLOW.md](ORDER_CONFIRMATION_WORKFLOW.md#orders-blocked-by-capacity).

| Variable | Notes |
| --- | --- |
| `EMAIL_ALERTS_ENABLED` | `true` sends alert emails through Resend. Default `false`: alerts are still recorded and the dashboard banner still shows, and each email is logged as skipped. |
| `RESEND_API_KEY` | Server-only Resend API key. Required when email alerts are on; the logger redacts it. |
| `EMAIL_FROM` | Sender address on a domain verified in Resend, for example `Akeed <alerts@example.com>`. Required when email alerts are on. |
| `FRONTEND_DASHBOARD_URL` | The dashboard link in each email. Optional: without it the email has no link. |
| `BLOCKED_ORDER_RECOVERY_ENABLED` | Default `true`. `false` stops the triggers and the sweep; blocked orders then wait for the merchant to retry them. |
| `BLOCKED_ORDER_MAX_AGE_HOURS` | Default `24`, from 1 to 720. A blocked order older than this, counted from when the order was created, is not sent automatically: it moves to the merchant's needs-action list. |

Startup fails when `EMAIL_ALERTS_ENABLED=true` is set without `RESEND_API_KEY` and `EMAIL_FROM`, or when the age is out of range. Alerts go to the store's own email when the platform reports one (Shopify's shop email, read at install and on each token exchange) and otherwise to the organization owner's sign-in email.

The same email settings govern merchant WhatsApp sender incidents. The `whatsapp-sender-alerts` queue evaluates them in the background and sweeps connections every two minutes. With email disabled, incidents record a skipped delivery and `GET /api/whatsapp-sender` still returns derived alert facts. Fallback emails are limited to one per organization per rolling 24 hours; no additional environment variables are needed. See [Merchant WhatsApp Sender Alerts](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#merchant-whatsapp-sender-alerts).

## Admin Store Health

The admin store list and store details page mark each store healthy, needing attention or critical, with the signals behind it. The rules run in SQL over every store, and their thresholds are optional numbers; an unset or invalid value uses the default.

| Variable | Default | Signal |
| --- | --- | --- |
| `ADMIN_HEALTH_ONBOARDING_ATTENTION_HOURS` / `_CRITICAL_HOURS` | 24 / 72 | `onboarding_incomplete`: hours since install without finishing setup. |
| `ADMIN_HEALTH_NO_ORDER_ATTENTION_HOURS` / `_CRITICAL_HOURS` | 168 / 336 | `no_eligible_order`: hours since setup without an eligible order. |
| `ADMIN_HEALTH_USAGE_ATTENTION` / `_CRITICAL` | 80 / 95 | `usage_attention` / `usage_critical`: percent of the plan allowance used. |
| `ADMIN_HEALTH_FAILURE_ATTENTION_RATE` / `_MINIMUM` | 20 / 10 | `failed_verification_rate`: failed percent of the last 24h, with a minimum of verifications. |
| `ADMIN_HEALTH_FAILURE_CRITICAL_RATE` / `_MINIMUM` | 40 / 20 | The same, critical. |
| `ADMIN_HEALTH_WEBHOOK_ATTENTION_COUNT` / `_CRITICAL_COUNT` | 1 / 3 | `webhook_failures`: failed store webhooks in the last hour. |
| `ADMIN_HEALTH_INACTIVE_ATTENTION_HOURS` / `_CRITICAL_HOURS` | 168 / 336 | `no_recent_activity`: hours since the last activity of an activated store. |
| `ADMIN_HEALTH_INTAKE_BASELINE_MIN_ELIGIBLE` | 5 | `orders_not_eligible` fires only for a store with at least this many eligible orders in the 7 days before the last 24h, so a store that never takes COD orders never fires. |
| `ADMIN_HEALTH_INTAKE_MINIMUM` | 5 | Unique orders the store must have received in the last 24h. |
| `ADMIN_HEALTH_INTAKE_CRITICAL_SKIP_RATE` | 90 | Critical when at least this percent of the last 24h's orders were skipped. |
| `ADMIN_HEALTH_INTAKE_ATTENTION_DROP` | 50 | Attention when the eligible share of the last 24h fell by more than this percent against the 7-day baseline. |

`orders_not_eligible` reads hourly counts of unique store orders (`integration_order_intake`), written when an `order.create` event finishes as eligible or skipped. A store order delivered twice is counted once. The counts hold only numbers, skip codes and payment-method names, and are kept for 90 days by the hourly webhook retention job. `npm run backfill:order-intake` fills them from the events still in `webhook_events` (a dry run; add `-- --apply` to write).

Lost paying stores need no settings: `paid_store_uninstalled` (critical) is an uninstalled store that was on an active paid plan, while `store_uninstalled` stays for other stores; `reinstalled_without_plan` (critical) is a reinstalled store that finished setup without a plan, in place of `subscription_blocked`. The plan at uninstall is recorded on the store's installation lifecycle.

## Redis (Job Queue)

The webhook processing job queue uses BullMQ backed by Redis.

- `REDIS_URL`: Redis connection string to use for the job queue.
  - Production: Railway's Redis service
  - Local: `redis://localhost:6379`

## Announcement campaign email

ANNOUNCEMENT_EMAIL_ENABLED defaults to false. With it off, queued announcement rows remain pending and no provider request is made. Enabling requires EMAIL_ALERTS_ENABLED=true, RESEND_API_KEY, EMAIL_FROM, FRONTEND_DASHBOARD_URL, ANNOUNCEMENT_EMAIL_PUBLIC_API_URL and ANNOUNCEMENT_EMAIL_UNSUBSCRIBE_SECRET. Sender and reply-to both use EMAIL_FROM. This switch never changes transactional preferences.

ANNOUNCEMENT_EMAIL_BATCH_SIZE defaults to 50 (range 1–100). ANNOUNCEMENT_EMAIL_INTERVAL_MS defaults to 300000 (range 60000–86400000). A shared database pace gate applies across concurrent workers and duplicate jobs. Publication persists the outbox even when sending is off; the scheduler recovers it when the owner enables sending.

ANNOUNCEMENT_EMAIL_PUBLIC_API_URL is the trusted HTTPS API origin with no credentials, query or fragment. ANNOUNCEMENT_EMAIL_UNSUBSCRIBE_SECRET is a dedicated random signing secret of at least 32 characters. Store it as a server secret. Keep both configured while sending is off to preserve old unsubscribe links. Rotating the secret invalidates old links; do not rotate it merely to stop sends. Never log it or embed it in client configuration.

The per-campaign Stop action permanently skips remaining work. Requests already admitted may finish before Stop completes. No pause/resume or generic requeue operation may reset a terminal email row. See TIPS_AND_UPDATES_RUNBOOK.md for retries, skip reasons and the public unsubscribe endpoint.
