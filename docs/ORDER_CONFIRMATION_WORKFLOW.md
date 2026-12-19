# Order Confirmation Workflow And Controls

Last updated: 2026-10-01

## Purpose

This document explains the Akeed cash-on-delivery order confirmation feature from a business perspective. It covers the order lifecycle, merchant controls, backend services, frontend screens, data model, API contracts, and operational behavior.

The feature verifies COD orders through WhatsApp before the merchant fulfills the order. Orders enter from three channels: the Shopify `orders-create` webhook, a manual order created in the Standalone dashboard (see `MANUAL_ORDER_CREATION.md`), and a CSV/XLSX bulk import (see `BULK_ORDER_IMPORT.md`). Every channel produces the same normalized order and follows the same lifecycle below. Customers can confirm or cancel from a WhatsApp template. If they do not reply, Akeed can escalate the order to `no_reply`. For Shopify orders it also tags the Shopify order, and the merchant can cancel the order from the Akeed dashboard.

Merchants can now choose branded confirmation template variants per language. Messages go out in Arabic, English, Urdu, Spanish, French and Turkish. The selected variants are used for both preview and actual sends.

## Scope

In scope:

- Shopify `orders-create` webhook ingestion.
- Standalone order ingestion: manual orders and CSV/XLSX bulk import.
- COD eligibility filtering.
- Auto-verification enable/disable control.
- Initial WhatsApp verification message.
- Optional delayed initial send.
- Optional follow-up message.
- Quiet-hours scheduling.
- No-reply escalation.
- Customer confirm/cancel replies.
- Shopify order tagging (Shopify source only; Standalone results stay in Akeed).
- Merchant cancellation for `no_reply` orders.
- Dashboard KPIs, filters, actions, and settings controls.
- Billing usage consumption for verification sends.

Out of scope:

