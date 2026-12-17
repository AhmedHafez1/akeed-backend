# Merchant Operations: Dashboard, Verifications, And Settings

Last updated: 2026-10-01

## Purpose

This document explains the merchant-facing operational screens in Akeed: the Dashboard, the Verifications list, and the Settings page. It covers the KPIs displayed, filtering and pagination, merchant actions (test send, order cancellation), settings tabs, validation rules, and the interaction between the frontend skins and the backend APIs.

The Dashboard is the merchant's primary view after onboarding. In Standalone mode it also offers **Verify order** (a single manual order, see `MANUAL_ORDER_CREATION.md`) and **Import from file** (see `BULK_ORDER_IMPORT.md`). It shows verification statistics, a filterable list of verification records, and actions for test sending and no-reply order cancellation. The Settings page allows merchants to configure store details, automation behavior, message templates, and billing plans.

For COD verification lifecycle mechanics (send, follow-up, escalation, customer replies), see `ORDER_CONFIRMATION_WORKFLOW.md`.
For onboarding flow and billing plan activation, see `ONBOARDING_AND_BILLING.md`.

## Scope

In scope:

- Dashboard metrics (KPIs, usage, savings).
- Verification list with status and date filtering, cursor-based pagination.
- Test verification sending from the dashboard.
- Merchant cancellation of no-reply orders.
- Settings page tabs: Store, Confirmation, Message Preview, Billing.
- Settings validation and save behavior.
- Dual-skin architecture (embedded Shopify Polaris and standalone).
- Empty states and onboarding guard behavior.

Out of scope:

- COD verification lifecycle state machine (see `ORDER_CONFIRMATION_WORKFLOW.md`).
- Billing plan activation and callback flows (see `ONBOARDING_AND_BILLING.md`).
- Shopify install and authentication (see future Identity doc).

## Dashboard

### Page Structure

The settings page (`app/[locale]/(embedded)/settings/page.tsx`) renders one of two skins:

| Mode       | Page component           | UI framework    | Tabs                                    |
| ---------- | ------------------------ | --------------- | --------------------------------------- |
| Embedded   | `SettingsEmbeddedPage`   | Shopify Polaris | `message`, `timing`, `plan`             |
| Standalone | `SettingsStandalonePage` | Custom Tailwind | `message`, `timing`, `store`, `api-keys` |

Both skins share the form model in `features/settings/domain/settingsForm.ts` and the data hook `useSettingsModel` (wrapped by `useEmbeddedSettings` and `useStandaloneSettings`). Standalone billing is a page of its own (`/billing`), not a Settings tab.

### Onboarding Guard

The dashboard page is wrapped in `EmbeddedAuthGate` with `onboardingGate="dashboard"`. If the merchant's onboarding status is `pending`, they are redirected to the onboarding page.

### Dashboard KPIs

Stats are loaded from `GET /api/verifications/stats` and scoped to a selected date range.

#### Date Range Filters

| Filter ID       | Label         | Date window           |
| --------------- | ------------- | --------------------- |
| `today`         | Today         | Current UTC day       |
| `last_7_days`   | Last 7 days   | Current day − 6 days  |
| `last_30_days`  | Last 30 days  | Current day − 29 days |
| `last_3_months` | Last 3 months | Current day − 89 days |

Default: `last_30_days`.

#### Metrics Displayed

**Order Outcomes:**

| Metric            | Source field               | Description                            |
| ----------------- | -------------------------- | -------------------------------------- |
| Confirmed orders  | `totals.confirmed`         | Orders confirmed by customer.          |
| Customer canceled | `totals.customer_canceled` | Orders canceled by customer.           |
| Awaiting response | `totals.awaiting_reply`    | Sent/delivered/read but no reply yet.  |
| Pending           | `totals.pending`           | Verification created but not yet sent. |

**Needs Attention:**

| Metric            | Source field               | Description                                      |
| ----------------- | -------------------------- | ------------------------------------------------ |
| Reply rate        | `totals.reply_rate`        | `(confirmed + customer_canceled) / sent × 100`.  |
| Confirmation rate | `totals.confirmation_rate` | Share of eligible sends confirmed. WhatsApp undeliverable orders are excluded. |
| Failed            | `totals.failed`            | Sends that failed or were blocked by plan limit. |
| Follow-ups sent   | `totals.follow_ups_sent`   | Follow-up messages sent.                         |

**Message Delivery Summary:**

