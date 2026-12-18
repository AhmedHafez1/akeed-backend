# Onboarding And Billing Lifecycle

Last updated: 2026-10-01

## Purpose

This document explains the Akeed merchant onboarding and billing lifecycle from a business perspective. It covers the onboarding flow, billing plan activation, plan change behavior, usage tracking, billing period accounting, and the interaction between billing state and verification processing.

Prepaid merchants see money: their balance, costs and top-ups are in EGP. A message from the Akeed number costs EGP 1 and a message from the merchant's own number costs EGP 0.5 (see [Own-number billing](#own-number-billing)). One stored credit is one Akeed message and costs `STANDALONE_CREDIT_PRICE_MINOR` (EGP 1). Merchant APIs count in displayed credits, each half a stored credit (EGP 0.50), and the frontend turns them into money with `price.unitPriceMinor`; the credit summary also returns `balanceMinor` and the two message prices. `src/shared/billing/merchant-credits.ts` is the only place that converts between stored and displayed credits. Merchant APIs, usage emails and the import quote return displayed credits. Ledgers, reservations, purchases, gates, finance reports and staff adjustments stay in stored credits, and staff screens show the displayed value beside them.

Akeed has two billing models. **Shopify (embedded)** merchants subscribe to a monthly plan billed through Shopify, and this document describes that model in detail. **Standalone** merchants have no plan: they buy prepaid credits through Paymob, and one credit pays for one WhatsApp message. Standalone onboarding is described in [standalone-onboarding-v2.md](standalone-onboarding-v2.md), Paymob configuration in `ENVIRONMENT.md`, and staff procedures in `STANDALONE_BILLING_OPERATIONS_RUNBOOK.md`. Standalone merchants can also add orders by file; see `BULK_ORDER_IMPORT.md`.

**Top-up bonus.** A larger top-up earns bonus credits: 4% from EGP 500, 8% from EGP 1,000, 10% from EGP 2,000 and 12% from EGP 5,000, rounded down to whole stored credits. The tiers live in `src/modules/billing/top-up-bonus.policy.ts` and follow the money paid, not the credit count, and the credit summary returns them as `bonusTiers`. The bonus is fixed in `payment_purchases.bonus_quantity` when the checkout is created, so a later tier change never alters it. The single `purchase` ledger entry grants the paid credits and the bonus together. A full refund or a chargeback takes both back. A partial refund takes back the refunded credits plus the same share of the bonus, rounded down, and a later full refund takes the rest.

Onboarding, for a Shopify merchant, is the process they go through after installing the Akeed app. The merchant configures their store, selects a billing plan, and activates their subscription before verification processing begins. Billing controls whether Akeed can send WhatsApp verification messages by enforcing plan-level usage limits.

## Scope

In scope:

- Embedded onboarding setup flow (configuration and billing steps).
- Onboarding state management and resume logic.
- Billing plan definitions and pricing.
- Free plan (Starter) activation and one-time claim enforcement.
- Paid plan activation through Shopify recurring application charges.
- Billing callback handling and subscription confirmation.
- Plan change and upgrade behavior.
- Billing status lifecycle and subscription webhook sync.
- Usage tracking and billing period accounting.
- Billing entitlement checks that gate verification sends.
- Settings page billing tab for post-onboarding plan management.

Out of scope:

- Standalone credits, Paymob checkout and the standalone onboarding flow (see the documents above).
- COD order verification workflow mechanics (see `ORDER_CONFIRMATION_WORKFLOW.md`).
- Shopify OAuth install flow details (see future Identity doc).
- Dashboard KPIs and verification list UI (see future Merchant Operations doc).

## Onboarding States

| Status      | Meaning                                                             |
| ----------- | ------------------------------------------------------------------- |
| `pending`   | Integration exists but the merchant has not completed setup.        |
| `completed` | Merchant has finished configuration and billing. Processing begins. |

Transitions:

- `pending` → `completed`: Set when billing activation succeeds and all prerequisites are met (store name, default language, auto-verify toggle).
- `completed` is permanent for the integration lifetime. Revisiting the onboarding page redirects to the dashboard.

## Onboarding Flow

Shopify embedded onboarding saves quick setup, then offers the free test. A store without an entitled plan sees plan selection before the test or success screen. Other platforms keep their existing setup and prepaid-credit flows.

### Step 1 — Configuration

Fields collected:

| Field               | Required | Default                    | Notes                                             |
| ------------------- | -------- | -------------------------- | ------------------------------------------------- |
| Store name          | Yes      | Prefilled from Shopify API | Validated non-empty.                              |
| App language        | Yes      | Browser locale             | Switches UI locale immediately.                   |
| Default language    | Yes      | `auto`                     | WhatsApp template language (`auto`, `en`, `ar`).  |
| Auto-verify enabled | Yes      | `true`                     | Controls whether COD orders trigger verification. |

Behavior:

- Fields auto-save to the backend with a 1500ms debounce while on step 1.
- If the store name could not be prefilled from the Shopify API, a warning banner is shown.
- Submitting setup calls `POST /api/onboarding/setup`, saves configuration and attempts silent Starter activation or resumption of existing paid-through days.
- Validation: store name must be non-empty.

### Plan selection when required

If no plan is entitled after setup, the merchant chooses a plan using the same Shopify picker as the dashboard. Saving configuration does not imply that confirmations can send.

Behavior:

