import type { CreditDenialCode } from '../../../shared/billing/credit-eligibility';
import type { RefusedOrderCost } from '../../../shared/savings/refused-order-cost.policy';
import type { BillingPlanId } from '../../../shared/billing/billing-plan';
import type { CapacityAction } from '../../../shared/billing/usage-alert.policy';
import type { UsagePools } from '../../../shared/billing/usage-pools';
import type { CommerceOutcomeOperationResult } from '../../../shared/commerce/commerce-outcome';
import type { RemoteSyncDto } from '../../../shared/verification/outcome-sync';
import type { HeldOrdersState } from '../../../shared/verification/capacity-block';
import type { VerificationRowCapability } from '../../../shared/verification/verification-row-actions';
import type { AutoCancelView } from '../../verifications/verification-schedule.policy';
import {
  NEEDS_ACTION_REASON_FILTERS,
  VERIFICATION_LIST_TABS,
  type NeedsActionReason,
  type NeedsActionReasonFilter,
  type VerificationListTab,
} from '../../../shared/verification/verification-needs-action';
import type { CustomerHistory } from '../../../shared/verification/customer-history';
import type {
  ShippingCustomerReply,
  ShippingFailureReason,
  ShippingNotificationStatus,
  ShippingTrigger,
} from '../../../shared/shipping/shipping-notification.types';
import type {
  MessageFunnel,
  UsageState,
} from '../../../shared/verification/verification-metrics';
import { TrimOptionalString } from '../../../shared/validation/trim.transform';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export const DASHBOARD_DATE_RANGE_VALUES = [
  'today',
  'last_7_days',
  'last_30_days',
  'last_3_months',
] as const;

export type DashboardDateRange = (typeof DASHBOARD_DATE_RANGE_VALUES)[number];

export class VerificationProgressQueryDto {
  @IsIn(['deposits', 'capacity', 'row'])
  kind!: 'deposits' | 'capacity' | 'row';

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.split(',') : value,
  )
  @IsArray()
  @ArrayMaxSize(30)
  @IsUUID('all', { each: true })
  ids?: string[];
}

export class GetVerificationsQueryDto {
  /** Opt in to reusing unchanged product and delivery details on the first page. */
  @IsOptional()
  @IsString()
  @MaxLength(989)
  @Matches(/^(?:initial|[a-f0-9]{32}(?:,[a-f0-9]{32}){0,29})$/)
  known_details?: string;

  /** Only cursor requests may omit the totals already returned on page one. */
  @IsOptional()
  @IsIn(['true', 'false'])
  include_context?: 'true' | 'false';

  @IsOptional()
  @IsIn(['unread', 'any'])
  messages?: 'unread' | 'any';

  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsIn(DASHBOARD_DATE_RANGE_VALUES)
  date_range?: DashboardDateRange;

  @IsOptional()
  @IsString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /**
   * Show only the orders one import batch created.
   *
   * The whitelist strips anything not declared here, so the filter has to be
   * a field before the review link from an import can work.
   */
  @IsOptional()
  @IsUUID()
  importBatchId?: string;

  /** Confirmations tab, each a server-side filter. */
  @IsOptional()
  @IsIn(VERIFICATION_LIST_TABS)
  tab?: VerificationListTab;

  /** Only orders waiting on the merchant for this reason. */
  @IsOptional()
  @IsIn(NEEDS_ACTION_REASON_FILTERS)
  reason?: NeedsActionReasonFilter;