| Metric    | Source field       |
| --------- | ------------------ |
| Sent      | `totals.sent`      |
| Delivered | `totals.delivered` |
| Read      | `totals.read`      |

**Usage:**

| Metric | Source field  | Description                                    |
| ------ | ------------- | ---------------------------------------------- |
| Used   | `usage.used`  | WhatsApp sends consumed in current period.     |
| Limit  | `usage.limit` | Plan's included confirmations for this period. |

Warning banners appear at 80% usage (approaching limit) and 95% (at limit).

**Money Saved:**

The dashboard's Money saved card reads `savings` from `GET /api/verifications/overview`:

| Field              | Description |
| ------------------ | ----------- |
| `savings.orders`   | Real orders in the period canceled through Akeed: by the customer, after no reply, not on WhatsApp, deposit overdue, or a duplicate the merchant canceled. Orders canceled in the store itself (`cancellation_source = 'store'`) are not counted. |
| `savings.cost`     | What one refused COD order costs (shipping out and back): the merchant's own (`source: 'merchant'`, from `integrations.refused_order_cost`), else a default for the currency of the store's latest real order (`source: 'default'`; EGP 80, MAD 40, TRY 150, SAR 30, AED 25, PKR 300, DZD 700). Null for any other currency until the merchant sets one. |
| `savings.amount`   | `orders × cost.amount`; null without a cost. |
| `savings.currency` | The currency a cost is entered in; null before the store has orders. |

Owners and admins set the cost with `PUT /api/savings/refused-order-cost` (`{ amount, currency }`; amount above 0 and at most 1,000,000, up to three decimals). Viewers get `403 ORGANIZATION_ROLE_REQUIRED`; an org without exactly one active store gets `409 SAVINGS_STORE_UNAVAILABLE`. The defaults live in `src/shared/savings/refused-order-cost.policy.ts`.

The older `savings` block of `GET /api/verifications/stats` (`canceled × avg_shipping_cost`) is not shown anywhere.

**Automation Flags:**

The stats response includes `automation` context that shows the merchant's current automation settings as informational badges:

- `is_auto_verify_enabled`
- `follow_up_enabled`
- `quiet_hours_enabled`

### Verification List

Loaded from `GET /api/verifications` with cursor-based pagination.

#### Status Filters

| Filter ID           | API `status` param             | Description                        |
| ------------------- | ------------------------------ | ---------------------------------- |
| `all`               | _(omitted)_                    | All verifications.                 |
| `pending`           | `pending`                      | Not yet sent.                      |
| `awaiting_response` | `sent,delivered,read,no_reply` | Sent but no customer reply.        |
| `confirmed`         | `confirmed`                    | Customer confirmed.                |
| `canceled`          | `canceled`                     | Customer or merchant canceled.     |
| `failed`            | `failed`                       | Send failed or plan limit blocked. |
| `no_reply`          | `no_reply`                     | Escalated to no-reply.             |
| `no_whatsapp`       | `no_whatsapp`                  | WhatsApp could not deliver to the number (not on WhatsApp, terms not accepted, or an outdated app); call the customer. |

The API accepts comma-separated status values for composite filters.

#### Verification Row Fields

Each row displays:

| Field              | Source                     |
| ------------------ | -------------------------- |
| Order number       | `order_number`             |
| Customer name      | `customer_name`            |
| Customer phone     | `customer_phone`           |
| Total price        | `total_price` + `currency` |
| Status badge       | `status`                   |
| Created at         | `created_at`               |
| Delivered at       | `delivered_at`             |
| Read at            | `read_at`                  |
| Confirmed at       | `confirmed_at`             |
| Canceled at        | `canceled_at`              |
| No-reply at        | `no_reply_at`              |
| Follow-up attempts | `follow_up_attempts`       |
| Follow-up sent at  | `follow_up_sent_at`        |

#### Order details in the list response

Every `GET /api/verifications` row also includes `line_items`, `shipping_region`, and `shipping_address`. These are selected from the stored order, including held orders, so the details sheet opens without another request. `line_items` is an array of `{ name, quantity, unit_price, options: [{ name?, value }] }`, or `null`; `unit_price` is a decimal string or `null`. Both shipping fields are strings or `null`. At most 50 product lines are stored. The response never includes `raw_payload`.

The standalone details sheet and embedded Shopify modal show Products and Delivery address after the customer and total. Missing sections are hidden. Product amounts are unit price multiplied by quantity in the order currency; a missing unit price shows no amount. Region precedes the street address, whose line breaks are preserved.