- Plans are fetched from `GET /api/onboarding/billing/plans`.
- The previous paid plan is selected when available; otherwise the cheapest paid plan is selected.
- Exhausted one-time Starter eligibility is explained. A cancelled paid plan is identified as ended, rather than displayed as current.
- Activating a paid plan creates a Shopify recurring application charge and redirects the merchant to the Shopify billing confirmation page.
- Activating the free Starter plan completes onboarding immediately without a Shopify redirect.
- On billing callback return, the backend verifies the charge status, activates the subscription, marks onboarding as completed, and redirects to the dashboard.
- "Choose later" opens the dashboard with a non-dismissible critical no-plan banner. The warning does not depend on held orders and combines with any capacity warning. Orders skipped for billing inactivity are reported separately from held orders, within the current installation and last 48 hours. Selecting a plan does not replay skipped orders.

### Resume Logic

When a merchant returns to the onboarding page mid-flow:

- If setup is incomplete, start with configuration.
- If setup is complete but a plan is required, show plan selection, including when the test was requested directly.
- With a plan, resume an unfinished test; after a confirmed or skipped test, open the dashboard.

### Sending availability and reinstall email

For Shopify only, `GET /api/onboarding/state`, the setup response and the state within `GET /api/settings` include `sendingAvailability`: availability and denial reason from the existing entitlement/capacity policy, effective billing status, current and previous plan, cancellation and paid-through dates, and recorded missed-order counts. It is a read-only snapshot, not a reservation or delivery guarantee. The Plan tab hides usage and renewal information from ended periods. Active paid-through periods retain their existing entitlement and usage.

Planless setup completion creates one `plan_required_notices` record per installation lifecycle in the same transaction as completion. A background worker uses the existing email port and the store's notification email, linking into Shopify Admin's localized Plan tab. Reads never create notices. Retries retain the same email envelope and idempotency key, use bounded attempts and stop before the provider's 24-hour replay window ends. A new plan or ended installation cancels unsent notices; failed, disabled and missing-recipient outcomes are recorded. Existing email configuration controls delivery. Notice envelopes are deleted with store data.

### Standalone onboarding

Standalone (Supabase) merchants use three calls, all shared with the embedded settings code. Screens, defaults and states: [standalone-onboarding-v2.md](standalone-onboarding-v2.md).

1. `PATCH /api/onboarding/settings` saves the "Your store" form: `storeName`, `merchantWhatsappPhone` (stored as E.164, `400 ONBOARDING_INVALID_PHONE`), `defaultLanguage`, `shippingCurrency` (the canonical currency list) and `timezone` (the curated `AUTOMATION_TIMEZONES` list; a standalone source has no store zone, so anything else is `400 SETTINGS_TIMEZONE_UNSUPPORTED`).
2. `POST /api/onboarding/test` sends the free test to the merchant's own WhatsApp. It works while onboarding is `pending`, reserves no plan usage and no credit, and prices the sample in the source's `shippingCurrency`. Without a saved number it returns `400 ONBOARDING_TEST_PHONE_MISSING`. `POST /api/onboarding/test/skip` records a skip. The state's `merchantWhatsappPhone` is the saved number only; `shopPhone` (the Shopify billing-address phone) is a separate prefill. In Settings, a test send with no saved number asks for it and saves it through `PATCH /api/settings` before sending. A Settings test also sends `language`, the language its preview shows, so the test is the message the merchant is looking at, with the saved style for that language; a language with no approved template is refused with `400 ONBOARDING_TEST_LANGUAGE_UNAVAILABLE`. Without `language` (the onboarding step) the test goes out in the language a send to the merchant's number resolves to.
3. `POST /api/onboarding/complete` marks onboarding `completed`. It is still blocked by `409 ONBOARDING_BLOCKED` for the existing reasons, including `account_suspended`. The backend does not require a confirmed or skipped test: the frontend calls it only after the test is confirmed, skipped, or Akeed's WhatsApp is unavailable.

The store name is prefilled from the organization name (the signup company name) when it is empty; an existing name is never overwritten.

A new standalone source is provisioned ready to send, so onboarding does not ask for confirmation rules: auto-verify on, first send immediate, one follow-up after 120 minutes, escalation after 840 minutes (12 hours after the follow-up), quiet hours off (22:00 to 09:00 in the store timezone once turned on), COD fallback on (`STANDALONE_SOURCE_DEFAULTS`).

### Connected sources

