# Integrations, Webhooks, And Automation Platform

Last updated: 2026-05-28

## Purpose

This document explains how Akeed integrates with external platforms (Shopify, Meta/WhatsApp), processes inbound webhooks, manages asynchronous job queues, and runs the verification automation pipeline. It covers the ingestion path from Shopify order webhook to WhatsApp send (Standalone merchants add orders through the manual and bulk-import channels instead; see `MANUAL_ORDER_CREATION.md` and `BULK_ORDER_IMPORT.md`), the customer reply flow, follow-up and escalation scheduling, quiet-hours handling, billing entitlement checks, and GDPR compliance webhooks.

For the verification lifecycle state machine and merchant controls, see `ORDER_CONFIRMATION_WORKFLOW.md`.
For dashboard and settings screens, see `MERCHANT_OPERATIONS.md`.
For Standalone bulk order import (held orders and paced release), see `BULK_ORDER_IMPORT.md`.
For authentication and organization management, see `IDENTITY_ACCESS_AND_ORGANIZATION.md`.

## Scope

In scope:

- Shopify webhook ingestion (orders, billing, uninstall, GDPR).
- BullMQ queue infrastructure (webhook processing, verification automation).
- WhatsApp Cloud API integration (template sends, status callbacks, customer replies).
- Verification core pipeline (eligibility, billing reservation, send, finalization).
- Automation scheduling (initial send, follow-up, no-reply escalation).
- Quiet-hours engine.
- Shopify Admin GraphQL API (order tagging, cancellation, billing subscriptions).
- Port/adapter architecture for platform abstraction.
- COD payment detection.
- Idempotency and deduplication.
- GDPR data request, customer redact, and shop redact handlers.

Out of scope:

- Authentication and token validation (see `IDENTITY_ACCESS_AND_ORGANIZATION.md`).
- Onboarding and billing plan activation (see `ONBOARDING_AND_BILLING.md`).
- Dashboard UI and settings (see `MERCHANT_OPERATIONS.md`).

## Architecture Overview

Core order outcomes use CommerceOutcomeRegistryService. It reloads the source-scoped persisted order and integration before selecting an adapter. ShopifyOutcomeAdapter wraps the existing ShopifyApiService GraphQL implementation. Shopify-specific eligibility also lives in the spoke and is injected through ORDER_ELIGIBILITY_STRATEGIES.

| Boundary | Implementation |
| --- | --- |
| MessagingPort | WhatsAppService (existing Akeed sender) |
| CommerceOutcomeRegistryService | ShopifyOutcomeAdapter selected from the persisted integration |
| ORDER_ELIGIBILITY_STRATEGIES | ShopifyOrderEligibilityStrategy supplied at composition time |
| STORE_PLATFORM_PORT | ShopifyApiService for Shopify onboarding and billing |

ORDER_ADMIN_PORT and ORDER_TAGGING_PORT remain legacy interface files, with no runtime global bindings or core consumers. ShopifyCommerceModule provides the API and outcome adapter without importing webhook ingestion.

EasyOrders and WooCommerce are spokes on the same boundaries: each adds a normalizer to `WEBHOOK_ORDER_NORMALIZERS`, an eligibility strategy to `ORDER_ELIGIBILITY_STRATEGIES`, an outcome adapter to `COMMERCE_OUTCOME_ADAPTERS`, an update handler to `WEBHOOK_ORDER_UPDATE_HANDLERS`, a current-order source to `CURRENT_ORDER_SOURCES` (read only when the merchant sends an updated confirmation for a change request) and a setup contributor to `SOURCE_SETUP_CONTRIBUTORS`. Their sections are below.

## Shopify Webhooks

### Registered Topics

Webhooks are registered automatically after app install (both OAuth and token exchange paths).

| Topic                      | Route                                             | Handler service                |
| -------------------------- | ------------------------------------------------- | ------------------------------ |
| `ORDERS_CREATE`            | `POST /webhooks/shopify/orders-create`            | `ShopifyOrderWebhookService`   |
| `ORDERS_UPDATED`           | `POST /webhooks/shopify/orders-updated`           | `ShopifyOrderWebhookService`   |
| `APP_SUBSCRIPTIONS_UPDATE` | `POST /webhooks/shopify/app-subscriptions-update` | `ShopifyBillingWebhookService` |
| `APP_UNINSTALLED`          | `POST /webhooks/shopify/uninstalled`              | `ShopifyBillingWebhookService` |
| `customers/data_request`   | `POST /webhooks/shopify/customers/data_request`   | `ShopifyGdprWebhookService`    |
| `customers/redact`         | `POST /webhooks/shopify/customers/redact`         | `ShopifyGdprWebhookService`    |
| `shop/redact`              | `POST /webhooks/shopify/shop/redact`              | `ShopifyGdprWebhookService`    |

All webhook routes are protected by `ShopifyHmacGuard` (HMAC-SHA256 body signature verification with `crypto.timingSafeEqual`). `applyShopifyWebhookEdge` in `main.ts` reads these routes' JSON up to 5 MB and keeps the raw bytes for the guard, because a large order is over the app-wide 100 KB limit and would be answered 413.

### Order Webhook Ingestion

The order webhook is a thin, fast-path handler designed to return 200 OK immediately. All business logic runs asynchronously.

```
POST /webhooks/shopify/orders-create
  → ShopifyHmacGuard (HMAC verification)
  → ShopifyOrderWebhookService.handleOrderCreate()
    → Extracts idempotency key from X-Shopify-Webhook-Id header
      (fallback: shopify-order-{id}-{timestamp})
    → WebhookQueueProducer.ingest()
      → Inserts webhook_events row (dedup by platform + idempotencyKey)
      → Enqueues BullMQ job with deterministic jobId
    → Returns { received: true } immediately
```

If the idempotency key already exists, returns `{ received: true, duplicate: true }` without re-enqueueing.

### Order Update Webhook (shipping notifications)

`orders/updated` needs only `read_orders`. It fires on every order edit, Akeed's own tag writes included, so most deliveries are dropped early and never become errors:

1. `SHIPPING_NOTIFICATIONS_ENABLED` is off, or the order is a test: acknowledged, nothing is stored.
2. The shop has no integration, or the store has not switched shipping notifications on: acknowledged after the one integration lookup the producer already does, nothing is stored (`WebhookQueueProducer.ingest` with `admit`).
3. Otherwise a `webhook_events` row is stored with job type `order.update` and only the fields shipping reads: the order id, dates, test flag, tags, `fulfillment_status` and each fulfillment's status and tracking. No customer or address data. The idempotency key is `X-Shopify-Webhook-Id` (fallback: `fallback:order.update:{id}:{updated_at}`).

The worker hands the event to `ShippingNotificationsService` through the `WEBHOOK_ORDER_UPDATE_HANDLERS` registry. The service is platform-neutral: the platform's `ShippingEventSource` (registry `SHIPPING_EVENT_SOURCES`; Shopify: `ShopifyShippingEventSource`) reads the payload, and the service:

- finds the order, its verification and the store's shipping settings in one indexed query; an unknown order is skipped (`order_not_owned`);
- skips a store with the feature off, a test order, and an event with no shipping signal;
- counts the order as shipped when the fulfillment trigger is on and the order has a live fulfillment (`fulfillment_status` `fulfilled` or `partial`, or a fulfillment not `cancelled`, `error` or `failure`), or when a saved tag is on the order. Tags compare without case or surrounding spaces in any script; `Akeed:` tags never match. Tracking comes from the first fulfillment with a number or an `https` link;
- applies eligibility: an order cancelled in Akeed or in Shopify (`cancelled_at`) is recorded `failed` with `order_cancelled`, and one created more than 30 days ago (Shopify's `created_at`, else Akeed's) with `order_too_old`;
- inserts one `verification_shipping_notifications` row per verification and stage (`ON CONFLICT DO NOTHING`), so duplicates, retries, out-of-order deliveries and a tag added after fulfillment leave one row. A new `pending` row queues `verification.shipping_send` on `verification-automation` with job id `verification-{verificationId}-shipping-shipped`; a pending row met again is queued again under the same id.