Shopify, EasyOrders and WooCommerce orders show the details when their source supplied them and they were saved. For WooCommerce, products come from the order's line items (name, quantity, unit price and plain-text options such as size or colour) and the address from the shipping address only: the state, else the city, then the street lines. A billing address is never shown as the delivery address. WooCommerce orders created before this change were stored without these details and keep showing none; a later duplicate or `order.updated` delivery does not refresh an order Akeed already has. Test verifications have synthetic products but no delivery address. Order API, CSV/Excel import and manual orders do not yet save these fields on the order row. API/import addresses remain in envelope extras and are not returned here. Older orders are not backfilled. Customer-data redaction continues to clear all three stored fields.

#### Pagination

- Default page size: 50 rows.
- Cursor-based: the API returns `next_cursor` when more rows exist.
- Frontend uses "Load More" button (not page numbers).
- Loading more appends to the existing list.

### Imported orders

Orders from a bulk import appear in the same list. Before the first message they carry the pre-verification stages `awaiting_start` (held), `queued` and `sending`, and a withdrawn order shows `not_started`. `GET /api/verifications` accepts an `importBatchId` (UUID) filter, scoped to the caller's organization. After release, imported orders behave exactly like any other order.

### Merchant Actions

#### Test Verification

Available from the dashboard (empty state or test panel). Calls `POST /api/verifications/test`.

Flow:

1. Merchant enters a phone number.
2. Frontend validates non-empty.
3. Backend normalizes the phone number via `PhoneService`.
4. Backend creates a synthetic test order with `externalOrderId = 'akeed-test-{timestamp}'`.
5. The test order flows through the full `VerificationHubService.handleNewOrder` pipeline.
6. If the send is skipped (e.g., auto-verify disabled, plan limit), the response includes `skipped: true` and a `reason`.
7. On success, the verification list and stats are refetched.

Test orders are distinguished by their `akeed-test-` prefix. Shopify API calls (cancel, tag) are skipped for test orders.

#### No-Reply Order Cancellation

Available for verifications with status `no_reply` or `no_whatsapp` (the merchant called a customer WhatsApp could not deliver to). Calls `POST /api/verifications/:id/cancel`.

Flow:

1. Merchant clicks "Cancel Order" on a no-reply verification row.
2. A confirmation dialog appears.
3. On confirm, the backend:
   a. Validates verification is `no_reply` or `no_whatsapp` status (rejects other statuses).
   b. Dispatches `merchant_no_reply_cancellation` through the trusted integration registry (fail-fast on unsupported source or error).
   c. Marks verification as `canceled` with `merchantCanceledAt` and `cancellationSource = 'merchant_no_reply'`, or `'merchant_no_whatsapp'` when the row was `no_whatsapp`. Both sources map to `merchant_no_reply_cancellation` for the store.
   d. Dispatches `merchant_cancellation_tagging` after the local transition; Shopify adds `Akeed: Canceled` (best-effort).
4. The verification list and stats are refetched.
5. If the verification was already merchant-canceled, returns success with `alreadyCanceled: true` (idempotent).
6. While an automatic cancellation of the order has reached the store, the request answers `409 AUTO_CANCEL_ALREADY_IN_PROGRESS`.

#### Automatic cancellation