A source whose spoke registers a setup contributor (EasyOrders and WooCommerce) gets a `sourceSetup` block on the state: connection state, store, order defaults, Akeed sender status and blocked reasons. It finishes through the same `POST /api/onboarding/complete` as Standalone, after the free test. The state and settings stay readable after the merchant disconnects the source, and `GET /api/settings/source-health` reports its health. A WooCommerce source has no order defaults to choose: both are reported as null and neither blocks. Details are in [Integrations, Webhooks and Automation](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#easyorders-setup-health-and-disconnect) and, for WooCommerce, [its own section](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#woocommerce-setup-health-and-disconnect).

## Billing Plans

Plan definitions are in `src/shared/billing/billing-plan.ts`.

| Plan    | Plan ID    | Monthly price | Included confirmations | Billing type             |
| ------- | ---------- | ------------: | ---------------------: | ------------------------ |
| Starter | `starter`  |          `$0` |          `40` one-time | No Shopify charge        |
| Lite    | `lite`     |       `$3.99` |  `60` to `150` monthly by country | Shopify recurring charge |
| Basic   | `basic`    |       `$9.99` | `150` to `400` monthly by country | Shopify recurring charge |
| Pro     | `pro`      |      `$22.99` | `400` to `1500` monthly by country | Shopify recurring charge |
| Scale   | `business` |      `$49.99` | `1000` to `4000` monthly by country | Shopify recurring charge |

### Allowances by country

On Shopify, the paid plans' Akeed-number allowance depends on the store's country group, because Meta prices each utility message by the recipient's country. The table and the country lists live in `src/shared/billing/basic-allowance-countries.ts`; `resolvePeriodicPlanAllowances` in `src/shared/billing/billing-plan.ts` is the only resolver.

| Plan | Low-cost (EG, TR, IN, CO, MX, DZ, BR, IQ, US, LY) | Default (every other country) | Expensive (KW) |
| --- | ---: | ---: | ---: |
| Lite | 150 | 120 | 60 |
| Basic | 400 | 300 | 150 |
| Pro | 1,500 | 800 | 400 |
| Scale | 4,000 in DZ, CO, EG, IN, TR; 3,000 in BR, IQ, LY, MX, US | 2,000 | 1,000 |

The country is `integrations.allowance_country_code`, stamped once at the first plan activation from the merchant's WhatsApp number, else the shop country. Starter, the price and the own-number pool are the same everywhere. Sources that are not Shopify keep fixed allowances (Basic 300, Pro 1,000, Scale 2,500).

**Kept allowances.** A subscription activated before a change keeps a minimum for as long as it lasts: Basic 300 if activated before `ALLOWANCE_CHANGE_EFFECTIVE_AT`, Pro 1,000 and Scale 2,500 if activated before `PRO_SCALE_ALLOWANCE_EFFECTIVE_AT` (`ALLOWANCE_FLOORS` in `billing-plan.ts`). The minimum only raises the country figure, so a low-cost country still gets its higher allowance. It is read from `billing_activated_at`, which 30-day renewals do not move, so it survives every renewal. A new subscription re-stamps that date and gets the current figures: an upgrade, a downgrade, a resubscription after cancelling, and an early "Renew now" on the legacy Billing API. Moving a legacy subscriber to Shopify App Pricing on the same plan keeps the date.

Limits are computed on every send and written to `integration_monthly_usage.included_limit`; counters and period dates never change with the allowance. A change to the table therefore applies on the next send, with no migration. `scripts/preview-pro-scale-allowances.sql` is a read-only list of Pro and Scale stores with their current and new allowance.

Currency is configurable via `SHOPIFY_BILLING_CURRENCY` (default `USD`).
Test mode is enabled in non-production environments via `SHOPIFY_BILLING_TEST_MODE`.

## Billing Statuses

| Status         | Meaning                                                | Allows verification sends |
| -------------- | ------------------------------------------------------ | :-----------------------: |
| `active`       | Shopify subscription is active and paid.               |            Yes            |
| `not_required` | Billing bypassed (dev mode or custom app).             |            Yes            |
| `pending`      | Charge created but merchant has not confirmed.         |            No             |
| `declined`     | Merchant declined the Shopify billing prompt.          |            No             |
| `frozen`       | Shopify froze the subscription (e.g. payment failure). |            No             |
| `expired`      | Subscription expired without renewal.                  |            No             |
| `cancelled`    | Merchant or system canceled the subscription.          |            No             |
| `paid_through` | Paid days left after the subscription ended.           | Only while `paid_through_at` is in the future |
| `error`        | Billing initiation failed (e.g. Shopify API error).    |            No             |
| `null`         | No billing activity yet.                               |            No             |

Only `active`, `not_required` and a live `paid_through` allow verification sends. This is enforced by `isBillingStatusActive(status, paidThroughAt)` in `shared/utils/billing.util.ts`; a `paid_through` status without its date fails closed. Expiry is checked at read time, not by a job: once `paid_through_at` passes, `effectiveBillingStatus()` / `effectiveBillingStatusSql()` read the store as `cancelled` everywhere (entitlement, plans, onboarding state, admin health and lists, tips audiences), so the store is planless and is asked to subscribe, exactly as after a cancel. The stored row keeps `paid_through`.

### Paid plan replaced by a free subscription

When reconciliation finds a store's subscription cancelled but another one active, it holds the store unchanged (`shopify-subscription-reconcile.held`), so a paid plan change whose callback never ran does not block a paying store. If every active subscription is free (a zero recurring price and no other charge), the store has left its paid plan: an `active` paid store becomes `paid_through` with no subscription, and `paid_through_at` is the end of the 30-day period running when the free subscription was created (its first charge, if still in trial). Logged as `shopify-subscription-reconcile.moved-to-free`.

### Paid-through resume (uninstall and reinstall)

Shopify cancels the subscription on uninstall without credit. So a paid store keeps the days it already paid for:

- **At uninstall** (`IntegrationsRepository.markShopifyUninstalled`, rule in `shared/billing/paid-through.policy.ts`): on the first uninstall of an install, a paid plan (amount > 0) with a Shopify subscription and `billing_activated_at` that was active until the uninstall gets `paid_through_at` = the exact end of the 30-day period holding the uninstall (`getBillingPeriodEndAt`, same cycle math as `getBillingPeriodStart`). "Active until the uninstall" is `active`, or `cancelled` with `billing_canceled_at` at most 5 minutes before: Shopify's CANCELLED webhook can land before `app/uninstalled`. A merchant cancel or a freeze earlier earns nothing. A subscription still in its trial is paid only to its first charge. A date still in the future is never moved, so uninstall/reinstall loops cannot extend it.
- **At setup after reinstall** (`BillingService.activateStarterSilently`, before Starter): while `paid_through_at` is in the future the plan comes back as `paid_through`, with no subscription; `billing_plan_id`, `billing_activated_at` and the usage counters are untouched, so the store has exactly what it had left. Blocked orders are released (`capacityRecovery.request(orgId, 'plan_activated')`).
- **Subscribing during the period**: the Shopify subscription is created with `trialDays = ceil(days left)`, so the first charge comes after the paid days. Renewal is not offered (there is no live subscription). On approval: same plan keeps its period anchor and counters; another plan gets its fresh allowance now, with `billing_activated_at` set to Shopify's first charge (approval + trial days) so later periods line up with Shopify's charges. `paid_through_at` is cleared; no old subscription is cancelled (there is none).
- The resume only works inside the 48-hour retention window: the store's row, and its date, are deleted with the rest of its data.
- Staff can see "Paid through" on the admin store page and clear it (`POST /api/admin/stores/:id/paid-through/clear`, audited), e.g. after a manual refund. A store using it at that moment becomes `cancelled`.

## Billing Activation Flows

### Free Plan (Starter)

1. Frontend calls `POST /api/onboarding/billing` with `planId: 'starter'`.
2. The store needs a merchant WhatsApp number. Without one, a store that cannot resume its own Starter gets `400` `BILLING_FREE_PLAN_PHONE_REQUIRED`.
3. Backend inserts a claim into `billing_free_plan_claims` with the shop domain and a keyed hash of that number. If the store or the number has claimed before, the insert does nothing and the request returns `400` `BILLING_FREE_PLAN_ALREADY_CLAIMED` (unless the store resumes its own unused Starter).
4. The claim is a single insert, so two simultaneous claims cannot both succeed.
5. Cancel any existing Shopify subscription.
6. Set `billingPlanId = 'starter'`, `billingStatus = 'active'`, `shopifySubscriptionId = null`.
7. Reset monthly usage counters.
8. Mark onboarding as `completed`.
9. Return a redirect URL to the dashboard.
10. If any step after claim creation fails, the claim is rolled back.

### Paid Plan (New Activation)

1. Frontend calls `POST /api/onboarding/billing` with a paid `planId` and optional `host`.
2. Backend verifies billing prerequisites are met (store name, language, auto-verify set).
3. Backend creates a Shopify `appSubscriptionCreate` mutation via `StorePlatformPort`.
4. Backend stores `pendingBillingPlanId` but does NOT change `billingPlanId` or `billingStatus` yet.
5. Return `confirmationUrl` for Shopify billing approval page.
6. Merchant approves or declines on Shopify.
7. Shopify redirects to `GET /api/onboarding/billing/callback` with `shop`, `charge_id`, and optional `hmac`.

### Billing Callback

1. `ShopifyBillingCallbackValidationGuard` validates shop format and HMAC (when present).
2. `BillingCallbackRateLimitGuard` enforces rate limiting (30 requests per 60 seconds per shop).
3. Backend fetches the subscription status from Shopify via `getAppSubscriptionStatus`.
4. **If active:**
   - Cancel the previous subscription if one exists.
   - Promote `pendingBillingPlanId` to `billingPlanId`.
   - Set `billingStatus = 'active'`, record `billingActivatedAt`.
   - Reset usage counters for the new plan.
   - Mark onboarding as `completed` (if prerequisites are met).
   - Redirect to the app.
5. **If not active (declined, etc.):**
   - Clear `pendingBillingPlanId`.
   - If the merchant already has an active plan, preserve it.
   - If no active plan exists, write the declined/canceled status.
   - Redirect to the app (onboarding page shows recovery banner).

### Plan Change (Post-Onboarding)

Plan changes from the Settings billing tab follow the same paid-plan flow:

1. Same-plan guard: if the merchant selects their current active plan, return immediately. The exception is a renewal (`renew: true` on `POST /onboarding/billing`): buying the active recurring paid plan again goes through, with Shopify's `APPLY_IMMEDIATELY` replacement, so a new period starts on approval. Starter never renews.
2. New subscription is created on Shopify before modifying local state.
3. On callback approval, the old subscription is canceled and the new one is activated.
4. Usage counters are reset for the new billing period.
5. If the merchant declines the new plan, their existing plan stays active.

Shopify can deliver the old subscription’s cancellation before the renewal callback. Akeed records `plan_renewed` in that order when the callback confirms the exact same-plan replacement and arrives within two minutes of the first cancellation. Checkout evidence is recorded while the old subscription is active and cleared on a subsequent lapse, decline, or freeze. The event classification uses the existing billing-period reset flow.

### Development Bypass

When `SHOPIFY_BILLING_REQUIRED` is `false`:

- Paid plans activate immediately with `billingStatus = 'not_required'` and no Shopify charge.
- Custom app billing errors are silently skipped when `SHOPIFY_BILLING_SKIP_CUSTOM_APP_ERROR` is `true`.

## Usage Tracking

### Billing Period

Billing periods are 30-day rolling cycles starting from `billingActivatedAt`:

- Period start = `billingActivatedAt + (completedCycles × 30 days)`
- Period end = period start + 30 days
- If `billingActivatedAt` is not set (e.g. Starter plan), falls back to the 1st of the current UTC month.

### Usage Accounting

Usage is tracked in the `integration_monthly_usage` table:

| Field           | Purpose                                         |
| --------------- | ----------------------------------------------- |
| `consumedCount` | Number of currently billable WhatsApp sends this period. |
| `includedLimit` | Plan's included confirmations for this period.  |
| `blockedCount`  | Sends blocked because the limit was reached.    |
| `ownNumberConsumed` | Messages taken from the own-number pool this period. Its limit comes from the plan (`resolveOwnNumberIncludedVerifications`) and is never stored. |

Rules:

- Usage is reserved when a WhatsApp send is attempted, not when a verification row is created.
- Delayed initial sends consume only when the automation worker sends the message.
- Failed initial and follow-up sends release the usage reservation. Duplicate failure callbacks do not release it twice.
- An unknown provider outcome is refunded while it is shown as failed; if staff later proves acceptance, the original-period usage is restored.
- Follow-up messages consume from included monthly confirmations.
- When the limit is reached, new orders are kept at verification status `blocked` until the period renews or the merchant upgrades, then sent automatically (see [Orders blocked by capacity](ORDER_CONFIRMATION_WORKFLOW.md#orders-blocked-by-capacity)).
- Plan changes reset both pools together to start a fresh period.

### Entitlement Enforcement

The dispatch claim gates every WhatsApp send, in one transaction with the send's ledger row:

1. Resolve the plan and its included limit.
2. Compute the current billing period start.
3. Reserve usage through `PeriodicPlanAccounting.reserve`, which picks the pool from the claimed sender (see [Own-number billing](#own-number-billing)).
4. If the reservation succeeds, the send proceeds.
5. If no pool can pay, the send is refused with reason `plan_limit_reached` and the verification is set to `blocked`.
6. If the send fails after reservation, the usage is returned to the pool it came from.

`BillingEntitlementService` answers the read-side questions (is a slot available, what does the dashboard show) with the same pools.

### Own-number billing

A send from the merchant's own WhatsApp number costs less than one from the Akeed number. The cost and pool are decided by `src/shared/billing/own-number-billing.policy.ts` and recorded on the dispatch at claim time as `billing_pool` (`credits`, `akeed` or `own_number`) and `billing_cost`. Release, reversal, restore and duplicate receipts use those recorded values, never the sender. Dispatches claimed before these columns existed have them null and settle as one unit from the Akeed pool or one reserved credit.

| Send | Prepaid (Standalone, EasyOrders, WooCommerce) | Shopify plan |
| --- | --- | --- |
| Akeed number | EGP 1: one reserved stored credit | 1 from the Akeed pool |
| Merchant's number | EGP 0.5: half a stored credit, carried by the spare | 1 from the own-number pool; when that is empty and the number is healthy, 1 from the Akeed pool |
| Fallback to Akeed after an own-number attempt failed | EGP 1, like any Akeed-number send | 1 from the Akeed pool, like any Akeed-number send |
| Not enough left | Blocked | Blocked (the own-number pool never pays for an Akeed-number send) |

| Plan | Akeed messages | Own-number messages |
| --- | ---: | ---: |
| Starter (one-time) | 40 | 100 |
| Lite | 60 to 150 by country | none |
| Basic | 150 to 400 by country | 2,000 |
| Pro | 400 to 1,500 by country | unlimited (fair-use cap 30,000) |
| Scale | 1,000 to 4,000 by country | unlimited (fair-use cap 30,000) |

The plan id resolves the own-number pool and the plan with the store's country resolves the Akeed pool (`billing-plan.ts`, see [Allowances by country](#allowances-by-country)); the own-number pool is not a multiple of the Akeed pool. Both pools share the plan's 30-day period, and Starter's stay one-time. Every own-number pool is finite: Pro and Scale show theirs as unlimited, and past the hidden 30,000 cap sends draw from the Akeed pool. Meta bills the merchant separately for those messages.

**Prepaid spare credit.** A stored credit pays for two own-number sends. `credit_accounts.spare_credit` (0 or 1) holds the half already paid for. With no spare, an own-number send posts one stored credit as an `own_number_pack` ledger entry (−1) and leaves a spare; with a spare, it uses it and writes no ledger row. So the charge lands on the first of each two, and the balance always covers a send before it goes out. A failed or refused own-number send returns its credit as a spare, and a second return turns the two spares back into a stored credit through `own_number_pack_reversal` (+1). The dispatch's `billing_refunded_at` makes each return happen once. Own-number charges are taken at claim time and need no reservation, so acceptance moves nothing. Merchants see a pack as −2 credits and a pack reversal as +2, and the spare as one credit in their balance: displayed credits are `(posted_balance − held_credits) × 2 + spare_credit`.

**Gates before a claim.** Send readiness, import quotes, the hub and capacity recovery price the next send by its likely sender: the merchant's number when own-number sending is on and the connection is active and not degraded. The template is not checked there, so the claim still decides the real cost. On Shopify, the own-number pool only counts toward capacity, the dashboard and the plan usage alerts while that is true; otherwise merchants see the Akeed pool alone, as before. A prepaid account is not `depleted` while a spare pays for the next own-number send.

**Fallback charges.** The claim takes a `chargeRule` of `standard` (the default) or `fallback`. Merchant sender recovery passes `fallback` after returning the failed merchant charge; the rule authorizes the fallback dispatch and does not change its price. A fallback is an Akeed-number send: 2 displayed credits or 1 from the Akeed pool. It never takes own-number messages and never goes out for less. When the balance or the Akeed pool cannot pay, the claim refuses it (`INSUFFICIENT_CREDITS`, `CREDIT_DEBT_OUTSTANDING` or `plan_limit_reached`) and creates no fallback dispatch, and the order becomes a blocked order (see [Order confirmation workflow](ORDER_CONFIRMATION_WORKFLOW.md)). Own-number sends continue while their own pool or the D11 spillover allows. Dispatches recorded under the earlier rule (an own-number pool cost of up to 3, or a prepaid cost of 1 or 0) keep their recorded cost and settle by it. Delayed merchant retries retain one charge until acceptance or terminal settlement.

### Shipping messages

The Shipped message (dispatch kind `shipping_shipped`) is charged like a reminder: 1 message from the pool that pays for its sender, decided under the same usage-row lock as the charge. Nothing is held back for confirmations; the merchant already sees the low-allowance warnings.

- An own-number send uses the own-number pool, then the Akeed pool. An Akeed-number send, a fallback included, uses the Akeed pool only. This is the confirmation rule.
- A send is refused only when every pool that could pay is empty: `no_allowance`. It takes nothing, does not count as a blocked send, and is not retried or recovered.
- Shipping messages are Shopify only. A prepaid source refuses them before anything is held (`shipping_prepaid_unsupported`).
- Refunds, restores and own-number fallbacks follow the rules above: an own-number failure that falls back is charged once, on the Akeed pool.

## Usage Alerts

`UsageAlertService` (`modules/verification-core`) tells the merchant when sending capacity is running out. It runs after an accepted send, when an order is blocked and at the end of each recovery run. It never runs from a page load.

| Accounting | Levels | Sent once per |
| --- | --- | --- |
| Plan allowance (Shopify) | `80`, `95`, `100` percent of `includedLimit`, or of both pools together while the next send would use the merchant's number | Billing period (`cycle_key` is the period start; `one_time:<start>` for Starter) |
| Prepaid credits (standalone and connected stores) | `low` at or under `STANDALONE_LOW_BALANCE_THRESHOLD`, `depleted` under one stored credit unless a spare pays for the next own-number send | Incident: the open row blocks a repeat until the balance is back above the level and the row is resolved |

Each alert is a `usage_alerts` row, and its unique index is the dedupe: only the caller whose insert wins sends the email, so retries, duplicate events and parallel workers send nothing more. A jump past several levels records them all and emails only the highest. The email, in the store's message language (`auto` falls back to Arabic), gives the usage or credits left, the blocked-order count, the action (upgrade, buy credits, or the reset date) and a dashboard link. It goes through `EMAIL_PORT` (`ResendEmailAdapter`), once and without retry, with the alert id as the idempotency key. The result is stored in `email_status`: `sent`, `skipped` (email switched off, no recipient, or a lower level superseded) or `failed`. Alerts go to the store's own email when the platform reports one (Shopify's `shop.email`, saved as `integrations.notification_email`), otherwise to the organization owner's sign-in email. Configuration is in [ENVIRONMENT.md](ENVIRONMENT.md#usage-alerts-and-blocked-orders).

Capacity recovery is requested when a credit purchase is granted, when a new plan is activated (`BillingService.activateNewSubscription`), when a Shopify subscription update is active, and by the 10-minute sweep, which also notices an allowance reset.

## Subscription Webhook Sync

Shopify sends `app_subscriptions/update` webhooks when subscription status changes. Handled by `ShopifyBillingWebhookService`:

- Webhooks are HMAC-verified and deduplicated via `webhook_events`.
- A webhook only reports the status of the subscription in `shopifySubscriptionId`. Only the billing callback adopts a new subscription: a new subscription's webhook can arrive before the callback, and a free store has no subscription to match.
- Active status updates `billingStatus` and clears `billingCanceledAt`. Webhooks never change `billingActivatedAt`, which anchors the store's 30-day allowance periods. It moves only when a merchant activates a plan.
- Blocked statuses (`cancelled`, `declined`, `expired`, `frozen`) update billing fields and `billingCanceledAt` without changing installation state.
- Other statuses (`pending`, `accepted`) change nothing.
- `isActive` represents whether the Shopify app is installed. Only install and uninstall flows may change it; billing entitlement is controlled by `billingStatus`.
- Subscription updates for an uninstalled integration are acknowledged without mutating local installation or billing state.
- Uninstall still cancels local billing and clears `shopifySubscriptionId`, but keeps all store data for 48 hours (Shopify's rule). A reinstall in that window reactivates the same integration with its history; plan selection runs again. After 48 hours the store is deleted (see `INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md`, Uninstall Webhook).
- Non-current subscription webhooks are ignored, whatever their status, so a declined upgrade cannot disable the merchant's existing plan.
- An update that leaves the subscription active requests capacity recovery for the organization, so its blocked orders are sent.

## Backend Code Map

| Area                        | File                                                                        | Responsibility                                                                                |
| --------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Onboarding controller       | `modules/onboarding/onboarding.controller.ts`                               | Exposes state, settings update, billing initiation, and billing plans endpoints.              |
| Billing callback controller | `modules/onboarding/onboarding-billing-callback.controller.ts`              | Handles Shopify billing callback redirect with validation and rate limit guards.              |
| Settings controller         | `modules/onboarding/settings.controller.ts`                                 | Exposes settings GET/PATCH for the post-onboarding settings page.                             |
| Onboarding orchestrator     | `modules/onboarding/onboarding.service.ts`                                  | Coordinates state, billing, usage, and template settings retrieval.                           |
| State service               | `modules/onboarding/onboarding-state.service.ts`                            | Manages onboarding state, settings updates, cross-field validation, store name prefill.       |
| Billing service             | `modules/onboarding/billing.service.ts`                                     | Handles free/paid plan activation, callback processing, plan changes, subscription lifecycle. |
| Billing config              | `modules/onboarding/billing-config.service.ts`                              | Resolves plan definitions, environment-based billing settings.                                |
| Billing helpers             | `modules/onboarding/onboarding.service.helpers.ts`                          | Plan templates, billing period calculations, redirect URL builders.                           |
| Billing entitlement         | `modules/verification-core/billing-entitlement.service.ts`                  | Usage reservation and release for verification sends.                                         |
| Billing webhook handler     | `infrastructure/spokes/shopify/services/shopify-billing-webhook.service.ts` | Processes Shopify subscription status webhooks.                                               |
| Billing utility             | `shared/utils/billing.util.ts`                                              | `isBillingStatusActive()` — central check for active billing.                                 |
| Callback validation guard   | `infrastructure/spokes/shopify/guards/shopify-billing-callback-validation.guard.ts` | HMAC verification and parameter validation for billing callbacks.                             |
| Callback rate limit guard   | `shared/guards/billing-callback-rate-limit.guard.ts`                        | Per-shop rate limiting for billing callback requests.                                         |

## Frontend Code Map

| Area                  | File                                                              | Responsibility                                                            |
| --------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Onboarding page       | `app/[locale]/(embedded)/onboarding/page.tsx`                     | Renders the two-step onboarding wizard for embedded mode.                 |
| Coordinator hook      | `features/onboarding/hooks/useEmbeddedOnboarding.ts`              | Orchestrates init, settings, and billing sub-hooks.                       |
| Init hook             | `features/onboarding/hooks/useOnboardingInit.ts`                  | Fetches state and plans, resolves resume step, handles billing recovery.  |
| Settings hook         | `features/onboarding/hooks/useOnboardingSettings.ts`              | Step 1 form state, debounced auto-save, continue-to-billing transition.   |
| Billing hook          | `features/onboarding/hooks/useOnboardingBilling.ts`               | Plan selection, activation call, redirect handling.                       |
| Onboarding API        | `features/onboarding/api/onboardingApi.ts`                        | API wrappers for state, settings, billing, and plans endpoints.           |
| Embedded auth helpers | `features/onboarding/lib/embeddedAuth.ts`                         | Install check, token exchange, onboarding status caching, redirect logic. |
| Plan definitions      | `features/onboarding/model/onboarding.config.ts`                  | Plan display names and language option definitions.                       |
| Settings billing tab  | `features/settings/skins/embedded/SettingsEmbeddedTabbedSkin.tsx` | Post-onboarding plan management, usage display, plan change UI.           |
| Settings hook         | `features/settings/domain/useSettings.ts`                         | Loads billing state, plans, usage; handles plan change initiation.        |

## API Reference

| Method  | Endpoint                           | Auth                     | Purpose                                                    |
| ------- | ---------------------------------- | ------------------------ | ---------------------------------------------------------- |
| `GET`   | `/api/onboarding/state`            | `DualAuthGuard`          | Load onboarding state and settings.                        |
| `PATCH` | `/api/onboarding/settings`         | `DualAuthGuard`          | Update onboarding/merchant settings.                       |
| `GET`   | `/api/onboarding/billing/plans`    | `DualAuthGuard`          | Load available billing plans and free-plan claim status.   |
| `POST`  | `/api/onboarding/billing`          | `DualAuthGuard`          | Initiate billing activation for a selected plan.           |
| `GET`   | `/api/onboarding/billing/callback` | HMAC + rate limit guards | Handle Shopify billing callback redirect.                  |
| `GET`   | `/api/settings`                    | `DualAuthGuard`          | Load full settings response (state + billing + templates). |
| `PATCH` | `/api/settings`                    | `DualAuthGuard`          | Update settings (same payload as onboarding settings).     |

## Data Model Reference

### `integrations` (billing-related columns)

| Column                      | Type                                 | Purpose                                                              |
| --------------------------- | ------------------------------------ | -------------------------------------------------------------------- |
| `onboarding_status`         | enum `pending\|completed`            | Tracks whether onboarding is finished.                               |
| `billing_plan_id`           | enum `starter\|basic\|pro\|business` | Currently active billing plan.                                       |
| `pending_billing_plan_id`   | enum (same)                          | Plan awaiting Shopify approval during plan change.                   |
| `shopify_subscription_id`   | text                                 | Shopify GraphQL subscription ID for the active charge.               |
| `billing_status`            | text                                 | Current billing status (`active`, `declined`, etc.).                 |
| `billing_initiated_at`      | timestamptz                          | When billing was last initiated.                                     |
| `billing_activated_at`      | timestamptz                          | When the current subscription was activated. Anchors billing period. |
| `billing_canceled_at`       | timestamptz                          | When the subscription was canceled/declined.                         |
| `billing_status_updated_at` | timestamptz                          | Last time billing status changed.                                    |
| `paid_through_at`           | timestamptz                          | End of the paid period left at uninstall or a free switch; drives `paid_through`. |

### `integration_monthly_usage`

| Column           | Type    | Purpose                                        |
| ---------------- | ------- | ---------------------------------------------- |
| `org_id`         | uuid    | Organization ID.                               |
| `integration_id` | uuid    | Integration ID (FK to `integrations`).         |
| `period_start`   | date    | Start date of the 30-day billing period.       |
| `included_limit` | integer | Plan's included confirmations for this period. |
| `consumed_count` | integer | Number of sends consumed.                      |
| `blocked_count`  | integer | Number of sends blocked by limit.              |

Constraints:

- Unique on `(integration_id, period_start)` — one row per integration per billing period.
- `included_limit > 0`, `consumed_count >= 0`, `blocked_count >= 0`.

### `billing_free_plan_claims`

| Column          | Type        | Purpose                                  |
| --------------- | ----------- | ---------------------------------------- |
| `org_id`        | uuid        | Organization that claimed the free plan. |
| `platform_type` | text        | E-commerce platform (`shopify`, etc.).   |
| `shop_domain`   | text        | Store domain that claimed the plan.      |
| `phone_hash`    | text        | HMAC-SHA256 of the merchant's WhatsApp number digits under `FREE_PLAN_CLAIM_PHONE_KEY`; never the number. NULL for claims made without one. |
| `claimed_at`    | timestamptz | When the free plan was claimed.          |

Constraints:

- Unique on `(platform_type, shop_domain)` — one free plan claim per shop per platform, ever.
- Unique on `phone_hash` where it is set, across platforms — one free plan claim per merchant WhatsApp number, ever.
- The row outlives shop/redact with `org_id` set to NULL. It keeps only the store identity and the keyed hash, so it holds no readable personal data.

## Reliability And Safety

Idempotency:

- Free plan claims are enforced by a unique constraint; duplicate claims return `400`.
- Billing callbacks verify charge status from Shopify before activating.
- Subscription webhook deduplication uses `webhook_events` idempotency keys.
- Non-current subscription blocked-status webhooks are ignored to protect active plans.

Security:

- Billing callback HMAC is verified when present via `ShopifyBillingCallbackValidationGuard`.
- Billing callbacks are rate-limited (30 per 60 seconds per shop) via `BillingCallbackRateLimitGuard`.
- All onboarding/settings APIs require `DualAuthGuard` authentication.
- Shopify access tokens are never logged.

Error handling:

- Free plan claim creation failures trigger a rollback of the claim record.
- Failed subscription cancellation during plan change is logged but does not block the new plan activation.
- Custom app billing errors are silently bypassed when configured.
- Usage counter reset failures are logged but do not block plan activation.

## Known Business Decisions

- The Starter free plan can only be claimed once per shop domain and once per merchant WhatsApp number, ever. Reinstalling the app does not reset the claim, and a new store with the same number cannot claim it again. Changing the number after a claim does not create a new claim.
- Plan changes create a new Shopify subscription before canceling the old one, ensuring no gap in service.
- Declining a plan upgrade preserves the existing active plan.
- Usage counters reset on plan change so the merchant starts fresh on the new plan. Exceptions: resuming a paid-through plan, and subscribing to that same plan during it, keep the counters.
- A paid store that uninstalls keeps the days it paid for if it reinstalls inside the 48-hour window (`paid_through`); it is never charged twice for them.
- Billing periods are 30-day rolling cycles from activation, not calendar months.
- When billing is not required (dev mode), plans activate with status `not_required`.
- The `pendingBillingPlanId` pattern prevents local state corruption if the merchant declines a plan change.
- Onboarding completion requires all three prerequisites: store name, default language, and auto-verify toggle.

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

| Scenario                                          | Expected result                                                                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| First-time onboarding with Starter plan           | Onboarding completes, `billingStatus = 'active'`, free plan claim created, usage counters initialized.            |
| Second Starter claim for same shop                | Returns `400 Bad Request` — Starter can only be claimed once.                                                     |
| Starter claim on a new shop with a number that already claimed | Returns `400` `BILLING_FREE_PLAN_ALREADY_CLAIMED`; the picker shows Starter as used.                  |
| Starter claim with no merchant WhatsApp number    | Returns `400` `BILLING_FREE_PLAN_PHONE_REQUIRED`; no claim is created.                                            |
| Paid plan activation (merchant approves)          | Shopify charge confirmed, `billingPlanId` updated, `billingStatus = 'active'`, usage reset, onboarding completed. |
| Paid plan activation (merchant declines)          | `billingStatus = 'declined'`, `pendingBillingPlanId` cleared, onboarding stays pending.                           |
| Plan upgrade from Basic to Pro (approved)         | Old subscription canceled, new plan activated, usage counters reset.                                              |
| Plan upgrade declined                             | Existing Basic plan stays active and unmodified.                                                                  |
| Merchant returns to onboarding after decline      | Step 2 loads with declined recovery banner, merchant can retry.                                                   |
| Completed onboarding merchant visits onboarding   | Redirected to dashboard immediately.                                                                              |
| Shopify subscription webhook with `frozen` status | Installation remains active, `billingCanceledAt` is set, and verification sends are blocked by billing status.    |
| Shopify webhook for non-current subscription      | Ignored if status is blocked; does not affect current active plan.                                                |
| Usage limit reached                               | Next verification send returns `plan_limit_reached`, `blockedCount` increments.                                   |
| Plan change resets usage                          | `consumedCount` and `blockedCount` reset, new `includedLimit` applied.                                            |
| Settings page billing tab shows usage             | Displays `used / limit`, period dates, and warning banner at 80% and 95%.                                         |
| Missing store name during billing initiation      | Returns `400 Bad Request` with prerequisite error.                                                                |


## Per-message credit usage

Authenticated members can read `GET /api/billing/credits/usage?timeZone=Africa%2FCairo`. The timezone defaults to UTC and must be a named timezone; invalid input returns the existing billing validation code. The response is private and uncached.

The response includes `asOf`, `timeZone`, `monthStart`, `usedThisMonth`, a monthly `bySender` breakdown, and fourteen ordered `daily` buckets with displayed credits and sender breakdowns. Totals come from accepted prepaid dispatches and their actual recorded costs. Refunds restate the original send day. A send funded by the spare credit is counted even though it makes no ledger posting; a pack posting is never treated as two messages on its posting day. Legacy dispatches use their linked consumption and reversal evidence. If a relevant accepted legacy dispatch has no billing evidence, the endpoint returns 503 and the UI shows unavailable; it does not substitute a partial or estimated total. Billing-exempt tests and historical unlinked free service replies contribute no usage. New thank-yous from either sender are represented by their billing dispatch and counted once at the recorded sender cost. Partial and free fallbacks use their actual recorded cost.

Settings and onboarding usage also expose `pools.akeed` and `pools.ownNumber`, each containing used, limit, and remaining messages, while retaining the existing aggregate fields. These are accounting pools: a sender can draw from a different pool under the fallback and healthy-number spillover rules. Admin store responses carry the same separate pool figures, connection and last-sender facts, and displayed prepaid balances including the spare credit.
