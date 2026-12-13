# COD deposit support runbook

For Akeed support and on-call staff. It covers how a merchant sets up a shipping workflow for COD deposits, what each Shopify tag and the order field mean, the manual handoff, what to check when a deposit order is stuck, and how to switch the feature off. How the workflow works is in [Order Confirmation Workflow](ORDER_CONFIRMATION_WORKFLOW.md#cash-on-delivery-deposits). The switch and the receipt bucket are in [ENVIRONMENT.md](ENVIRONMENT.md#cod-deposit-requests). The merchant guide is `akeed-frontend/content/docs/<locale>/cod-deposits.md`.

Akeed never collects, holds or checks money. The customer pays the merchant directly, and a screenshot is not proof of payment. Never tell a merchant that Akeed verified a transfer.

## 1. Who can use it

- Shopify stores in the embedded app, whose country resolves to Egypt (allowance country, then the merchant's WhatsApp number, then the shop country).
- `DEPOSIT_REQUESTS_ENABLED=true` on the API, then the store's own switch in Settings › Deposit. Both are off by default. There is no store allowlist: with the global switch on, every eligible store sees the tab.
- Any member who can write may decide on a deposit; viewers only read.
- Test orders are never asked for a deposit.

## 2. Shopify tags

Akeed keeps at most one deposit tag on the order and removes the others when the state changes. Staff and shipping workflows can filter on them; a saved Shopify view on a tag is the simplest merchant setup.

| Tag | When |
| --- | --- |
| `Akeed: Waiting for deposit` | The customer confirmed and the request went out, or the merchant asked for a new receipt. |
| `Akeed: Receipt to review` | A receipt arrived and waits for the merchant. |
| `Akeed: Deposit Not Paid` | The unpaid deadline (6, 12, 24 or 48 hours) passed without a receipt. |
| `Akeed: Deposit Received` | The merchant accepted the deposit. |
| `Akeed: Verified` | Added only after the deposit is accepted or waived **and** the COD amount is ready: the Shopify edit checked, the manual handoff confirmed, or a waiver. Removed again if a later order change invalidates the amount. |

Shipping must start from `Akeed: Verified` (or an equivalent explicit release step), never from order creation. A deposit order carries no Verified tag while it waits.

## 3. The order field `akeed.cod_deposit`

A JSON order metafield (namespace `akeed`, key `cod_deposit`) that Akeed writes once the balance is known:

```json
{ "orderTotalMinor": 100000, "depositReceivedMinor": 20000, "codToCollectMinor": 80000, "currency": "EGP" }
```

- Amounts are integer minor units: piasters for EGP, so `80000` is EGP 800.
- `codToCollectMinor` is the amount the courier collects. A waiver publishes the full total with `depositReceivedMinor: 0`.
- Akeed deletes the field when the order changes in a way that invalidates the balance, and writes it again after the merchant reviews the balance.
- Akeed writes no payment or transaction to Shopify and never marks an order paid.

## 4. The two release paths

| Store setting | What Akeed does after **Deposit received** | When the order gets `Akeed: Verified` |
| --- | --- | --- |
| **Discount the Shopify order by the deposit** on (default) | Edits the order with a line discount described `Akeed deposit (<deposit id>)`, then reads the order back and checks that the total and outstanding amount equal the published COD amount. | After the check passes. |
| Off, for a shipping workflow with its own COD field | No edit. Publishes `akeed.cod_deposit` and shows **Confirm COD amount** with a Copy button. | After the merchant ticks the box and confirms that the amount is entered in the courier or shipping app. |

A failed edit shows **Shopify update failed** (`handoffState: edit_failed`). The merchant can **Try again** or switch to the manual path with **Confirm COD amount**.

## 5. Reusable setup check for a merchant

Send this before a merchant uses deposits on live orders:

1. Find out when your shipping workflow imports the order and where it reads the COD amount. If it uses the amount Shopify shows, keep the discount option on. If it has its own COD field, map `akeed.cod_deposit` → `codToCollectMinor` (in piasters) or enter the amount by hand, and turn the discount option off.
2. Make sure an order waiting for a deposit is never dispatched, including automations that import orders at creation. Ship only orders tagged `Akeed: Verified`.
3. Test with an EGP 1,000 order and an EGP 200 deposit: the courier's shipment or label must show EGP 800. Also try a waived order, a failed discount, and an order your shipping app imported before verification. Refresh any early import before dispatch.

## 6. When a deposit order is stuck

Read the order's deposit in the admin tools or `GET /api/verifications/:id/deposit` (as the merchant), then use this table.

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| No request sent, **Deposit request not sent** | `request_failed` with `no_allowance`, `window_closed`, `text_unavailable` or `send_failed`. Sends are never retried. | Merchant tells the customer directly, then accepts or waives. Top up the plan for `no_allowance`. |
| Request stuck in `pending` | The request job was lost | The `deposit-maintenance` sweep sends it after 15 minutes from the default sender. Check `deposit-request-recovery` log lines. |
| Customer says they sent the receipt, nothing in Akeed | The customer has open deposits at two stores on the shared number and did not reply to the request; or the image arrived after an automatic cancellation without quoting the request. | Akeed sends one generic prompt per 24 hours asking the customer to reply to the request message. Ask the customer to reply to the request with the image. |
| Receipt shows a failure | `failureCode`: `receipt_too_large` (over 5 MB), `receipt_invalid_type` (not JPEG, PNG, WebP or PDF), `media_unavailable` or `media_url_invalid` (Meta could not serve it), `receipt_save_failed` (storage). A retryable failure is tried again up to 3 times, from 15 seconds apart and doubling. | The merchant uses **Ask for a new receipt**, or checks their account and accepts without the image. |
| Receipt gone | Receipts are deleted 30 days after arrival (`expired`), or the customer deleted the message (`redacted`). | Nothing to restore. |
| **Shopify update failed** | Shopify refused the edit (for example missing permissions, or an order that is no longer unpaid and unshipped) or was unavailable. | **Try again**, or **Confirm COD amount** after entering the amount in the shipping app. Check the store granted `write_order_edits`. |
| **Confirm COD amount** stays | The store uses the manual path and the merchant has not confirmed | The merchant ticks the box and confirms. |
| Order back in review after release | The order changed in Shopify (`review_required`): edited items, a separate payment, a currency change, or a total below the deposit. | The merchant uses **Review balance**. A currency change, separate payment or total below the deposit needs fixing in Shopify first. |
| **Check refund** | The order was cancelled after a deposit or receipt | The merchant refunds or checks outside Akeed, then marks **Refund check reviewed**. Akeed moves no money. |
| Not cancelled at the deadline | Automatic cancellation is off by default. It also needs the request to have been delivered, no receipt, an unpaid and unshipped order, and the same setting as when the request went out. | The merchant cancels from Needs action, or waits. |

Never edit deposit rows by hand in production. Give the owner read-only SQL and let the merchant act through the app.

## 7. Switching it off

- **One store:** the merchant turns off Settings › Deposit. Staff have no per-store deposit switch; to stop one store against its will, the global switch is the only lever. New confirmations get the normal thank-you. Queued requests still go out. Existing orders keep their deadlines and remain available for receipt review, waiver and cancellation. Unpaid requests can still be cancelled automatically if the store opted in for that request and has kept that policy on. Switching automatic cancellation off and on again leaves older orders for merchant review. The no-reply setting has no effect here.
- **Everyone:** set `DEPOSIT_REQUESTS_ENABLED=false` and redeploy. New requests stop and the Deposit tab disappears. Waiting orders keep their records and stay in Needs action, and merchants can still accept (without a receipt), waive, confirm the COD amount or cancel. While the switch is off:

  | Stops while off | Effect |
  | --- | --- |
  | New receipt images | Not taken. |
  | Deposit replies | Not sent. |
  | Automatic cancellation | Does not run. |
  | Shopify order edits on waiting orders | Not tracked, so a released order is not reopened. |

  Prefer the per-store switch unless the whole feature must stop.

## 8. Logs

Filter by `module` and `action`:

| `action` | Covers |
| --- | --- |
| `deposit-plan` | Why a confirmation did or did not qualify (`deposit-plan skipped` with its reason). |
| `deposit-request` | Sending the request. |
| `deposit-request-recovery` | Resending lost requests. |
| `deposit-deadline-enqueue` | Scheduling the unpaid deadline. |
| `deposit-maintenance-schedule` | The maintenance sweep. |
| `deposit-deadlines` | Counts of waiting and locally eligible orders. Investigate `DEPOSIT_OVERDUE_UNRESOLVED` after 15 minutes. Check Shopify before acting. |
| `deposit-cancellation-dispatch` | Provider response and time since the deadline. Acceptance alone does not confirm cancellation. |
| `deposit-cancellation` | Cancellation verified on the store and recorded in Akeed. |

## 9. Recover a missed deadline

Check the current request, policy revision, delivery, receipts, decisions, claims and audit events. Check Shopify for payment, fulfillment and cancellation. If a dispatch may already have reached Shopify, reconcile it through sync and never send a second cancellation.

From the backend runtime on the approved network, run `node dist/scripts/recover-overdue-deposit.js --dry-run ORG_UUID:DEPOSIT_UUID:REVISION`. Use the deposit row revision, not the settings revision. Only previously marked overdue requests qualify. The dry run uses existing credentials and makes no writes. If credentials are expired, use the normal authorized renewal process.

Obtain owner approval for the current list, restocking and notifications. Recheck the list and run the same command with `--execute` for approved rows only. Each order goes through the leased worker. Confirm Shopify cancellation, a voided deposit, canceled verification, automatic source, one dispatch and success event, and synced status. Treat an uncertain result as a reconciliation case.