With **Cancel unanswered orders automatically** on (Timing tab), Akeed cancels an order that reached no reply once every safety rule holds; see [Automatic cancellation of unanswered orders](ORDER_CONFIRMATION_WORKFLOW.md#automatic-cancellation-of-unanswered-orders). Each row shows a calendar marker whose tooltip gives the time, or why it is paused; the row menu offers **Don’t auto-cancel** / **Allow auto-cancel**; the details view tells how it ended. An automatically canceled order reads "No response after confirmation attempts".

### Empty States

When no verifications exist:

- The dashboard shows an empty state with a test verification panel.
- The test panel allows the merchant to send a test WhatsApp message to validate their setup.

### App Store review prompt

Staff can ask one Shopify store for an App Store review. The embedded Dashboard and Confirmations views then show a Polaris card under the page header, above the filters. The card is hidden while the first-run activation section shows.

- **Switch.** On the admin store page, staff turn on "Review Prompt Enabled" (`PATCH /api/admin/stores/:integrationId/review-prompt`). Switching it on opens one pending request (`review_prompt_requests`, at most one pending row per store); switching it off closes it as `admin_disabled`. Every switch writes a `review_prompt_events` row and an `admin_access_audit` row with the staff member. The switch never changes what the merchant answered.
- **Merchant state.** `review_prompt_states` holds one row per store: `eligible`, `snoozed` (until `snoozed_until`), `declined`, `clicked`, `reviewed_prompted`, `reviewed` or `ineligible`, plus the snooze count, times shown, last shown and the last Reviews API code. The card shows only while the switch is on and the state is `eligible`; a snooze that has run out counts as eligible. Switching off and on again does not re-show a snoozed, declined or answered prompt.
- **Card.** It leads with the store's customer-confirmed and customer-canceled orders since the current installation started (`admin_store_lifecycles.installed_at`, else the store's creation). Test and onboarding orders, merchant confirmations and cancellations, and no-reply outcomes are not counted. From 10 confirmations it shows the results; below that, or when the counts are not read within 3 seconds, it shows a plain ask. The counts are read live on each `GET /api/review-prompt`, never stored.
- **Rate Akeed on Shopify.** The button records `clicked`, calls App Bridge `shopify.reviews.request()` and records the `result` with Shopify's code. `success` opens Shopify's review modal (state `reviewed_prompted`); `already-reviewed` sets `reviewed`; `merchant-ineligible` hides the card (`ineligible`); `cancelled` keeps the card but sets `clicked`. `cooldown-period`, `annual-limit-reached`, `mobile-app`, `recently-installed` and a missing or failing API (`unavailable`) open `https://apps.shopify.com/akeed#modal-show=WriteReviewModal` in a new tab and set `clicked`. `already-open` and `open-in-progress` change nothing. Shopify shows its modal at most once per 60 days and three times per 365 days, never in the mobile app or in the first 24 hours after install; development stores always show it and their reviews are not published.
- **Not now.** The first "Not now" snoozes the prompt for 14 days. A second one, after the snooze, declines it. A repeat while the snooze is running is a replay, so a double click does not decline.
- **Impressions.** The card records `shown` once per page session while it is eligible.
- **Writes.** Every merchant report updates the locked state row and logs one event in the same transaction; the later of two concurrent reports wins. An answer given after staff switched the prompt off is still logged, with no request id.
- **Declined stores.** Staff cannot switch the prompt on for a declined store (`REVIEW_PROMPT_OPTED_OUT`) until they reset it.
- **Reset.** "Reset prompt" on the admin store page (`POST /api/admin/stores/:integrationId/review-prompt/reset`) sets the state back to `eligible` and clears the snooze. It does not touch the switch. It writes a `reset` event and an `admin_access_audit` row (`store.review-prompt.reset`). The admin store page also shows the state, times shown, last shown, last result and what the card would show now.
- **Who sees it.** Only an owner or admin in a Shopify session for the store's own shop sees the card and can answer it. The store comes from the session, never from the request body.

### Tips and updates

Admins can publish tips and feature announcements to chosen merchants (`docs/TIPS_AND_UPDATES_RUNBOOK.md`). Eligible cards appear on the dashboard overview below the blocked-orders, usage and credit alerts and above the KPIs, newest publication first, also during the first run. In Shopify they are Polaris cards; standalone uses the Akeed card style.

- **Who sees what.** `GET /api/tips?locale=` returns the cards for the session's organization only: recipient rows of published, unexpired campaigns it has not dismissed. Each card comes in the dashboard language when that translation is complete, otherwise in English.
- **Dismiss.** Permanent for the whole organization. Owners and admins see the control; viewers do not, and the server refuses their dismissal. A failed save brings the card back with an error.
- **Analytics.** A view is recorded once the card is at least half on screen, and a click when its button is pressed. The server keeps only the first of each per organization.
- **Failure.** If the read fails, or nothing is eligible, no section renders and the rest of the dashboard is unaffected.

## Settings Page

### Page Structure

The settings page supports two runtime skins:

| Mode       | Skin component               | UI framework    |
| ---------- | ---------------------------- | --------------- |
| Embedded   | `SettingsEmbeddedTabbedSkin` | Shopify Polaris |
| Standalone | `SettingsStandaloneSkin`     | Custom Tailwind |

Both skins share the same data hook (`useSettings`).

The embedded skin uses Polaris `Tabs` with four tabs. The standalone skin renders sections vertically.