Processing the same event twice changes nothing. The `shipping_send` job sends the Shipped message ([ORDER_CONFIRMATION_WORKFLOW.md](ORDER_CONFIRMATION_WORKFLOW.md#shipping-notifications)).

### Billing Webhook

`APP_SUBSCRIPTIONS_UPDATE` updates the integration's billing status.

Handled statuses: `active`, `cancelled`, `declined`, `expired`, `frozen`.

Billing webhooks never change `is_active`, which is reserved for Shopify installation state. Updates received for an uninstalled integration are acknowledged and ignored so a late `active` event cannot reactivate service.

Smart filtering: ignores blocked-status webhooks for non-current subscriptions. This prevents a failed upgrade attempt from disabling the active billing on the current plan.

The daily subscription check handles Shopify HTTP 402 as a shop freeze. It pauses paid sends for that shop through the same billing rules as the webhook and writes a warning with reason `shop_frozen`. Other request failures preserve the last known status. A later Shopify `ACTIVE` status restores paid sending.

### Uninstall Webhook

`APP_UNINSTALLED` transactionally marks the integration inactive, clears Shopify credentials, marks local billing cancelled, clears any pending plan, closes the current installation lifecycle and sets `integrations.uninstalled_at` (a redelivery keeps the first time). **No store data is deleted on uninstall.** Shopify's 48-hour rule applies (`SHOPIFY_UNINSTALL_DATA_RETENTION_MS` in `shared/commerce/shopify-data-retention.ts`, a constant on purpose, not an environment setting):

- **Inside 48 hours** every order, verification, webhook row and metric is kept. A reinstall reactivates the same integration row (`upsertShopifyIntegration`), clears `uninstalled_at`, which cancels the scheduled deletion, and the merchant dashboard and admin store page show the full history again.
- **At 48 hours**, if the store has not reinstalled, the `shopify-uninstall-retention` job (BullMQ, every 15 minutes, no switch) deletes everything: `StoreDataDeletionRepository.deleteUninstalledShopifyStore`, which is `deleteStoreData` with organization scope behind a guard. Up to 100 stores per run; a store that fails (credit records) is logged and picked up next run.
- **`shop/redact`** (Shopify sends it at 48 hours) runs the same guarded routine without the time check.

The guard locks the organization and integration rows, then re-reads the integration: an active store (reinstalled) is never deleted (redact logs `handleShopRedact.storeReinstalled`, the job counts `skippedReinstalled`), and a store already deleted returns `not_found`, so the job and redact are idempotent in either order or at the same moment. A reinstall that races the deletion either commits first (skip) or waits and then installs fresh. Stores uninstalled before `uninstalled_at` existed have it NULL and are left to `shop/redact`.

At uninstall all in-flight work for the store stops, so nothing sends for it, during the window or after a reinstall:

- Open verifications are closed in one statement with `metadata.reason = 'store_uninstalled'`: never-sent rows (`pending`, `blocked`) become `failed`; rows awaiting a reply (`sent`, `delivered`, `read`) become `expired`. Both statuses are final for every automation job, and `store_uninstalled` is in neither `RETRYABLE_VERIFICATION_REASONS` nor `BLOCKED_EVENT_REASONS`, so merchant retry, capacity recovery and event redispatch never reopen them.
- Scheduled and paused automatic cancellations are stopped with reason `store_uninstalled` (not resumed on reinstall).
- Every send path also re-checks the store at execution time (below), as a second line for jobs already queued.

Accepted webhook jobs carry their trusted organization/source identity and are skipped before business processing if the source is disconnected or the relationship no longer matches.

Queued automation re-checks both installation and billing state at execution time. Pending initial sends become `failed` with an `integration_inactive` or `billing_not_active` reason; follow-up and escalation jobs retain the existing verification status and record skip metadata. No quota is reserved and no WhatsApp send, quiet-hours reschedule, or Shopify tag is attempted for blocked jobs. Inactive-store guards, by path:

| Path                                                                         | Guard                                                                                         |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Initial send, reminder, no-reply escalation                                  | `skipUnavailableIntegration` and `VerificationSendService.loadContext` (`integration_inactive`) |
| Sender retry / fallback / recovery sweep                                     | `loadContext`; recovery finishes as `verification_closed`                                     |
| Acknowledgment (Akeed number), unresolved-reply nudge, merchant-number thank-you | `CustomerReplyFollowUpService`: ineligible `integration_inactive` before any claim or send |
| Change-request acknowledgment / reconfirmation / platform effects            | Dispatch claim, `loadContext`, commerce registry (`integration_inactive`)                     |
| Automatic cancellation, commerce outcome sync                                | Stopped at uninstall; commerce registry refuses inactive sources before any Shopify call     |
| Capacity (blocked-order) recovery                                            | Active sources only; `store_uninstalled` is not a capacity reason                            |
| Webhook queue, order-import release                                          | `integration_inactive` / `source_inactive` skip                                               |

Merchant emails (sender alerts, change-request email) are not WhatsApp and are not gated on installation.

### GDPR Webhooks

Required by Shopify for app listing compliance.

| Handler                     | Action                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `handleCustomerDataRequest` | Finds the customer's orders and verifications, filtered by the order IDs in the request.                 |
| `handleCustomerRedact`      | Anonymises the customer's orders, clears their verification metadata and empties stored order payloads. |
| `handleShopRedact`          | `deleteUninstalledShopifyStore`: all store data plus the integration, usage, memberships and organization, in one transaction; skipped if the store has reinstalled. |

Customer requests match a customer within the store's own integration by any key Shopify sends: the Shopify order IDs (`orders_to_redact` or `orders_requested`), the customer ID in the stored order payload, the email (case-insensitive) or the phone (as sent and in E.164). Shopify often sends no phone, and an order's phone usually comes from its address, so no single key is required; a request carrying none of them is logged as `noIdentifiers` and skipped.

Redaction runs in one transaction. Matched orders stay as rows, so usage and billing history hold, but lose the phone, name, email, country, address, line items and raw payload. Verification metadata becomes `{}`. Stored `order.create` / `order.update` webhook payloads that name the customer become `{}`, including orders Akeed skipped and never stored. The request's own stored payload is reduced to the customer ID and order IDs. Stored customer WhatsApp messages linked to those orders or sent from those phones lose their text and identifiers, and are removed from retained Meta webhook payloads. Re-running a redaction matches nothing new.

To re-run stored `customers/redact` requests (for example ones an older handler skipped), use the replay script. It counts by default and writes only with `--apply`; it needs a store domain or an event ID, never all stores, because an old request re-run today could anonymise orders a returning customer has placed since:

```bash
npm run replay:shopify-customer-redactions -- --store-domain <shop>.myshopify.com [--since 2026-10-01]
npm run replay:shopify-customer-redactions -- --event-id <webhook_events id> --apply
```

### Webhook Event Retention

`webhook_events.raw_payload` holds full order payloads, so rows are kept only while a reader needs them. The hourly `webhook-events-retention` job (BullMQ, `WEBHOOK_RETENTION_ENABLED`, on by default) applies `WebhookRetentionRules`:

| Category            | Rows                                                                                                         | Action |
| ------------------- | ------------------------------------------------------------------------------------------------------------ | ------ |
| `unlinked_finished` | `order_id IS NULL`, `completed`/`skipped`/`failed`, not held, not dispatch-required, received over 48h ago | delete |
| `no_store`          | `integration_id IS NULL`, received over 48h ago, any status (they can never be processed)                   | delete |
| `before_uninstall`  | received before `integrations.uninstalled_at` of a store still uninstalled 48h later (not under a live processing lease); a safety net behind the uninstall-retention job | delete |
| WooCommerce marker  | `order.create:<integration>:<order>` rows past the same rules: `holdOf` routes later deliveries on them      | payload set to `{}`, row kept |

Shopify GDPR request rows (`customers/redact`, `customers/data_request`, `shop/redact`) attached to a store are kept: they hold ids only and are the request record the replay script reads. Order-linked rows are kept (merchant retry and the lifecycle projection read them). Inside 48h every row stays, so a Shopify resend is still answered as a duplicate; after it, a resend would be stored again but cannot duplicate the order, because orders are unique per `(integration_id, external_order_id)`.

The existing backlog is cleaned with the same rules by a script that only counts unless given `--apply` (rows and payload bytes per category and per store, no customer data):

```bash
npm run cleanup:webhook-events
npm run cleanup:webhook-events -- --apply [--batch-size 1000]
```

## Queue Infrastructure

### BullMQ Configuration

Redis-backed queues with global defaults:

| Setting                | Value                                           |
| ---------------------- | ----------------------------------------------- |
| Redis URL              | `REDIS_URL` (default: `redis://localhost:6379`) |
| Default retry attempts | 5                                               |
| Backoff strategy       | Exponential, 3s base                            |
| Completed job cleanup  | 7 days                                          |
| Failed job cleanup     | 30 days                                         |

### Queue: `webhook-processing`

Processes inbound webhook payloads asynchronously.

| Property      | Value                                                                    |
| ------------- | ------------------------------------------------------------------------ |
| Concurrency   | 10                                                                       |
| Job types     | `ORDER_CREATE`, `ORDER_UPDATE`, `APP_UNINSTALLED`, `SUBSCRIPTION_UPDATE` |
| Job ID format | `{platform}-{idempotencyKey}`                                            |

**Processing flow:**

1. Mark `webhook_events` row as `processing`.
2. Route by `jobType` (currently `ORDER_CREATE` is the active path).
3. Look up integration by store domain and platform.
4. Normalize payload via platform-specific normalizer (e.g., `ShopifyOrderNormalizer`).
5. Delegate to `VerificationHubService.handleNewOrder()`.
6. Mark event as `completed`, `skipped`, or `failed`.

**Stores with no integration.** The integration is resolved at ingest. Shopify keeps delivering `orders/create` to a shop that still has the app installed after its Akeed rows were deleted (an unfinished-onboarding cleanup with `scripts/sql/delete-organization.sql` or `delete-user.sql`, which do not uninstall the app) or whose install never completed. `WebhookQueueProducer.ingest` acknowledges such a delivery and drops it: no `webhook_events` row is written and nothing is queued. It logs one info line (`webhook-ingest`, `outcome: skipped`, `reason: store_not_connected`), not a warning or an error. An event already queued before its integration disappeared is skipped by the worker with the same reason. Older events from these stores carry `missing_source_identity`, which now only means an integration without an organization.

**Failure handling:**

After 5 failed attempts, the `@OnWorkerEvent('failed')` listener marks the webhook event as `failed` in the database with the error message.

**Extensibility:**

Order normalizers are registered via the `WEBHOOK_ORDER_NORMALIZERS` multi-token (Shopify, Standalone, EasyOrders, WooCommerce), allowing future platforms (Salla, Zid) to plug in without modifying the processor.

### Queue: `verification-automation`

Schedules and executes time-delayed verification lifecycle actions.

| Property    | Value                                            |
| ----------- | ------------------------------------------------ |
| Concurrency | 5                                                |
| Job types   | `INITIAL_SEND`, `FOLLOW_UP`, `ESCALATE_NO_REPLY` |

Job ID patterns (deterministic, ensuring idempotency):

| Job type            | Job ID format                               |
| ------------------- | ------------------------------------------- |
| `INITIAL_SEND`      | `verification-{verificationId}-initial`     |
| `FOLLOW_UP`         | `verification-{verificationId}-follow-up-1` |
| `ESCALATE_NO_REPLY` | `verification-{verificationId}-no-reply`    |

### Webhook Events Table

Tracks webhook lifecycle for audit and deduplication.

| Column            | Type      | Notes                                                      |
| ----------------- | --------- | ---------------------------------------------------------- |
| `id`              | UUID      | Primary key.                                               |
| `platform`        | text      | `shopify`, `salla`, `woocommerce`, `zid`.                  |
| `job_type`        | text      | `ORDER_CREATE`, etc.                                       |
| `idempotency_key` | text      | From webhook header or generated.                          |
| `store_domain`    | text      | Shop domain.                                               |
| `org_id`          | UUID      | FK → organizations.                                        |
| `integration_id`  | UUID      | FK → integrations.                                         |
| `status`          | enum      | `pending` → `processing` → `completed`/`failed`/`skipped`. |
| `raw_payload`     | JSONB     | Original webhook body.                                     |
| `attempts`        | int       | Retry count.                                               |
| `last_error`      | text      | Error message from last failure.                           |
| `processed_at`    | timestamp | When processing completed.                                 |
| `received_at`     | timestamp | When webhook was received.                                 |

Unique constraint on `(platform, idempotency_key)` for deduplication.

## WhatsApp Integration (Meta Spoke)

### Sending Verification Templates

`WhatsAppService` implements `MessagingPort` and sends WhatsApp template messages via the Meta Cloud API.

**Endpoint:** `POST https://graph.facebook.com/v26.0/{WA_PHONE_NUMBER_ID}/messages`

**Authentication:** Bearer token from `WA_ACCESS_TOKEN` environment variable.

**Template resolution:**

1. If `preferredLanguage` is a message language (`ar`, `en`, `ur`, `es`, `fr`, `tr`), use it directly.
2. If `auto`, detect from the customer phone number's country code:
   - Pakistan (`+92`) gets Urdu, Spain and Spanish-speaking Latin America get Spanish, France (`+33`) gets French, Türkiye (`+90`) gets Turkish, but only while that language is **live**: it has an active default template that may be sent.
   - Otherwise an Arabic country code gets Arabic and everything else gets English. A number from Pakistan, Spain, France or Türkiye therefore keeps getting English until its language is live.
3. If `storefront`, follow the language the customer shopped in (`orders.customer_language`, read from the primary subtag, so `fr-CA` is French):
   - One of the six message languages is used while it is live (Arabic and English always are).
   - Any other language gets English.
   - An order with no language, or whose language is not live, falls back to the `auto` rule above.
   - Only Shopify sends the language today (the order's `customer_locale`, the storefront language at checkout). Manual, imported, API, EasyOrders and WooCommerce orders carry none, so they follow `auto`.

Arabic country codes: `+966` (SA), `+971` (UAE), `+973` (BH), `+20` (EG), `+212` (MA), and others. The lists are in `src/shared/messaging/template-language.ts`. Countries with several languages (the United States, Canada, Belgium, Switzerland) are not mapped.

**Message languages.** The message languages are Arabic, English, Urdu, Spanish, French and Turkish. `TEMPLATE_LANGUAGES` in `src/shared/messaging/template-registry.types.ts` is the one list. Arabic and English are required: Settings fails without a default for them. All six languages are live. Urdu, Spanish, French and Turkish started with no approved template: migration 0064 gave staff three drafts for each of Urdu, Spanish and French, and migration 0068 three for Turkish (two confirmations and a reminder); both wrote the language's free-form texts (acknowledgments, nudge and name fallbacks). A language is live while it has an active, approved default template: staff submit a draft, Meta approves it, and staff activate it and make it the default. A language without one shows its submitted templates to merchants as locked, cannot be set on a store (`SETTINGS_LANGUAGE_UNAVAILABLE`), and no send resolves to it.

**Templates come from the registry.** The templates are rows of
`whatsapp_templates`, not a list in code. Migration 0054 seeded the 8 COD
confirmation styles (Arabic `standard` (default), `egyptian`, `gulf`, `short`;
English `friendly` (default), `professional`, `direct`, `short`); staff add more
through [Staff Template Authoring](#staff-template-authoring), including
`cod_reminder` templates. The
selector (`src/shared/messaging/template-selector.ts`) picks one per send; see
[Which template a send carried](ORDER_CONFIRMATION_WORKFLOW.md#which-template-a-send-carried).

**Template parameters:**

Each registry row stores its parameter format (`named` or `positional`) and
its variables in send order (`variable_mapping`), for example `customer`,
`store`, `order`, `total`. The adapter builds the body parameters from them;
a named variable carries the parameter name the template was registered with.
`customer` and `store` fall back to the staff-managed per-language words when
`WHATSAPP_LOCALIZED_FALLBACKS_ENABLED` is on (otherwise `Customer` and
`Akeed Store`), and `total` is formatted per language and currency when
`WHATSAPP_AMOUNT_FORMATTING_ENABLED` is on.

**Free-form text.** `WhatsAppService.sendFreeFormText` posts a
`type: "text"` message in the same envelope, at most 4096
characters. It carries the acknowledgment and the nudge (see
[Acknowledgment and Nudge Handler](#acknowledgment-and-nudge-handler)). It is
sent once and never retried; Meta's `131047` (the 24-hour customer service
window is closed) is returned as `window_closed`, an expected outcome logged at
warn level (`whatsapp-text-send`), never as a failure.

**Quick-reply buttons:**

Two buttons are attached to every template:

- Confirm: payload `confirm_{verificationId}`
- Cancel: payload `cancel_{verificationId}`

### Merchant sender recovery and health

The Meta spoke maps synchronous errors and failed status receipts through one pure policy. Recipient faults do not fall back; retryable codes allow two delayed attempts, and sender/template/payload/unknown failures follow the sender policy. Timeout, network, 5xx and missing-message-ID outcomes immediately use Akeed fallback. Merchant payloads carry the attempt ID as `biz_opaque_callback_data`; status routing validates the signed event phone/WABA against the attempt snapshot. Receipts that precede acceptance are retained and drained, including when the callback identity is absent. Inbound merchant replies and account-lifecycle events are routed as described in [Merchant Own WhatsApp Number: Routing, Lifecycle and Disconnect](#merchant-own-whatsapp-number-routing-lifecycle-and-disconnect).

Connection health uses a bounded authenticated phone read through `SENDER_HEALTH_PORT`. Setup queues the first check; a one-minute sweep queues due checks, normally every six hours and every fifteen minutes while degraded. Aggregate `AVAILABLE` or `LIMITED` activates a verifying number that is not degraded, since a `LIMITED` number can send with restrictions such as a lower message limit; the health log records Meta's short explanation. `AVAILABLE` clears payment and restricted degradation. `LIMITED` clears restricted degradation, and payment degradation once Meta reports no payment or credentials error; a send Meta refuses degrades the number again. Credentials degradation requires reconnect. Unclassified `BLOCKED` health degrades as restricted; transient read errors retain current state. Connection generation, health revision and fenced claims reject stale results. Template failures affect only the selected connection-template row, and an older sync cannot clear them.

`SENDER_EVENT_PORT` exposes activation, degradation, recovery and template-failure events with deduplication identities. The current consumer records structured events; merchant alert delivery is separate. No deployment switch is enabled by these jobs.

### Receiving WhatsApp Webhooks

**Webhook subscription verification:**

`GET /webhooks/whatsapp` — Meta sends a challenge request with `hub.verify_token`. The controller compares it against `WA_VERIFY_TOKEN` (normalized, case-insensitive). On match, returns `hub.challenge`. On mismatch, throws `ForbiddenException`.

**Incoming messages:**

`POST /webhooks/whatsapp` — receives customer replies, delivery status updates and template notifications. `applyMetaWebhookEdge` in `main.ts` reads this route's JSON up to 4 MB, because Meta sends payloads of up to 3 MB and the app-wide parser stops at 100 KB.

`META_WEBHOOK_DURABLE_ENABLED` decides where the handlers run:

- **Off or unset:** they run inside the request, with no stored copy and no retry. A body that fails DTO validation gets a 400, and a handler error still answers 200, so that event is lost.
- **On:** after the signature guard, and before any pipe, `MetaWebhookIntakeInterceptor` stores the POST in `meta_webhook_events` and answers without reaching the route handler. The `meta-webhook-processing` queue then runs the same handlers.

**Durable handling.** Everything below applies to the switch on, except that the worker, the sweep and the purge always run, so stored events drain after switching back.

- **Storing:** one row per entry change, not per POST, each holding a body of one entry and one change that the handlers read as a whole delivery. A POST's rows go in with one statement, so it's fully stored or not at all. A database failure answers 500 with `META_WEBHOOK_NOT_PERSISTED` and logs `meta-webhook-not-persisted`, so Meta sends it again. Meta retries for up to 7 days.
- **Identity:** `dedupe_hash` is built from the field, `entry.id`, `entry.time` and a canonical hash of `value`. A redelivery matches nothing new and answers 200. A body that can't be split is stored as one row, hashed from its bytes, and the worker marks it failed.
- **Privacy filter:** each change is passed through `MetaWebhookRoutingService.prepare` in the same transaction as the insert, so only routing keys, statuses and admitted customer content are stored (see [Routing, Lifecycle and Disconnect](#merchant-own-whatsapp-number-routing-lifecycle-and-disconnect)). The dedupe hash is still computed from the original change.
- **Payload:** the column is text. A `message_template_id` can exceed 2^53 and would read back rounded from jsonb.
- **Queueing:** the job holds only the row's id, and the request never waits on Redis. A failed enqueue is logged as `meta-webhook-enqueue`, and the sweep recovers the row.
- **Running:** a job claims its row with a 10-minute lease, which raises `attempts`. A stalled or duplicate job loses the claim, and a run that outlived its lease can't overwrite a newer one. The same DTO validation runs here, and an event that fails it is marked failed without retrying.
- **Retries:** 10 tries, doubling from 15 seconds, about 2 hours in all. After that the row is `failed`, with `last_error` and its payload.
- **Sweep:** every minute, it re-queues rows never queued, whose job was lost, or left by a crash. Each job gets a fresh jobId, because BullMQ ignores an add with an id it still holds.
- **Retention:** success clears the payload at once and keeps the hash. A failed event keeps its payload for 14 days so it can be replayed. Finished rows are deleted after 30 days. Rows still waiting are left to the sweep.
- **Finishing a reply on retry:** a reply saved before a run stopped leaves the order answered, so a re-run gets no row from `updateStatus`. On a retry only, when the order already holds that same customer answer, the steps after the save run again. The store update is skipped when `commerce_outcome_syncs` shows it succeeded or has a background try scheduled, because the merchant may have moved the order on. A first run skips an answered order as it always did.

**What doesn't retry.** These steps catch their own errors, so a failure inside them is logged and never reaches the worker: the dispatch in `VerificationHubService.synchronizeExternalOrder`, `markNoWhatsApp`, `recordCustomerAnswer`, `followUpUnresolvedReply` and the acknowledgment enqueue. A template event is also recorded before its alert and sync request, so a failure after that is a duplicate on retry, and the next scheduled sync corrects the template.

**Order.** The rows of one POST run concurrently, and retries wait, so a retried reply can land after a later one. The first answer saved wins, as it does between two requests.

To replay a failed event, see `WHATSAPP_TEMPLATE_SUPPORT_RUNBOOK.md`.

**Customer reply processing:**

1. Extract button payload from `message.button.payload` or `message.interactive.button_reply.id`.
2. Parse action: `confirm_{id}` → `confirmed`, `cancel_{id}` → `canceled`. Exactly
   one underscore is required — verification ids are UUIDs and never contain one,
   so a payload with more segments did not come from an Akeed template.
3. A customer who types instead of tapping is also handled: `message.text.body`
   is matched against the accepted yes/no answers in
   `src/shared/verification/customer-reply-intent.ts` (Arabic, English,
   Urdu, Spanish, French, Turkish and digits), and the verification is located via `message.context.id` — the wamid
   of the template being replied to — against `verifications.wa_message_id`.
   Anything ambiguous resolves to no intent and is logged as
   `unresolved_reply` rather than guessed at.
4. Check if merchant already canceled (`merchant_canceled_at` is set) → skip to prevent customer from overriding merchant action.
5. Update verification status in database, with `confirmationSource` or `cancellationSource` set to `customer`.
6. Call `VerificationHubService.finalizeVerification()` → dispatch the customer outcome through the registry. Shopify adds the existing tag; customer cancellation never calls remote order cancellation.
7. With `WHATSAPP_ACKNOWLEDGMENT_ENABLED` on and the integration opted in through `acknowledgment_enabled`, and only when step 5 changed the row, queue one `verification.acknowledgment` job. Nothing is sent from the webhook request itself.

**Unresolved typed replies.** With
`WHATSAPP_UNRESOLVED_REPLY_NUDGE_ENABLED` on, an `unresolved_reply` that has a
text body and a `context.id` is looked up by `verifications.wa_message_id`, then
by the dispatch whose `provider_message_id` it is (a reminder repoints
`wa_message_id`, so a reply to the first message is found that way). When that
verification is still open and not canceled by the merchant, the reply is stored
in `verification_reply_events` (provider message id and time, never the text)
and one `verification.unresolved_reply_nudge` job is queued. Without
`context.id` nothing is stored or queued.

**Status updates:**

Delivery statuses from Meta (`delivered`, `read`, `failed`) are matched by `waMessageId` and update the verification record.

A receipt for an unlinked historical acknowledgment or a nudge is handled first
through `verification_service_messages.provider_message_id`, even with sending
disabled. It touches only that row. Paid acknowledgments proceed through the
dispatch ledger for billing and never project onto the verification.

`VerificationMessageDispatchesRepository.resolveOrParkReceipt` resolves each status to one of three outcomes:

- **Dispatch-ledger row:** the status goes through `recordProviderStatus`.
- **Pre-ledger verification:** the status goes through `updateStatusByWamid`.
- **Nothing yet:** the status is parked in `provider_message_receipts`, and the log line is `outcome: retry` with `reason: awaiting_acceptance`.

Meta can report delivery before the transaction that stores the wamid has committed. This is routine for prepaid sends, because their acceptance also moves credits under the org credit lock. The webhook still answers 200, so Meta never resends such a receipt; it is parked instead of dropped. `markAccepted` applies the parked receipts in its own transaction, oldest first, using the same rules as the live path. It then sets `applied_at`.

Both sides take a transaction-scoped advisory lock on the wamid, so whichever side runs second always sees the other's committed write. Receipts for wamids Akeed never sent stay parked with `applied_at IS NULL`.

### Template Sync, Status Webhooks and the Send Guardrail

Meta is the truth about Akeed's templates; the registry (`whatsapp_templates`) keeps a synced copy. Everything here is off until `WHATSAPP_TEMPLATE_SYNC_ENABLED` and, last, `WHATSAPP_TEMPLATE_GUARDRAIL_ENABLED` are turned on ([ENVIRONMENT.md](ENVIRONMENT.md#whatsapp-templates)).

**Port and adapter.** `TEMPLATE_CATALOG_PORT` (`src/shared/ports/template-catalog.port.ts`) has one read, `listTemplates()`, returning neutral records, and two writes, `createTemplate` and `editTemplate` (see "Staff Template Authoring" below). `MetaTemplateCatalogAdapter` implements it with `GET graph.facebook.com/v26.0/{WA_BUSINESS_ACCOUNT_ID}/message_templates`, 100 per page, paging with `cursors.after` (never the `next` URL), at most 60 pages. The token goes only in the `Authorization` header. `meta-template.mapping.ts` is the only file that knows Meta's status, event, category and quality strings; any value it does not list is `unknown`, which is never sendable. Errors map to neutral codes: 4, 80007 and 80008 are `rate_limited`, 190 is `auth_failed`, 10 and 200–299 are `permission_denied`.

**Sync.** A BullMQ repeatable job on the `whatsapp-template-sync` queue runs every 24 hours (`concurrency: 1`, one attempt), plus `POST /api/admin/templates/sync` for a named operator and a delayed follow-up after template webhooks. A run:

1. Opens a row in `whatsapp_template_sync_runs`. Only one may be `running`; one left running for 15 minutes is closed as `abandoned`. A manual run within 5 minutes of the last finished one is refused (`409 WHATSAPP_TEMPLATE_SYNC_COOLDOWN`).
2. Reads every page before writing anything. Any failure, a rate limit included, closes the run as `failed` with a neutral `error_code`, logs a `template_sync_failed` alert and changes no registry row. It is not retried; the next scheduled run is the retry.
3. In one transaction, matches rows by Meta name and language code (`-` and `_` alike) and writes `meta_template_id`, `review_status`, `category`, `pending_category`, `quality`, `components_snapshot` and `last_synced_at`. A row Meta does not have becomes `missing`. A Meta template with no row is listed on the run (`unknown_at_provider`), never created. Text that differs from the previous readable snapshot sets `components_drift_at`.
4. Raises each row's `status_event_at`, `quality_event_at` and `category_event_at` to the run's start, so an older webhook cannot overwrite what the sync read.

Re-running with the same Meta data changes nothing. `GET /api/admin/templates/sync/runs` shows the last 20 runs to any staff member.

The adapter reads `components` in the creation syntax and `quality_score` as the `{ score, date }` object the list response carries. Anything else is `unknown`, which never blocks a send and is never called drift.

**Template webhooks.** `POST /webhooks/whatsapp` runs its message handling first. After it, inline or on the worker, `MetaTemplateWebhookHandler` reads the signed raw body, because the request DTO and the global validation pipe strip `field`, `entry.id`, `entry.time` and every template member. It reads `message_template_status_update`, `message_template_quality_update` and `template_category_update`:

- `entry[].id` must be `WA_BUSINESS_ACCOUNT_ID`; anything else is logged (`wrong_account`) and dropped.
- Meta sends no event ID, so an event's identity is the field, the account, `entry[].time` and a hash of `value`. It is stored in `whatsapp_template_events`, unique on that identity: a redelivery is a no-op.
- An event applies only if its `entry[].time` is later than the newest one applied for that template and field. An older one is stored as `stale`. The same second with a different value is stored as `conflict` and not applied.
- An event for a template with no registry row is stored as `unregistered` and reported, never turned into a row.
- Every accepted event asks for a sync a minute later (one shared delayed job), because the list endpoint is the truth.
- The webhook is answered `200` at once; nothing waits on a sync. A failure while applying is logged and still answered `200`.

`message_template_components_update` is not read.

A status event also carries Meta's `reason`; it is stored as a neutral value in `whatsapp_templates.rejection_reason`, and a sync reads the same from `rejected_reason` on the list.

**Guardrail.** `selectTemplateForSend` (`src/shared/messaging/template-selector.ts`) applies it on every send, reminders and the onboarding test included. With the switch on and the environment synced at least once, a template is sendable only when it is active and `review_status = 'approved'`. Otherwise the language default is sent and the dispatch records `template_fallback_reason = 'not_approved'` and `template_skipped_key`. With no sendable default the send is skipped as `template_unavailable` before the dispatch is claimed: no usage is reserved, nothing crosses to the other language, a first send marks the verification `failed` with that reason (retryable), and a reminder records `follow_up_skipped: template_unavailable`. A re-categorized template stays sendable and only alerts. The registry is cached for 60 seconds per process; the instance that applies a change drops its copy at once.

**When something goes wrong.** The [template support runbook](WHATSAPP_TEMPLATE_SUPPORT_RUNBOOK.md) covers a paused, rejected, disabled or re-categorized template, choosing a replacement, falling back to the seeded defaults, pausing template writes, stopping the sync, and the logs and alert codes to read. `npm run test:gate:e08` runs the release gate.

**Alerts.** `TemplateAlertService` logs `whatsapp-template-alert` lines on a change, for a template in use (a language default, or sent by at least one active store): `template_unavailable` and `template_recategorized` (critical), `template_text_changed` and `template_sync_failed` (attention). The admin store list adds the per-store `template_unavailable` health signal (`src/modules/admin/admin-template-health.sql.ts`).

### Staff Template Authoring

Staff write, submit and manage templates from `/admin/templates`; merchants never write template text. Everything is behind `WHATSAPP_TEMPLATE_OPERATIONS_ENABLED` and the operator allowlist, and every write is one audited transaction. Nothing deletes a template at Meta.

**Drafts.** A draft (`whatsapp_template_drafts`, migration `0058`) lives only in Akeed. Its body uses Akeed's own placeholders (`{{customer}}`, `{{store}}`, `{{order}}`, `{{total}}`); the Meta syntax is built in the spoke (`meta-template-components.builder.ts`). Akeed generates the name, `akeed_<purpose>_<style>_v<n>`, and the registry key, `cod_confirm.<language>.<style>_v<n>`. The legacy names are untouched.

**Validation.** `src/shared/messaging/template-draft.validation.ts` holds one rule per Meta requirement: name and language code, the four supported values, parameter names or numbering, a single-line sample for each value, the 1024-character body, no value at either end of the body, and exactly two quick replies with Confirm first (the send path puts the confirm payload on index 0). The parameter-to-word ratio only warns. A draft can be saved while it fails; it cannot be submitted.

**Submit.** One submit holds a draft at a time. Before anything is created, the adapter's list is read: if Meta already holds the draft's name and language, that template is adopted. Otherwise one `POST /{WABA_ID}/message_templates` is sent, once, with a 15-second deadline and no retry. A refusal returns the draft for editing with a neutral reason. No usable answer makes the draft `submit_unknown`: nothing is sent again until an operator runs "Check at Meta", which reads the list and either adopts the template or returns the draft for a new submit. The registry row is inserted only when Meta has confirmed the template, inactive and never a default, so no send path sees a draft.

**Review.** Review status arrives through the sync and the template webhooks. A rejection shows Meta's reason as a neutral value.

**Edit.** `POST /{TEMPLATE_ID}` replaces the text of a template Akeed wrote. It is allowed only for an approved, rejected or paused template that nothing can send (inactive, not a default, selected by no store), and an approved template gets one edit in 24 hours and ten in 30 days, counted in `whatsapp_template_edits`. From the moment an edit is sent the row reads `pending` until a sync or a webhook says `approved`.

**Activate, deactivate, set default, retire.** `src/shared/messaging/template-lifecycle.policy.ts` decides; `WhatsappTemplateLifecycleRepository` locks every template of the purpose and language in key order, then writes the flags, the store move and the audit row in one transaction. Only an approved template can be activated or made the default. Set default unsets the old default and sets the new one in that transaction. Deactivating or retiring a template a store selects, or a language default, needs a replacement that is approved, active and of the same purpose and language; every store moves to it (a store with no stored key is matched through its old variant column, like a send), and a withdrawn default hands the default to the replacement. A retired template cannot be activated again.

### Staff Template Pages: Reading Status and Drift

Staff inspect the registry at `/[locale]/admin/templates` (list) and `/[locale]/admin/templates/[key]` (detail). The pages are read-only apart from "Sync now" and a test send, which need a named template operator. They are served by `GET /api/admin/templates`, `GET /api/admin/templates/:key` and `POST /api/admin/templates/:key/test-send`, all behind `AdminAccessGuard`; `from` and `to` (UTC calendar dates, at most 92 days) choose the range for metrics.

**Meta status.** What the last sync or webhook said, in neutral words. Only **Approved** is sent once the guardrail is on.

| Shown | Meaning | What to do |
| --- | --- | --- |
| Not synced yet | This environment has never read its templates from Meta. | Turn sync on and run one sync. |
| Approved | Meta allows it. | Nothing. |
| In review, Appeal requested, Reinstated, Unarchived | Meta has not said it may be sent. | Wait; the next sync reads the real status. |
| Paused, Disabled, Rejected, Flagged, Locked, Limit exceeded | Meta will refuse it. With the guardrail on, stores that chose it get the language default. | Check WhatsApp Manager. A pause ends by itself; a disabled or rejected template needs a new one. |
| Archived, Being deleted, Deleted | Meta is removing it. An archived template is deleted 28 days later. | Unarchive in WhatsApp Manager if it is still needed. |
| Missing at Meta | Meta holds no template under this name and language code. | Compare with "At Meta, not in Akeed" on the sync result: a near-identical name there is usually the cause. |

"Cannot be sent" next to a template means it is active in Akeed but not approved. A category Meta is about to change is shown under the category; the template keeps sending.

**Text check (drift).** After each sync the backend compares what Akeed sends and previews with Meta's copy (`src/shared/messaging/template-drift.ts`). The Meta spoke reads Meta's placeholders; nothing else parses them.

| Shown | Meaning |
| --- | --- |
| Matches Meta | No difference. |
| Differs from Meta, red | A **send** difference: the parameter format, the variables Akeed fills, or the buttons (Akeed fills exactly two quick replies, confirm then cancel). Meta may refuse the message or fill it wrongly. Fix before stores keep sending it. |
| Differs from Meta, amber | A **preview** difference: the message text or a button label differs from the hand-kept preview merchants see. Customers receive Meta's text and the message is still delivered. |
| Missing at Meta | See above. |
| Could not read | Meta returned the template in a form Akeed does not read (a media header, for example). Nothing was compared. |
| Not checked | Never synced. |

The detail page lists each difference with Akeed's side and Meta's side, and shows Meta's text in a phone with sample values, in the template's own direction. While `WHATSAPP_SNAPSHOT_PREVIEW_ENABLED` is off the merchant preview is the hand-kept one, so a seeded template can show a preview difference; with it on, the preview is rendered from Meta's copy.

**Test send.** An operator sends the template with sample values to a number on `WHATSAPP_TEMPLATE_TEST_PHONES`. It goes through the messaging port like a store's send, so the payload is the real one, but it creates no order, verification, dispatch or usage, and its buttons carry an ID no verification has, so a tap changes nothing. The template must be active and, once the environment has synced, approved. Limits are the onboarding test's (30 seconds apart, 5 per 24 hours), per staff member. One audit row records the template key, never the phone or the text. A staff test is not counted in template metrics.

**Metrics.** Sends WhatsApp accepted in the range, merchant tests excluded, from the template identity recorded on each send. Rates are shares of those sends, and a reply after a reminder counts for the reminder.

## Verification Core Pipeline

### Order Eligibility

`OrderEligibilityService` routes to a platform-specific strategy. Currently only `ShopifyOrderEligibilityStrategy` is implemented.

The canonical commerce-source values are `shopify`, `salla`, `zid`, `woocommerce`, `standalone`, and `easyorders`. This list is a storage and TypeScript compatibility contract; only platforms with a registered normalizer and eligibility strategy can process orders. Unknown, differently cased, or whitespace-padded values are unsupported and never fall back to Shopify.

`NormalizedOrder` carries trusted `orgId`/`integrationId`, source order ID/reference, E.164 phone, optional customer name, decimal-string amount, currency, normalized `paymentSignals`, and `codStatus` (`cod`, `non_cod`, or `unknown`). `rawPayload` is an opaque `Record<string, unknown>` interpreted only by provider-specific adapters or strategies.

**COD detection:**

An explicit `codStatus` of `cod` or `non_cod` takes precedence. For `unknown` and legacy callers that omit it, the Shopify strategy collects payment signals from:

- `order.paymentSignals[]`
- `order.paymentMethod`
- `rawPayload.payment_gateway_names[]`
- `rawPayload.gateway`
- `rawPayload.transactions[].gateway`

Each signal is tested against COD patterns:

```
/\bcod\b/i
/\bcash\s*on\s*delivery\b/i
/\bcollect\s*on\s*delivery\b/i
/الدفع عند الاستلام/i
/كاش عند الاستلام/i
```

Results:

| Outcome           | Reason                       |
| ----------------- | ---------------------------- |
| `eligible: true`  | `cod_match` + matched signal |
| `eligible: false` | `non_cod_payment_method`     |
| `eligible: false` | `missing_payment_signal`     |

### Platform Constraint Rollout and Rollback

Apply migration `0023_expand_commerce_platform_contracts.sql` before deploying any writer that stores `standalone` or `easyorders`. The migration retains all existing values and does not update existing integrations or billing claims. An application rollback must leave the expanded database checks in place; removing a value after it has been written would make valid retained rows incompatible with the old constraint.

### Verification Hub Service

The central orchestrator for new order processing.

**`handleNewOrder(orderData, integration)` flow:**

1. **Eligibility check:** Must be COD payment method.
2. **Integration readiness:** Auto-verify enabled, onboarding completed, integration active, billing active.
3. **Order persistence:** Find or create order in database.
4. **Deduplication:** If verification already exists for this order, skip.
5. **Billing reservation:** Reserve a slot in the monthly usage table.
6. **Create verification:** Status = `pending`.
7. **Dispatch initial send.**

**Initial send dispatch:**

- If `sendDelayMinutes > 0` or quiet-hours adjustment needed → enqueue delayed `INITIAL_SEND` job.
- If `sendDelayMinutes == 0` and outside quiet hours → send immediately via `VerificationSendService.sendInitial()`.
  - On success → schedule follow-up and escalation.
  - On `plan_limit_reached` → mark verification as `failed`.

**`scheduleFollowUpAndEscalation()` logic:**

- Follow-up due time: `now + followUpDelayMinutes`, adjusted for quiet hours.
- Escalation due time: `now + escalationDelayMinutes`, adjusted for quiet hours.
- If follow-up is enabled and escalation would fire before or at the same time as follow-up, escalation is pushed to `followUpDueTime + 60s` to ensure ordering.

**`finalizeVerification()` — post-reply actions:**

| Customer action | Shopify tag       |
| --------------- | ----------------- |
| Confirmed       | `Akeed: Verified` |
| Canceled        | `Akeed: Canceled` |

Tagging is skipped for test orders (prefix `akeed-test-`).

### Verification Send Service

Handles the actual WhatsApp send for both initial and follow-up messages.

**`sendInitial(verificationId)` flow:**

1. Load verification + order + its linked integration. Missing linkage returns `missing_linked_integration`; inconsistent order/integration ownership returns `source_identity_mismatch` before quota or messaging. No Shopify fallback lookup.
2. Reserve billing slot → if limit reached, return `plan_limit_reached`.
3. Resolve the template from the registry (`TEMPLATE_REGISTRY_PORT`) with the integration's stored key for the resolved language (`codTemplateArKey`, `codTemplateEnKey`, `codTemplateUrKey`, `codTemplateEsKey`, `codTemplateFrKey`; the fields per language are listed once in `src/shared/messaging/store-template-selection.ts`). An unusable key falls back to the language default; with no default the send is skipped as `template_unavailable`.
4. Call `MessagingPort.sendVerificationTemplate()`.
5. Extract `waMessageId` from response.
6. If missing or error → release billing reservation, mark verification as `failed`.
7. Update verification status: `pending` → `sent`.
8. Return `{ status: 'sent', waMessageId, sentAt }`.

**`sendFollowUp(verificationId)` flow:**

Same as initial but:

- Does not change verification status (remains at current status).
- Increments `follow_up_attempts`.
- Records `follow_up_sent_at` and `waMessageId` for the follow-up.
- On failure, logs to verification `metadata` (e.g., `follow_up_failed`, `follow_up_skipped`, `plan_limit_reached`).

### Billing Entitlement Service

Controls plan-based send limits.

**Billing plans:**

| Plan     | Included verifications | Monthly price |
| -------- | ---------------------- | ------------- |
| Starter  | 40                     | Free          |
| Lite     | 60 to 150 by country   | $3.99         |
| Basic    | 150 to 400 by country  | $9.99         |
| Pro      | 400 to 1,500 by country | $22.99       |
| Business | 1,000 to 4,000 by country | $49.99     |

Shopify figures depend on the store's country group; see [Allowances by country](ONBOARDING_AND_BILLING.md#allowances-by-country).

**Billing cycle:**

Rolling 30-day period from `billingActivatedAt`. Computed as: `activationDate + (completedCycles × 30 days)`.

Fallback: 1st of the current UTC calendar month if no activation date.

**Reservation flow:**

1. `reserveVerificationSlot(integration)`:
   - Computes current period start.
   - Atomically increments `consumed_count` in `integration_monthly_usage`.
   - Returns `{ allowed: true/false, consumedCount, includedLimit }`.
2. `releaseVerificationSlot(params)`: decrements count on send failure.
3. `hasAvailableSlot(integration)`: read-only check without reservation.

## Automation Engine

### Job Types

| Job type            | Trigger                                   | Delay source                                      |
| ------------------- | ----------------------------------------- | ------------------------------------------------- |
| `INITIAL_SEND`      | New COD order with `sendDelayMinutes > 0` | `sendDelayMinutes` + quiet-hours adjustment       |
| `FOLLOW_UP`         | Successful initial send                   | `followUpDelayMinutes` + quiet-hours adjustment   |
| `ESCALATE_NO_REPLY` | Successful initial send                   | `escalationDelayMinutes` + quiet-hours adjustment |
| `ACKNOWLEDGMENT`    | Customer confirm or cancel                | None; one attempt, job id `verification-<id>-acknowledgment` |
| `UNRESOLVED_REPLY_NUDGE` | Unreadable typed reply to an open verification | None; one attempt, job id `verification-<id>-nudge` |

### Initial Send Handler

1. Load verification + order + integration.
2. Verify: auto-verify enabled, verification status is `pending`.
3. Apply quiet-hours delay if currently inside quiet window.
4. Call `VerificationSendService.sendInitial()`.
5. On success → schedule follow-up and escalation via `VerificationHubService`.
6. On `plan_limit_reached` → mark verification as `failed`.

### Follow-Up Handler

1. Check: follow-up enabled on integration, verification not in terminal status.
2. Check: merchant has not already canceled (`merchant_canceled_at`).
3. Apply quiet-hours delay if active.
4. Call `VerificationSendService.sendFollowUp()`.
5. On success → update follow-up tracking fields.
6. On failure → log to verification metadata (`follow_up_failed`, `follow_up_skipped`, `plan_limit_reached`).

### No-Reply Escalation Handler

1. Check: verification not in terminal status, merchant has not already canceled.
2. **Deferred follow-up check:** if follow-up is still pending (no `follow_up_sent_at` and follow-up enabled), reschedule escalation +60 seconds to allow follow-up to complete first.
3. Mark verification status as `no_reply`.
4. Dispatch `automatic_no_reply_tagging`; Shopify adds `Akeed: No Reply`. The registry suppresses external work for persisted `isTest` orders and `akeed-test-` IDs after validating source and capability.
5. When that write made the order `no_reply`, decide its automatic cancellation (`AutoCancellationService.scheduleAfterNoReply`; see [Automatic cancellation of unanswered orders](ORDER_CONFIRMATION_WORKFLOW.md#automatic-cancellation-of-unanswered-orders)).

### Acknowledgment and Nudge Handler

`CustomerReplyFollowUpService` (`src/modules/verification-replies/`) runs each
job once; the processor never rethrows, so BullMQ never retries it. Quiet hours
do not apply: the message answers the customer.

1. Switch on; the order is not a test order; the merchant has not canceled.
   Acknowledgments also require merchant opt-in and a reply at or after the
   latest opt-in time. Settings and the send claim both recheck this consent.
2. Acknowledgment: the verification is `confirmed`/`canceled` with the
   matching `confirmationSource`/`cancellationSource` = `customer`. Nudge: the
   verification is still open.
3. Claim the row in `verification_service_messages` (unique per verification
   and kind). A row already there means a replay: nothing is sent.
4. Outside the 24-hour window from the customer's message → `skipped`,
   `outside_window`.
5. Text for the language and dialect of the latest accepted send, else the
   language's `default` text; a missing text or store name →
   `skipped`, `text_unavailable`.
6. For an acknowledgment, reserve one normal billable message and link its
   dispatch to the service-message claim. No capacity means a recorded skip.
7. `MessagingPort.sendFreeFormText` once → `sent` with the provider id,
   `skipped` `window_closed` (131047), or `failed` `provider_rejected` /
   `provider_error`.

Acknowledgments settle through normal usage accounting on acceptance; confirmed
non-sends release capacity and valid delivery failures reverse the charge.
An unclear provider answer releases plan usage but keeps a prepaid credit held
until audited reconciliation; an expired send lease keeps either reserved.
Nudges remain free
and write no billing dispatch. Logs:
`customer-reply-follow-up` with `kind`, `outcome` and `reason`.

### Quiet-Hours Engine

Quiet hours prevent sends during merchant-configured off-hours.

**Configuration:**

| Field               | Type    | Example       |
| ------------------- | ------- | ------------- |
| `quietHoursEnabled` | boolean | `true`        |
| `quietHoursStart`   | HH:mm   | `21:00`       |
| `quietHoursEnd`     | HH:mm   | `09:00`       |
| `timezone`          | string  | `Asia/Riyadh` |

Cross-midnight windows are supported (e.g., 21:00–09:00).

`Asia/Riyadh` is the column default. A Shopify store starts on the zone Shopify reports for it (`shop_timezone`), set when the shop profile syncs at install and re-auth, and follows a later store-zone change while the saved zone is still the default or the previous store zone. A zone the merchant picks is kept.

**Behavior:**

- `isInsideQuietHours(config)` — checks if the current time falls within the quiet window in the merchant's timezone.
- `adjustForQuietHours(config)` — if inside quiet hours, computes the delay until the quiet window ends.
- When a job fires during quiet hours, it throws a `DelayedError` to signal BullMQ to reschedule the job to the next valid time (job is not marked as completed or failed).

## Shopify Admin API

`ShopifyApiService` provides Shopify Admin GraphQL API operations.

**API version:** `2026-01`

**Endpoint:** `https://{platformStoreUrl}/admin/api/{version}/graphql.json`

**Authentication:** An expiring offline access token from `ShopifyCredentialService`, read from the database on every call and renewed under the shop's credential lock when it ends within 5 minutes. Stores not yet migrated use their non-expiring token. See "Expiring offline tokens" in `IDENTITY_ACCESS_AND_ORGANIZATION.md`.

### Operations

**Order tagging:**

- `addOrderTag(integration, externalOrderId, tag)` — GraphQL `tagsAdd` mutation; `removeOrderTags(integration, externalOrderId, tags)` — GraphQL `tagsRemove`. Both name only Akeed's own tags, so the merchant's other tags are never touched.
- Status tags: `Akeed: Verified`, `Akeed: Canceled`, `Akeed: No Reply`, `Akeed: WhatsApp Undeliverable`, `Akeed: Change Requested`. Deposit tags: `Akeed: Waiting for deposit`, `Akeed: Receipt to review`, `Akeed: Deposit Not Paid`, `Akeed: Deposit Received`.
- `Akeed: Customer Message` marks an order with at least one unread customer message, as the Akeed inbox counts them (`customer_messages.merchant_read_at IS NULL` inside the inquiry visibility rules). The `customer_message_reconciliation` outcome action holds no add or remove: each try reads the unread state just before writing, under the per-order lease that change-request reconciliation also uses, and reads it again afterwards to queue another try if it changed. A stored inbound inquiry and a merchant read each queue a try on the `commerce-outcome-sync` queue. A sweep every 10 minutes (`customer-message-marker.sweep`, up to 200 orders a run) tags unread orders that were never synced, removes the tag when messages were read, expired or redacted, and requeues lost or old failed tries. Its first runs after a release are the backfill. Status reconciliation never removes this tag.

**Order cancellation:**

- `cancelOrder(integration, externalOrderId, reason)` — GraphQL `orderCancel` mutation.
- Reason: `"Canceled by Akeed after no reply to COD verification"`.
- Restock enabled, refund disabled, no customer notification.
- The API retains its optional `jobId`. The outcome adapter exposes `pending_provider_operation` with `providerOperationId`; absence of a reference is `accepted_without_reference`, never proof of completion.

**Billing operations:**

- `createRecurringApplicationCharge()` — GraphQL `appSubscriptionCreate` with usage pricing line items.
- `getAppSubscriptionStatus()` — queries subscription status (`active`, `pending`, etc.).
- `cancelAppSubscription()` — GraphQL `appSubscriptionCancel` with proration.
- `reportUsageCharge()` — GraphQL `appUsageRecordCreate` for overage reporting.

**Shop metadata:**

- `getShopName()` — GraphQL `shop { name }`.

### Error Handling

- GraphQL errors and user validation errors are logged with request IDs. Tagging errors now propagate to registry failure results while callers preserve local outcomes and best-effort semantics.
- Access tokens are decrypted per-request using `SHOPIFY_TOKEN_ENCRYPTION_KEY`.
- A 401 renews the token once and retries the request once; Shopify answers 401 before running anything, so the retry cannot repeat a write.
- A refused refresh, or a 403 for a non-expiring token Shopify no longer accepts, marks the store `reauth_required` and throws `ShopifyReauthRequiredError`. Outcome tagging reports it as `credentials_rejected` with `requiresAssistance`.

## Backend Code Map

| Area                           | File                                                                         | Responsibility                                                              |
| ------------------------------ | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Shopify webhook controller     | `infrastructure/spokes/shopify/shopify.controller.ts`                        | Routes 6 webhook topics to handler services.                                |
| Order webhook service          | `infrastructure/spokes/shopify/services/shopify-order-webhook.service.ts`    | Thin ingestion: dedup + enqueue, returns immediately.                       |
| Billing webhook service        | `infrastructure/spokes/shopify/services/shopify-billing-webhook.service.ts`  | Billing status updates, uninstall handling.                                 |
| GDPR webhook service           | `infrastructure/spokes/shopify/services/shopify-gdpr-webhook.service.ts`     | Data export, customer redact, shop redact.                                  |
| Shopify API service            | `infrastructure/spokes/shopify/services/shopify-api.service.ts`              | GraphQL operations: tags, cancel, billing, shop metadata.                   |
| Shopify order normalizer       | `infrastructure/spokes/shopify/services/shopify-order.normalizer.ts`          | Converts Shopify order JSON to `NormalizedOrder`.                           |
| WhatsApp service               | `infrastructure/spokes/meta/whatsapp.service.ts`                             | Template sends via Meta Cloud API.                                          |
| WhatsApp webhook controller    | `infrastructure/spokes/meta/whatsapp.webhook.controller.ts`                  | Subscription verification + incoming message handler.                       |
| WhatsApp webhook service       | `infrastructure/spokes/meta/whatsapp.webhook.service.ts`                     | Customer reply parsing, status update processing.                           |
| Meta module                    | `infrastructure/spokes/meta/meta.module.ts`                                  | Exports `WhatsAppService` as singleton.                                     |
| Webhook queue module           | `modules/webhook-queue/webhook-queue.module.ts`                              | Registers `webhook-processing` queue and normalizers.                       |
| Webhook queue producer         | `modules/webhook-queue/webhook-queue.producer.ts`                            | Dedup + enqueue webhook jobs.                                               |
| Webhook queue processor        | `modules/webhook-queue/webhook-queue.processor.ts`                           | Async job handler: normalize → route to VerificationHub.                    |
| Webhook queue constants        | `modules/webhook-queue/webhook-queue.constants.ts`                           | Queue name, job types, platform types.                                      |
| Webhook events repository      | `infrastructure/database/repositories/webhook-events.repository.ts`          | CRUD with conflict-based dedup, status transitions.                         |
| Verification automation module | `modules/verification-automation/verification-automation-queue.module.ts`    | Registers `verification-automation` queue.                                  |
| Automation producer            | `modules/verification-automation/verification-automation.producer.ts`        | Enqueue delayed initial-send, follow-up, and escalation jobs.               |
| Automation processor           | `modules/verification-automation/verification-automation.processor.ts`       | Handles INITIAL_SEND, FOLLOW_UP, ESCALATE_NO_REPLY with quiet-hours.        |
| Automation constants           | `modules/verification-automation/verification-automation.constants.ts`       | Queue name and job type constants.                                          |
| Verification hub service       | `modules/verification-core/verification-hub.service.ts`                      | Central orchestrator: eligibility → reserve → create → dispatch → finalize. |
| Verification send service      | `modules/verification-core/verification-send.service.ts`                     | WhatsApp send for initial and follow-up, billing reservation/release.       |
| Billing entitlement service    | `modules/verification-core/billing-entitlement.service.ts`                   | Plan limit checks, slot reservation/release, period computation.            |
| Order eligibility service      | `modules/verification-core/order-eligibility.service.ts`                     | Routes to platform-specific COD detection strategy.                         |
| Shopify eligibility strategy   | `infrastructure/spokes/shopify/services/shopify-order-eligibility.strategy.ts` | Multi-signal COD payment detection with Arabic support.                     |
| Messaging port                 | `shared/ports/messaging.port.ts`                                             | Interface for template-based messaging.                                     |
| Order admin port               | `shared/ports/order-admin.port.ts`                                           | Interface for order cancellation.                                           |
| Order tagging port             | `shared/ports/order-tagging.port.ts`                                         | Interface for order tag management.                                         |
| Store platform port            | `shared/ports/store-platform.port.ts`                                        | Interface for billing and shop metadata.                                    |
| Phone service                  | `shared/services/phone.service.ts`                                           | Phone number normalization and validation.                                  |

## Integration API Keys (Standalone)

Server credentials that let a merchant's own back end submit orders to their Standalone store. A key belongs to exactly one integration and grants exactly one capability: submitting orders to it through `POST /api/v1/orders`. It is not a general authentication framework.

**Format.** `ak_live_<8 lowercase alphanumerics>_<43 base64url chars>`. The first 16 characters are the non-secret, unique **prefix**. The rest encodes 32 random bytes. Only the SHA-256 of those 32 bytes is stored (`integration_api_keys.key_hash`), and the full key is returned once, in the create response.

**Management (session auth).** All three endpoints sit behind `DualAuthGuard` and answer `Cache-Control: no-store`.

| Method | Endpoint | Who | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/integration-keys` | any member | Metadata only (`id, name, prefix, status, createdAt, lastUsedAt, revokedAt`), active keys first, at most 50. Also returns `maxActive`. |
| `POST` | `/api/integration-keys` | owner, admin | Body `{ name }` (1-60 chars). The source comes from `StandaloneSourceResolver.resolveWritable(user, API_KEY_SOURCE_CODES)`. 201 `{ key, secret }`. |
| `DELETE` | `/api/integration-keys/:id` | owner, admin | Revokes immediately and idempotently: an already revoked key keeps its original time and actor. It does not require a ready source, so an owner can always cut access. Returns the key's metadata. |

At most **5 active keys** per integration, which leaves room for zero-downtime rotation. A per-integration advisory lock holds the cap under concurrent creates.

**Error codes.**
- `API_KEY_ROLE_REQUIRED` (403)
- `API_KEY_SOURCE_UNAVAILABLE` / `API_KEY_SOURCE_AMBIGUOUS` / `API_KEY_SETUP_INCOMPLETE` (409)
- `API_KEY_SOURCE_UNSUPPORTED` (403)
- `API_KEY_LIMIT_REACHED` (409, with `maxActive`)
- `API_KEY_NOT_FOUND` (404; this includes another organization's key and a malformed id)
- `API_KEY_VALIDATION_FAILED` (400, with `fieldErrors`)

**`IntegrationApiKeyGuard`** (`modules/integration-keys/guards/integration-api-key.guard.ts`, exported by `IntegrationKeysModule`):
- It accepts only `Authorization: Bearer <key>`. A request with a key-like query parameter (`api_key`, `apikey`, `key`, `access_token`, `token`, `authorization`) or any query value containing `ak_live_` is refused, even when the header also holds a valid key.
- It looks the key up by prefix, compares hashes in constant time (an unknown prefix still runs a comparison) and refuses revoked keys.
- Every failure answers the same 401 `API_KEY_INVALID`. The reason (`malformed`, `unknown`, `mismatch`, `revoked`, `query_string`, `missing_header`) appears only in the warn log, beside the prefix.
- On success it attaches `request.integrationApiKey = { orgId, integrationId, keyId, prefix }`, which a handler reads with `@CurrentIntegrationKey()`. It never builds a `StandaloneIngestionContext`: the order endpoint turns the principal into one through the source resolver.
- `last_used_at` is written at most once a minute per key, by a conditional `UPDATE` that never touches `revoked_at`. A failed write never fails the request.

**Data and RLS.** `integration_api_keys` (migration `0046`) has a composite FK to `integrations (id, org_id)`, a unique `prefix`, and indexes `(integration_id, revoked_at)` and `(org_id, created_at DESC)`. RLS is enabled. `anon` and `authenticated` lose every grant, then get back `SELECT` on the metadata columns only, under an `org_id = get_user_org_id()` policy. Members can read their organization's key metadata, never the hash, and cannot insert, update or delete through PostgREST.

**Audit.** Create and revoke log `integration-api-key-create` / `integration-api-key-revoke` with `orgId`, `userId` (the actor), `integrationId`, `keyId` and `keyPrefix`. Logs never contain the secret or the hash. `key_hash`, `keyhash` and `plaintext` are in `REDACTED_KEYS` as a backstop.

**Operations.** Accepted orders survive key revocation; only disabling the source stops their processing. Idempotency is scoped to the source, so rotating a key resets neither usage nor idempotency history. Contract suite: `npm run test:contract:integration-keys`, or `scripts/test-integration-api-keys-contract.ps1` for a disposable PostgreSQL.

## EasyOrders Connection

The EasyOrders spoke lives in `src/infrastructure/spokes/easyorders/`. This section covers the authorized connection; order webhooks are in [EasyOrders Webhook Ingestion](#easyorders-webhook-ingestion) and status writes in [EasyOrders Outcome Synchronization](#easyorders-outcome-synchronization) below. It ships behind `EASYORDERS_CONNECT_ENABLED` ([ENVIRONMENT.md](ENVIRONMENT.md#easyorders-connection)).

**What the spoke relies on.** EasyOrders documents little, so the code builds only on the first column and follows a worst-case rule for the rest (the rules are with each step below and in the [support runbook](EASYORDERS_SUPPORT_RUNBOOK.md#3-what-easyorders-does-not-document)).

| Area | Built on | Not available from EasyOrders |
| --- | --- | --- |
| Install | The authorized-app link with `orders:read,orders:update`; the tenant token in Akeed's own URL paths | A `state` parameter, a server-to-server callback, an atomic install |
| Credentials | The `Api-Key` header; the inactive-store `400` as a health state | A store or account endpoint that proves which store a key belongs to |
| Webhook authenticity | The per-install URL token plus the static `secret` header | A payload signature, replay protection |
| Delivery | Idempotency keys derived from the order | A delivery ID, an event timestamp, documented retries |
| Order data | `total_cost`, `phone` (local format), `payment_method`, `store_id` | Currency and country, in the payload or the API |
| Rate limit | 40 requests a minute, documented; Akeed spends at most 30 per integration | The scope and window of the limit, a `Retry-After` header |

**Flow.**

1. Signup records the chosen source. `POST /api/organizations` with `sourceMode: "connect"` creates the organization and owner membership with no source (`StandaloneOrganizationProvisioningRepository.provisionWithoutSource`). Nothing is converted later.
2. `POST /api/easyorders/install` (owner or admin, Supabase session, switch on, organization on the allow-list, organization has no integration row or only its own disconnected EasyOrders source) opens a context in `easyorders_pending_installs` and returns the authorized-app link. The link asks for `orders:read,orders:update` only. It carries two different 256-bit tokens in URL paths: the one-time callback token and the webhook URL token. Only their SHA-256 is stored. A new install retires the organization's earlier open context. A context lives 15 minutes.
3. The seller accepts in EasyOrders. Their browser calls `POST /api/easyorders/install/callback/:token` with `{ api_key, store_id }`. The endpoint is public; the path token is the only tenant binding.
4. The callback looks the context up by hash. Unknown, expired, used, retired or exhausted (5 refused callbacks) contexts all answer `401 EASYORDERS_INSTALL_CONTEXT_INVALID`. The key is then checked server-side with `GET orders/<random UUID>`: only a 2xx or the exact inactive-store `400` passes (fail closed, a `404` does not). A timeout, `429` or `5xx` is `503 EASYORDERS_PROVIDER_UNAVAILABLE` and the same link may be retried.
5. One transaction (`EasyOrdersConnectionsRepository.connect`, in `withSerializableRetry`) locks the context and the organization, re-checks that no source exists, inserts the `easyorders` integration and its `easyorders_connections` row, and marks the context used. The answer is an empty `204`.
6. Nothing is copied by the seller. Each webhook secret is learned from its first verified delivery (see "EasyOrders Webhook Ingestion", step 3). `PUT /api/easyorders/connection/webhook-secrets` (owner or admin, write-only) stays as a manual fallback, and `DELETE` on the same path forgets both so they are learned again.

**What is stored.**

- `integrations`: `platform_type = 'easyorders'`, source identity `easyorders:<orgId>`, Standalone's billing (the organization's credit account with its one-time launch grant, plus the Starter / `not_required` entitlement only while `STANDALONE_CREDIT_BILLING_ENABLED` is `false`; WooCommerce is the same), the Standalone onboarding defaults with `assume_cod_when_payment_missing = false`. `access_token` and `webhook_secret` stay NULL.
- `easyorders_connections`: the API key and both webhook secrets as `encryptToken` ciphertext (a CHECK refuses anything that is not a `v1:` envelope), the webhook URL token's hash, its last six characters and its ciphertext (kept so a disconnect can name the two webhook addresses), `health` (`ok` or `store_inactive`), and the claimed `store_id`.
- Both tables have RLS on with no policy and all `anon` / `authenticated` grants revoked.

**Store ownership.** The callback's `store_id` is a claim (`store_verified_at` NULL). A partial unique index makes a store unique only once verified, so a claim never blocks the real owner. A callback naming a store that is verified for another organization is refused (`409 EASYORDERS_STORE_UNAVAILABLE`). The claim is verified on the first order (see "Order lookup" below).

**Secrets.** The key, both tokens, both secrets and the install link are never logged (added to `REDACTED_KEYS`) and never returned, with one exception: the install link is returned once to the member who started the install, because the browser has to carry it to EasyOrders. `GET /api/easyorders/connection` reports state, store id, health, the URL hint and whether each secret is set.

**Disconnect and reconnect** are in [EasyOrders Setup, Health and Disconnect](#easyorders-setup-health-and-disconnect) below. A source of another platform, active or not, still blocks a connect: there is no source switching.

**Validate.** `scripts/test-easyorders-connection-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/easyorders`.

## EasyOrders Setup, Health and Disconnect

No switch of its own. Operations are in the [support runbook](EASYORDERS_SUPPORT_RUNBOOK.md).

**Source setup seam.** A source whose connection has state of its own registers a `SourceSetupContributor` in `SOURCE_SETUP_CONTRIBUTORS` (`src/shared/commerce/source-setup.ts`, bound in `onboarding.module.ts`). `SourceSetupService` reads it by platform type; the onboarding module never names a provider. `EasyOrdersSetupContributor` answers from the connection row alone, with no provider call.

- `GET /api/onboarding/state` and `GET /api/settings` carry `sourceSetup` for such a source: connection state, store, order defaults, the Akeed sender status and the blocked reasons (`order_defaults_missing`, `credentials_rejected`, `source_disconnected`, and `webhook_disabled` for a source whose store can disable a webhook, after the common ones). The key is absent for Shopify and Standalone.
- `POST /api/onboarding/complete` refuses with `409 ONBOARDING_BLOCKED` and those reasons.
- Both reads stay available for a source its merchant disconnected. Every write still answers `404 ONBOARDING_SOURCE_INACTIVE`.

**Health.** `GET /api/settings/source-health` (any member) returns separate signals and no overall status: credentials (the provider's last answer, not a live check), the last accepted event and the count in the last 7 days, processing failures, events waiting, store updates that failed or are pending, deliveries refused before processing, and each outcome action with whether the store takes it now. A null last event means "no events yet" and is never a fault. A contributor that can read its webhooks from the store (optional `inspectWebhooks`; WooCommerce) adds a `webhooks` block with each one's state; the key is absent for every other source.

**Disconnect.** `DELETE /api/easyorders/connection` (owner or admin; not gated by the connect switch or the pilot list). One transaction: open install contexts are retired, `integrations.is_active` becomes false, and the API key, the URL token, both webhook secrets and the verified-store claim are wiped. The store id, the settings and all history stay. Waiting store updates are then closed as `integration_inactive`. Queued events, messages and store writes are stopped by the same `is_active` checks that already guarded them. Then, best effort, Akeed asks EasyOrders to delete its two webhooks with `DELETE webhooks/delete-by-url` (the wiped key, `Api-Key` first and `Authorization: Bearer` after a 401 or 403; up to three passes per address for duplicates). The result is stored in `easyorders_connections.provider_cleanup` and returned as `connection.providerCleanup`: `removed`, or `manual` when a call failed or the row holds no URL token to build the addresses from. The API key has no delete call, so the merchant always deletes that row in EasyOrders.

**Reconnect.** The same install and callback. Only when the organization's one source is its own disconnected EasyOrders source, and only for the same `store_id` (`409 EASYORDERS_RECONNECT_STORE_MISMATCH` otherwise). The same integration row is reactivated in place with a new key and a new URL token and no secrets; the new secrets are learned from the first verified deliveries.

**Validate.** The three `scripts/test-easyorders-*-contract.ps1` suites, `npx jest src/modules/onboarding src/infrastructure/spokes/easyorders`.

## EasyOrders Webhook Ingestion

Order-created webhooks enter the common queue through the EasyOrders spoke, behind `EASYORDERS_INGESTION_ENABLED`.

**Routes.** `POST /webhooks/easyorders/orders/:token` and `POST /webhooks/easyorders/status/:token` (`EasyOrdersWebhookController`). Public, with a per-address flood cap instead of the app-wide limit.

**Acceptance (`EasyOrdersWebhookService`), in this order.**

1. Switch off: `404`, nothing read or stored.
2. The URL token is looked up by its SHA-256 (`findByWebhookTokenHash`). It alone decides the tenant. An unknown or rotated token, or a source that is not active, is `401 EASYORDERS_WEBHOOK_UNAUTHORIZED`.
3. The `secret` header must equal that webhook's stored secret (orders and status have different ones). It is a static shared secret, not a signature: it is compared in constant time after a length check. A missing header or a wrong value is the same `401`. A wrong value on a valid token also increments `easyorders_connections.rejected_deliveries`.
   - **No secret stored yet (learning).** EasyOrders never hands the secret to Akeed, so the header value is a candidate. After steps 4 and 5, the order the delivery names is read once with `GET orders/:id` (the integration's own key, inside its lookup budget). An order of the bound store: the candidate is stored encrypted, first writer wins (`easyorders-webhook-secret-learn`). `404`, or an order of another store: `401`, counted as a rejected delivery, nothing stored. No verdict (budget spent, 429, 5xx, timeout, inactive store, rejected key, an answer without a `store_id`): the delivery is accepted and no secret is kept; an order is queued with `akeed_source_unverified: true`, which makes the normalizer read it back before it becomes an order. A header that is not shaped like a secret is `401`.
4. An order's `store_id` must equal the integration's store: otherwise `403 EASYORDERS_WEBHOOK_STORE_MISMATCH`.
5. An order payload has no `event_type`. One that has, or one without a text `id`, is `400 EASYORDERS_WEBHOOK_MALFORMED`, so status and unknown events never reach the create path.
6. `WebhookQueueProducer.ingest` writes the `webhook_events` row and dispatches. The answer is `200` only after the row is written. A queue outage still answers `200`: the row is the durable record and the dispatcher recovers it. A database failure answers `5xx` and logs `easyorders-webhook-not-persisted`, which should alert, because EasyOrders is assumed not to retry.

Nothing is stored for steps 1 to 5.

**Idempotency.** EasyOrders sends no delivery id. The key is `order.create:<integrationId>:<orderId>`, and `order.status:<integrationId>:<orderId>:<old>:<new>` for a status event, under source identity `easyorders:<orgId>`. Repeated and concurrent deliveries collapse into one event; the order and verification unique constraints are the second line.

**Status events** are authenticated and recorded as `order.update`. The worker hands them to `EasyOrdersStatusUpdateHandler` (see "Status webhooks" under outcome synchronization), which only records what the event was: no order is read or changed.

**Normalization (`EasyOrdersOrderNormalizer`, in the worker).** Registered in `WEBHOOK_ORDER_NORMALIZERS` next to the Shopify and Standalone ones.

- Currency and phone country come from `easyorders_connections.currency` and `phone_country`, set by an owner or admin through `PUT /api/easyorders/connection/order-settings`. While either is NULL the order is recorded as `missing_currency` or `missing_phone_country`. Nothing is inferred from the payload, `government` or an IP country.
- The phone is read with `PhoneService.standardizeMobile` in that country; a number that does not parse or is a landline is `invalid_phone`. The amount is `total_cost` as decimal text; zero, negative or malformed is `invalid_amount`.
- `orderNumber` is the first eight characters of the order id, because the payload has no reference field.
- Skip reasons are written to `webhook_events.last_error` with status `skipped`: `store_mismatch`, `store_unverified`, `store_unavailable`, `source_credentials_rejected`, `order_not_found`, `incomplete_payload`, `missing_currency`, `missing_phone_country`, `invalid_phone`, `invalid_amount`, `source_connection_missing`.

**Eligibility (`EasyOrdersOrderEligibilityStrategy`).** `payment_method` equal to `cod` is `cod_match`. Any other value is `non_cod_payment_method` and a missing one is `missing_payment_signal`, until the real value list is observed.

**Order lookup.** At the door only while a webhook secret is being learned (step 3). In the worker, `GET orders/:id` with the integration's own key runs only when `total_cost`, `phone`, `full_name` or `payment_method` is missing, while the store is still an unverified claim, or when the event carries `akeed_source_unverified`. Fetched values only fill what the webhook lacked.

- A fetched order naming the same store sets `store_verified_at`. One naming another store, or none, stops the order and verifies nothing. If another integration already holds the verified store the order is `store_unavailable`.
- Budget (`EasyOrdersRateLimiter`): 30 requests a minute per integration, 20 of them for lookups so outcome writes keep headroom, on the clock minute. In memory, per instance.
- `429`: the integration's calls pause for `Retry-After`, or until the next clock minute plus up to 10 seconds, and the job is rescheduled for that delay. Timeout, network failure and `5xx` use the queue's normal backoff. The inactive-store `400` sets health `store_inactive` and retries after 5 minutes. `401` and `403` set health `credentials_rejected` and are not retried.

**Queue contract.** A normalizer may answer asynchronously and may return `{ skipped: true, reason }`. One that throws `RetryAfterError` (`src/shared/http/bounded-http.ts`) has its job moved to the delayed set for that long, at most 5 minutes and at most 5 times, without spending an attempt; after that it fails and retries like any other error. The Shopify and Standalone normalizers answer synchronously and never defer.

**Sources that must not send.** A source that is not active is refused at the route and skipped in the worker (`integration_inactive`). One whose onboarding is not complete is accepted and skipped by the hub (`onboarding_incomplete`), like every other source.

**Logs.** `easyorders-webhook-accept` (outcome, `reason` or `errorCode`), `easyorders-webhook-not-persisted`, `easyorders-order-lookup`, `easyorders-order-normalize`, `easyorders-order-settings-save`, `webhook-job-defer`. None carries the token, a secret, the key or the payload.

**Validate.** `scripts/test-easyorders-ingestion-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/easyorders src/modules/webhook-queue`.

## EasyOrders Outcome Synchronization

Approved outcomes are written to EasyOrders as an order status, and the local result is kept apart from whether the store has it. It sits behind `EASYORDERS_OUTCOME_SYNC_ENABLED`.

**Shared part (platform-neutral).** The outcome contract is the one every source uses (`src/shared/commerce/commerce-outcome.ts`, `CommerceOutcomeRegistryService`). Around it, for a source that writes to a remote store:

- An adapter may set `tracksSynchronization`. For such an adapter the registry records every dispatch in `commerce_outcome_syncs` (one row per order and action): `pending` before the adapter runs, then `succeeded`, `failed` or `unsupported`. An adapter may also set `trackedActions` to track only those actions. Shopify tracks its tag writes but not its cancellations, whose Shopify job automatic cancellation resolves itself. Standalone does not track and dispatches with no row.
- A caller may pass `retryInBackground`. The hub does, for customer confirmation and cancellation (and the merchant's manual confirmation, which takes the same path). A merchant no-reply cancellation does not: its failure goes back to the merchant, who is the retry.
- `CommerceOutcomeSyncProcessor` (queue `commerce-outcome-sync`) tries a `pending` row again through the same registry. `planOutcomeSync` decides: at most 5 attempts, backing off 30 seconds, 2, 8 and 30 minutes; a wait the provider names (`retryAfterMs`) is honored up to 10 minutes and up to 5 times without spending an attempt. A permanent failure is never retried. If the retry cannot be queued the row becomes `failed` with `retry_not_scheduled` instead of waiting forever.
- A tracking failure is logged and never changes the dispatch result. The verification's status is never changed by any of this.
- `GET /api/verifications` reports `remote_sync` (`state`, `action`, `error_code`, `requires_assistance`, `retryable`, `updated_at`) for the row's current local result, or `null` for a source that does not track. `POST /api/verifications/:id/outcome-sync/retry` (owner or admin) reopens a `failed` background-retryable sync with a fresh set of tries; anything else is `409 OUTCOME_SYNC_NOT_RETRYABLE`.
- `WebhookQueueProcessor` routes `order.update` events to `WEBHOOK_ORDER_UPDATE_HANDLERS`, after the same source checks as an order. A platform without a handler keeps `unhandled_job_type`.

**Mapping (`easyorders-outcome.mapping.ts`).**

| Akeed action | EasyOrders |
| --- | --- |
| `customer_confirmation` | status `confirmed` |
| `customer_cancellation` | status `canceled` |
| `merchant_no_reply_cancellation` | status `canceled`, only on the merchant's own action |
| `automatic_no_reply_cancellation` | status `canceled`, only for a store that switched automatic cancellation on, from `pending` |
| `automatic_no_reply_tagging`, `automatic_no_whatsapp_tagging`, `merchant_cancellation_tagging` | none: `unsupported` / `capability_not_supported`, no request |

The no-reply escalation itself is local. Only a store that switched automatic cancellation on gets `automatic_no_reply_cancellation`, after Akeed proved every message was delivered and the customer never wrote; `inspectForCancellation` reads the status first.

**Adapter (`EasyOrdersOutcomeAdapter`), per outcome.**

1. Load the connection of the order's own integration (`findByIntegration(integrationId, orgId)`) and decrypt its key. The registry has already refused a command whose organization, integration and order do not belong together (`source_identity_mismatch`).
2. Read the order. It must name the integration's store and carry a status, or nothing is written (`store_unverified`, `store_mismatch`, `remote_state_unreadable`).
3. Already at the target: `applied`, no write. Anything other than `pending`: `permanent_failure` `remote_state_conflict` with the status seen. A terminal or advanced state is never overwritten.
4. `PATCH orders/:id/status`, one attempt. A `2xx` is `applied`.
5. Timeout, network failure or `5xx` on the write is ambiguous: the order is read back. At the target is `applied`; still `pending`, or unreadable, is `retryable_failure` `write_unconfirmed`, and the next attempt starts with a read again, so the write is never repeated blindly.

| Provider answer | Result |
| --- | --- |
| `429`, or the integration's budget is spent | `retryable_failure` with the wait (`Retry-After`, else the next clock minute plus jitter); the integration's other EasyOrders calls pause too |
| Timeout, network failure, `5xx` on the read | `retryable_failure` `source_unavailable` |
| Inactive-store `400` | health `store_inactive`, retried after 5 minutes |
| `401` / `403` | health `credentials_rejected`, `permanent_failure` with `requiresAssistance`; never retried |
| `404` | `permanent_failure` `order_not_found` |
| Any other answer to the write | `permanent_failure` `remote_rejected` |

**Status webhooks (`EasyOrdersStatusUpdateHandler`).** The tenant is the one the URL token resolved to at ingestion. The handler never writes to EasyOrders and never changes a verification, so a status event cannot start a loop. It records what the event was on `webhook_events.last_error`: `reflected_outcome` when the new status is the one Akeed asked for on that order (matched from a `pending` or `failed` row too, for a write whose answer was lost), `remote_status_observed` for any other change, `order_not_owned` for an order id the integration does not own, `malformed_status_event` otherwise.

`commerce_outcome_syncs` is API-only: RLS on, all `anon` / `authenticated` grants revoked.

**Logs.** `commerce-outcome-dispatch`, `easyorders-outcome-sync` (`errorCode`, `providerStatus`), `commerce-outcome-sync-schedule`, `commerce-outcome-sync-retry`, `commerce-outcome-sync-settle` / `-begin` / `-schedule` (failures of the tracking itself), `verification-outcome-sync-retry`, `webhook-order-update-handle`. None carries the key or a payload.

**Validate.** `scripts/test-easyorders-outcome-sync-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/easyorders src/modules/commerce-outcomes src/modules/webhook-queue`.

## WooCommerce Connection

The WooCommerce spoke lives in `src/infrastructure/spokes/woocommerce/`. A store is connected through WooCommerce application authentication only: the merchant approves in their own store and the store posts the new keys to Akeed. There is no manual key entry and no WordPress plugin. It ships behind `WOOCOMMERCE_CONNECT_ENABLED` ([ENVIRONMENT.md](ENVIRONMENT.md#woocommerce-connection)).

**Restricted outbound client.** Every request to a merchant's store goes through `src/shared/http/restricted-http.ts`, because the address is merchant-supplied: `https:` on 443 only, no credentials in the URL; the host is resolved once and every address must be public; the connection is pinned to the checked address; certificates are always verified; a `3xx` is an error and is never followed; one 10-second deadline; the body is capped at 1 MiB; errors carry a code and the host only.

**Support boundary.** A store is supported when it has all of this. Akeed promises nothing about hosting, plugins or versions beyond it.

- A public HTTPS address on the default port, at the root of a domain or in a subdirectory.
- Pretty permalinks, so that `wp-json/wc/v3` answers.
- The `Authorization` header reaching WordPress.
- A WordPress user who can manage WooCommerce approving the connection.
- The core Cash on Delivery gateway (`cod`) and the core order statuses.
- `PUT` and `DELETE` accepted by the host.

A custom gateway, a custom status or a plugin that changes the order payload cannot be detected at connect. Its orders are recorded as skipped with a reason.

**Flow.**

1. Signup records the chosen source; the organization is created with no source, as for EasyOrders.
2. `POST /api/woocommerce/install` with `{ storeUrl, locale }` (owner or admin, Supabase session, switch on, organization allowed by the pilot list, no source or only its own disconnected WooCommerce source). The address is canonicalized, then one unauthenticated `GET {store}/wp-json/wc/v3` probes it. A 15-minute context in `woocommerce_pending_installs` binds the organization, the user and the canonical store URL, and retires earlier open contexts. The answer `{ authorizeUrl, storeUrl, expiresAt }` is the only response that carries the callback token. The link asks for `read_write`.
3. The merchant approves in the store. The store calls `POST /api/woocommerce/install/callback/:token` with the keys. The endpoint is public; the path token and the `user_id` it echoes are the tenant binding. The browser's return (`success=1` or `0`) is only a hint: the app polls `GET /api/woocommerce/connection`.
4. The callback claims the context for 45 seconds, so two callbacks on one link cannot delete each other's webhooks. It refuses a store verified for another organization before any store call, then proves the keys with `GET system_status`: the store's `home_url`, canonicalized, must equal the store URL of the context.
5. It lists the store's webhooks, deletes every one that delivers to Akeed, and creates `order.created` and `order.updated` on one per-install delivery URL with one 32-byte secret Akeed generates. If the second cannot be created the first is removed.
6. One transaction stores the connection and provisions the `woocommerce` integration (source identity `woocommerce:<orgId>`, billing and onboarding defaults as for EasyOrders). If it is refused, the two webhooks are removed again. A context allows 5 refused callbacks.

**Refusals.** Each is refused without storing a connection, and the connect screen shows the code's message in Arabic or English.

| Case | Detected | Code | HTTP |
| --- | --- | --- | --- |
| The address is not a usable URL (credentials, query, port, IP literal) | Start | `WOOCOMMERCE_STORE_URL_INVALID` | `400` |
| The address is not HTTPS | Start | `WOOCOMMERCE_STORE_HTTPS_REQUIRED` | `400` |
| The host does not resolve, or resolves to a non-public address | Start, and every call | `WOOCOMMERCE_STORE_ADDRESS_NOT_PUBLIC` | `422` |
| The address redirects | Start, and every call | `WOOCOMMERCE_STORE_REDIRECTS` | `422` |
| The TLS certificate is not valid | Start, and every call | `WOOCOMMERCE_STORE_TLS_FAILED` | `422` |
| `wp-json/wc/v3` answers `404` (plain permalinks, or WooCommerce too old) | Start, callback | `WOOCOMMERCE_REST_NOT_FOUND` | `422` |
| No answer, a timeout or a `5xx` | Start, callback | `WOOCOMMERCE_REST_UNREACHABLE` | `503` |
| The new keys get `401` (header not arriving, or key not accepted) | Callback | `WOOCOMMERCE_CREDENTIALS_REJECTED` | `422` |
| The keys get `403`, or `key_permissions` is not `read_write` | Callback | `WOOCOMMERCE_PERMISSION_DENIED` | `422` |
| The store reports a different address from the one entered | Callback | `WOOCOMMERCE_STORE_URL_MISMATCH` | `422` |
| The webhooks could not be created | Callback | `WOOCOMMERCE_WEBHOOK_SETUP_FAILED` | `503` |
| The store is already connected to another Akeed organization | Callback | `WOOCOMMERCE_STORE_UNAVAILABLE` | `409` |

The remaining connect codes mirror the EasyOrders ones: `WOOCOMMERCE_CONNECT_UNAVAILABLE` (`404`), `WOOCOMMERCE_PILOT_REQUIRED`, `WOOCOMMERCE_SESSION_REQUIRED`, `WOOCOMMERCE_ROLE_REQUIRED` (`403`), `WOOCOMMERCE_SOURCE_EXISTS`, `WOOCOMMERCE_RECONNECT_STORE_MISMATCH` (`409`), `WOOCOMMERCE_INSTALL_VALIDATION_FAILED`, `WOOCOMMERCE_CALLBACK_INVALID` (`400`), `WOOCOMMERCE_INSTALL_CONTEXT_INVALID` (`401`), `WOOCOMMERCE_PROVIDER_UNAVAILABLE` (`503`), `WOOCOMMERCE_NOT_CONNECTED` (`404`).

**What is stored.** `woocommerce_connections`: the canonical `store_url`, the consumer key, consumer secret and webhook secret as `v1:` ciphertext (a CHECK refuses anything else), the delivery URL token as a hash only, the two webhook ids, `woo_version`, `health`, `rejected_deliveries` and `connected_at`. A partial unique index makes a store unique once verified: one store, one organization. Both tables have RLS on with no policy and all `anon` / `authenticated` grants revoked. `consumer_key`, `consumer_secret` and `authorize_url` are in `REDACTED_KEYS`; log lines name a store by host only.

**Known limits.** An unused API key can stay in the store after a denied, refused or abandoned install; the screens tell the merchant where to delete it. Two different links of one organization calling back at the same instant can still delete each other's webhooks; the database stays consistent, health shows the webhooks as missing, and the fix is to reconnect.

**Logs.** `woocommerce-install-start`, `woocommerce-install-callback` (with `errorCode` on refusal), `woocommerce-install-webhook-cleanup`, `woocommerce-install-claim-release`.

**Validate.** `scripts/test-woocommerce-connection-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/woocommerce src/shared/http`.

## WooCommerce Webhook Ingestion

Order deliveries enter the common queue through the WooCommerce spoke, behind `WOOCOMMERCE_INGESTION_ENABLED`.

**Route.** `POST /api/woocommerce/webhooks/:token` (`WooCommerceWebhookController`), one URL for both `order.created` and `order.updated`. Public, with a per-address flood cap. `applyWooCommerceWebhookEdge` (`main.ts`) hands the route the body as raw bytes whatever the content type is; the signature is over those bytes.

**Acceptance (`WooCommerceWebhookService`), in this order.**

1. A request whose `X-WC-Webhook-Topic` is not one of the two order topics is the ping: `200` on a token Akeed issued (a connection, or an install still connecting), nothing stored. On an unknown token it is `401`, or `404` while ingestion is off.
2. Switch off: `404 WOOCOMMERCE_INGESTION_UNAVAILABLE` for an order delivery, nothing read or stored.
3. The URL token is looked up by its SHA-256 (`findByWebhookTokenHash`). It alone decides the tenant. An unknown, malformed or rotated token is `401 WOOCOMMERCE_WEBHOOK_UNAUTHORIZED`. The token of an install whose callback is still running is answered `200` with nothing stored.
4. `X-WC-Webhook-Signature` must be the base64 HMAC-SHA256 of the raw body with that install's decrypted secret, compared with `timingSafeEqual` after a length check.
5. `X-WC-Webhook-Source`, canonicalized by the store-URL rules, must equal the connection's canonical store URL.
6. A failure of step 4 or 5 is the same `401` and increments `woocommerce_connections.rejected_deliveries`. The answer never says which part failed; the log line (`woocommerce-webhook-refused`) does.
7. The bytes are parsed as JSON. A body that is not an order with an integer `id` is answered `200` and not stored.
8. `WebhookQueueProducer.ingest` writes the `webhook_events` row and dispatches. The answer is `200` with an empty body only after the row is written. A queue outage still answers `200`. A database failure answers `5xx` and logs `woocommerce-webhook-not-persisted`, which should alert.

An inactive source with a live token is not refused: the event is recorded and the processor marks it `integration_inactive`. A non-`2xx` answer would count toward WooCommerce disabling the webhook.

**Routing and idempotency (`woocommerce-ingestion.policy.ts`).** A delivery starts a verification, on either topic, when `payment_method` is `cod`, `status` is `processing` or `on-hold`, and `date_created_gmt` is not earlier than `woocommerce_connections.connected_at` (compared at second resolution).

| Route | When | Job type | Key |
| --- | --- | --- | --- |
| Create | No create event for the order yet, and the start rule holds | `order.create` | `order.create:<integrationId>:<orderId>` |
| Update | A create event for the order exists | `order.update` | `order.update:<integrationId>:<orderId>:<status>:<date_modified_gmt>` |
| Skipped | Neither | `order.create` | `order.skip:<integrationId>:<orderId>:<status>:<date_modified_gmt>` |

The source identity is `woocommerce:<orgId>`. `X-WC-Webhook-Delivery-ID` is stored for audit and is never a key. A skipped delivery never takes the create key, so a checkout draft followed by the placed order gives one verification. A create event that ended on the order's own data (`incomplete_payload`, `order_currency_unsupported`, `order_phone_country_missing`, `invalid_phone`, `invalid_amount`) has not taken the order: its next delivery that passes the start rule is tried again as a create under `order.retry:<integrationId>:<orderId>:<status>:<date_modified_gmt>`, until Akeed holds the order. Update events go to `WooCommerceOrderUpdateHandler` (below), which records what the update was and changes nothing.

**What an event keeps (`woocommerce-delivery.ts`).** `raw_payload` is `{ topic, webhookId, deliveryId, order }`, where `order` holds only `id`, `number`, `status`, `currency`, the two GMT dates, `total`, `payment_method`, the billing name, phone and country, the shipping `state`, `city`, `address_1` and `address_2`, at most 50 `line_items` as `{ name, quantity, price, options: [{ name, value }] }`, and `meta_data` entries whose key is `akeed_outcome`. Product lines go through the shared order-line rules (`toOrderLineItems`): bounded name and option text, a whole quantity, `price` as decimal text from WooCommerce's unit `price` (`0` kept, missing or invalid `null`, never a line or order total), at most five options. Options come from a line's own `meta_data`: keys starting with `_` are private and skipped, `display_key`/`display_value` are preferred when they are plain text, and nested values and markup (tags or HTML entities) are dropped; only the name/value pair is stored. Email, the billing address, the rest of the shipping address, IP address and user agent, order key, payment details, product ids, SKUs, taxes and other plugins' meta are not stored.

**Normalization (`WooCommerceOrderNormalizer`, in the worker).** Registered in `WEBHOOK_ORDER_NORMALIZERS`. It applies the same start rule, so a skipped delivery is recorded with `order_predates_connection`, `order_not_placed`, `non_cod_payment_method` or `missing_payment_signal`. Currency, total and the billing country a local phone is read in come from the order: `order_currency_unsupported`, `invalid_amount`, `incomplete_payload` (no phone), `order_phone_country_missing`, `invalid_phone`. The first and the fourth are WooCommerce's own codes: `missing_currency` and `missing_phone_country` mean a setting the merchant has not chosen, and WooCommerce has none. Products and the delivery address are optional: `lineItems` from the stored lines, `shippingRegion` from the shipping state, else its city, and `shippingAddress` from the two street lines joined by a line break. Missing or malformed ones are left out (stored as `null`) and never skip the order; the billing address is never used. No request is sent to the store and there is no rate limiter. `WooCommerceOrderEligibilityStrategy` repeats the `cod` test in `ORDER_ELIGIBILITY_STRATEGIES`.

**Validate.** `scripts/test-woocommerce-ingestion-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/woocommerce`.

## WooCommerce Outcome Synchronization

Approved outcomes are written to the merchant's WooCommerce store, and the local result is kept apart from whether the store has it. It sits behind `WOOCOMMERCE_OUTCOME_SYNC_ENABLED`. The outcome contract, the registry, `commerce_outcome_syncs`, the retry worker and policy, the retry endpoint and the processor's `order.update` routing are the shared ones described under [EasyOrders Outcome Synchronization](#easyorders-outcome-synchronization).

WooCommerce has no "confirmed" status: `processing` is already where a placed COD order sits and `completed` means fulfilled. So a confirmation leaves a marker and a note and changes no status. A cancellation writes `cancelled`, and the store's own side effects (stock restored, cancellation email) are accepted.

**Mapping (`woocommerce-outcome.mapping.ts`).**

| Akeed action | Store effect |
| --- | --- |
| `customer_confirmation` (the customer's reply, or the merchant confirming in Akeed) | The meta entry `akeed_outcome` = `<action>:<verification id>` and one internal order note with a fixed text. No status change. |
| `customer_cancellation`, `merchant_no_reply_cancellation`, `automatic_no_reply_cancellation` | `status: cancelled` and the marker, in one update. No note. The automatic one only for a store that switched it on, and only while `date_paid` is empty. |
| `automatic_no_reply_tagging`, `automatic_no_whatsapp_tagging`, `merchant_cancellation_tagging` | None: `unsupported` / `capability_not_supported`, and no request. |

It never sends `processing`, `completed`, `refunded` or `set_paid`. With the switch off the adapter has no capability, so every action is `unsupported`.

**Adapter (`WooCommerceOutcomeAdapter`), per outcome.** Every call is built from the stored canonical store URL and decrypted keys of the order's own integration (`findByIntegration(integrationId, orgId)`), and goes through the restricted outbound client.

1. Read `GET /wp-json/wc/v3/orders/<id>`. The answer is taken only when its `id` is the one asked for and its `_links.self[0].href` is exactly that order's address under the canonical store URL; otherwise `store_unverified` and nothing is written.
2. Decide from the read. A cancellation on an order already `cancelled`, or a confirmation whose marker is there, is `applied` with no request. A status other than `processing` or `on-hold` (terminal, custom, unreadable) is `remote_state_conflict` and is not overwritten. A cancellation's marker on an order that is no longer cancelled is a conflict too: the merchant reopened it.
3. Write one `PUT` with the marker and, for a cancellation, the status. Success is what the answer shows, not that there was one.
4. For a confirmation, and only when the read in step 1 showed no marker, add one note (`POST …/notes`, `customer_note: false`). A note that fails is logged (`woocommerce-outcome-note`) and never tried again; a repeat sees the marker and adds none.
5. A timeout, a broken connection, a `5xx`, or a `2xx` that does not show the write is ambiguous: the order is read back. Marker shown: `applied`. Still writable without it: `write_unconfirmed`, retried. Anything else: `remote_state_conflict`.

| Answer | Result |
| --- | --- |
| `401` | `source_credentials_rejected`, needs assistance; `woocommerce_connections.health` = `credentials_rejected` |
| `403` | `source_permission_denied`, needs assistance; health = `permission_denied` |
| `404` on the order | `order_not_found` |
| `400` or another `4xx` on the write | `remote_rejected` |
| `405` or `501` on the write | `store_write_method_refused`, needs assistance |
| `429` | retried, `source_rate_limited`; `Retry-After` becomes `retryAfterMs` |
| `503` | retried, `source_unavailable`; `Retry-After` becomes `retryAfterMs` |
| Another `5xx`, a timeout or a network failure on a read | retried, `source_unavailable` |
| Refused by the restricted client (address not public, redirect, TLS, oversized answer to a read) | `store_unreachable`, needs assistance |

A successful read sets the health back to `ok`. There is no rate limiter.

**Update events (`WooCommerceOrderUpdateHandler`).** An `order.updated` delivery for an order Akeed already has is looked up under the integration the URL token resolved to (`order_not_owned` if this integration has no such order). It is `reflected_outcome` when the delivered `meta_data` carries the marker of an outcome recorded for that order in any state but `unsupported`, **and** the delivered status is one that write could have left (`cancelled` for a cancellation, `processing` or `on-hold` for a confirmation). Anything else is `remote_status_observed`. The marker stays on the order, so without the status test every later change by the merchant would be called a reflection. Neither writes to the store, changes a verification or starts one.

**Logs.** `woocommerce-outcome-sync` (`errorCode`, `providerStatus`), `woocommerce-outcome-note`, and the shared `commerce-outcome-dispatch`, `commerce-outcome-sync-retry` and `webhook-order-update-handle`. None carries a key or a payload.

**Validate.** `scripts/test-woocommerce-outcome-sync-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/woocommerce`.

## WooCommerce Setup, Health and Disconnect

No switch of its own. Operations are in the [support runbook](WOOCOMMERCE_SUPPORT_RUNBOOK.md).

**Setup (`WooCommerceSetupContributor`).** Registered in `SOURCE_SETUP_CONTRIBUTORS` next to the EasyOrders one. `describe` reads the connection row alone and never calls a store: the store, the last credential answer, refused deliveries and the last webhook states. Currency and phone country are reported as null and never block: every order carries its own. Reasons: `source_disconnected`, or `credentials_rejected` (a `401` or a `403`) and `webhook_disabled`.

**Webhook state (`WooCommerceConnectionHealthService`).** There is no background poll. Both webhooks are read from the store (`GET /wp-json/wc/v3/webhooks/<id>`) when `GET /api/settings/source-health` is read (the contributor's `inspectWebhooks`), on a connection check and before a re-enable. States: `active`, `paused`, `disabled`, `missing` (a `404`), `unknown` (the store could not be asked). A definite state is stored on `woocommerce_connections` as the last one read; what the store said of the keys is stored as `health`.

| Route (session auth) | Who | What |
| --- | --- | --- |
| `POST /api/woocommerce/connection/check` | owner, admin | `200` with the codes found: address, TLS, REST, keys, permission, `home_url` mismatch, and each webhook problem |
| `POST /api/woocommerce/connection/webhooks/enable` | owner, admin | Sets each `disabled` webhook to `active` and reads it again. Needs `WOOCOMMERCE_INGESTION_ENABLED` |
| `DELETE /api/woocommerce/connection` | owner, admin | Disconnect. Not gated by the connect switch or the pilot list |

**Disconnect.** One transaction (`WooCommerceConnectionsRepository.disconnect`, in `withSerializableRetry`): retire open installs, lock the organization and the connection, set `integrations.is_active = false`, wipe the three ciphertexts, the token hash, the webhook ids and the verified slot, stamp `disconnected_at`. Then the two webhooks are deleted at the store with the keys that transaction read, best effort, and waiting `commerce_outcome_syncs` rows are closed as `integration_inactive`. The answer carries `webhookCleanup`: `removed`, `failed` or `not_attempted`. Queued events, messages and store updates rely on the existing `is_active` guards; the outcome adapter and the normalizer also refuse a disconnected connection themselves.

**Reconnect.** Through `POST /api/woocommerce/install` and the callback. Allowed only when the organization's one source is its own disconnected WooCommerce source and the canonical store URL is the one that was connected (`409 WOOCOMMERCE_RECONNECT_STORE_MISMATCH` otherwise, before any request leaves). The integration and connection rows are updated in place; the callback deletes every webhook at the store that delivers to Akeed before it creates the two new ones; `connected_at` moves to the reconnect.

**Logs.** `woocommerce-disconnect` (`webhookCleanup`, `closedPendingSyncs`), `woocommerce-disconnect-webhook-cleanup`, `woocommerce-connection-check` (`problems`), `woocommerce-webhook-read`, `woocommerce-webhook-enable`, and `woocommerce-install-callback` (`reconnected`). Each names the store by host only.

**Validate.** `scripts/test-woocommerce-connection-contract.ps1`, `scripts/test-woocommerce-ingestion-contract.ps1`, `scripts/test-woocommerce-outcome-sync-contract.ps1` (disposable Postgres), `npx jest src/infrastructure/spokes/woocommerce`.

## Merchant Own WhatsApp Number: Connecting

An owner can connect the organization's own WhatsApp Business number through Meta Embedded Signup. Connecting stores a verified connection in state `connecting`; it does not change who sends messages. Setup and templates follow in the background (next section); sending additionally requires an active connection and the own-number sending switch. Available to every organization when `WHATSAPP_OWN_NUMBER_CONNECT_ENABLED=true` with valid signup settings; the requests, codes and settings are in `docs/ENVIRONMENT.md` (Merchant own WhatsApp number).

For connection diagnosis, fallback reasons, reconnects, billing reconciliation and the sending kill switch, use the [own-number support runbook](WHATSAPP_OWN_NUMBER_SUPPORT_RUNBOOK.md).

**Flow.** The settings card (Message tab, owner only, shown when `GET /api/whatsapp-sender` answers `available` and `canConnect`) opens a new tab inside the click and sends it to the 10-minute link from `POST /api/whatsapp-sender/connect-ticket`. The top-level page `/{locale}/whatsapp/connect` runs without a session in both standalone and Shopify: it removes `?ticket=` from its address, claims the ticket once for a 30-minute signup ticket held in memory, loads Meta's SDK (this page only, no analytics), and launches Embedded Signup v5 (`config_id`, `response_type: 'code'`, `override_default_response_type: true`, `extras: { setup: {}, version: 'v5' }`). It accepts session messages only from `https://www.facebook.com`, `https://web.facebook.com` and `https://business.facebook.com`, reads v5 (`messaging_account_ids`, `is_on_biz_app`) and v4 (`waba_id`, `waba_ids`, `phone_number_id`) fields, and submits exactly once when it has the code and either the session message or the end of a 4-second wait.

**Verification.** `OwnNumberGraphClient` (`src/infrastructure/spokes/meta/own-number/`) exchanges the code (one bounded attempt), inspects the token with `debug_token` under the app token, and lists the chosen account's phone numbers. `signup-assets.policy.ts` decides: the token must be valid, issued to this app and hold both WhatsApp permissions on the same account; a hinted account or number must be among those the token proves; with several candidates and no single hint nothing is saved. `signup_path` (`coexistence` or `new_number`) comes from the page's `is_on_biz_app` hint and is a label, not an access decision.

**Persistence.** `WhatsappConnectionsRepository.saveSignupForOrg` inserts the organization's row or replaces it in one statement only while it is `connecting` or `disconnected`, so a live, verifying or offboarded connection is never overwritten. A number held by another organization's live connection answers `409 WHATSAPP_NUMBER_ALREADY_CONNECTED`. Tickets are single use (`WhatsappConnectTicketsRepository.consume`), and a ticket is accepted only by the step its lifetime names.

**Validate.** `scripts/test-whatsapp-connections-contract.ps1` (disposable Postgres), `npx jest src/modules/whatsapp-sender src/infrastructure/spokes/meta/own-number`; frontend `npx vitest run src/features/whatsapp-connect`.

## Merchant Own WhatsApp Number: Setup and Templates

After signup saves a connection as `connecting`, Akeed prepares the merchant's account, number and templates in the background. Setup ends in `verifying`: the number is not used to send until a later health check moves it on, and a connection is never shown as ready because submissions succeeded.

**Scheduling.** The connection row is the record. Signup queues a `connection-setup` job on `whatsapp-connection-setup` after the save; if the queue is down the row is already due, and a sweep every 2 minutes queues every due setup (`pending` or `failed` past `setup_next_attempt_at`, or `running` past its lease). A worker claims the row with one statement that checks `signup_generation`, the state and that it is due; every write checks the same claim, including the attempt number, so a stale job (a replaced signup, a disconnect, or a worker whose lease ran out) changes nothing. Meta is called outside any transaction. Jobs are never retried by the queue; the row's backoff (1 m, 5 m, 30 m, 2 h, 6 h, six attempts) is. Setup and sync run whatever the own-number switches say.

**Steps** (`setup_step`), each safe to run again:

1. `subscribe`: `GET /{waba}/subscribed_apps`, then `POST` only when Akeed's app is not listed, because Meta does not document a repeated subscription.
2. `verify_number`: the number must still be in the stored account, then `GET /{phone}?fields=is_on_biz_app,platform_type,...` decides the path. The browser's `signup_path` is a hint: registration needs the hint `new_number` and Meta's `is_on_biz_app: false`. Meta's `true` with `CLOUD_API` is Coexistence and is never registered. A missing `is_on_biz_app` stops with `path_unverified`, and a disagreement with `path_mismatch`; both wait for staff. Meta's values are kept in `provider_is_on_biz_app` and `provider_platform_type`.
3. `register` (new number only): a six-digit PIN from the secure random source is encrypted and stored once, before the request, and every retry sends the same PIN. The number is read first; one Meta already shows on `CLOUD_API` is not registered again. Meta allows 10 register requests per number in 72 hours, so registration gets two attempts, an unknown outcome is not resent before the next read, and error `133016` waits 72 hours.
4. `provision`: the template run below, in batches, until no template waits on a submission or an answer.

Contacts and history sync (`smb_app_data`) are never called.

**Templates.** Every active, not retired, Akeed-approved text template in the registry is submitted to the merchant's account under its own name and Meta language code (`cod_confirm.ar.egyptian` goes as `ar_EG`), category `UTILITY`, with the body, footer and quick replies copied from its synced text and the staff sample values. Image-logo twins are not provisioned. Text that cannot be copied (a text header, a non-quick-reply button, a parameter mismatch) is `incompatible` and never sent. Each run reads the account's list first, every page, and writes Meta's id, status, category, quality and reason to `whatsapp_connection_templates`; only then does it submit what is missing, one at a time with `WHATSAPP_OWN_NUMBER_TEMPLATE_SUBMIT_INTERVAL_MS` between creates. A create answered `100`/`2388024` (the name and language exist) is checked against a fresh list: matching text is adopted, other text is adopted for its status and marked `provider_differs`, and nothing is overwritten or deleted. A create with no usable answer is `unresolved` and is sent again only if the next list does not show it. Meta's refusal of the text stops that template (`exhausted`); a rate limit waits an hour; a token that cannot manage templates stops the run.

**Reconciliation.** Every 6 hours, and a minute after a template webhook for that account, each verified connection is synced the same way. Templates newly live in the registry are added and submitted; a template Meta stopped listing becomes `missing` and is submitted again; a registry text that changed after submission is marked `registry_edited` for staff and never resubmitted. Template webhooks whose `entry.id` is not Akeed's account go to the live connection holding that account: a status is written as a hint (only to the row with that Meta template id, only if newer), and the sync's list decides. An account no connection holds is dropped. Akeed's own account, token and sync are untouched.

**Status.** `GET /api/whatsapp-sender/connection` (members) answers the setup status, step, error code and retry time, and template counts (`ready` is approved as UTILITY). `GET /api/admin/whatsapp-connections/:orgId` (staff) adds each template's status, last error code, next retry and drift. Neither carries a token, PIN, ciphertext or provider message. Setup error codes: `credentials_unreadable`, `subscription_unavailable`, `subscription_rejected`, `number_unavailable`, `number_rejected`, `number_not_in_account`, `path_mismatch`, `path_unverified`, `pin_unreadable`, `register_unresolved`, `register_rejected`, `register_rate_limited`, `templates_unavailable`, `templates_credentials`.

**Logs.** `whatsapp_connection_setup` (`step`, `errorCode`, `attempts`, `exhausted`), `whatsapp_connection_setup_sweep`, `whatsapp_connection_templates_run` (`added`, `submitted`, `stoppedBy`, drift as `attention: drift`), `whatsapp_connection_template_hint`, and the Graph calls `whatsapp_setup_*` with HTTP status and Meta code only.

**Validate.** `scripts/test-whatsapp-connections-contract.ps1` (disposable Postgres), `npx jest src/modules/whatsapp-sender src/infrastructure/spokes/meta`.

## Merchant Own WhatsApp Number: Sending

`SENDER_RESOLVER_PORT` is bound through the verification core's dynamic registration. Core sees only sender kind, connection ID, reason and the current single accounting unit. Resolution runs per message after exact template selection and before claiming. The first failure decides: sending disabled, no connection, inactive/disconnected/offboarded state, degradation, missing exact template/language, non-approved status, or non-UTILITY category. There is no connection or merchant-template query when sending is disabled.

A claim snapshots the sender and phone-number ID transactionally, including billing-exempt test sends. The Meta adapter reads that tenant-scoped dispatch snapshot, verifies the connection still owns the same phone and exact approved text template, and decrypts its business token only through the strict v1 guard. Merchant sends have a 15-second timeout and no automatic HTTP retry; shared sends keep their existing payload, logo-header fallback and timeout behavior. Tokens are redacted per request, including provider errors that quote their encoded values.

A retry of an existing dispatch keeps its recorded sender. If sending has been disabled or its credentials or connection are unusable, it stops before HTTP and uses existing failure handling. There is no automatic switch to another sender. Service messages still use Akeed and record their sender before HTTP. Merchant alerts and the merchant connection screens are separate capabilities. Keep `WHATSAPP_OWN_NUMBER_SENDING_ENABLED=false` until those capabilities and live checks are ready.

## Merchant Own WhatsApp Number: Routing, Lifecycle and Disconnect

`MetaWebhookRoutingService` (`src/infrastructure/spokes/meta/`) is the one router for inline requests and durable jobs. It reads the signed raw body, so `field`, `entry.id`, `entry.time`, `metadata.phone_number_id` and `from_user_id` survive DTO whitelisting.

**Routing.**

| Field | Routed by | Unknown or inconsistent |
| --- | --- | --- |
| `messages` (replies and statuses) | `metadata.phone_number_id` plus `entry.id`: the Akeed number, or a live connection whose WABA matches | Logged (`meta-webhook-route`, `unknown_receiver`) and dropped |
| Template status, quality and category | `entry.id` (existing template handler) | Dropped as before |
| `account_update` | `entry.id` to the live connection of that WABA | `unknown_account`, dropped |
| `phone_number_quality_update`, `account_review_update`, `business_capability_update` | WABA plus normalized display number | `wrong_display_number`, dropped; a match requests a health check |
| `smb_message_echoes`, `history`, `smb_app_state_sync` | Never reach a handler | Only routing and dedupe metadata is stored |

Reply and status handling requires `field === 'messages'`. Statuses are kept when the signed receiver matches the attempt, dispatch or service-message snapshot, so a late receipt after disconnect or replacement still lands.

**Customer replies on a merchant number.** Ownership is checked before any side effect, including cancellation, nudges and acknowledgments. A button or quote that resolves to another organization's verification is refused (`foreign_verification`), with no fallback to phone matching. Quotes resolve through current verification IDs, logical dispatches, older physical attempts (`verification_sender_attempts`) and service messages. An unquoted recognized answer is accepted only when the customer has exactly one open verification for an order from the last 30 days; the match is stored on the `customer_messages` row, so a retry finishes the same answer. The shared Akeed number keeps its existing behavior and never phone-matches.

**Customer messages (`customer_messages`).** Text is kept only when it is attributed to an order (below), quotes an Akeed message of that organization, or its sender has an order there from the last 30 days; a username-only sender (`from_user_id`, no phone) needs a qualifying quote. Media is never downloaded. Filtering runs before the durable event is stored: rejected content is discarded and unqualified text and sender identifiers are stripped. Admission is checked again when the event runs. Rows expire after 90 days; a daily `customer-messages-purge` job on `meta-webhook-processing` deletes them in bounded batches. Customer redaction clears linked and phone-matched rows and removes those messages from retained `meta_webhook_events` payloads in the same transaction; the redacted row stays as a content-free tombstone, so a redelivery cannot recreate it. The table has RLS on and no client grants.

**Merchant-visible customer messages.** Only text with a verified `inquiry_dispatch_id` shows in Messages; customer answers (buttons, recognized confirm or cancel text) never do. The order is chosen before any text or sender is stripped, from successful (`accepted`, not failed) confirmations and reminders sent to the sender's recipient hash through the receiving number: `akeed_system` on the shared number, or the receiving organization's connection on its own number. Explicit references win and never fall back: a quoted confirmation or reminder must pass the exact dispatch, sender, generation and recipient checks; a quote of any other Akeed message (acknowledgment, shipping, deposit, nudge) names its order through such a send; a quote of the customer's own message reuses the order of that admitted message or of the answer stored in `verifications.customer_action_event_id`, and is withheld when that message reached another organization or number. Anything else, including a quote of an unknown or unattributed message, goes to the newest such send by `accepted_at` within `CUSTOMER_INQUIRY_ATTRIBUTION_WINDOW_DAYS` (default 7) of the message. On the shared number the message is withheld, with text and sender stripped, when more than one organization sent the customer an eligible message in that window. Order status does not matter; test orders and redacted customers are excluded. A redelivery keeps the first decision. Each text logs `customer-message-classification` with `reason`, `via` (`quoted`, `explicit`, `own_message`, `inferred`), `receiver` (`shared` or `own`) and, when admitted, `orgId`, never phone, text or message ID.

**Merchant replies (`customer_message_replies`).** Owners and admins reply from Messages with `POST /api/verifications/:id/customer-messages/replies` (`body` up to 1,000 characters, `idempotency_key`); viewers get `CUSTOMER_REPLY_FORBIDDEN`. A reply is free text, so it goes only within 24 hours of the order's latest admitted customer message (`CUSTOMER_REPLY_WINDOW_CLOSED`), only to the order's current phone, and only from the number that message reached: `akeed_system` (prefixed with the store name) or the store's own connection, with no fallback (`CUSTOMER_REPLY_SENDER_UNAVAILABLE`). Each reply is a `merchant_reply` dispatch keyed by `merchant_reply_id`, outside the one-active-generation rule, and is billed like an acknowledgment: one plan message, or 2 displayed credits from Akeed's number and 1 from the store's number. A blocked charge (`CUSTOMER_REPLY_BILLING_UNAVAILABLE`) or a refusal from Meta (`131047` window closed, rejected) releases the charge and deletes the reply, so the same key can be sent again; an unclear provider outcome stays charged and shows as not confirmed. Replies are limited to 30 per order a day (`CUSTOMER_REPLY_RATE_LIMITED`). An accepted reply marks the order's customer messages read and queues the `Akeed: Customer Message` marker. Delivery receipts update the dispatch, never the verification. The history endpoint returns replies with `direction: out` and a `status`, and `reply` carries `window_open`, `window_closes_at`, `can_send` and `cost`. Replies expire after 90 days with `customer-messages-purge`, are erased by customer redaction, exported by the Shopify data request and deleted with the store. Logs (`customer-reply-send`) never carry the text or phone.

**Lifecycle (`account_update`).**

| Event | Result |
| --- | --- |
| `PARTNER_REMOVED`, `PARTNER_APP_UNINSTALLED`, `ACCOUNT_DELETED` | `disconnected`, credentials cleared, history kept; sends revert to Akeed |
| `ACCOUNT_OFFBOARDED` | `offboarded`, credentials kept |
| `ACCOUNT_RECONNECTED` | `verifying`; only a passing health check makes it `active` again |
| `ACCOUNT_RESTRICTION`, `ACCOUNT_VIOLATION`, `DISABLED_UPDATE` | Degraded as `restricted` (a `credentials` degradation is kept) |

Writes are fenced by connection ID, `signup_generation`, the event key and the event time: a duplicate, an older event or one for a replaced signup changes nothing, and no event revives a disconnected row. Each write invalidates running setup and health claims. `SENDER_EVENT_PORT` receives `disconnected`, `offboarded`, `reconnecting` or `degraded` with a dedupe key per connection, generation and event; merchant alerts consume it separately.

**One organization per WABA.** The partial unique index `whatsapp_connections_live_waba_key` allows one live connection (or one still in disconnect cleanup) per WABA, because Meta's app subscription is per WABA. Signup takes a per-WABA advisory lock; a conflict answers `WHATSAPP_ACCOUNT_ALREADY_CONNECTED` (409). Migration `0090` aborts with `WHATSAPP_LIVE_WABA_OWNERSHIP_CONFLICT` if existing rows already conflict, rather than picking an owner.

**Disconnect.** `POST /api/whatsapp-sender/disconnect` (owner only; works whatever the connection switches say) commits `disconnected` with credentials cleared in one transaction and holds a one-minute cleanup lease in `disconnect_cleanup_until`. It then makes one `DELETE /{waba-id}/subscribed_apps` with a 15-second deadline, using the token read before the clear and held only in memory. It never calls deregister. The response is `{ state: 'disconnected', providerCleanup: 'succeeded' | 'manual_required' | 'not_needed', businessAppSteps }`; a failed unsubscribe still answers 200 with `manual_required`. For Coexistence numbers `businessAppSteps` is `['settings', 'account', 'business_platform', 'disconnect']` (Settings → Account → Business Platform in the WhatsApp Business app), for the merchant screens to show. A new signup for that WABA is refused until the lease is released or expires, which also covers a crash.

**Thank-yous.** A customer confirm or cancel received on a merchant number queues an acknowledgment with the receiving connection ID, phone ID and signup generation. Both senders follow the saved Message-tab preference and global acknowledgment switch. Owners and admins can update the preference; the legacy `PATCH /api/whatsapp-sender/connection` and status GET expose a compatibility alias. The same active, healthy receiving connection, generation, linked service-message claim, current preference and immutable billing dispatch are rechecked before the Meta call. Text comes from the existing localized message registry. The attempt has a 15-second deadline, no retry and no shared-number fallback. Each accepted reply uses one message from the actual sender's Shopify pool, or its usual prepaid credit rate. Provider receipts settle that dispatch without changing the customer's order outcome. Historical unlinked free replies retain their original treatment. Unrecognized typed replies received on merchant numbers do not trigger nudges.

**Logs.** `meta-webhook-route` (`reason`, `field`), `whatsapp-connection-settings-update`, `whatsapp-disconnect`, `whatsapp-disconnect-cleanup`, `customer-messages-purge` (`deleted`). Message bodies, sender phones and `from_user_id` are redacted.

**Validate.** `scripts/test-merchant-webhook-routing-contract.ps1` (disposable Postgres; also part of `scripts/test-e045-contracts.ps1`), `npx jest src/infrastructure/spokes/meta src/modules/whatsapp-sender`.

## Outbound Webhooks (Standalone)

One signed HTTPS endpoint per organization receives an event when a customer confirms or cancels an order on WhatsApp. It covers orders from every source: API, file import, manual, EasyOrders and WooCommerce. Merchants configure it in Settings → Webhooks (standalone only). An organization without an enabled endpoint creates no rows and sends nothing. The integrator guide is `akeed-frontend/content/docs/<locale>/webhooks.md`.

**Events.** `order.confirmed` and `order.canceled`, only for a **customer** answer (`confirmation_source` / `cancellation_source = 'customer'`). Merchant, automatic and synthetic test-send outcomes create no event. `webhook.test` is sent only by the Send test button.

**Payload (`apiVersion: "1"`).** `{ id, type, apiVersion, createdAt, data: { orderId, verificationId, externalOrderId, orderNumber, status, source, respondedAt } }`. It holds no phone, name, address or amount. `externalOrderId` is, in order of preference:
1. `orders.source_reference`: the reference exactly as the order API, file import or manual form received it (migration `0111`; NULL for older orders and store platforms).
2. `orders.order_number` when `external_order_id` is a normalized `ref:` identity.
3. `orders.external_order_id` (the store platform's order id).

`source_reference` is not part of the canonical order or its fingerprint, so idempotency is unchanged.

**Outbox.** `insertOrderOutcomeWebhookEvent(tx, …)` (`infrastructure/database/repositories/outbound-webhook-outbox.ts`) is one `INSERT … SELECT … ON CONFLICT (dedupe_key) DO NOTHING`. It runs inside the transaction that saves the customer's answer: `VerificationChangeRequestsRepository.applyCustomerAnswer` (cycle buttons) and `VerificationsRepository.updateStatus` when the status is a customer answer (legacy buttons). An answer that commits always has its event; a rolled-back one never does. `dedupe_key = type:verification_id:confirmation_cycle`, so a repeated WhatsApp webhook adds nothing. The payload is frozen at insert.

**Delivery.** Queue `outbound-webhooks` (`modules/outbound-webhooks/`). The row is the truth; jobs carry no data.

| Piece | Behavior |
| --- | --- |
| Sweep | Repeating job every 30 s (`upsertJobScheduler`), plus a best-effort kick from `VerificationHubService.finalizeVerification`. A lost kick only delays delivery to the next sweep. |
| Claim | `UPDATE … FOR UPDATE SKIP LOCKED`: due `pending` rows, or `delivering` rows whose 2-minute lease expired (worker crash or restart). The attempt is counted at the claim. `webhook.test` rows are never reclaimed. |
| Send | `restricted-http`: HTTPS on port 443 only, every resolved address must be public, the connection goes to the pinned address (no DNS rebinding), TLS verified, redirects refused, 10 s deadline, response capped at 16 KiB and discarded. The endpoint is re-read at every attempt; a disabled or removed endpoint marks the event `skipped`. |
| Settle | Conditional on `state = 'delivering'` and the claimed `attempts`, so a worker whose lease was taken over records nothing. |
| Policy | `shared/outbound-webhooks/outbound-webhook-delivery.policy.ts`. 2xx delivered. Retry on 408, 429, 5xx, timeout, network and TLS errors; other 4xx, redirects and non-public addresses fail at once. Backoff `min(30 s · 2^(n-1), 1 h)` with full jitter; `Retry-After` honored up to 1 h. At most 8 attempts within 24 h. |
| Retention | Daily job deletes events older than 30 days, in batches. |

**Signing.** Secret `whsec_` + 32 random bytes (base64url), stored only as `v1:` ciphertext under `SHOPIFY_TOKEN_ENCRYPTION_KEY`, shown once on create and rotate. Every attempt gets a fresh `X-Akeed-Timestamp` (Unix seconds) and `X-Akeed-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + rawBody)>`; `X-Akeed-Event-Id` stays the same. For 24 h after a rotation the header carries both signatures (`v1=<new>,v1=<old>`).

**Management (session auth, `DualAuthGuard`).**

| Method | Endpoint | Who | Notes |
| --- | --- | --- | --- |
| `GET` | `/api/outbound-webhooks` | any member | `{ config }` or `{ config: null }`. Never the secret: `secretLast4`, `secretRotatedAt`. |
| `PUT` | `/api/outbound-webhooks` | owner, admin | `{ url, enabled, events }`. The first save returns `signingSecret` once. |
| `POST` | `/api/outbound-webhooks/rotate-secret` | owner, admin | Returns the new `signingSecret` once. |
| `DELETE` | `/api/outbound-webhooks` | owner, admin | 204. Its events go with it. |
| `POST` | `/api/outbound-webhooks/test` | owner, admin | One synchronous signed `webhook.test`, recorded in history. One per 10 s per organization. |
| `GET` | `/api/outbound-webhooks/deliveries?limit=` | any member | Recent events (1–50, default 20): type, state, attempts, last status and error code, times. |

The URL is validated on save with the same rules as delivery (`assertRestrictedUrl`) and again at every attempt.

**Error codes.**
- `OUTBOUND_WEBHOOK_ROLE_REQUIRED` (403)
- `OUTBOUND_WEBHOOK_URL_INVALID` / `OUTBOUND_WEBHOOK_URL_NOT_PUBLIC` / `OUTBOUND_WEBHOOK_EVENTS_INVALID` / `OUTBOUND_WEBHOOK_VALIDATION_FAILED` (400)
- `OUTBOUND_WEBHOOK_NOT_CONFIGURED` (404)
- `OUTBOUND_WEBHOOK_ALREADY_EXISTS` (409, two first saves at once)
- `OUTBOUND_WEBHOOK_TEST_RATE_LIMITED` (429)

**Data and RLS.** `outbound_webhook_endpoints` (one per `org_id`) and `outbound_webhook_events` (migration `0111`). CHECKs pin HTTPS URLs, the event list, the `v1:` envelope, the event id format and short error codes. RLS is enabled, members have no grants, and only the service role manages them.

**Logs.** Structured, with `orgId`, `eventId`, `attempt`, `statusCode` and `errorCode`. Never the secret, the body or the full URL.

**Tests.** Unit specs next to the code. Contract suite: `npm run test:contract:outbound-webhooks`, or `scripts/test-outbound-webhooks-contract.ps1` for a disposable PostgreSQL. It covers the API order → WhatsApp reply → signed delivery path and runs the documented receiver (`test/fixtures/outbound-webhooks/receiver-example.ts`) against real deliveries.

## Server API Guide

The integrator-facing guide for `POST /api/v1/orders` is public: `akeed-frontend/content/docs/en/server-api.md` (`/en/docs/server-api`), with a short Arabic overview at `content/docs/ar/server-api.md`. Settings → API keys links to it and shows the endpoint address.

**One fixture, three readers.** `test/fixtures/order-api/guide-examples.json` holds every example, the field limits, the request limits and the error-code table.

| Reader | What it does with the fixture |
| --- | --- |
| `test/order-api-guide.contract-spec.ts` | Runs each example over real HTTP against PostgreSQL with a key issued for the test, and asserts the status, the body key for key, the message, `Retry-After` and the number of WhatsApp messages the example leads to. It also checks the documented limits against `parseOrderApiConfig({})`, the field lengths and required fields against the real DTO, and the currency list against `CANONICAL_ORDER_CURRENCIES`. |
| `scripts/order-api-guide.js` | Renders the guide's `Field reference`, `Limits`, `Examples` and `Error Codes` sections from the fixture. |
| `scripts/order-api-guide.js --check` | Fails when those sections differ from the fixture, when a code block in the hand-written part is not one of the tested examples, or when the guide names an error code the fixture does not document. |

An error code that a healthy instance cannot produce (`API_INTERNAL_ERROR`, the two 503 codes, the plan and entitlement codes) has no example. Its fixture entry names the suite that proves it in `provenBy`, and the contract suite checks that the file exists and contains the code.

**Changing the API contract.** Change the fixture first, then run `npm run docs:order-api-guide` and the contract suite. `scripts/test-order-api-contract.ps1` runs the check before the tests, so a guide that drifted fails the gate. A change that would break an integrator needs a new API version, not an edited example.

The check reads the sibling frontend repo (`../akeed-frontend`, or `ORDER_API_GUIDE_FRONTEND_ROOT`), like `scripts/check-e045-locale-parity.js`.

## API Reference

### Shopify Webhooks (Inbound)

| Method | Endpoint                                     | Auth               | Purpose                      |
| ------ | -------------------------------------------- | ------------------ | ---------------------------- |
| `POST` | `/webhooks/shopify/orders-create`            | `ShopifyHmacGuard` | New order ingestion.         |
| `POST` | `/webhooks/shopify/app-subscriptions-update` | `ShopifyHmacGuard` | Billing status change.       |
| `POST` | `/webhooks/shopify/uninstalled`              | `ShopifyHmacGuard` | App uninstall cleanup.       |
| `POST` | `/webhooks/shopify/customers/data_request`   | `ShopifyHmacGuard` | GDPR data export request.    |
| `POST` | `/webhooks/shopify/customers/redact`         | `ShopifyHmacGuard` | GDPR customer data deletion. |
| `POST` | `/webhooks/shopify/shop/redact`              | `ShopifyHmacGuard` | GDPR shop data deletion.     |

### WhatsApp Webhooks (Inbound)

| Method | Endpoint             | Auth                    | Purpose                                       |
| ------ | -------------------- | ----------------------- | --------------------------------------------- |
| `GET`  | `/webhooks/whatsapp` | `WA_VERIFY_TOKEN` check | Meta subscription verification challenge.     |
| `POST` | `/webhooks/whatsapp` | `MetaWebhookSignatureGuard` (`X-Hub-Signature-256`, HMAC-SHA256 over the raw body, timing-safe) | Customer replies and delivery status updates; template status, quality and category updates. |

### Outbound API Calls

| Target                | Endpoint                                           | Purpose                           |
| --------------------- | -------------------------------------------------- | --------------------------------- |
| Meta Cloud API        | `POST graph.facebook.com/v26.0/{phoneId}/messages` | Send WhatsApp template messages.  |
| Meta Graph API        | `GET graph.facebook.com/v26.0/{wabaId}/message_templates` | Template sync (read-only). |
| Shopify Admin GraphQL | `POST {shop}/admin/api/2026-01/graphql.json`       | Tags, cancel, billing, shop name. |

## Environment Variables

| Variable                       | Purpose                                                   |
| ------------------------------ | --------------------------------------------------------- |
| `REDIS_URL`                    | BullMQ queue backend (default: `redis://localhost:6379`). |
| `WA_PHONE_NUMBER_ID`           | WhatsApp Cloud API phone number ID.                       |
| `WA_ACCESS_TOKEN`              | WhatsApp Cloud API bearer token.                          |
| `WA_VERIFY_TOKEN`              | Meta webhook subscription verification token.             |
| `WA_BUSINESS_ACCOUNT_ID`       | WhatsApp Business Account ID; required when template sync is on. |
| `WHATSAPP_TEMPLATE_SYNC_ENABLED` / `WHATSAPP_TEMPLATE_GUARDRAIL_ENABLED` | Template sync and webhooks / the send guardrail (default off). |
| `WHATSAPP_TEMPLATE_OPERATIONS_ENABLED` / `WHATSAPP_TEMPLATE_OPERATOR_IDS` | Staff template writes and their operator allowlist. |
| `SHOPIFY_API_KEY`              | Shopify app API key.                                      |
| `SHOPIFY_API_SECRET`           | Shopify HMAC signing secret.                              |
| `SHOPIFY_TOKEN_ENCRYPTION_KEY` | AES-256-GCM key for access token encryption at rest.      |
| `SHOPIFY_API_VERSION`          | Shopify Admin API version (default: `2026-01`).           |

## Data Model

### Key Tables

| Table                       | Role                                                             |
| --------------------------- | ---------------------------------------------------------------- |
| `webhook_events`            | Audit log and deduplication for inbound webhooks.                |
| `meta_webhook_events`       | Stored Meta webhook changes; no access but the API's.            |
| `orders`                    | Normalized order records from all platforms.                     |
| `verifications`             | Verification lifecycle records (status, timestamps, metadata).   |
| `integrations`              | Platform connections with automation settings and billing state. |
| `integration_monthly_usage` | Billing slot tracking per rolling 30-day period.                 |

### Integration Automation Fields

| Column                     | Type    | Default       | Purpose                               |
| -------------------------- | ------- | ------------- | ------------------------------------- |
| `is_auto_verify_enabled`   | boolean | `true`        | Master switch for COD verification.   |
| `send_delay_minutes`       | int     | `0`           | Delay before initial WhatsApp send.   |
| `follow_up_enabled`        | boolean | `true`        | Enable follow-up reminders.           |
| `follow_up_delay_minutes`  | int     | `120`         | Delay before follow-up (minutes).     |
| `escalation_enabled`       | boolean | `true`        | Enable no-reply escalation.           |
| `escalation_delay_minutes` | int     | `840`         | Delay before escalation (minutes).    |
| `quiet_hours_enabled`      | boolean | `false`       | Suppress sends during off-hours.      |
| `quiet_hours_start`        | text    | —             | Quiet window start (HH:mm).           |
| `quiet_hours_end`          | text    | —             | Quiet window end (HH:mm).             |
| `timezone`                 | text    | `Asia/Riyadh` | Timezone for quiet-hours calculation. |

### Verification Metadata (JSONB)

The `metadata` column on verifications stores operational notes:

| Key                    | When set                                     |
| ---------------------- | -------------------------------------------- |
| `initial_send_skipped` | Auto-verify disabled or eligibility failed.  |
| `follow_up_failed`     | Follow-up WhatsApp send failed.              |
| `follow_up_skipped`    | Follow-up skipped (terminal status reached). |
| `plan_limit_reached`   | Send blocked by billing plan limit.          |

## Reliability And Safety

### Idempotency

- Webhook events are deduplicated by `(platform, idempotency_key)` unique constraint with `ON CONFLICT DO NOTHING`.
- BullMQ jobs use deterministic job IDs (`{platform}-{idempotencyKey}` for webhooks, `verification-{id}-{action}` for automation).
- `handleNewOrder` checks for existing verification before creating a new one.

### Retry Strategy

- Webhook processing: 5 attempts with exponential backoff (3s base → ~48s max).
- After 5 failures, the webhook event is marked as `failed` with the error message.
- Quiet-hours delays use `DelayedError` to reschedule jobs rather than failing them.

### Ordering Guarantees

- Escalation always fires after follow-up: if follow-up hasn't completed yet, escalation reschedules itself +60s.
- Follow-up delay is validated to be less than escalation delay (cross-field validation in settings).
- Initial send delay, follow-up delay, and escalation delay are all adjusted for quiet-hours windows.

### Error Isolation

- Shopify webhook ingestion returns 200 immediately; processing failures don't cause Shopify retries that could lead to duplicate processing.
- A failed Shopify tag write never fails the verification action. It is recorded in `commerce_outcome_syncs` and retried in the background like the other connected stores: timeouts, network errors, `5xx`, `429` (honoring `Retry-After`) and GraphQL `errors` are retried; `401`/`403` (`credentials_rejected`), `404` (`order_not_found`) and `userErrors` (`remote_rejected`) are not.
- WhatsApp send failures release billing reservations and mark verifications as `failed`.
- Billing reservation is atomic (database-level increment).

### Security

- All Shopify webhooks are HMAC-verified with `crypto.timingSafeEqual`.
- Shopify access tokens are encrypted at rest (AES-256-GCM).
- WhatsApp API tokens are stored as environment variables, never logged.
- GDPR handlers normalize phone numbers for comprehensive data lookup.
- Error logging captures safe context (verification ID, template name) without exposing secrets or tokens.

## Known Business Decisions

- Webhook ingestion is designed as a thin fast path: accept and return 200, process asynchronously. This prevents Shopify from retrying webhooks due to slow processing.
- The `WEBHOOK_ORDER_NORMALIZERS` multi-token pattern lets a platform be added (EasyOrders and WooCommerce today) without modifying the queue processor.
- A connected store has exactly one source. There is no source switching: a different store, or another platform, needs staff.
- Orders placed while a store was disconnected, or while its webhook was disabled, are not imported later. There is no polling and no backfill.
- An automatic no-reply stays local on EasyOrders and WooCommerce unless the store switched automatic cancellation on. Then an order that reached no reply with every message delivered and no word from the customer is canceled in the store; nothing else cancels it but the customer's reply or the merchant's own action.
- WooCommerce is connected through application authentication only, with no manual key entry and no WordPress plugin, and only stores inside the support boundary are connected.
- A WooCommerce confirmation writes an order note and an Akeed marker and changes no status; a cancellation writes `cancelled`.
- Akeed never revokes a store's API key, because neither platform offers a call for it. The merchant deletes it, and the app shows where.
- COD detection uses multiple signal sources (payment method, gateway names, transactions) because Shopify stores don't consistently populate a single field.
- Arabic COD patterns are included because many MENA merchants use Arabic gateway names.
- Language auto-detection from phone country code is used as the default because merchants serve mixed-language customer bases.
- WhatsApp template variants (standard, egyptian, gulf, short, friendly, professional, direct) were designed for regional personalization across MENA markets.
- The `DelayedError` pattern for quiet-hours avoids consuming retry attempts and keeps the job in the delayed state until the quiet window ends.
- Billing webhook handling ignores status changes for non-current subscriptions to prevent failed upgrade attempts from disrupting active billing.
- Test orders (`akeed-test-*`) skip all Shopify API calls (tagging, cancellation) to avoid affecting real store data.
- Customer replies are blocked if the merchant has already canceled the order (`merchant_canceled_at` check) to prevent race conditions.

## Validation Commands

Backend:

```bash
npm --prefix akeed-backend run lint
npm --prefix akeed-backend run test
npm --prefix akeed-backend run build
```

## Recommended Test Scenarios

| Scenario                                               | Expected result                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Shopify orders-create webhook with valid HMAC          | 200 OK, webhook event created, job enqueued.                                            |
| Duplicate orders-create webhook (same idempotency key) | 200 OK with `duplicate: true`, no re-enqueue.                                           |
| orders-create webhook with invalid HMAC                | 401 Unauthorized.                                                                       |
| Queue processes COD order                              | Eligibility passes, billing reserved, verification created, WhatsApp sent.              |
| Queue processes non-COD order                          | Eligibility fails, verification skipped.                                                |
| Queue processes order when plan limit reached          | Billing reservation fails, verification marked `failed`.                                |
| Queue processes order with sendDelayMinutes > 0        | Verification created as `pending`, delayed INITIAL_SEND job enqueued.                   |
| Delayed INITIAL_SEND fires during quiet hours          | Job rescheduled to quiet-hours end via `DelayedError`.                                  |
| Follow-up fires after customer already confirmed       | Follow-up skipped (terminal status check).                                              |
| Escalation fires before follow-up completes            | Escalation reschedules itself +60s.                                                     |
| Escalation fires normally                              | Verification marked `no_reply`, Shopify order tagged `Akeed: No Reply`.                 |
| Customer confirms via WhatsApp                         | Verification updated to `confirmed`, Shopify order tagged `Akeed: Verified`.            |
| Customer cancels via WhatsApp                          | Verification updated to `canceled` with `cancellationSource: 'customer'`, order tagged. |
| Customer replies after merchant canceled               | Reply blocked (merchant_canceled_at check).                                             |
| WhatsApp delivery status update (delivered/read)       | Verification timestamps updated.                                                        |
| WhatsApp send failure                                  | Billing reservation released, verification marked `failed`.                             |
| APP_SUBSCRIPTIONS_UPDATE with status active            | Integration billing status updated to `active`.                                         |
| APP_SUBSCRIPTIONS_UPDATE for non-current subscription  | Webhook ignored (smart filtering).                                                      |
| APP_UNINSTALLED webhook                                | Integration disabled, credentials cleared, billing cancelled, lifecycle closed.         |
| GDPR customer data request                             | Orders + verifications exported for the customer.                                       |
| GDPR customer redact                                   | All customer data deleted.                                                              |
| GDPR shop redact                                       | All store data deleted.                                                                 |
| Meta webhook verification challenge                    | Returns `hub.challenge` if token matches.                                               |
| Meta webhook with wrong verify token                   | 403 Forbidden.                                                                          |
| 5 consecutive job failures                             | Webhook event marked `failed` with error message.                                       |
| Test order (akeed-test-\*) escalation                  | Shopify tagging skipped.                                                                |

### Paid thank-you message accounting

**Settings › Message › Thank-you messages** controls both customer-confirmed and customer-canceled acknowledgments, from either sender, with one switch. Existing saved Message preferences remain authoritative. The global switch controls availability; turning it back on preserves each merchant’s choice. The legacy connection-specific preference API maps to the same saved Message preference.

The existing once-per-verification service-message claim prevents repeat sends. New acknowledgments link to an `acknowledgment` dispatch, which reserves and settles through the same accounting router as confirmation messages. The actual sender determines cost: one message from its Shopify pool, or one displayed credit from the merchant number and two from Akeed. The reply stays on the receiving number and does not fall back to another sender. The opt-in is checked before queueing, while claiming capacity, and immediately before provider I/O. Nudges and historical unlinked acknowledgments remain free. Receipt routing recognizes unlinked messages even with global sending disabled; linked acknowledgments always reach dispatch accounting. Early receipts are parked and drained on acceptance.

The `reply-follow-up-maintenance` queue sweeps expired acknowledgment send leases every minute (100 rows per sweep), marking them `outcome_unknown` while retaining reservations. It never calls the provider or retries the send. Audited staff resolution settles only billing; it does not replay order ingestion, change verification fields or schedule reminders.

For changes to acknowledgment accounting, deploy backend and workers together with acknowledgment sending globally paused, deploy the frontend, then restore availability. Replace or stop old acknowledgment workers before restoring traffic: older merchant-number workers ignore the shared acknowledgment switch, so also pause own-number sending if worker versions overlap. Existing saved opt-ins remain unchanged. Unifying the preference requires no schema migration or historical billing backfill.


## Merchant WhatsApp Sender Alerts

`GET /api/whatsapp-sender` returns an additive `alerts` array alongside connection availability. Each entry contains `kind`, a safe reason code, `severity`, `action` and affected template identities (key, language, status and category). Owners, admins and viewers receive facts scoped to their authenticated organization. Reads derive facts from the connection, live templates and accepted dispatch activity; they never create incidents or send email. The connect switch and the email switch do not hide connection problems. Generic fallback banners require own-number sending to be enabled.

Kinds are `fallback`, `disconnect`, `template_rejection`, `quality_drop` and `payment`. Red number quality opens a warning; yellow and green resolve it. Unknown health or quality does not clear the last known red rating. Rejected, paused, disabled and MARKETING-recategorized live templates share one incident per connection. Retired and inactive registry templates are excluded. Disconnect and offboarding remain actionable until reconnect health verification succeeds. PRIMARY_INACTIVITY has dedicated instructions to reconnect and open the WhatsApp Business app at least every two weeks.

The `whatsapp-sender-alerts` BullMQ queue evaluates persisted facts after sender, lifecycle, template and health changes. Customer sends never await email delivery. A two-minute sweep traverses connections in pages of 50 to repair missed enqueue operations. Old signup generations cannot open or deliver incidents for a replacement connection. Transient fallback is derived from accepted fallback activity and closes after a newer successful merchant-number send; ordinary Akeed sends, recipient faults and staff-only payload or unknown-code failures do not create it.

`whatsapp_sender_alerts` records one open incident per connection generation and kind, with an atomic email claim. Recovery closes incidents, allowing a later recurrence to open a new one. Delivery is attempted once per incident, including after worker retries or an uncertain provider response. A crash after the claim can leave `email_status=sending`; it is deliberately not retried. Fallback email claims are serialized per organization and limited to one in a rolling 24 hours, across reopenings and reconnects. Rate-limited incidents stay visible without a delayed email. When a disconnect, payment or template incident explains fallback, only the specific cause is emailed. While a number has never been active, is still being set up or waits on Meta's template review, and is under 72 hours old, Akeed sending in its place is expected, so the generic fallback email is held back: the incident stays pending and is re-evaluated by the sweep, closes unsent if the cause clears, and is emailed normally once every template is settled or the 72 hours pass. A number that was active and later degrades is not held back. Approval of the last template also requests an immediate health read, because only a health read activates a verifying number.

Email uses `EMAIL_PORT` and the existing Resend settings. The active store's notification email is preferred, otherwise the oldest owner's sign-in email; Shopify placeholder addresses are skipped. Copy uses the store's message language (Arabic, English, Urdu, Spanish, French or Turkish), with Arabic for auto or unknown values. Payment and restriction instructions link to WhatsApp Manager. Emails contain no customer identifiers, message bodies, credentials or provider error text. With `EMAIL_ALERTS_ENABLED=false`, incidents record `email_disabled` and API facts remain available; missing recipients record `no_recipient`. Neither case is replayed merely because email is later enabled.

Validate with `scripts/test-whatsapp-sender-alerts-contract.ps1` against disposable PostgreSQL and the sender-alert unit suites. The migration is additive and uses the existing email switch; no new environment variables are required.


## WhatsApp sender read models

`GET /api/whatsapp-sender` retains connect availability and public signup IDs, and adds `sendingEnabled`, safe alert facts, role permissions, and `lastAcceptedSend`. Connect/disconnect is owner-only; owners and admins can change thank-you settings; viewers can read status. Permissions describe role capabilities, while endpoint state checks still apply.

The last accepted confirmation or reminder is a historical observation with sender, reason, acceptance time, and delivery status. It is separate from current readiness. `GET /api/whatsapp-sender/connection` preserves template counts and adds persisted quality/degradation facts and `templateDetails`: key, language, provider language code, status, category, and current sender/reason. Missing live templates appear explicitly. Current readiness uses the same policy as sending and can differ by template and language.

These reads do not call Meta, enqueue jobs, open incidents, or deliver email. They never expose business tokens, registration PINs, ciphertext, raw provider errors, or staff-only template diagnostics.