- Creating Shopify orders before checkout submission.
- Automatically canceling Shopify orders on a customer cancel reply. The current customer cancel flow marks and tags the order, but does not call Shopify order cancellation.
- How an EasyOrders or WooCommerce order arrives and how its outcome is written back to the store. Both feed the same lifecycle described here; their ingestion and outcome synchronization are in [Integrations, Webhooks, And Automation](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#easyorders-connection).

## Lifecycle States

| Status      | Meaning                                                                            | Main writer                                         |
| ----------- | ---------------------------------------------------------------------------------- | --------------------------------------------------- |
| `pending`   | Verification record exists, but the first WhatsApp template has not been sent yet. | `VerificationHubService`                            |
| `sent`      | Initial WhatsApp verification template was sent successfully.                      | `VerificationMessageDispatchesRepository`           |
| `delivered` | Meta reported delivery for the current WhatsApp message id.                        | `WhatsAppWebhookService`                            |
| `read`      | Meta reported the message was read.                                                | `WhatsAppWebhookService`                            |
| `confirmed` | Customer pressed the confirm button.                                               | `WhatsAppWebhookService`                            |
| `awaiting_deposit` | The customer confirmed a COD order that asks for a deposit. It stays here through receipt review and the COD handoff, then becomes `confirmed`. See [Cash-on-delivery deposits](#cash-on-delivery-deposits). | `WhatsAppWebhookService`, `DepositWorkflowService` |
| `canceled`  | Customer canceled, merchant canceled after no reply, or Akeed canceled it automatically (`automatic_no_reply`). | `WhatsAppWebhookService`, `VerificationsService`, `AutoCancellationService` |
| `no_reply`  | Customer did not respond before the escalation job fired.                          | `VerificationAutomationProcessor`                   |
| `no_whatsapp` | The customer number cannot receive WhatsApp (Meta error 131026). The merchant calls the customer. | `WhatsAppWebhookService`, `VerificationSendService` |
| `blocked`   | The order arrived after the plan allowance or the prepaid credits ran out. Nothing was sent or charged; recovery sends it once capacity is back. | `VerificationHubService` |
| `on_hold`   | A possible duplicate: an earlier order of the same store has the same phone and total, created within 24 hours. Nothing was sent or charged; the merchant sends or cancels it. See [Possible duplicate orders](#possible-duplicate-orders). | `VerificationHubService`, `VerificationsService` |
| `failed`    | Initial send failed, or a blocked order waited longer than the age limit.          | `VerificationSendService`, `VerificationHubService`, `CapacityRecoveryService` |
| `expired`   | Reserved enum value for lifecycle compatibility.                                   | Not actively automated in this workflow             |

### Number WhatsApp cannot deliver to

Meta reports error `131026` when the customer number cannot receive WhatsApp messages: the number is not on WhatsApp, or its owner has not accepted the current terms or runs an outdated app. Meta does not say which, so a customer the merchant can chat with on WhatsApp can still land here; the merchant-facing copy therefore says WhatsApp could not deliver, not that the number is off WhatsApp. It usually arrives as a `failed` status webhook with `errors[0].code = 131026`, and sometimes as the synchronous error of the send call. `classifyDeliveryFailure` (`src/shared/verification/delivery-failure.policy.ts`) is the one place that recognizes it; every other code keeps the generic `failed` / `provider_delivery_failed` handling.

On either path the verification moves to `no_whatsapp`, with `no_whatsapp_at` (first report, never overwritten) and `delivery_error_code`:

- The update is guarded on `delivered_at IS NULL AND read_at IS NULL`, so a report that arrives after a delivery or read receipt leaves the row as it is.
- `no_whatsapp` is in `WEBHOOK_PROTECTED_STATUSES`, so a duplicate or late receipt matches no row. Only the write that made the transition triggers the follow-through.
- A report that beats the acceptance is parked in `provider_message_receipts` and applied when the acceptance is recorded; `scheduleFollowUpAndEscalation` then finds the row at `no_whatsapp` and runs the follow-through instead of scheduling.

The follow-through is `VerificationHubService.markNoWhatsApp`. It removes the delayed `follow-up-1` and `no-reply` jobs (`VerificationAutomationProducer.cancelPendingReminders`, best effort; `no_whatsapp` is also in `AUTOMATION_FINAL_STATUSES`, so a job that survives does nothing), clears `metadata.follow_up_due_at`, and dispatches `automatic_no_whatsapp_tagging`. Shopify adds the tag `Akeed: WhatsApp Undeliverable`; Standalone records it locally; EasyOrders and WooCommerce answer `unsupported`, as they do for no-reply tagging. It never throws.

Usage: the failed receipt returns the periodic-plan usage and reverses the prepaid credit exactly as for any undelivered message (once, never after a delivery). A synchronous 131026 resolves the dispatch as not accepted, which releases the usage or the credit hold in both accounting modes.

The merchant sees the row under the `no_whatsapp` tab and in `needs_action` (reason `no_whatsapp`). Manual confirmation and merchant cancellation are offered; retry is not, because a resend fails the same way. A merchant cancellation of a `no_whatsapp` row records `cancellation_source = merchant_no_whatsapp` (instead of `merchant_no_reply`) and cancels the order in the store the same way. Rows that were already `failed` with code 131026 before this status existed stay `failed`.

### Orders blocked by capacity

An eligible order that arrives after the plan allowance or the prepaid credits ran out is still created. Its verification is `blocked`, with `metadata.reason` set to `plan_limit_reached`, `INSUFFICIENT_CREDITS` or `CREDIT_DEBT_OUTSTANDING`. The same happens when the slot check or the dispatch ledger's claim refuses an initial send for capacity. Nothing is sent and no usage or credit is taken. No reminder or no-reply escalation is scheduled (`blocked` is in `AUTOMATION_FINAL_STATUSES`), so a blocked order is never treated as unanswered. A refusal for any other reason (suspended account, inactive subscription, auto-verify off) still skips the order. The onboarding test message is never blocked.

Recovery (`modules/capacity-recovery`) sends an organization's blocked orders, oldest first, once capacity is back. It is a job on the `capacity-recovery` queue, deduplicated per organization, requested:

- after a credit purchase is granted, once its transaction has committed;
- after a Shopify plan is activated, or an `app_subscriptions/update` reports the subscription active;
- by a sweep every 10 minutes for each organization with blocked orders. The sweep covers the allowance reset (a period has no reset event), staff credit adjustments and lost triggers.

`CapacityRecoveryService` checks each order again just before sending it:

1. **Age.** An order older than `BLOCKED_ORDER_MAX_AGE_HOURS` (default 24, counted from the order's creation) moves to `failed` with reason `capacity_block_stale` and the original reason in `metadata.blocked_reason`. It is not sent. It shows in needs-action as `send_failed`, where the merchant can retry, confirm or cancel it.
2. **Source.** A source that is gone, paused, not onboarded or refused by its entitlement keeps its orders blocked.
3. **Capacity.** When `hasAvailableSlot` says no, the run stops.
4. **Reopen.** `reopenRetryableInitialFailure` is a single status-guarded update. Only one worker wins it; the other skips the order. Recovery marks the order as handed over (`metadata.capacity_resumed_at`, with the reason it waited for in `metadata.blocked_reason`).
5. **Send.** `VerificationHubService.resumeInitialSend` takes the ordinary initial-send path (send delay, quiet hours) and the dispatch ledger, which claims usage or a credit hold once per message. If the send is refused for capacity anyway, the order is blocked again and the run stops.

If the send or the enqueue throws after the reopen, the order is blocked again at once and the job fails, so BullMQ retries it. If the process dies in between, the order is left `pending` with nothing to send it; each run, and the sweep, block such an order again once it has been handed over for 15 minutes with no live initial dispatch and no send scheduled later (`returnStrandedCapacityResumes`). A delayed initial send that already ran keeps its job id for days, so scheduling it again removes the finished job first (`VerificationAutomationProducer.enqueueInitialSend`); this also covers a merchant retry of a delayed send.

A run reads candidates 50 at a time past a cursor (creation time, then id), up to 10 pages, so orders that must wait for their source never hide newer ones that can be sent. When the pages run out with capacity left, the run enqueues a continuation that starts from its cursor, under its own deduplication id: the org's key is still held by the running job, and BullMQ would drop a second job under it. Two runs at once can neither send an order twice nor charge it twice. Rows that failed for capacity before `blocked` existed (`failed`, a capacity reason, never sent) are picked up the same way while they are within the age limit. The merchant can also retry a blocked order from the table; it goes through the same reopen.

The dashboard overview and confirmations list return the same `capacity` summary. Alongside the held count and displayed balance, `held_orders_state` reports `out_of_capacity` when the next eligible send cannot be paid for, `sending` when recovery can send a held order, and `waiting` when it cannot proceed for another reason. It is null when the count reaches zero. Both screens poll every five seconds while sending, and the banner offers a purchase only when out of capacity. Alert emails are described in [Onboarding and billing](ONBOARDING_AND_BILLING.md#usage-alerts).

**Limitation:** blocked-order recovery does not observe cancellations or fulfilments made in the store. An order cancelled there while it was blocked is still sent when capacity returns, unless it is past the age limit. That is why the limit is short. Only shipping notifications read store fulfilments, through Shopify `orders/updated` ([INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#order-update-webhook-shipping-notifications)).

### Possible duplicate orders

Before a new order takes capacity or is sent, `VerificationHubService.prepareVerification` asks `OrdersRepository.findPossibleDuplicateOf` for an earlier order of the same store (integration) with the same `customer_phone` and the same `total_price` (compared as numbers), created within `DUPLICATE_ORDER_WINDOW_HOURS` (24, `src/shared/verification/duplicate-order.policy.ts`). Test orders never match, and any earlier order counts, whatever its status. "Earlier" orders by creation time, then id, so of two orders arriving together only the later one is held. The lookup uses `idx_orders_integration_phone_created`.

On a match the verification is created at `on_hold` with `duplicate_of_order_id` and `metadata.reason = possible_duplicate`. Nothing is sent, no usage or credit is taken, and nothing is scheduled (`on_hold` is in `AUTOMATION_FINAL_STATUSES`). A redelivered event finds the existing row and leaves it held. The check runs for every source and has no setting. It is skipped for an explicit merchant send and for an import row (`duplicateReviewed` on the order), because the import check already compared the row with recent orders and the merchant chose to send it.

The order shows in needs-action with reason `possible_duplicate`, and `duplicate_of` (number, time and status of the earlier order). It stays held until the merchant decides:

- **Send confirmation**: `POST /api/verifications/:id/hold/release` (owner or admin). A status-guarded update moves it to `pending`, then `resumeInitialSend` takes the ordinary initial-send path, so the send delay, quiet hours, capacity (it may become `blocked`) and billing apply. If the hand-off throws, the row goes back to `on_hold` and the call answers `VERIFICATION_HOLD_RELEASE_FAILED`. A row no longer held answers `VERIFICATION_NOT_ON_HOLD`.
- **Cancel order**: `POST /api/verifications/:id/cancel`, as for an unanswered order. It records `cancellation_source = merchant_duplicate`.

An uninstall closes a held row as `failed` like any unsent one. `duplicate_of_order_id` is kept after the decision.

### Customer cancellation in Shopify

In Shopify settings, **When a customer cancels** defaults to **Tag the order**, which applies `Akeed: Canceled`. Stores that choose **Cancel in Shopify** also request cancellation when a customer's WhatsApp Cancel button or explicit reply is matched to the current order and Shopify shows that the COD order is still open, unpaid, and unfulfilled.

Akeed requests restocking and sends no refund. Confirmations shows the customer reply separately from the Shopify result and displays **Canceled in Shopify** only when Shopify reports the order canceled. A failed cancellation keeps the tag and shows its reason. Akeed checks uncertain submissions without repeating the cancellation. Switching back to tagging stops requests that have yet to be submitted. **Auto-cancel unanswered orders** has its own setting.

### Automatic cancellation of unanswered orders

A store may switch on `autoCancelEnabled` (off by default). An order that then reaches `no_reply` is canceled in its store, but only when the customer demonstrably had the chance to answer. The reason recorded is "No response after confirmation attempts" (`cancellation_source = automatic_no_reply`). It runs at the moment the order reaches `no_reply`, so the escalation delay is the deadline and there is no timing rule of its own; the escalation already waits for quiet hours to end. The switch needs `escalationEnabled`, and switching the escalation off switches it off too.

**Decision.** `VerificationAutomationProcessor.handleEscalateNoReply` calls `AutoCancellationService.scheduleAfterNoReply` only after its own `no_reply` write returned a row. The pure `evaluateAutoCancel` (`src/shared/verification/auto-cancel.policy.ts`) answers:

| Answer | When |
| --- | --- |
| `schedule` | The first dispatch has a delivery or read receipt; a reminder that was attempted has one too; no message ever came from the customer; the merchant did not exclude the order. Due at once. |
| `pause` | `initial_not_delivered`, `reminder_blocked` (`follow_up_skipped` / `follow_up_failed`: plan limit, credits, template, send failure), `reminder_not_delivered`. A paused row is re-checked by the sweep for 7 days, so a receipt that arrives late resumes it. Capacity is never a reason to cancel. |
| `skip` | The setting is off, a test order, excluded, or already answered or settled. A disabled store or a test order gets no row at all. |

**State.** One `verification_auto_cancellations` row per verification (unique `verification_id`): `scheduled | paused | in_progress | awaiting_platform | succeeded | failed | skipped | stopped`, with `reason`, `due_at`, `attempts`, `lease_until`, `provider_operation_id`, the restock and notify choices snapshotted at dispatch, `dispatched_at`, `completed_at` and `late_reply_at`. Every decision appends to `verification_auto_cancellation_events` (`actor_user_id` NULL is Akeed).

**Execution** (`auto-cancellation` queue, `AutoCancellationService.execute`). Every step runs under `withLockedVerification`: the verification row is locked first and the cancellation row second, on every path.

1. Claim: a due `scheduled` row, or an `in_progress` one whose 5-minute lease ran out. The rules are evaluated again; a rule that no longer holds stops or pauses the row. The claim sets `in_progress`, the lease and `attempts + 1`. A duplicate job finds the row claimed and exits.
2. Read the store: `CommerceOutcomeRegistryService.inspectForCancellation`. `already_canceled` counts as success with no second cancel. `not_cancellable` (`paid`, `fulfilled`, `fulfillment_in_progress`, `status_not_writable`, `order_not_found`) skips the row.
3. Mark the dispatch under the lock after one more check of the customer, the exclusion and the setting. After this mark nothing the customer or the merchant does changes the order.
4. Dispatch `automatic_no_reply_cancellation` with `cancellation: { restock, notifyCustomer, staffNote }`.
5. `applied` (WooCommerce and EasyOrders confirm by reading the order back; Standalone is local) finishes at once. Shopify's `orderCancel` returns a job: the row waits in `awaiting_platform` and the confirm job polls `job { done }`, then reads the order, and fails with `platform_confirmation_timeout` after 30 minutes. A retryable failure backs off 30s, 2m, 8m, 30m and fails after the fifth attempt; a permanent one fails at once.
6. Finish: one update guarded on `status = 'no_reply'` moves the verification to `canceled` with the automatic source and the operation in `metadata.commerceCancellation`; the row becomes `succeeded`; `merchant_cancellation_tagging` runs best effort. Nothing is marked canceled before the store shows it.

The sweep (every 5 minutes) enqueues due rows whose job was lost, resumes expired leases, polls `awaiting_platform` rows and re-checks paused ones.

**Customer messages.** Only an answer counts: a button tap, or typed text Akeed reads as a confirm or a cancel. Any other message (free text, media, a quote Akeed cannot match) is ignored: it neither flags the order nor stops its automatic cancellation. `WhatsAppWebhookService` records each answer against the order it names (`VerificationAutoCancellationsRepository.recordCustomerAnswer`). A `scheduled` or `paused` row stops (`customer_reply`) and the answer applies. On an `in_progress`, `awaiting_platform` or `succeeded` row the answer does not change the order's status; a confirm sets `late_reply_at`, a cancel changes nothing.

**Needs action.** `auto_cancel_failed`, and `late_reply_after_auto_cancel` (the customer confirmed after Akeed canceled the order). The merchant may still cancel a `no_reply` order with `auto_cancel_failed` by hand; the manual cancel answers `409 AUTO_CANCEL_ALREADY_IN_PROGRESS` while the automatic one is committed.

**Merchant controls.** `POST /api/verifications/:id/auto-cancel/exclude` and `/include` (owner or admin, idempotent, audited; unavailable once the verification is `no_reply`, confirmed, or canceled; `AUTO_CANCEL_ALREADY_IN_PROGRESS`, `AUTO_CANCEL_EXCLUDE_NOT_ALLOWED`). Switching the setting off stops every `scheduled` and `paused` row of the store (`feature_disabled`); switching it on again applies to orders that reach `no_reply` afterwards. The list item carries `auto_cancel: { state, scheduled_for, reason, excluded, late_reply }`, `projected` while the order is still waiting for the customer, and the capability `auto_cancel_exclusion`.

**Stores.** Shopify reads `cancelledAt`, `displayFinancialStatus` (only `PENDING`), `displayFulfillmentStatus` (only `UNFULFILLED`) and `closed`, and applies the restock and notify choices. WooCommerce cancels from `processing` or `on-hold` with no `date_paid`; EasyOrders from `pending`. Both follow the store's own stock and email settings and need their outcome-sync switch. Standalone records it in Akeed.

### Customer change requests (domain layer)

"Request a change" lets a customer who is waiting to confirm a COD order ask for a change instead of confirming or canceling. Akeed records the request, stops the no-reply automation and the merchant contacts the customer; Akeed never edits the order. Future messages carry the third button only after merchant opt-in and sender-specific approval/readiness checks. The switch `integrations.change_requests_enabled` defaults off. Versioned button handling and the billable service acknowledgement are described in [Customer change-request messaging](CHANGE_REQUEST_MESSAGING.md). The complete merchant controls, email and platform-marker workflow must be ready before production activation.

**Model.** A request is an attention task kept apart from the verification's outcome. The verification stays at its awaiting status (`sent`, `delivered`, `read`, `no_reply`, `no_whatsapp`), so it is not confirmed and not ready to ship. `verification_change_requests` holds one row per request: at most one `open` per verification (partial unique index) and one per verification and confirmation cycle. It is bound by composite tenant keys to the organization, source, order, verification and the outbound dispatch the customer answered, with the sender (`sender_kind`, `sender_phone_number_id`, `sender_connection_id`), the cycle, the provider event that opened it, and how, when and by whom it was resolved. `verification_change_request_events` is its append-only history (`opened`, `repeat_ignored`, `resolved`, `reconfirmation_requested`, `reconfirmation_scheduled`, `reconfirmation_failed`); a replayed provider event is recorded once. `verification_change_request_effects` is the outbox written in the same transaction as each transition (`customer_acknowledgment`, `merchant_email`, `platform_marker_set` on open; `platform_marker_clear` on resolution), consumed later by their own workers with a lease (`claimEffect` / `settleEffect`).

**Confirmation cycles.** `verifications.confirmation_cycle` and `verification_message_dispatches.confirmation_cycle` start at 1 for every existing row. A claim stamps the verification's current cycle on a new dispatch unless its caller names one. A successful updated confirmation moves the verification to the next cycle; buttons, dispatches and reminder or escalation jobs (`confirmationCycle` in the job payload; absent means 1) of an earlier cycle then change nothing.

**Opening** (`VerificationChangeRequestsRepository.open`, called through `ChangeRequestLifecycleService.openFromCustomer`). The store is read first, outside the transaction (`inspectForCancellation`): only `not_cancellable/fulfilled` is known shipped; a failed or unsupported read is unknown and does not block. Then, with the verification row locked first and the automatic cancellation second, as every writer here does:

| Check | Answer |
| --- | --- |
| The quoted message is an accepted `initial` or `follow_up` dispatch of the same verification, source and tenant | otherwise `message_mismatch`; a receiving tenant that is not the order's is `tenant_mismatch` |
| The sender that received the tap is the one that sent the message | otherwise `sender_mismatch` |
| The message's cycle is the current one | otherwise `stale_cycle` |
| A request is already open | `already_open`: no new row, effect or charge |
| Test order, merchant-canceled, not awaiting confirmation, automatic cancellation already reaching the store, known shipped | rejected with that reason |

A new request stops a `scheduled` or `paused` automatic cancellation (`stopped`, reason `change_requested`) in the same transaction; the queued reminder and escalation jobs are removed after the commit, best effort.

**Automation guards.** Each is checked when the work runs, so a job queued before the request does nothing:

- the escalation and reminder jobs skip with `change_request_open` (or `stale_confirmation_cycle`);
- the `no_reply` write itself carries `NOT EXISTS (open request)`;
- the reminder's dispatch claim locks the verification after the source and refuses with `change_request_open`;
- the automatic cancellation reads the open request in its locked snapshot and stops with `change_requested` at scheduling, at the claim and just before the store is asked.

An open request is the first `needs_action` reason (`change_requested`).

**Resolution.** Only an outcome closes a request; an order update or tag change never does (the order-update handlers do not write verifications).

| Event | Result |
| --- | --- |
| Customer Confirm or Cancel from the current cycle | The answer applies through the normal path; `resolveByCustomerAnswer` then closes the request as `customer_confirmed` / `customer_canceled`, also on a webhook retry. A button of a retired cycle is skipped (`stale_confirmation_cycle`). |
| Merchant confirms after contact | `resolveByMerchantConfirmation`: `confirmed`, `confirmation_source = merchant_manual`, closed as `merchant_confirmed` with the merchant as actor. |
| Merchant cancels after contact | `resolveByMerchantCancellation`, after the store accepted: `canceled`, `cancellation_source = merchant_change_request`, closed as `merchant_canceled`. |
| Updated confirmation not sent | `recordReconfirmationFailure`: the request stays open, the automation stays stopped, and `reconfirmation_state = failed` with the reason in `last_reconfirmation_error`. |
| Updated confirmation accepted | `completeReconfirmationInTx(expectedCycle)`, run by the dispatch ledger in the transaction that records the acceptance: next cycle, `sent`, the new `wa_message_id`, the previous cycle's receipts, reminder and escalation state cleared, a non-committed automatic cancellation removed, closed as `reconfirmation_sent` with the merchant who asked as actor. A second or stale call changes nothing. |

A merchant command on a request the customer settled first answers `already_resolved`; other refusals are `no_open_request`, `request_mismatch`, `stale_cycle`, `not_awaiting_confirmation`, `auto_cancel_committed`. Merchant commands are scoped by `orgId` and need the owner or admin role. Sending the outcome to the store and the customer is the caller's job after the commit.

Tests: `test/change-requests.contract-spec.ts` (`npm run test:contract:change-requests`, PostgreSQL via `E01_TEST_DATABASE_URL`) and the unit specs next to each file.

### Merchant handling of a change request

The merchant settles an open request from the dashboard with one of three outcomes; there is no generic "resolved" action, no editing form and no inbox. Every endpoint is under `/api/verifications/:id/change-request`, scoped by the caller's organization, and every write needs the owner or admin role. Each write names the `changeRequestId` the page showed, so an action on a page that went stale is refused with the coded 409s above (`CHANGE_REQUEST_ALREADY_RESOLVED` carries the outcome that won and the verification's status) instead of overwriting a newer outcome.

| Action | Path |
| --- | --- |
| Confirmed after contacting customer | `confirmAfterContact`, then `finalizeVerification(confirmed)`: the store hears it exactly as it hears a manual confirmation, by the merchant's outcome-sync settings. |
| Cancelled after contacting customer | The store is asked first through the merchant cancel action (`merchant_no_reply_cancellation`, the same restock and store rules as the dashboard's Cancel order); only once it accepted is the order recorded `canceled` (`merchant_change_request`) and the request closed, then tagged with `merchant_cancellation_tagging`. A store refusal records nothing. |
| Send updated confirmation | Queued; see below. |

The dashboard's open requests come from the `change_requested` needs-action reason and the `change_requested` confirmations tab (an open request exists). List rows and needs-action items carry `change_request`: when it opened, its cycle, the customer acknowledgment's outcome (`done`, `skipped` with `skipped_no_allowance`, `failed`, pending) and the updated confirmation's state.

**Updated confirmation.** `ChangeRequestReconfirmationService`:

1. Asking records an attempt on the request (`reconfirmation_state = requested`, `reconfirmation_attempt + 1`, who and when). A click while an attempt is `requested`, `scheduled` or `sending` joins it. One `verification.change_request_reconfirmation` job per attempt, never retried by the queue.
2. The job does nothing unless its attempt is still the request's current one. Inside quiet hours it moves to `scheduled` and waits for the window to end, as any confirmation does; only the customer acknowledgment bypasses quiet hours.
3. `beginReconfirmationSend` takes the attempt to `sending` (one worker only). The store is read for shipping evidence: a fulfilled or canceled order is `order_not_eligible`.
4. The order's current details are read through `CURRENT_ORDER_SOURCES` (one source per platform, bound in `app.module.ts`): Shopify through a read-only Admin GraphQL order query restated for the webhook normalizer (current quantities and total after an order edit), WooCommerce and EasyOrders with their stored keys through their own normalizers, standalone from Akeed's order record, which is its source of truth. A failed read is `order_source_unavailable` or `order_not_found`, and nothing is sent: stored details are never sent as current ones. Otherwise the order's message details (phone, name, total, currency, items, address) are refreshed; its identity, number and stored payload stay.
5. The message goes through `VerificationSendService.sendInitial` with `confirmationCycle = cycle + 1`: the same template selection, three-button readiness, sender choice, claim, charge and own-number recovery as a first confirmation. It is a new `initial` dispatch of the next cycle.
6. Until the provider accepts it nothing about it is written onto the verification: failures, receipts and late outcomes are projected only onto a verification in the dispatch's own cycle. Its acceptance commits the next cycle and closes the request in one transaction, on every acceptance path (direct, own-number recovery, staff resolution). The service then clears the earlier cycle's reminder and no-reply jobs and schedules the new cycle's normal ones.
7. A refusal (`no_allowance`, `sending_failed`, `template_unavailable`, `provider_outcome_unknown`, `sending_unavailable`) records `failed` with that code; the request stays open, the automation stays stopped and the old buttons stay valid. The merchant may ask again.

If the customer or the merchant settles the request before the acceptance, the accepted message changes nothing: its cycle never starts and its buttons are refused as stale.

**Dispatch ledger.** `dispatch_one_active_generation` is per verification, kind and cycle. A cycle-targeted claim (an updated confirmation or an acknowledgment) has its own row per cycle and takes the next free generation of its kind. The `guard_dispatch_generation` trigger keeps every retry rule within a cycle (a new generation only after a confirmed, released failure) and admits the first message of the current or next cycle once.

Tests: `test/change-request-reconfirmation.contract-spec.ts` (`scripts/test-change-request-reconfirmation-contract.ps1`, disposable PostgreSQL via `E045_TEST_DATABASE_URL`) and the unit specs next to each service and source.

### Held orders (bulk import)

A bulk import creates its orders **held** before any verification exists. A held order has no verification row and no message, and it is invisible to dispatch and reconciliation until the merchant starts the import. The dashboard shows these pre-verification stages next to the lifecycle statuses above:

| Stage | Meaning |
| ----- | ------- |
| `awaiting_start` | Imported and held. Nothing has been sent. |
| `queued` | The import is releasing and this order is waiting for its turn (paced release). |
| `sending` | The order was released and is being dispatched. |
| `not_started` | The start window passed, or the import was stopped; the order was withdrawn without a message or charge. |

Once released, an imported order is indistinguishable from any other order: the same eligibility, quiet hours, follow-up, no-reply, credit and retry rules apply. See `BULK_ORDER_IMPORT.md`.

### The `pending` invariant

> A verification may hold `pending` **only** while no message has been accepted by the
> provider. Once an accepted dispatch with a `provider_message_id` exists, the row is at
> least `sent`.

`verification_message_dispatches` is the source of truth for *"did we message this
customer"*; `verifications.status` is a projection of it and must never contradict it.
This matters more than the other statuses because `pending` is a claim the merchant acts
on — it says nobody has been contacted, so a merchant who sees it phones the customer
themselves or holds a shippable COD order. It also feeds the `pending` KPI and the reply
and confirmation rates, so a wrong `pending` makes the product under-report its own
results while a message quota has already been billed.

Three rules keep the projection honest, and changes near the send path must preserve them:

- `markAccepted` projects on **every** accepted path, including a dispatch already in
  `accepted` state. It used to return early there, which permanently froze any row whose
  projection had been missed — those rows are never re-sent, so nothing else could reach
  them. The repair is idempotent and only ever raises a floor (`sentFloor`), so it cannot
  drag a `delivered`/`read` row backwards or disturb a terminal one.
- `VerificationSendService` treats an `undefined` return from `markAccepted` as a failure,
  not a send. That return means the projection did not run, so the row would keep both
  `pending` and a null `wa_message_id` — and the null id then silently breaks the delivery
  and read webhooks, which resolve against it.
- An accepted **follow-up** also carries the `sent` floor, and its delivery/read receipts
  advance the verification like any other. The terminal guard in
  `VerificationsRepository.updateStatus` is what protects a verification the customer
  already answered; dropping follow-up receipts entirely just discarded real evidence.

Migration `0029_repair_verification_status_from_dispatch_ledger.sql` restored the
invariant for rows that had already drifted, advancing each to the furthest state its
ledger row can prove (`read` > `delivered` > `sent`) and backfilling the timestamps and
`wa_message_id` with `COALESCE`. `verifications.status` is now `NOT NULL`, so the read
path no longer has a `?? 'pending'` fallback presenting "unknown" as "not sent yet".

Protected behavior:

- Terminal statuses `confirmed` and `canceled` are not overwritten by later status webhooks.
- `no_reply` is protected from late delivery/read/failed webhooks.
- A customer reply can still override `no_reply` if the merchant has not already canceled the order.
- `no_whatsapp` is protected the same way as `no_reply`: later delivery/read/failed webhooks and the escalation job leave it alone, and a customer reply still overrides it.
- If `merchantCanceledAt` is set, later customer replies are ignored.

Terminal protection is enforced at every writer, not only in
`VerificationsRepository.updateStatus`:

- `VerificationMessageDispatchesRepository` projects provider acceptance and
  rejection through a SQL `CASE` that preserves an existing terminal status. The
  send facts (`wa_message_id`, `last_sent_at`, `attempts`) are still recorded,
  because the message really was sent. This matters most for the admin
  `outcome_unknown` resolution path, which can run long after a customer replied.
- `VerificationsRepository.updateByIdForOrg` applies the terminal guard whenever
  the payload changes `status`.
- The dashboard lifecycle projection resolves `confirmed`/`canceled` ahead of
  `review_required` and `blocked`, so a settled order is never displayed as
  needing attention.

Shared vocabulary for these rules lives in
`src/shared/verification/verification-lifecycle.ts`.

### Which template a send carried

Each dispatch records the template it carried, so staff can compare
styles and tell what a customer actually received.

| Column on `verification_message_dispatches` | Holds |
| --- | --- |
| `template_variant_key` | The store's style and the resolved language, for example `ar.egyptian` |
| `template_purpose` | `initial`, `reminder`, or `test` when the order is a test order |
| `meta_template_name`, `meta_language_code` | The provider's template name and language code as sent, for example `akeed_cod_verification_direct_eg` and `ar_EG` |
| `resolved_language` | `ar`, `en`, `ur`, `es` or `fr`: the language the send resolved to, never the store's `auto` |
| `template_fallback_reason`, `template_skipped_key` | Why the store's stored choice was not the template sent (`key_unknown`, `key_inactive`, `wrong_language`, `not_approved`, `reminder_unavailable`, `auto_style_unavailable`; `order_details_missing` when the chosen template shows items or an address the order does not have), and that stored key. NULL when the choice was sent or the store had none |

- **Selected before the claim.** `selectTemplateForSend`
  (`src/shared/messaging/template-selector.ts`) picks the template from the
  template registry, the store's settings and the customer's number, and the
  claim writes it. A send whose outcome is never learned, or that the provider
  rejects, still says which template it carried.
- **From the registry.** Templates are rows of `whatsapp_templates`,
  read through `TEMPLATE_REGISTRY_PORT` (a 60-second in-memory copy). A store
  holds the registry key of its style for each language in
  `integrations.cod_template_{ar,en,ur,es,fr}_key`, for example
  `cod_confirm.ar.egyptian`. Only an active template is sent.
  - A stored key that is unknown, inactive or written for the other language
    falls back to the language default. The fallback is logged as
    `sendOnce.templateFallback` with the stored key and the reason
    (`key_unknown`, `key_inactive`, `wrong_language`), and recorded on the
    dispatch.
  - With no sendable default for the language, nothing is sent: the send returns
    `skipped` with `template_unavailable` before the dispatch is claimed, so no
    usage is reserved, and `sendOnce.templateSelection` is logged as an error.
    It never falls back to the other language. A skipped first
    send marks the verification `failed` with reason `template_unavailable`
    (retryable once a template is back), and a skipped reminder records
    `follow_up_skipped: template_unavailable`.
  - A store with no key is read from the variant columns
    `cod_template_ar_variant` / `cod_template_en_variant`, and a settings
    write sets both the key and the variant column.
  - **Guardrail.** With `WHATSAPP_TEMPLATE_GUARDRAIL_ENABLED=true`
    and the environment synced from Meta at least once, a template is sent
    only when it is active **and** approved at Meta. A selection Meta has not
    approved (paused, rejected, disabled, missing, unknown, and so on) falls
    back to the language default with reason `not_approved`; the default must
    pass the same test. The reminder resolves its template again at send time,
    so a template paused after the first send falls back or skips. Before the
    first sync, and with the switch off, only `is_active` counts. A template
    Meta re-categorized stays sendable and raises a staff alert. See
    [Template sync, status webhooks and the send guardrail](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#template-sync-status-webhooks-and-the-send-guardrail).
- **Confirmed at acceptance.** The messaging adapter is handed that selection and
  answers with what it sent. The acceptance transaction stamps the answer on the
  dispatch and, in the same statement that stores `wa_message_id`, writes the
  name and language code to `verifications.template_name` and `language_code`.
  Those two columns always describe the message `wa_message_id` points at, and
  are NULL until a send is accepted.
- **No placeholders.** `template_name` and `language_code` on a new dispatch hold
  the same provider name and code, never a placeholder such as
  `cod_verification` or `auto`.
- **Old rows.** Rows from before migration `0053_dispatch_template_identity.sql`
  keep the five columns NULL and are reported as "not recorded". They are never
  backfilled.

Staff read the result at
`GET /api/admin/templates/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD`, across every
store and source. Add `include_test=true` to count test sends.

- For each template and language it returns the sends accepted in the range (in
  total and by purpose), how many were delivered and read, and the customer
  confirmations, customer cancellations and no-replies.
- An outcome is counted once, for the latest send accepted at or before it, so a
  reply after a reminder counts for the reminder. A merchant's own confirmation
  or cancellation is not a reply and is not counted.
- Both dates are UTC days, both included, and at most 92 days apart. A bad range
  answers `400 ADMIN_TEMPLATE_METRICS_RANGE_INVALID`.
- Sends without a recorded template are returned apart, under `not_recorded`.

### Merchant sender recovery

Merchant HTTP attempts are recorded separately from the logical dispatch, including each claim, connection generation, provider message ID and result. Retries retain the original charge. A failed merchant attempt is settled and refunded before one new Akeed dispatch generation is claimed with the fallback charge rule. The fallback costs what any Akeed-number send costs and never creates debt. Duplicate jobs and receipts cannot create another fallback generation.

Synchronous immediate fallback continues in the sending job. Failed receipts queue `verification.sender_retry` or `verification.sender_fallback`; a one-minute sweep restores missed queue handoffs and reconciles expired merchant claims. Closed verifications stop recovery. Pending recovery pauses reminder and no-reply work; successful replacement acceptance restarts the remaining automation from that acceptance time. Scheduling has its own durable handoff so a worker crash cannot lose it.

A fallback that the Akeed pool or the balance cannot pay is refused like any other send. The recovery ends without a send or a charge, and no fallback dispatch is created. An initial message that never went out makes the verification `blocked` with the capacity reason (`plan_limit_reached`, `INSUFFICIENT_CREDITS` or `CREDIT_DEBT_OUTSTANDING`), the same blocked order as one that arrived after the limit. Capacity recovery then sends it once capacity returns (renewal, an upgrade or a credit purchase) while the order is within `BLOCKED_ORDER_MAX_AGE_HOURS`, and otherwise moves it to needs-action. A refused reminder fallback simply ends, as a reminder refused at the limit does. Ending a refused fallback again changes nothing.

A merchant send with no clear provider result is refunded and superseded by Akeed. A late merchant acceptance or failure remains in the attempt audit without restoring its charge or changing the replacement message. A known accepted message whose bookkeeping failed stays on the acceptance-repair path. Shared-sender ambiguous outcomes and staff resolution retain their existing behavior.

### Which sender a send used

Each confirmation, reminder and onboarding test selects its template, resolves its sender, then claims its dispatch before contacting the provider. With own-number sending disabled, the resolver returns Akeed without reading connections or merchant template statuses. When enabled, a merchant connection must be active and not degraded, and the exact selected text template and language must be approved as UTILITY in that account. Otherwise the first failing check records why Akeed was selected.

The dispatch records `sender_kind`, `sender_connection_id`, `sender_phone_number_id` and `sender_reason` before sending. A reclaimed attempt retains that sender and phone snapshot; a new message resolves afresh. Merchant sends omit the logo image header, use the connection's strictly decrypted business token and have a 15-second deadline. Turning sending off also stops already-claimed merchant retries before HTTP. Missing credentials, a replaced number or a connection/template no longer ready refuses the attempt without silently changing its sender. Merchant failures follow a sender-specific policy: recipient faults stop, transient coded faults receive two durable delayed retries (30 seconds, then 120 seconds), and eligible failures fall back to Akeed. Shared-sender failure handling is unchanged.

Test orders sent through the billing-exempt onboarding path still resolve their sender and reserve no usage or credit. Every other send is charged by its claimed sender and records `billing_pool` and `billing_cost` in the same claim: a send from the merchant's number costs 1 displayed credit or one own-number plan message, as described in [Own-number billing](ONBOARDING_AND_BILLING.md#own-number-billing). Akeed-number acknowledgments and nudges record shared sender metadata with reason `service_message`. Merchant-number thank-yous use the receiving connection and its preference, without a billing dispatch or Akeed fallback. Historical sender metadata remains null rather than being inferred. Setup ends in `verifying`; only a health check reporting aggregate `AVAILABLE` activates the connection. Sending still requires its independent deployment switch.

### Customer-message improvements

Seven improvements, each behind its own switch and all off by default (see
[`ENVIRONMENT.md`](ENVIRONMENT.md#customer-message-improvements)).
With every switch off, the Meta payload is the one the characterization
suite pins.

- **Reminder template.** The follow-up sends the store's chosen
  `cod_reminder` template for the resolved language
  (`integrations.cod_reminder_ar_key`, `cod_reminder_en_key`). No reminder
  chosen: the follow-up sends the first-send template. A chosen
  reminder that cannot be sent falls back to the language's reminder default,
  then to the first-send template with `reminder_unavailable`. A reminder is
  never skipped only because no reminder template exists. The dispatch is
  still recorded with purpose `reminder`.
- **Arabic style by country.** A store with
  `integrations.cod_template_ar_auto = true` sends Arabic customers the
  Egyptian style for `+20`, the Gulf style for `+966`, `+971`, `+973`, `+974`,
  `+965`, `+968`, and the standard style for every other Arabic code
  (`src/shared/messaging/arabic-style.ts`). A style that cannot be sent falls
  back to the Arabic default with `auto_style_unavailable`. A store on `auto`
  with a reminder chosen gets the reminder of the same mapped style.
- **Name fallbacks.** A missing customer or store name is filled from the
  `fallback_customer_name` / `fallback_store_name` texts of the send's language
  (`whatsapp_message_texts`), never "Akeed". A missing text keeps the built-in
  word (`Customer`, `Akeed Store`) and logs `sendOnce.localizedFallback` with `message_text_unavailable`.
- **Amount.** `total` is written per language and currency
  (`src/shared/messaging/message-values.ts`): `1,250.00 ج.م` in Arabic,
  `EGP 1,250.00` in English, minor units always shown, Western digits, never
  rounded. No currency: the number alone. A value that is not a plain decimal
  is sent as stored.

  | Currency | Arabic | English |
  | --- | --- | --- |
  | EGP, SAR, AED, QAR | `1,250.00 ج.م`, `ر.س`, `د.إ`, `ر.ق` | `EGP 1,250.00` |
  | KWD, BHD, OMR (3 decimals) | `1,250.000 د.ك`, `د.ب`, `ر.ع` | `KWD 1,250.000` |
  | USD | `1,250.00 $` | `USD 1,250.00` |
  | Unknown code, for example XYZ | `1,250.00 XYZ` | `XYZ 1,250.00` |

- **Acknowledgment and nudge.** Free-form texts, sent once and never
  retried, after the verification's outcome is final: Meta does not document
  what a retried free-form send does, so each is best effort. The webhook only queues them on the
  `verification-automation` queue (`verification.acknowledgment`,
  `verification.unresolved_reply_nudge`, one attempt each);
  `CustomerReplyFollowUpService` (`src/modules/verification-replies/`) sends
  through `MessagingPort.sendFreeFormText`.
  - The acknowledgment follows a customer confirm or cancel (button or a
    recognized typed answer) that changed the row. Never after a merchant
    cancellation, an automatic `no_reply` or a test order. On Akeed's number, both the global
    switch and the merchant’s **Settings › Message › Thank-you messages**
    opt-in must be enabled; every store starts off. The worker rechecks the
    current preference and reserves normal message capacity before sending.
  - On a merchant's number, the acknowledgment follows that connection's
    `thank_you_enabled` preference (default on), independently of the global
    acknowledgment switch and the integration's paid opt-in. The receiving
    phone, connection and signup generation travel with the job. Sending
    requires the own-number sending switch and the same active, healthy
    connection; a disconnect, replacement or disabled preference stops it.
    Credentials are checked again immediately before HTTP. It uses no Akeed
    credits or plan capacity, and never falls back to Akeed.
  - The nudge follows a typed reply that quotes (`context.id`) an open
    verification's message, by `wa_message_id` or by the dispatch that sent
    it, and reads as no answer. The reply is stored in
    `verification_reply_events` without its text. Without `context.id` nothing
    is stored or sent. The verification still runs out to `no_reply` if the
    customer never taps a button. Unrecognized typed replies received on
    merchant numbers do not trigger nudges.
  - One row per verification and kind in `verification_service_messages`,
    claimed before the send, so a replay or a crash never sends twice. Outside
    the 24-hour window, or when Meta answers 131047, the row is `skipped`
    (`outside_window`, `window_closed`); a missing text is `text_unavailable`.
    The text is the one for the language and dialect of the latest accepted
    send, else the language's `default` text.
  - A paid acknowledgment receipt settles its billing dispatch and records the
    service-message result, without changing the order’s outcome. A delivery
    receipt for a nudge, merchant-number acknowledgment or historical free acknowledgment touches only its own row; a
    `failed` receipt marks it `failed` (`delivery_failed`).
- **Preview.** The settings response carries `template.messages` and
  `message` on each style, and the onboarding test carries `message`: lines of
  text and variable segments plus button labels. With
  `WHATSAPP_SNAPSHOT_PREVIEW_ENABLED` on they are read from the template text
  Meta returned at the last sync; otherwise from the stored preview. The
  response still carries the four-block `preview`/`previews` keys; the
  frontend reads only the neutral message.

### Shipping notifications

One informational **Shipped** message per order, for Shopify stores that switched shipping notifications on (`SHIPPING_NOTIFICATIONS_ENABLED` and the store's own switch).

- **Trigger.** A Shopify `orders/updated` event with a fulfillment, or with a newly present tag from the store's list, records one `verification_shipping_notifications` row per order ([INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md](INTEGRATIONS_WEBHOOKS_AND_AUTOMATION.md#order-update-webhook-shipping-notifications)). A pending row queues `verification.shipping_send`.
- **Eligibility.** COD orders Akeed received, confirmed, unanswered or manual. Test orders write nothing. A cancelled order or one older than 30 days is recorded `failed` (`order_cancelled`, `order_too_old`). The send job reads the row, the order and the store's switch again before sending, so a message held over quiet hours goes out once they end only if the order is still eligible.
- **Sending.** The job applies quiet hours and calls the shared send path with dispatch kind `shipping_shipped`: sender resolution, own-number attempts with the 15-second deadline, the two delayed retries, the Akeed fallback and receipts all run as for a reminder. The template is the language's approved `shipping_shipped` default, in the language the store's confirmations use; if that language has none approved, the phone's base language (Arabic for an Arabic country code, otherwise English), then the other of the two. With none approved the row fails with `template_unavailable`. The body carries the store name, the order number, the total to have ready in cash and a tracking line (the tracking number when Shopify sent one, otherwise a sentence saying the courier will make contact). No logo header and no change-request buttons.
- **Track order button.** After the three quick replies the message has a link button that opens `<SHIPPING_TRACKING_LINK_BASE_URL>/t/<code>`. The code is 128 random bits (22 URL-safe characters), stored on the row (`tracking_code`, unique) when the row is inserted, or at the first send for an older row, so a retry sends the same link. The send fills only the end of the link, at the button's index in the template as the provider holds it; a template without a link button gets no link parameter. Opening the link calls `GET /api/public/shipping-tracking/:code` (no auth, no per-address limit: every call comes from the website's server, so the lookup is a shape check and one unique-index probe; `Cache-Control: no-store`). It answers `redirect` to the carrier link Shopify sent (`https://` only), else `redirect` to a known courier's public page built from the number (`src/shared/shipping/shipping-courier.policy.ts`: Bosta, Aramex, DHL Express, Yurtiçi Kargo, matched on Shopify's `tracking_company` without case or spaces), else `page` with the message language, store name, order number, courier and number for Akeed's page. An unknown code, or a row older than 90 days, answers `unavailable`. The target always comes from the stored row, never from the request, and the answer never carries the customer's name, phone or address. The first open sets `tracking_opened_at`; what the link opens is recorded once at the first send in `tracking_link_kind` (`carrier_link`, `courier_page`, `number_only`, `none`).
- **Never the confirmation's status.** A shipping message never changes the verification's status, attempts, message id or reminders. Its acceptance and receipts move the shipping row forward only: `sent`, `delivered`, `read`. A refused or undeliverable send makes it `failed` with `send_failed` or `not_on_whatsapp`; a missing phone with `no_phone`.
- **Allowance.** The claim charges the same pools as a confirmation, with nothing held back (see [Shipping messages](ONBOARDING_AND_BILLING.md#shipping-messages)). When every pool that could pay is empty, the send makes no provider call, takes no charge and is never retried: the row is `failed` with `no_allowance`. It never becomes a blocked order and capacity recovery never sends it.
- **Buttons.** The quick replies carry `sh1|<home|reschedule|address>|<verificationId>`: `home` is "I'll receive it", `reschedule` is "Won't be available" and `address` is "Change address". A tap counts only when it quotes that very Shipped message, from the customer it went to, through the sender that sent it, and to the store that sent it; anything else is ignored. Only the first tap is kept on the row (`customer_reply`); every message stays in the customer-message history. A tap never answers the confirmation.
- **Needs action.** `reschedule` and `address` give the order the reason `delivery_request`; a row failed with `no_phone` or `not_on_whatsapp` gives `shipping_not_reachable`. Both clear when the merchant marks them done with `POST /api/verifications/:id/shipping/resolve` (owners and admins; `SHIPPING_NOTIFICATION_NOT_FOUND` 404, `SHIPPING_NOTHING_TO_RESOLVE` 409, viewers `VERIFICATION_ROLE_REQUIRED` 403). `home` is recorded only.
- **Thank-you.** A recorded tap queues one `verification.shipping_acknowledgment` under the acknowledgment rules: the store's thank-you preference, on Akeed's number with the acknowledgment switch (billed like a confirmation thank-you), on the merchant's number when it received the tap. It is the staff-managed text `ack_shipping`, once per order, separate from the confirmation thank-you.
- **API.** Confirmation list rows and needs-action items carry `shipping`: `status`, `reason_code`, `trigger`, `matched_tag`, `tracking_number`, `tracking_url`, `customer_reply`, `customer_replied_at`, `delivery_request`, `resolved_at` and `updated_at`, or null when no Shipped message was due.

### Cash-on-delivery deposits

An eligible customer confirmation moves to `awaiting_deposit`. Akeed sends the request in place of the thank-you. A receipt can attach to the quoted request or the sole eligible request on the receiving number. A merchant reviews it, records the requested amount as received, asks for a replacement, or waives the deposit. Akeed keeps receipt files for up to 30 days. Deposit replies follow the 24-hour service window and use one message each.

The response under `GET /api/verifications/:id/deposit` contains the current deposit, its revision, the latest receipt state and the actions the merchant can perform. The action endpoint takes the current revision and an idempotency key. Akeed resolves delivery-backed automatic cancellation only when the store opted in for that request and the order remains unpaid, unfulfilled, and free of matched receipts.

Akeed publishes the amount and currency to the Shopify order metafield `akeed.cod_deposit`. The default Shopify order edit must yield exactly the same current total and outstanding amount. Stores that collect a separate COD balance confirm their handoff in Akeed. After either path, or a waiver with the full balance, the order can receive `Akeed: Verified`. Shipping messages use the published COD balance. An order change that invalidates the balance returns an unshipped order to merchant review.

**Shopify status tags.** The order carries at most one deposit tag; Akeed removes the others when the state moves. Shipping workflows start from `Akeed: Verified`, which a deposit order never carries while it waits.

| Tag | When |
| --- | --- |
| `Akeed: Waiting for deposit` | The request went out, or the merchant asked for a new receipt. |
| `Akeed: Receipt to review` | A receipt waits for the merchant. |
| `Akeed: Deposit Not Paid` | The unpaid deadline passed without a receipt. |
| `Akeed: Deposit Received` | The merchant accepted the deposit. |
| `Akeed: Verified` | The deposit is accepted or waived and the COD amount is ready. Removed again when an order change invalidates the amount. |

**Order metafield.** `akeed.cod_deposit` is a JSON order metafield: `{ "orderTotalMinor": 100000, "depositReceivedMinor": 20000, "codToCollectMinor": 80000, "currency": "EGP" }`. Amounts are integer minor units, so `80000` is EGP 800. A waiver publishes the full total with `depositReceivedMinor: 0`. The field is deleted while the balance is under review and written again after it. Akeed records no payment or transaction in Shopify.

**Release paths.** With the store's `discountOrder` on (the default), accepting the deposit edits the order with a line discount described `Akeed deposit (<deposit id>)`, reads it back, and releases it only when the total and outstanding amount equal `codToCollectMinor`. A refused edit leaves `handoffState` `edit_failed` until the merchant retries or confirms the handoff. With `discountOrder` off, nothing is edited: the merchant copies the COD amount into the shipping workflow, or maps the metafield, and confirms the handoff (`confirm_handoff`). The [support runbook](COD_DEPOSIT_SUPPORT_RUNBOOK.md#5-reusable-setup-check-for-a-merchant) has the setup check each store runs before live orders.

**Switching it off.** A store's own switch stops new requests only: receipts still arrive and every decision works. With `DEPOSIT_REQUESTS_ENABLED=false`, new requests, receipt intake, deposit replies, automatic cancellation and order-change tracking stop, but waiting orders keep their records and the merchant can still accept (without a receipt), waive, confirm the handoff or cancel. `npm run test:contract:deposits` covers the release paths and this recovery; `npm run test:gate:e12` runs the deposit release gate.

### Customer history

Akeed keeps how each real order ended in `customer_order_outcomes`, one row per order, as the base for a later risk score. A row holds the confirmation status and its source, the confirm, cancel, no-reply and not-on-WhatsApp times, when the order was shipped, whether Akeed saw it canceled in the store when it shipped (`store_canceled_at`), the latest deposit state, and the order's total, currency and dates. Test orders, synthetic `akeed-test-` orders and orders with no phone are not recorded; an import that has not started sending has no confirmation yet, so it has no row.

The customer is `phone_hash`: an HMAC-SHA256 of the phone's digits keyed by `CUSTOMER_PHONE_HASH_KEY`, plus the phone's country. The number itself is never stored there. The confirmations list counts a customer's orders with this store live, and reads other stores through this table and the archive (below).

The `customer-history-sync` queue runs every five minutes. Each run adds up to 10,000 confirmations that have no row, oldest first, reading from a day before the newest recorded one (this also filled in past orders), then refreshes in the database the rows of orders from the last 60 days whose outcome changed. Older rows keep what they had. A Shopify `customers/redact` deletes the erased orders' rows in the same transaction; the scrubbed orders have no phone, so the sync never adds them back. Store and organization deletes remove the rows through the order and confirmation foreign keys. `npm run test:contract:customer-history` covers the sync, the refresh window and both deletions.

A store delete keeps each customer's history as hashed counts. Before the store's orders go, the deletion records any order the sync has not reached, then adds the store's rows to `customer_phone_archive`: one row per `phone_hash` with order, confirmed, canceled-by-customer, canceled-other, no-reply, not-on-WhatsApp and delivered counts, the number of stores that contributed, the first and last month seen, and the country. Beside these full counts it keeps network counts (`net_orders`, `net_confirmed`, `net_refused`, `net_no_reply`, `net_stores`): only what the store could show other stores when it was deleted (see below), decided while its orders still exist. Rows archived before the network counts existed keep zeros there. It holds no store, order, amount, currency or time finer than a month. Only outcomes that say something about the customer are counted (confirmed, delivered, no reply, not on WhatsApp and canceled); failed, blocked, on-hold, sent, read, awaiting-deposit and expired orders are skipped, and test orders never count. The shop/redact deletion, the 48-hour uninstall job and the admin store delete all do this in their own transaction, so a blocked or reinstalled store leaves the archive unchanged. A `customers/redact` request hashes the phones in the request and on the matched orders and deletes those archive rows entirely, whether or not the store still exists.

`CustomerPhoneArchiveRepository.findPhoneHistory` reads a phone's whole history in one query for up to 200 hashes: it adds the installed stores' `customer_order_outcomes` rows to the archive row, using the same counter mapping and test-order rule as the archive, so the two never disagree. Nothing is counted twice, because a deleted store's rows leave the live table in the transaction that archives them. It can leave out one org's own orders to show "other stores" only; it then reads only network contributions, live and archived, so canceled-other, not-on-WhatsApp and shipped are zero. Live counts for orders younger than 60 days can still change when the sync refreshes them; archived counts are fixed. The confirmations list and the needs-action rows read customer history per order through `findOrderHistory` instead, once per page.

The customer history beside an order (`customer_history`) is the customer's earlier orders with this store, counted live, plus what other stores contribute, once that is at least two outcomes (`CROSS_STORE_HISTORY_MIN_ORDERS`). Both count only orders created at least 24 hours before this one. `other_stores` is how many other stores contributed, shown only when at least two did (`CROSS_STORE_HISTORY_MIN_STORES`) and 0 otherwise, so one order elsewhere never shows what happened at a single other store and a single other store is never pointed at. If the other-stores read fails, the list still returns this store's history and logs `customer-history-other-stores-read`. The risk reading is the same either way.

Other stores see a capped, trusted share (`networkContributions` in `customer-phone-archive.sql.ts`, the one rule for live reads and the archive fold). A store contributes only if staff have not set `integrations.network_excluded` and it has at least 20 real orders (`NETWORK_MIN_STORE_ORDERS`; test orders and `akeed-test-` ids do not count). From each such store only the latest three confirmed, refused or no-reply outcomes per phone count (`NETWORK_OUTCOMES_PER_STORE`), newest `order_created_at` first, order id breaking ties. A phone in `customer_phone_exclusions` contributes nothing, archived counts included. That table holds hashes of merchants' own numbers: a daily job on the `customer-history-sync` queue hashes every integration's `merchant_whatsapp_phone` and `shop_phone` and adds them, keeping the first sighting and never removing one, so a number a merchant changed away from stays excluded. Own-store history and the unrestricted internal read are not limited by any of this.

`network_excluded` is staff-only: no merchant setting or API response carries it. Staff set it in SQL after checking that the selector matches exactly one integration.

## Merchant Controls

Controls are edited from the Settings page and persisted on the `integrations` table through `PATCH /api/onboarding/settings`.

| Control                  |            Default | Validation                                    | Business behavior                                                                                                     |
| ------------------------ | -----------------: | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `isAutoVerifyEnabled`    |             `true` | Boolean                                       | If disabled, new eligible COD orders are not stored or verified by `handleNewOrder`.                                  |
| `sendDelayMinutes`       |                `0` | `0..1440`                                     | Delays the initial WhatsApp send. Billing is not consumed until the delayed send executes.                            |
| `followUpEnabled`        |             `true` | Boolean                                       | Enables one follow-up message when the customer has not replied.                                                      |
| `followUpDelayMinutes`   |              `120` | `0..10080`                                    | Follow-up delay from the initial successful send time. Must be lower than escalation delay when follow-up is enabled. |
| `escalationDelayMinutes` |              `840` | `0..10080`                                    | No-reply escalation delay from the initial successful send time. `0` disables escalation scheduling.                  |
| `autoCancelEnabled`      |            `false` | Boolean; needs `escalationEnabled`            | Cancel an order in its store when it reaches `no_reply` and every safety rule holds. Switching it off stops pending cancellations. |
| `autoCancelRestock`      |             `true` | Boolean                                       | Restock the items of an automatically canceled order (Shopify).                                                       |
| `autoCancelNotifyCustomer` |          `false` | Boolean                                       | Let Shopify tell the customer about an automatic cancellation.                                                        |
| `quietHoursEnabled`      |            `false` | Boolean                                       | When enabled, delayed automation jobs are moved outside quiet hours.                                                  |
| `quietHoursStart`        |            `22:00` | `HH:mm`, required when quiet hours enabled    | Start of quiet-hours window in the configured timezone.                                                               |
| `quietHoursEnd`          |            `09:00` | `HH:mm`, required when quiet hours enabled    | End of quiet-hours window in the configured timezone.                                                                 |
| `timezone`               |      `Asia/Riyadh` | Allowlist in `AUTOMATION_TIMEZONES`, or the Shopify store zone | Timezone used for quiet-hours calculations. A Shopify store starts on its own store zone (`shopTimezone`) at install, and follows a later store-zone change until the merchant picks another zone. |
| `defaultLanguage`        |             `auto` | `auto`, `storefront`, `en`, `ar`, `ur`, `es`, `fr`, `tr` | WhatsApp template language. `auto` follows the phone's country: Urdu, Spanish, French or Turkish where that language is live, else Arabic for Arabic-region prefixes and English otherwise. `storefront` follows the language the customer shopped in (Shopify's `customer_locale`): English for a language Akeed does not write in, and the `auto` rule when the order has no language. A language that is not live cannot be saved. |
| `codTemplateArVariant`   |         `standard` | Style of an active Arabic registry template   | Selected Arabic template style for send and preview. Seeded: `standard`, `egyptian`, `gulf`, `short`. Any other value answers `400 SETTINGS_TEMPLATE_STYLE_UNAVAILABLE`. |
| `codTemplateEnVariant`   |         `friendly` | Style of an active English registry template  | Selected English template style for send and preview. Seeded: `friendly`, `professional`, `direct`, `short`. Same rejection. |
| `shippingCurrency`       |              `USD` | Allowlist                                     | Used for dashboard savings display, not verification routing.                                                         |
| `avgShippingCost`        |                `3` | Number `>= 0`, max 2 decimals                 | Used for dashboard money-saved KPI.                                                                                   |

Cross-field rules:

- If follow-up is enabled, `followUpDelayMinutes < escalationDelayMinutes`.
- If quiet hours are enabled, both `quietHoursStart` and `quietHoursEnd` are required.
- Frontend validation mirrors backend validation before calling the API.

## Backend Code Map

| Area                          | File                                                                                        | Responsibility                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Shopify webhook controller    | `akeed-backend/src/infrastructure/spokes/shopify/shopify.controller.ts`                     | Receives `POST /webhooks/shopify/orders-create` and verifies Shopify HMAC through `ShopifyHmacGuard`.                                         |
| Shopify webhook ingestion     | `akeed-backend/src/infrastructure/spokes/shopify/services/shopify-order-webhook.service.ts` | Fast path that persists/enqueues the webhook and returns `200`.                                                                               |
| Webhook queue processor       | `akeed-backend/src/modules/webhook-queue/webhook-queue.processor.ts`                        | Loads integration, normalizes order, and calls core verification logic.                                                                       |
| Shopify order normalizer      | `akeed-backend/src/infrastructure/spokes/shopify/services/shopify-order.normalizer.ts`      | Extracts customer phone, order number, total, currency, and payment method from raw Shopify payload.                                          |
| COD eligibility               | `akeed-backend/src/modules/verification-core/order-eligibility.service.ts`                  | Dispatches platform-specific eligibility strategy.                                                                                            |
| Core orchestration            | `akeed-backend/src/modules/verification-core/verification-hub.service.ts`                   | Handles and validates new orders, idempotency, delayed initial sends, immediate sends, follow-up/no-reply scheduling, and final Shopify tags. |
| WhatsApp sending              | `akeed-backend/src/modules/verification-core/verification-send.service.ts`                  | Reserves billing usage, sends the WhatsApp template, marks initial status, and releases usage on send failure.                                |
| Automation producer           | `akeed-backend/src/modules/verification-automation/verification-automation.producer.ts`     | Enqueues deterministic BullMQ jobs for initial, follow-up, and no-reply automation.                                                           |
| Automation worker             | `akeed-backend/src/modules/verification-automation/verification-automation.processor.ts`    | Executes delayed initial sends, follow-ups, quiet-hours rescheduling, and no-reply escalation.                                                |
| WhatsApp adapter              | `akeed-backend/src/infrastructure/spokes/meta/whatsapp.service.ts`                          | Resolves language + selected template variant, then sends the mapped Meta template with confirm/cancel quick-reply payloads.                  |
| WhatsApp webhook              | `akeed-backend/src/infrastructure/spokes/meta/whatsapp.webhook.service.ts`                  | Handles customer button replies and delivery/read/failed status webhooks.                                                                     |
| Dashboard/verifications API   | `akeed-backend/src/modules/verifications/verifications.controller.ts`                       | Exposes stats, list, test send, and merchant no-reply cancellation endpoint.                                                                  |
| Merchant cancellation service | `akeed-backend/src/modules/verifications/verifications.service.ts`                          | Cancels no-reply Shopify orders and updates local verification state.                                                                         |
| Settings API                  | `akeed-backend/src/modules/onboarding/onboarding.controller.ts`                             | Exposes onboarding/settings state and updates.                                                                                                |
| Settings business rules       | `akeed-backend/src/modules/onboarding/onboarding-state.service.ts`                          | Persists merchant controls and enforces cross-field validation.                                                                               |

## Frontend Code Map

| Area                        | File                                                                                           | Responsibility                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Dashboard hook              | `akeed-frontend/src/features/dashboard/domain/useDashboard.ts`                                 | Loads stats/list data, handles filters, test sends, and cancel-order UI state.                          |
| Dashboard standalone skin   | `akeed-frontend/src/features/dashboard/skins/standalone/DashboardStandaloneSkin.tsx`           | Standalone dashboard page composition.                                                                  |
| Dashboard embedded skin     | `akeed-frontend/src/features/dashboard/skins/embedded/DashboardEmbeddedSkin.tsx`               | Shopify embedded dashboard page composition.                                                            |
| Stats cards                 | `akeed-frontend/src/features/dashboard/skins/standalone/components/StandaloneStatsSummary.tsx` | Displays confirmed, canceled, awaiting response, reply rate, confirmation rate, usage, and savings.     |
| Verification table          | `akeed-frontend/src/features/dashboard/skins/standalone/VerificationsTableStandalone.tsx`      | Shows verification rows and no-reply cancel action in standalone mode.                                  |
| Embedded verification table | `akeed-frontend/src/features/dashboard/skins/embedded/VerificationsTableEmbedded.tsx`          | Shows verification rows and no-reply cancel action in embedded mode.                                    |
| Settings hook               | `akeed-frontend/src/features/settings/domain/useSettings.ts`                                   | Loads/saves merchant controls, template selections, validates values, and handles billing plan actions. |
| Settings standalone skin    | `akeed-frontend/src/features/settings/skins/standalone/SettingsStandaloneSkin.tsx`             | Standalone settings UI including branded template selectors and live preview.                           |
| Settings embedded skin      | `akeed-frontend/src/features/settings/skins/embedded/SettingsEmbeddedTabbedSkin.tsx`           | Polaris tabbed settings UI including branded template selectors and live preview.                       |
| Message preview route       | `akeed-frontend/src/app/[locale]/message-preview/page.tsx`                                     | Redirects to settings `message-preview` tab (single source of truth).                                   |
| API/auth wrapper            | `akeed-frontend/src/shared/lib/auth.ts`                                                        | Sends authenticated backend requests in standalone and embedded modes.                                  |

## API Reference

| Method  | Endpoint                          | Auth                 | Purpose                                              |
| ------- | --------------------------------- | -------------------- | ---------------------------------------------------- |
| `POST`  | `/webhooks/shopify/orders-create` | Shopify HMAC         | Ingest Shopify order creation webhook.               |
| `GET`   | `/webhooks/whatsapp`              | Verify token query   | Meta webhook verification challenge.                 |
| `POST`  | `/webhooks/whatsapp`              | Meta HMAC signature  | Receive WhatsApp replies and message status events.  |
| `GET`   | `/api/onboarding/state`           | `DualAuthGuard`      | Load current integration controls and billing state. |
| `PATCH` | `/api/onboarding/settings`        | `DualAuthGuard`      | Update merchant controls.                            |
| `GET`   | `/api/onboarding/billing/plans`   | `DualAuthGuard`      | Load Shopify billing plan options.                   |
| `POST`  | `/api/onboarding/billing`         | `DualAuthGuard`      | Start Shopify billing flow.                          |
| `GET`   | `/api/verifications`              | `DualAuthGuard`      | List verification rows for the dashboard (both runtime modes). |
| `GET`   | `/api/verifications/stats`        | `DualAuthGuard`      | Load dashboard KPIs.                                 |
| `POST`  | `/api/verifications/test`         | `DualAuthGuard`      | Send a test verification message.                    |
| `POST`  | `/api/verifications/:id/cancel`   | `DualAuthGuard`      | Merchant cancellation for `no_reply`, `no_whatsapp` and `on_hold` verifications. |
| `POST`  | `/api/verifications/:id/hold/release` | `DualAuthGuard`  | Send an order held as a possible duplicate.          |
| `POST`  | `/api/verifications/:id/auto-cancel/exclude` | `DualAuthGuard` | Keep one order out of the automatic cancellation. |
| `POST`  | `/api/verifications/:id/auto-cancel/include` | `DualAuthGuard` | Let the automatic cancellation decide the order again. |
| `GET`   | `/api/verifications/:id/change-request` | `DualAuthGuard` | The open (else latest) change request with its acknowledgment outcome and history. |
| `POST`  | `/api/verifications/:id/change-request/confirm` | `DualAuthGuard` | Confirmed after contacting the customer. |
| `POST`  | `/api/verifications/:id/change-request/cancel` | `DualAuthGuard` | Cancelled after contacting the customer. |
| `POST`  | `/api/verifications/:id/change-request/resend` | `DualAuthGuard` | Queue an updated confirmation from the order's current details (202). |
| `POST`  | `/api/orders`                     | `DualAuthGuard`      | Create a manual (Standalone) order for verification. |
| `POST`  | `/api/orders/:id/verification/retry` | `DualAuthGuard`   | Re-send a retryable failed verification.             |

`GET /api/orders` and `GET /api/orders/stats` were removed. Both runtime modes
read `/api/verifications` and `/api/verifications/stats`, so there is one status
vocabulary — the nine `verification_status` values — rather than the wider
14-value order projection the standalone dashboard used to render. The extra
states (`accepted`, `processing`, `ineligible`, `blocked`, `review_required`)
survive only inside `OrdersRepository.findDashboardOrderById`, where retry
safety needs them; they are never returned to a client.

## Data Model Reference

Primary tables:

| Table            | Important fields                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integrations`   | `platformType`, `platformStoreUrl`, `accessToken`, `isActive` (installation state), `storeName`, `defaultLanguage`, `codTemplateArKey`, `codTemplateEnKey`, `codTemplateUrKey`, `codTemplateEsKey`, `codTemplateFrKey` (with the old `codTemplateArVariant`, `codTemplateEnVariant` kept in step), `shippingCurrency`, `avgShippingCost`, `isAutoVerifyEnabled`, `billingPlanId`, `billingStatus` (entitlement state), `followUpEnabled`, `followUpDelayMinutes`, `escalationEnabled`, `escalationDelayMinutes`, `quietHoursEnabled`, `quietHoursStart`, `quietHoursEnd`, `timezone`, `sendDelayMinutes` |
| `orders`         | `orgId`, `integrationId`, `externalOrderId`, `orderNumber`, `customerPhone`, `customerName`, `totalPrice`, `currency`, `paymentMethod`, `rawPayload`; source identity/deduplication is `(orgId, integrationId, externalOrderId)` and the database verifies integration ownership                                                                                                                                                                                               |
| `verifications`  | `orgId`, `orderId`, `status`, `waMessageId`, `templateName`, `languageCode`, `attempts`, `lastSentAt`, `confirmedAt`, `canceledAt`, `deliveredAt`, `readAt`, `followUpSentAt`, `noReplyAt`, `followUpAttempts`, `merchantCanceledAt`, `cancellationSource`, `confirmationCycle`, `metadata`                                                                                                                                                                                                    |
| `customer_order_outcomes` | `orgId`, `integrationId`, `orderId`, `verificationId`, `phoneHash`, `phoneCountry`, `orderTotal`, `orderCurrency`, `orderCreatedAt`, `status`, `confirmedAt`, `canceledAt`, `cancellationSource`, `shippedAt`, `storeCanceledAt`, `depositState`; one row per order, written only by the customer history sync |
| `customer_phone_exclusions` | `phoneHash`, `source` (`merchant_whatsapp_phone`, `shop_phone`), `firstSeenAt`, `refreshedAt`; merchants' own numbers as hashes, added daily and never removed |
| `usage_alerts`   | `orgId`, `integrationId`, `kind` (`plan_usage`, `credit_balance`), `level`, `cycleKey`, `emailStatus`, `emailError`, `sentAt`, `resolvedAt`; one row per alert, deduplicated by a unique index per billing period (plans) or per open incident (credits) |
| `webhook_events` | `platform`, `jobType`, `idempotencyKey`, `storeDomain`, `orgId`, `integrationId`, `status`, `rawPayload`, `attempts`, `lastError`, `processedAt`                                                                                                                                                                                                                                                                                                                          |

Important constraints and indexes:

- `unique_active_verification_per_order` prevents duplicate verification rows per order.
- `idx_verifications_org_created_id` supports dashboard pagination.
- `idx_verifications_org_created_status` supports dashboard status/date filtering.
- `idx_verifications_wa_id` supports Meta status webhook lookup by `waMessageId`.
- `idx_verifications_created_id` lets the customer history sync read new confirmations in creation order.
- `idx_verifications_status_org_created` supports the blocked-order count, the recovery sweep and its oldest-first scan.
- `webhook_events` has unique idempotency per platform webhook id.

## Billing And Usage Rules

Plan limits are defined in `akeed-backend/src/modules/onboarding/onboarding.service.helpers.ts`.

| Plan               | Monthly price | Included WhatsApp confirmations | Public positioning                     |
| ------------------ | ------------: | ------------------------------: | -------------------------------------- |
| Starter            |           `0` |                   `40` one-time | Try Akeed before paying                |
| Lite               |        `3.99` |                    `60` to `150` monthly by country | Confirmation only                      |
| Basic              |        `9.99` |                   `150` to `400` monthly by country | Start confirming COD orders            |
| Pro                |       `22.99` |                  `400` to `1500` monthly by country | For stores confirming COD orders daily |
| Scale (`business`) |       `49.99` |                 `1000` to `4000` monthly by country | Higher-volume COD stores               |

The figure for each country group, and the minimums kept by subscriptions from before a change, are in [Onboarding and Billing](ONBOARDING_AND_BILLING.md#allowances-by-country).

Usage principles:

- Usage is reserved when a WhatsApp send is attempted, not when a verification row is created.
- Delayed initial sends consume only when the delayed worker sends the message.
- Failed initial and follow-up sends release the usage reservation exactly once.
- Unknown provider outcomes are refunded while failed and restored to their original billing period if staff later proves acceptance.
- Follow-up messages consume included monthly confirmations.
- Follow-up failure does not fail the overall verification.
- A send from the merchant's own number draws the own-number pool on a plan and costs 1 displayed credit on prepaid; releases and reversals return it to the pool it came from ([Own-number billing](ONBOARDING_AND_BILLING.md#own-number-billing)).
- Akeed-number acknowledgments cost one normal message (two displayed prepaid credits or one plan message), only after merchant opt-in. Their service-message row links to an `acknowledgment` billing dispatch. Confirmed non-sends and valid delivery failures release or reverse the charge exactly once. An unclear provider answer releases periodic-plan usage while unresolved and keeps a prepaid credit held, as for initial sends; an expired send lease keeps either reserved. Both wait for audited reconciliation and are never retried. No acknowledgment send or receipt changes the verification’s status, message identity or attempts.
- Merchant-number acknowledgments have no billing dispatch and use no Akeed credits or plan capacity. Their service-message row records `merchant_own` and the receiving `sender_phone_number_id`; failures affect that row only. Meta bills the merchant separately under its service-message pricing.
- Nudges remain free and are recorded only in `verification_service_messages`. Historical unlinked acknowledgments are never billed retroactively.
- Dashboard usage shows consumed count and included limit for the current billing period.
- Plans have no usage-based Shopify billing line item; when the included limit is reached, sending stops until renewal or upgrade. New orders wait at `blocked` and are sent automatically when capacity returns (see [Orders blocked by capacity](#orders-blocked-by-capacity)).

## Reliability And Safety

Idempotency:

- Shopify webhook id is persisted through `webhook_events`.
- Order creation is deduped by external order id and organization.
- Verification creation is constrained to one row per order.
- Automation jobs use deterministic job ids.
- Merchant cancellation is idempotent for already merchant-canceled rows.

Dispatch ledger locking (`VerificationMessageDispatchesRepository`):

- Every transaction that writes a dispatch locks its source first, then the organization's credit lock (prepaid only), then the dispatch row. `claim` holds the source `FOR UPDATE`; the other writers take `FOR KEY SHARE` on periodic plans. A second write to a dispatch row in one transaction re-checks its foreign key to the source. Taking the source after the dispatch deadlocked an acceptance against a duplicate claim (40P01, 2026-10-29).
- `sendOnce` retries the acceptance transaction up to three times on 40P01/40001. It reuses the wamid it already has and does not call the provider again. Only after that does it salvage the send to `outcome_unknown`.
- Receipts parked before the wamid was recorded are applied by the acceptance, and by the salvage when the acceptance cannot be recorded. The salvage projects the verification before applying them, so a failure receipt is not overwritten by `sent`.

Security:

- Shopify webhooks are protected by `ShopifyHmacGuard`.
- Authenticated app APIs use `DualAuthGuard` for embedded Shopify and standalone modes.
- Shopify access tokens are decrypted only inside the Shopify adapter.
- Logs must not include secrets or access tokens.

Operational behavior:

- Shopify order webhooks return quickly and defer business processing to BullMQ.
- BullMQ retries webhook and automation jobs with exponential backoff.
- Quiet hours are checked both when scheduling and when the worker executes.
- If BullMQ cannot move a job to delayed due to a missing token, the worker logs and processes immediately for quiet-hours cases.

## Known Business Decisions

- Only COD orders are verified.
- Disabling auto verification skips new verification creation entirely.
- Customer cancel does not automatically cancel the Shopify order; it marks and tags the order for merchant awareness.
- Merchant order cancellation is available only after `no_reply` escalation.
- Automatic cancellation is opt-in per store and runs only at `no_reply`, only for orders whose every message was delivered and whose customer never answered; anything Akeed cannot prove pauses it.
- Shopify cancellation is called before local state is changed.
- Branded template defaults are `friendly` for English and `standard` for Arabic.
- Legacy short template variants stay available and keep their existing two-body-parameter shape.
- `no_reply` is excluded from customer reply rate numerator unless the customer later replies before merchant cancellation.
- Tagging failures after irreversible actions are logged but do not fail the completed action.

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

Note: frontend production build can fail in restricted environments if Google Fonts cannot be fetched. In that case, lint and typecheck are still useful code validation signals.

## Recommended Test Scenarios

Manual end-to-end scenarios:

| Scenario                                                      | Expected result                                                                                                                          |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Non-COD Shopify order                                         | Webhook is accepted, order is skipped, no verification is created.                                                                       |
| COD order with auto verify disabled                           | Webhook is accepted, verification is skipped with reason `auto_verify_disabled`.                                                         |
| COD order with immediate send                                 | Verification becomes `sent`, WhatsApp message is delivered to customer, follow-up/no-reply jobs are scheduled.                           |
| Customer confirms                                             | Verification becomes `confirmed`, Shopify order is tagged `Akeed: Verified`.                                                             |
| Customer cancels                                              | Verification becomes `canceled`, `cancellationSource = customer`, Shopify order is tagged `Akeed: Canceled`.                             |
| Follow-up enabled and no reply                                | One follow-up is sent, `followUpAttempts` increments.                                                                                    |
| No reply after escalation delay                               | Verification becomes `no_reply`, Shopify order is tagged `Akeed: No Reply`.                                                              |
| Merchant cancels no-reply order                               | Shopify order is canceled, verification becomes `canceled`, `cancellationSource = merchant_no_reply`, order is tagged `Akeed: Canceled`. |
| Late delivery/read after no-reply                             | Status stays `no_reply`.                                                                                                                 |
| Late customer reply after no-reply but before merchant cancel | Status can become `confirmed` or customer `canceled`.                                                                                    |
| Late customer reply after merchant cancel                     | Reply is ignored.                                                                                                                        |
| Customer confirms, store asks a deposit (EGP 1,000 order, EGP 200 deposit) | Verification becomes `awaiting_deposit`, the deposit request replaces the thank-you, Shopify order is tagged `Akeed: Waiting for deposit`. |
| Merchant accepts the deposit, discount on | Shopify order total and outstanding become EGP 800, `akeed.cod_deposit` shows `codToCollectMinor: 80000`, tags `Akeed: Deposit Received` and `Akeed: Verified`, verification `confirmed`. |
| Merchant accepts the deposit, discount off | No edit; **Confirm COD amount** is required before `Akeed: Verified`. |
| Merchant waives the deposit | No edit; the metafield carries the full total; `Akeed: Verified`. |