### Onboarding Guard

If `onboardingStatus` is `pending` when the settings page loads, the user is redirected to the onboarding page.

### Settings Tabs

#### Message tab (`message`)

| Field                  | Type   | Validation                                                                                         |
| ---------------------- | ------ | -------------------------------------------------------------------------------------------------- |
| Store name             | text   | Required, max 255 chars.                                                                           |
| Default language       | select | `auto`, `en`, `ar`.                                                                                |
| First-send style       | select | One style per language, from the sendable templates in the registry.                               |
| Arabic style "auto"    | choice | `codTemplateArAuto`. Offered only while `WHATSAPP_ARABIC_STYLE_AUTO_ENABLED` is on.                |
| Reminder style         | select | `codReminderArVariant` / `codReminderEnVariant`; empty means the first-send template. Offered only while `WHATSAPP_REMINDER_TEMPLATE_ENABLED` is on. |

The shipping currency is shown read-only (it formats the preview amount); it is set during onboarding.

#### Timing tab (`timing`)

Automation settings that control the verification send pipeline.

| Field               | Type   | UI unit | API unit | Validation                           |
| ------------------- | ------ | ------- | -------- | ------------------------------------ |
| Initial send delay  | number | hours   | minutes  | `0..720` hours (`0..43200` minutes). |
| Follow-up enabled   | toggle | —       | boolean  | —                                    |
| Follow-up delay     | number | hours   | minutes  | `0..720` hours when enabled.         |
| Escalation enabled  | toggle | —       | boolean  | —                                    |
| Escalation delay    | number | hours   | minutes  | `0..720` hours when enabled.         |
| Quiet hours enabled | toggle | —       | boolean  | —                                    |
| Quiet hours start   | time   | HH:mm   | HH:mm    | Required when quiet hours enabled.   |
| Quiet hours end     | time   | HH:mm   | HH:mm    | Required when quiet hours enabled.   |
| Timezone            | select | —       | string   | Allowlist of 10 timezones.           |

**Important:** The UI displays delay values in hours, but the API accepts and stores them in minutes. The frontend converts between units on load and save.

Cross-field validation (mirrors backend):

- If follow-up and escalation are both enabled, `followUpDelayMinutes < escalationDelayMinutes`.
- If quiet hours are enabled, both start and end times are required.

The timing tab also holds the auto-verify toggle.

#### Message preview

The message tab shows the WhatsApp message for the chosen style. The text comes from the backend as neutral message lines (`template.messages` and `message` on each variant in `GET /api/settings`), built from the Meta snapshot when `WHATSAPP_SNAPSHOT_PREVIEW_ENABLED` is on and from the registered text otherwise. The frontend only fills the sample values; it holds no template copy. When no lines are available, the preview shows an empty state rather than invented text. With "auto" chosen, a note says the customer's country decides the Arabic style.

#### Plan tab (`plan`, embedded only)

Displays current plan, billing status, usage progress, and plan options.

| Element              | Source                                           |
| -------------------- | ------------------------------------------------ |
| Active plan name     | `billingPlanId` resolved via `billingPlansById`. |
| Billing status label | Resolved from `billingStatus` to localized key.  |
| Usage bar            | `used / limit` with percentage.                  |
| Usage period         | `periodStart` — `periodEnd`.                     |
| Upgrade prompt       | Shown at 80% usage, stronger at 100%.            |
| Plan cards           | All four plans with price and volume labels.     |
| Change plan button   | Enabled when selected plan differs from current. |

Plan change follows the flow described in `ONBOARDING_AND_BILLING.md`.

### Save Behavior

- All editable tabs (message, timing and the standalone store tab) share a single Save action.
- Frontend validates all fields before calling `PATCH /api/settings`.
- On success, all state is re-synced from the response (including billing and template data).
- On failure, all fields are rolled back to their pre-save values.
- In embedded mode, a Shopify toast notification confirms save success.
- Error and success banners are shown in both modes.

### URL Tab Navigation

The embedded settings page reads the `?tab=` query parameter (`resolveSettingsTab` in `features/settings/domain/settingsTabs.ts`). Older ids keep working:

| Parameter value                                                    | Tab       |
| ------------------------------------------------------------------ | --------- |
| `message`, `timing`, `plan`                                        | Same name |
| `store`, `settings`, `message-preview`, `message-template`, `templates` | → message |
| `confirmation`, `confirmation-config`, `automation`                | → timing  |
| `billing`, `subscription`                                          | → plan    |
| Anything else                                                      | → message |