  /** Order number or phone. Digits and phone punctuation only. */
  @IsOptional()
  @TrimOptionalString()
  @IsString()
  @MaxLength(32)
  @Matches(/^[#+\d\s()-]*$/)
  q?: string;
}

/** The list's filters, without paging: an export is the whole filtered set. */
export class ExportVerificationsQueryDto {
  @IsOptional()
  @IsIn(DASHBOARD_DATE_RANGE_VALUES)
  date_range?: DashboardDateRange;

  @IsOptional()
  @IsUUID()
  importBatchId?: string;

  @IsOptional()
  @IsIn(VERIFICATION_LIST_TABS)
  tab?: VerificationListTab;

  @IsOptional()
  @TrimOptionalString()
  @IsString()
  @MaxLength(32)
  @Matches(/^[#+\d\s()-]*$/)
  q?: string;
}

export class GetVerificationStatsQueryDto {
  @IsOptional()
  @IsIn(DASHBOARD_DATE_RANGE_VALUES)
  date_range?: DashboardDateRange;
}

type DepositSummaryDto = ReturnType<
  typeof import('../../deposits/deposit-workflow.service').depositView
>;

/** The earlier order a held possible duplicate matched. */
export interface DuplicateOfSummaryDto {
  order_id: string;
  order_number: string | null;
  created_at: string | null;
  /** The earlier order's verification status; null when it has none. */
  status: string | null;
  /** Opens the earlier order's details; null when it has none. */
  verification_id: string | null;
}

export interface VerificationListItemDto {
  details_version?: string;
  reuse_details?: boolean;
  /** Set while the order is `on_hold` as a possible duplicate, and after. */
  duplicate_of?: DuplicateOfSummaryDto | null;
  customer_messages?: {
    count: number;
    unread_count: number;
    latest_received_at: string;
  };
  deposit?: DepositSummaryDto;
  customer_cancellation?: {
    status: 'pending' | 'verified' | 'failed' | 'stopped';
    reason: string | null;
  } | null;
  capabilities: VerificationRowCapability[];
  cancellation_operation?: CommerceOutcomeOperationResult;
  /**
   * Whether the store has this row's result yet, for sources that track it.
   * Separate from `status`, which is always the local result.
   */
  remote_sync: RemoteSyncDto | null;
  id: string;
  status: string;
  /**
   * Why the verification is in its current state, when a send/dispatch path
   * recorded one. Carries the explanation without inventing a status word for
   * it — the status vocabulary stays the nine the database can hold.
   */
  reason: string | null;
  order_id: string;
  order_number: string | null;
  is_test: boolean;
  customer_name: string | null;
  customer_phone: string | null;
  line_items:
    | {
        name: string;
        quantity: number;
        unit_price: string | null;
        options: { name?: string; value: string }[];
      }[]
    | null;
  shipping_region: string | null;
  shipping_address: string | null;
  total_price: string | null;
  currency: string | null;
  created_at: string | null;
  last_sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  confirmed_at: string | null;
  canceled_at: string | null;
  expired_at: string | null;
  no_reply_at: string | null;
  /** When WhatsApp reported the customer number undeliverable. */
  no_whatsapp_at: string | null;
  follow_up_attempts: number;
  follow_up_sent_at: string | null;
  /** The order's id on its platform, for linking to it in the store admin. */
  external_order_id: string | null;
  platform: string | null;
  /** Why the merchant should act on this row; null when nothing is needed. */
  action_reason: NeedsActionReason | null;
  /** WhatsApp's error code when delivery failed (e.g. 131026, `no_whatsapp`). */
  failure_code: string | null;
  /** `merchant_manual` when the merchant confirmed by hand. */
  confirmation_source: 'customer' | 'merchant_manual' | null;
  cancellation_source: string | null;
  /** True once Akeed canceled the order in the store as well. */
  canceled_in_store: boolean;
  updated_at: string | null;
  /**
   * When a pending row's first message is deliberately delayed (quiet hours or
   * send delay), the time it is due to go out. Null once anything was sent.
   */
  scheduled_for: string | null;
  /**
   * When the reminder for a sent, unanswered message is due to go out. Null
   * once it went out, was skipped or failed, or when reminders are off.
   */
  follow_up_scheduled_for: string | null;
  /**
   * How this customer's other real orders with the merchant ended. Null for
   * test rows, which describe no customer.
   */
  customer_history: CustomerHistory | null;
  /**
   * The row's automatic cancellation: decided, or projected from its
   * escalation while the customer can still answer. Null when the store does
   * not cancel unanswered orders automatically and nothing was decided.
   */
  auto_cancel: AutoCancelView | null;
  /**
   * The customer's open change request, if any: the order must not ship
   * until the merchant settles it or the customer answers.
   */
  change_request: ChangeRequestSummaryDto | null;
  /** The order's Shipped message. Null when none was due. */
  shipping: ShippingSummaryDto | null;
}

/** The Shipped message of one order, as a list row or a needs-action item shows it. */
export interface ShippingSummaryDto {
  status: ShippingNotificationStatus;
  /** Set exactly when `status` is `failed`. */
  reason_code: ShippingFailureReason | null;
  trigger: ShippingTrigger;
  /** The store tag that triggered it; set exactly when `trigger` is `tag`. */
  matched_tag: string | null;
  tracking_number: string | null;
  tracking_url: string | null;
  /** The customer's first tap on the message. */
  customer_reply: ShippingCustomerReply | null;
  customer_replied_at: string | null;
  /** A reschedule or address request the merchant has not marked done. */
  delivery_request: boolean;
  /** When the merchant marked the request or the unreachable message done. */
  resolved_at: string | null;
  updated_at: string;
}

/** An open change request, as a list row or a needs-action item shows it. */
export interface ChangeRequestSummaryDto {
  id: string;
  opened_at: string;
  confirmation_cycle: number;
  /**
   * The customer's acknowledgment: `done` sent, `skipped` (with its reason,
   * `skipped_no_allowance` among them), `failed`, or still `pending` /
   * `in_progress`. Null when none was owed.
   */
  acknowledgment: { status: string; reason: string | null } | null;
  merchant_email?: { status: string; reason: string | null } | null;
  reconfirmation: {
    state: 'requested' | 'scheduled' | 'sending' | 'failed' | null;
    scheduled_for: string | null;
    last_error: string | null;
  };
}

/**
 * States the retry endpoint distinguishes when deciding whether a re-send is
 * safe.
 *
 * Not a merchant-facing vocabulary: the dashboard renders only the nine values
 * the `verification_status` enum can hold. The extra members here
 * (`accepted`, `processing`, `ineligible`, `blocked`, `review_required`)
 * describe an order that has not reached a verification yet, or one whose
 * dispatch outcome is unresolved — distinctions retry safety needs and the UI
 * does not. `awaiting_start` (held, nothing will be sent until released) and
 * `not_started` (withdrawn before release) are never retryable.
 */
export const RETRY_GUARD_STATUSES = [
  'awaiting_start',
  'not_started',
  'accepted',
  'processing',
  'ineligible',
  'blocked',
  'pending',
  'sent',
  'delivered',
  'read',
  'confirmed',
  'canceled',
  'expired',
  'failed',
  'no_reply',
  'no_whatsapp',
  'awaiting_deposit',
  'on_hold',
  'review_required',
] as const;

export type RetryGuardStatus = (typeof RETRY_GUARD_STATUSES)[number];

export interface RetryGuardStateDto {
  status: RetryGuardStatus;
  reason: string | null;
  verification_id: string | null;
  retryable: boolean;
}

export interface RetryManualOrderVerificationResponseDto {
  orderId: string;
  verificationId?: string;
  lifecycle: RetryGuardStateDto;
  duplicate: boolean;
}

/**
 * Included verifications left in the current period.
 *
 * Reported alongside the permissions because the client needs both to decide
 * whether creating an order is offered at all: a merchant may hold the
 * permission and still have nothing left to spend it on. `remaining` is
 * pre-computed so no caller has to rediscover that it clamps at zero.
 */
export interface DashboardUsageBudgetDto {
  credit_denial?: CreditDenialCode | null;
  used: number;
  limit: number;
  remaining: number;
  period_end: string | null;
}

/** How confirmations currently behave, as the settings line shows it. */
export interface DashboardSettingsSummaryDto {
  auto_verify_enabled: boolean;
  follow_up_enabled: boolean;
  follow_up_delay_minutes: number;
  quiet_hours_enabled: boolean;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  /**
   * The store's shipping notifications switch. Absent where the feature does
   * not exist (env switch off, or a platform without a shipping source).
   */
  shipping_notifications_enabled?: boolean;
}

export interface PaginatedResponse<T> {
  data: T[];
  next_cursor: string | null;
  total_count?: number;
  page_context?: {
    source: DashboardSourceState;
    reporting_timezone?: string;
    automation: {
      is_auto_verify_enabled: boolean;
      follow_up_enabled: boolean;
      quiet_hours_enabled: boolean;
    };
    /** The same summary the dashboard shows under its title. */
    settings?: DashboardSettingsSummaryDto;
    permissions?: {
      can_send_test_verification: boolean;
      can_cancel_orders: boolean;
      can_create_manual_order: boolean;
      can_retry_verifications?: boolean;
    };
    usage?: DashboardUsageBudgetDto;
    /** Orders waiting for capacity; the list shows the same warning. */
    capacity?: CapacitySummaryDto;
    /** Rows per confirmations tab for the period, search ignored. */
    tab_counts?: Record<VerificationListTab, number>;
  };
}

export interface VerificationStatsDto {
  date_range: DashboardDateRange;
  /** IANA zone the date range was bucketed in; clients format rows with it. */
  reporting_timezone: string;
  source: DashboardSourceState;
  automation: {
    is_auto_verify_enabled: boolean;
    follow_up_enabled: boolean;
    quiet_hours_enabled: boolean;
  };
  totals: {
    total: number;
    in_progress: number;
    needs_attention: number;
    pending: number;
    failed: number;
    awaiting_reply: number;
    confirmed: number;
    canceled: number;
    customer_canceled: number;
    sent: number;
    delivered: number;
    read: number;
    follow_ups_sent: number;
    reply_rate: number;
    confirmation_rate: number;
  };
  usage: {
    used: number;
    limit: number;
    period_start: string | null;
    period_end: string | null;
    /** Real orders confirmed since the usage period started. */
    confirmed_in_period: number;
    confirmed_value_in_period: string;
  };
  savings: {
    avg_shipping_cost: number;
    currency: string;
    money_saved: number;
  };
}

export interface DashboardSourceState {
  status: 'connected' | 'disconnected' | 'not_connected';
  integration_id: string | null;
  platform_type: string | null;
}

export class GetVerificationOverviewQueryDto {
  @IsOptional()
  @IsIn(DASHBOARD_DATE_RANGE_VALUES)
  date_range?: DashboardDateRange;

  /** Needs action items for one reason only, before the overview limit. */
  @IsOptional()
  @IsIn(NEEDS_ACTION_REASON_FILTERS)
  reason?: NeedsActionReasonFilter;
}

export interface NeedsActionItemDto {
  verification_id: string;
  order_id: string;
  external_order_id: string | null;
  platform: string | null;
  order_number: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  total_price: string | null;
  currency: string | null;
  /** When the order reached Akeed. */
  created_at: string | null;
  /** The newest thing recorded on the row; `created_at` when nothing is. */
  updated_at: string | null;
  reason: {
    type: NeedsActionReason;
    /** First message time, or the read time for `read_no_reply`. */
    since: string | null;
    /** Whole hours since `since`. */
    hours: number | null;
    failure_code: string | null;
  };
  capabilities: VerificationRowCapability[];
  customer_history?: CustomerHistory | null;
  /** Set for `change_requested`. */
  change_request?: ChangeRequestSummaryDto | null;
  deposit?: DepositSummaryDto;
  /** Set for `delivery_request` and `shipping_not_reachable`. */
  shipping?: ShippingSummaryDto | null;
  /** Set for `possible_duplicate`. */
  duplicate_of?: DuplicateOfSummaryDto | null;
}

export interface CapacitySummaryDto {
  blocked_count: number;
  held_orders_state: HeldOrdersState | null;
  /** `credits`: prepaid credits; `plan`: a plan allowance. */
  mode: 'plan' | 'credits';
  /** Confirmations (plan) or credits left to send with. */
  remaining: number;
  action: CapacityAction;
  /** The recurring paid plan that can be bought again to start a fresh period now. */
  renew_plan_id: BillingPlanId | null;
  /** When the allowance renews (YYYY-MM-DD); null for credits and one-time plans. */
  reset_at: string | null;
}

/** Everything the embedded dashboard shows, from one request. */
export interface VerificationOverviewDto {
  deposits?: {
    requested: number;
    receipt_received: number;
    marked_received: number;
  };
  date_range: DashboardDateRange;
  reporting_timezone: string;
  source: DashboardSourceState;
  settings: DashboardSettingsSummaryDto;
  /** Null when there is no single active source to bill. */
  usage: {
    used: number;
    limit: number;
    percent: number;
    state: UsageState;
    /**
     * Shopify plans: the Akeed and own-number pools as persisted, which paid
     * each send. Null for prepaid credits.
     */
    pools?: UsagePools | null;
  } | null;
  /**
   * Orders waiting for sending capacity and what unblocks them. Null when
   * there is no single active source. The dashboard warns while
   * `blocked_count` is above zero.
   */
  capacity: CapacitySummaryDto | null;
  kpis: {
    confirmed: {
      count: number;
      /** Largest currency first; one entry per currency seen. */
      value: Array<{ currency: string; amount: string }>;
    };
    canceled_before_shipping: {
      count: number;
      /** What the canceled orders were worth; largest currency first. */
      value: Array<{ currency: string; amount: string }>;
    };
    confirmation_rate: {
      /** Percent of sent, one decimal; null when nothing was sent. */
      rate: number | null;
      confirmed: number;
      sent: number;
    };
  };
  /**
   * What the orders canceled through Akeed saved the store: each would have
   * been shipped and refused. `cost` is null when the store has no cost of
   * its own and its order currency has no default; `amount` is null then.
   */
  savings: {
    orders: number;
    cost: RefusedOrderCost | null;
    amount: number | null;
    /** The currency a cost is entered in; null before the store has orders. */
    currency: string | null;
  };
  funnel: MessageFunnel;
  /** How quickly customers answered; null until there are enough replies. */
  reply_time: { median_seconds: number | null; replies: number };
  needs_action: {
    count: number;
    /** Receipts to review in the period; absent while deposits are off. */
    receipts_to_review?: number;
    /** The reason filter applied to the items, if any. */
    reason?: NeedsActionReasonFilter;
    items: NeedsActionItemDto[];
  };
  /** Added by the controller from the caller's role. */
  permissions?: { can_confirm_orders: boolean; can_edit_settings: boolean };
}