The standalone page also reads `?section=` for older links; `billing` and `plan` lead to `/billing`. The routes `/message-preview` and `/automation-settings` redirect to `/settings?tab=message` and `/settings?tab=timing`.

## Backend Code Map

| Area                      | File                                                 | Responsibility                                                                   |
| ------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------- |
| Verifications controller  | `modules/verifications/verifications.controller.ts`  | Exposes stats, list, test send, and cancel endpoints.                            |
| Verifications service     | `modules/verifications/verifications.service.ts`     | Stats aggregation, list query, no-reply cancellation, date range resolution.     |
| Test verification service | `modules/verifications/test-verification.service.ts` | Creates synthetic test orders and routes through the full verification pipeline. |
| Orders controller         | `modules/orders/orders.controller.ts`                | Exposes paginated order list.                                                    |
| Orders service            | `modules/orders/orders.service.ts`                   | Paginated order list query with verification status join.                        |
| Settings controller       | `modules/onboarding/settings.controller.ts`          | GET/PATCH for post-onboarding settings.                                          |
| Onboarding service        | `modules/onboarding/onboarding.service.ts`           | Orchestrates settings response (state + billing + templates).                    |
| Onboarding state service  | `modules/onboarding/onboarding-state.service.ts`     | Settings updates, cross-field validation, store name prefill.                    |
| Dashboard DTO             | `modules/orders/dto/dashboard.dto.ts`                | Query/response DTOs for stats, verifications list, and orders list.              |
| Pagination helpers        | `modules/orders/services/pagination.helpers.ts`      | Cursor encode/decode for keyset pagination.                                      |
| Review prompt service     | `modules/review-prompt/review-prompt.service.ts`     | Card visibility and live results, and merchant reports for the session's store.  |
| Review prompt rules       | `shared/review-prompt/review-prompt.policy.ts`       | State transitions, snooze expiry, results threshold, when staff can switch on.   |
| Review prompts repository | `infrastructure/database/repositories/review-prompts.repository.ts` | Atomic switch, state, event and audit writes; store result counts. |

## Frontend Code Map

| Area                           | File                                                                        | Responsibility                                                                   |
| ------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Dashboard page                 | `app/[locale]/dashboard/page.tsx`                                           | Mode-aware dashboard entry point with onboarding guard.                          |
| Dashboard hook (standalone)    | `features/dashboard/domain/useDashboard.ts`                                 | Standalone dashboard: stats, verifications, filters, test send, cancel order.    |
| Metrics tab hook (embedded)    | `features/dashboard/domain/useMainMetricsTab.ts`                            | Embedded metrics tab: stats loading and automation flags.                        |
| Confirmations tab hook         | `features/dashboard/domain/useMainConfirmationsTab.ts`                      | Embedded confirmations tab: verification list, filters, test send, cancel order. |
| Dashboard data hook            | `features/dashboard/hooks/useDashboardData.ts`                              | Fetches verification list with status/date filters, pagination, and refetch.     |
| Dashboard stats hook           | `features/dashboard/hooks/useDashboardStats.ts`                             | Fetches verification stats with date range filter and refetch.                   |
| Dashboard model                | `features/dashboard/model/dashboard.model.ts`                               | TypeScript types for stats, verifications, filters, and API responses.           |
| Dashboard formatters           | `features/dashboard/lib/dashboardFormatters.ts`                             | Number and money formatting helpers.                                             |
| Standalone stats               | `features/dashboard/skins/standalone/components/StandaloneStatsSummary.tsx` | Stats cards, usage bar, money saved section.                                     |
| Standalone verifications table | `features/dashboard/skins/standalone/VerificationsTableStandalone.tsx`      | Verification rows with cancel action.                                            |
| Embedded verifications table   | `features/dashboard/skins/embedded/VerificationsTableEmbedded.tsx`          | Polaris verification rows with cancel action.                                    |
| Status badge                   | `features/dashboard/ui/shared/StatusBadge.tsx`                              | Color-coded status badge component.                                              |
| Settings page                  | `app/[locale]/(embedded)/settings/page.tsx`                                 | Mode-aware settings entry point with onboarding guard.                           |
| Settings hook                  | `features/settings/domain/useSettingsModel.ts`                              | Settings load, validation, save, plan change; wrapped per skin.                  |
| Settings form                  | `features/settings/domain/settingsForm.ts`                                  | Form values, payload building, per-tab dirty tracking.                           |
| Settings tabs                  | `features/settings/domain/settingsTabs.ts`                                  | Tab ids and `?tab=` / `?section=` aliases.                                       |
| Settings API                   | `features/settings/api/settingsApi.ts`                                      | GET/PATCH wrappers and types for `/api/settings`.                                |
| Settings embedded page         | `features/settings/skins/embedded/settings-page/SettingsEmbeddedPage.tsx`   | Polaris tabs: message, timing, plan.                                             |
| Settings standalone page       | `features/settings/skins/standalone/settings-page/SettingsStandalonePage.tsx` | Tabs: message, timing, store, api-keys.                                        |
| Template message filling       | `shared/lib/templateMessage.ts`                                             | Fills the backend's neutral message lines with sample values.                    |

## API Reference

| Method  | Endpoint                        | Auth            | Purpose                                               |
| ------- | ------------------------------- | --------------- | ----------------------------------------------------- |
| `GET`   | `/api/verifications/stats`      | `DualAuthGuard` | Dashboard KPIs scoped to date range.                  |
| `GET`   | `/api/verifications`            | `DualAuthGuard` | Paginated verification list with status/date filters. |
| `POST`  | `/api/verifications/test`       | `DualAuthGuard` | Send a test verification to a phone number.           |
| `POST`  | `/api/verifications/:id/cancel` | `DualAuthGuard` | Merchant cancellation for no-reply verifications.     |
| `GET`   | `/api/orders`                   | `DualAuthGuard` | Paginated order list with verification status.        |
| `GET`   | `/api/settings`                 | `DualAuthGuard` | Load full settings (state + billing + templates).     |
| `PATCH` | `/api/settings`                 | `DualAuthGuard` | Update merchant settings.                             |
| `GET`   | `/api/review-prompt`            | `DualAuthGuard` | Whether the review card shows, its variant and live counts. |
| `POST`  | `/api/review-prompt/actions`    | `DualAuthGuard` | Records `shown`, `clicked`, `result` (with `code`) or `not_now`. |
| `PUT`   | `/api/savings/refused-order-cost` | `DualAuthGuard` | Sets the cost of one refused order for the Money saved card. |

### Query Parameters

**`GET /api/verifications`:**

| Param        | Type   | Default        | Description                                                      |
| ------------ | ------ | -------------- | ---------------------------------------------------------------- |
| `status`     | string | _(all)_        | Comma-separated status filter.                                   |
| `date_range` | string | `last_30_days` | One of: `today`, `last_7_days`, `last_30_days`, `last_3_months`. |
| `cursor`     | string | _(none)_       | Pagination cursor from previous response.                        |
| `limit`      | number | `50`           | Page size, 1–100.                                                |

**`GET /api/verifications/stats`:**

| Param        | Type   | Default        | Description          |
| ------------ | ------ | -------------- | -------------------- |
| `date_range` | string | `last_30_days` | Date range for KPIs. |

**`GET /api/orders`:**

| Param    | Type   | Default  | Description                               |
| -------- | ------ | -------- | ----------------------------------------- |
| `cursor` | string | _(none)_ | Pagination cursor from previous response. |
| `limit`  | number | `50`     | Page size, 1–100.                         |

### Request Bodies

**`POST /api/verifications/test`:**

```json
{
  "customerPhone": "+201234567890"
}
```

**`POST /api/verifications/:id/cancel`:**

_(empty body)_

**`PATCH /api/settings`:**

All fields from `UpdateOnboardingSettingsDto`. See `ONBOARDING_AND_BILLING.md` for the full DTO definition.

## Data Dependencies

The dashboard and settings pages read from and affect the following tables:

| Table                       | Read by              | Written by        |
| --------------------------- | -------------------- | ----------------- |
| `verifications`             | Dashboard list/stats | Test send, cancel |
| `orders`                    | Dashboard list       | Test send         |
| `integrations`              | Stats, settings      | Settings save     |
| `integration_monthly_usage` | Stats, settings      | Test send         |

## Reliability And Safety

Idempotency:

- Merchant cancellation is idempotent: re-canceling an already merchant-canceled verification returns `alreadyCanceled: true`.
- Test verifications create unique order IDs with `akeed-test-{timestamp}`.

Error handling:

- Shopify order cancellation is fail-fast: if the Shopify API rejects the cancel, local state is not modified.
- Shopify order tagging after cancellation is best-effort: failures are logged but do not fail the cancel action.
- Frontend rolls back all settings fields on save failure.
- Frontend shows separate error states for stats loading and verification list loading.

Security:

- All endpoints require `DualAuthGuard` authentication.
- Verification list and stats are scoped to the authenticated user's organization.
- The cancel endpoint validates org ownership before proceeding.
- Phone numbers for test sends are normalized and validated server-side.

## Known Business Decisions

- The `awaiting_response` filter maps to four statuses: `sent`, `delivered`, `read`, `no_reply`.
- Reply rate formula: `(confirmed + customer_canceled) / sent × 100`. Merchant no-reply cancellations are excluded from the numerator.
- Confirmation rate is the share of eligible sends confirmed. Orders marked WhatsApp undeliverable are excluded unless there is delivery or read evidence.
- Money saved formula: `total_canceled × avg_shipping_cost` (uses the merchant's configured values).
- Date range filters use inclusive UTC day boundaries (start of selected range through end of current day).
- Settings delay fields display in hours on the UI but transmit in minutes to the API.
- Test orders skip Shopify API calls (cancel, tag) based on the `akeed-test-` prefix.
- Only `no_reply` and `no_whatsapp` verifications can be merchant-canceled; other statuses are rejected.
- The settings page re-syncs all state from the save response, not just the fields that were changed.

## Validation Commands

Backend:

```bash
npm --prefix akeed-backend run lint
npm --prefix akeed-backend run test
npm --prefix akeed-backend run build
```

Frontend:

```bash
npm --prefix akeed-frontend run lint
npm --prefix akeed-frontend exec tsc --noEmit
npm --prefix akeed-frontend run build
```

## Recommended Test Scenarios

| Scenario                                      | Expected result                                                                    |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| Dashboard loads with default date range       | Stats and verification list load for last 30 days.                                 |
| Change date range to "Today"                  | Stats and list re-fetch for current UTC day.                                       |
| Filter by "Confirmed" status                  | Only confirmed verifications appear in the list.                                   |
| Filter by "Awaiting response"                 | Verifications with sent, delivered, read, and no_reply statuses appear.            |
| Load more verifications                       | Next page appends to the existing list.                                            |
| Send test verification with valid phone       | Test order created, verification sent, list/stats refresh.                         |
| Send test verification with empty phone       | Client-side error: phone required.                                                 |
| Send test verification with invalid phone     | Server-side error: invalid phone number.                                           |
| Test verification when plan limit reached     | Returns `skipped: true` with reason.                                               |
| Cancel no-reply order                         | Provider cancellation accepted, verification marked merchant-canceled, list/stats refresh; asynchronous completion remains separate. |
| Cancel already-canceled no-reply order        | Returns success with `alreadyCanceled: true`.                                      |
| Cancel order with another status              | Returns 400: only no_reply and no_whatsapp verifications can be canceled.          |
| Settings: save valid settings                 | All fields saved, success banner shown, state re-synced from response.             |
| Settings: save with empty store name          | Client-side validation error, save blocked.                                        |
| Settings: follow-up delay >= escalation delay | Cross-field validation error on both delay fields.                                 |
| Settings: quiet hours enabled without times   | Validation error: start and end required.                                          |
| Settings: change template style               | Preview updates immediately, style persisted on save.                              |
| Settings: change billing plan                 | Redirects to Shopify billing confirmation.                                         |
| Dashboard with no verifications               | Empty state shown with test verification panel.                                    |
| Embedded mode tab navigation via URL          | `?tab=confirmation` opens the timing tab.                                          |
| Legacy route `/message-preview`               | Redirects to `/settings?tab=message`.                                              |
| Legacy route `/automation-settings`           | Redirects to `/settings?tab=timing`.                                                 |

### Cancellation contract

The list exposes per-row `capabilities` and optional `cancellation_operation`. Both dashboard domain hooks and skins honor merchant cancellation support and display pending/untracked provider state in English and Arabic. A row without capabilities is treated as Shopify; explicit unsupported capabilities suppress the action.

The cancellation POST returns `providerOperationId` and `operation` when known. The controller also returns `shopifyJobId` as the same reference; frontend consumers use the neutral shared response type. Local `status: canceled` does not prove remote completion. References are merged into verification metadata with the guarded local update and returned on idempotent repeats; rows without references remain unknown.
