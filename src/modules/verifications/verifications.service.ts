import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  capacityAction,
  renewableSubscriptionPlanId,
} from '../../shared/billing/usage-alert.policy';
import {
  displayedUsage,
  toDisplayedBalance,
} from '../../shared/billing/merchant-credits';
import { IntegrationsRepository } from '../../infrastructure/database/repositories/integrations.repository';
import { BillingEntitlementService } from '../verification-core/billing-entitlement.service';
import { capacityRecoveryReadiness } from '../capacity-recovery/capacity-recovery-readiness';
import { readUsageAlertsConfig } from '../../shared/config/usage-alerts.config';
import {
  blockedOrderCutoff,
  type HeldOrdersState,
} from '../../shared/verification/capacity-block';
import { CustomerInquiriesRepository } from '../../infrastructure/database/repositories/customer-inquiries.repository';
import { OrdersRepository } from '../../infrastructure/database/repositories/orders.repository';
import { VerificationsRepository } from '../../infrastructure/database/repositories/verifications.repository';
import { integrations } from '../../infrastructure/database/schema';
import {
  DashboardDateRange,
  DashboardSourceState,
  DashboardUsageBudgetDto,
  GetVerificationStatsQueryDto,
  GetVerificationsQueryDto,
  VerificationProgressQueryDto,
  PaginatedResponse,
  VerificationListItemDto,
  VerificationStatsDto,
} from '../orders/dto/dashboard.dto';
import { ShippingNotificationsRepository } from '../../infrastructure/database/repositories/shipping-notifications.repository';
import { ShippingNotificationsService } from '../shipping-notifications/shipping-notifications.service';
import { toShippingSummary } from '../../shared/shipping/shipping-summary';
import { VerificationStatus } from '../../shared/interfaces/verification.interface';
import {
  canRetryVerification,
  readProviderErrorCode,
  readVerificationReason,
  type VerificationRowCapability,
} from '../../shared/verification/verification-row-actions';
import {
  resolveDashboardDateRangeBounds,
  resolveDashboardTimezone,
} from '../orders/services/dashboard-date-range';

import {
  decodeMessageCursor,
  decodeCursor,
  encodeCursor,
} from '../orders/services/pagination.helpers';
import {
  dbCounters,
  recallAuthIntegration,
} from '../../shared/request-context/request-context';
import { CommerceOutcomeRegistryService } from '../commerce-outcomes/commerce-outcome-registry.service';
import { CommerceOutcomeSyncsRepository } from '../../infrastructure/database/repositories/commerce-outcome-syncs.repository';
import { VerificationAutoCancellationsRepository } from '../../infrastructure/database/repositories/verification-auto-cancellations.repository';
import {
  CustomerCancellationsRepository,
  type CustomerCancellationRow,
} from '../../infrastructure/database/repositories/customer-cancellations.repository';
import {
  VerificationChangeRequestsRepository,
  type ChangeRequestEffectRow,
  type ChangeRequestRow,
} from '../../infrastructure/database/repositories/verification-change-requests.repository';
import {
  selectOutcomeSync,
  toRemoteSync,
  changeRequestSyncRevision,
  type RemoteSyncDto,
} from '../../shared/verification/outcome-sync';
import type {
  CancelOrderResponse,
  CommerceOutcomeAction,
  CommerceOutcomeOperationResult,
} from '../../shared/commerce/commerce-outcome';
import {
  buildBackendLog,
  normalizeError,
} from '../../shared/logging/backend-log.util';
import type { AuthenticatedUser } from '../auth/guards/dual-auth.guard';
import { assertOrganizationWriteAllowed } from '../auth/organization-role';
import { isSyntheticOrder } from '../../shared/commerce/synthetic-order';
import {
  MANUALLY_CONFIRMABLE_STATUSES,
  type HeldOrderListRow,
  type NeedsActionRow,
} from '../../infrastructure/database/repositories/verifications.repository';
import {
  NEEDS_ACTION_TOP_LIMIT,
  NO_REPLY_CANCELLABLE_REASONS,
  NO_REPLY_CANCELLABLE_STATUSES,
  isMerchantCancellationSource,
} from '../../shared/verification/verification-needs-action';
import {
  buildMessageFunnel,
  rateOfSent,
  resolveTypicalReplySeconds,
  resolveUsage,
} from '../../shared/verification/verification-metrics';
import {
  moneySaved,
  resolveRefusedOrderCost,
} from '../../shared/savings/refused-order-cost.policy';
import { VerificationHubService } from '../verification-core/verification-hub.service';
import {
  resolveFollowUpScheduledFor,
  resolveAutoCancelView,
  type AutoCancelView,
  resolveHeldScheduledFor,
  resolveScheduledFor,
} from './verification-schedule.policy';
import {
  addOtherStores,
  resolveCustomerHistory,
  type CustomerHistory,
  type OtherStoresHistory,
} from '../../shared/verification/customer-history';
import { CustomerPhoneHasher } from '../../shared/customers/customer-phone-hasher';
import { CustomerPhoneArchiveRepository } from '../../infrastructure/database/repositories/customer-phone-archive.repository';
import { PHONE_HISTORY_BATCH_MAX } from '../../infrastructure/database/repositories/customer-phone-archive.sql';
import {
  VERIFICATION_EXPORT_ROW_LIMIT,
  buildVerificationsCsv,
} from './verification-export';
import type {
  DashboardSettingsSummaryDto,
  ExportVerificationsQueryDto,
  GetVerificationOverviewQueryDto,
  DuplicateOfSummaryDto,
  NeedsActionItemDto,
  ChangeRequestSummaryDto,
  ShippingSummaryDto,
  VerificationOverviewDto,
  CapacitySummaryDto,
} from '../orders/dto/dashboard.dto';

/** What POST /api/verifications/:id/confirm answers. */
export interface OutcomeSyncRetryResponse {
  success: true;
  verificationId: string;
  remote_sync: RemoteSyncDto | null;
}

/** What POST /api/verifications/:id/hold/release answers. */
export interface HoldReleaseResponse {
  success: true;
  verificationId: string;
  /** Where the send path left it: usually `pending` or `sent`. */
  status: string;
}

export interface ManualConfirmationResponse {
  success: true;
  verificationId: string;
  status: 'confirmed';
  alreadyConfirmed?: boolean;
}

function depositSummary(row: DepositListRecord | undefined) {
  return row ? { deposit: depositView(row, true, row.receiptState) } : {};
}

const DEFAULT_FOLLOW_UP_DELAY_MINUTES = 120;
const MS_PER_HOUR = 3_600_000;

/** Digits of a search term, or undefined when nothing searchable remains. */
function toSearchDigits(term: string | undefined): string | undefined {
  const digits = term?.replace(/\D/g, '') ?? '';
  return digits.length > 0 ? digits : undefined;
}

function readConfirmationSource(
  value: string | null | undefined,
): 'customer' | 'merchant_manual' | null {
  return value === 'customer' || value === 'merchant_manual' ? value : null;
}

const ALLOWED_STATUSES: VerificationStatus[] = [
  'awaiting_deposit',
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
  'blocked',
  'on_hold',
];

/**
 * What the list filter accepts: the nine stored statuses plus the derived
 * hold value. 'awaiting_start' is not a `verification_status`; it describes
 * an order that has no verification yet, so it is answered from held orders
 * rather than from the enum.
 */
type ListStatusFilter = VerificationStatus | 'awaiting_start';

const ALLOWED_LIST_STATUSES: ListStatusFilter[] = [
  ...ALLOWED_STATUSES,
  'awaiting_start',
];

const DEFAULT_STATS_DATE_RANGE: DashboardDateRange = 'last_30_days';

/**
 * The one extra value the status filter accepts beyond the nine
 * `verification_status` enum members: it selects the imported orders that
 * have no verification yet, whatever their stage (awaiting_start, queued,
 * sending).
 */
const HELD_STATUS = 'awaiting_start';

/** The newest of the given timestamps, or null when none is a date. */
export function latestTimestamp(
  values: ReadonlyArray<string | null | undefined>,
): string | null {
  let latest: string | null = null;
  let latestTime = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (Number.isNaN(time) || time <= latestTime) continue;
    latest = value;
    latestTime = time;
  }
  return latest;
}

/** Narrows a merged row to the held projection `toHeldListRow` produced. */
function isHeldRow(row: unknown): row is { held: true } {
  return typeof row === 'object' && row !== null && 'held' in row;
}

/** Shapes a held order like the verification rows it is listed beside. */
function toHeldListRow(row: HeldOrderListRow) {
  return {
    // A held order has no verification, so the order id is the row identity.
    // It is also what `order_id` reports, which keeps the pair unambiguous.
    id: row.id,
    orderId: row.orderId,
    // Not a verification_status: where the order stands before it has one.
    status: row.stage,
    metadata: null,
    createdAt: row.createdAt,
    lastSentAt: null,
    deliveredAt: null,
    readAt: null,
    confirmedAt: null,
    canceledAt: null,
    expiredAt: null,
    noReplyAt: null,
    noWhatsappAt: null,
    followUpAttempts: 0,
    followUpSentAt: null,
    held: true as const,
    order: {
      orgId: row.orgId,
      integrationId: row.integrationId,
      externalOrderId: row.externalOrderId,
      orderNumber: row.orderNumber,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      totalPrice: row.totalPrice,
      currency: row.currency,
      lineItems: row.lineItems,
      shippingRegion: row.shippingRegion,
      shippingAddress: row.shippingAddress,
      isTest: row.isTest,
    },
  };
}

/**
 * Merge two newest-first streams into one, keeping (created_at, id) order.
 *
 * Both sides are already sorted and already cursor-filtered, so taking the
 * larger head repeatedly gives the same page a single UNION would, without
 * touching the single-table list query.
 */
function mergeByRecency<
  A extends { createdAt: string | null; id: string },
  B extends { createdAt: string | null; id: string },
>(left: A[], right: B[], limit: number): Array<A | B> {
  const merged: Array<A | B> = [];
  let a = 0;
  let b = 0;
  while (merged.length < limit && (a < left.length || b < right.length)) {
    if (a >= left.length) merged.push(right[b++]);
    else if (b >= right.length) merged.push(left[a++]);
    else merged.push(isNewer(left[a], right[b]) ? left[a++] : right[b++]);
  }
  return merged;
}

function isNewer(
  left: { createdAt: string | null; id: string },
  right: { createdAt: string | null; id: string },
): boolean {
  const l = left.createdAt ?? '';
  const r = right.createdAt ?? '';
  if (l !== r) return l > r;
  return left.id > right.id;
}

/**
 * Rows a listing request answers with when the client does not say.
 *
 * Sized for a table that pages with Load-more rather than page numbers: a
 * screenful, not a scrollful. Every row carries its joined order, so this
 * default is what most requests actually cost.
 */
const DEFAULT_VERIFICATIONS_PAGE_SIZE = 20;
const DEFAULT_REPORTING_TIMEZONE = 'UTC';
const DEFAULT_AVG_SHIPPING_COST = 3;
const DEFAULT_SHIPPING_CURRENCY = 'USD';
const DEFAULT_QUIET_HOURS_ENABLED = false;
type IntegrationRecord = typeof integrations.$inferSelect;

interface VerificationStatusCounts {
  total: number;
  inProgress: number;
  needsAttention: number;
  pending: number;
  failed: number;
  awaitingReply: number;
  confirmed: number;
  canceled: number;
  customerCanceled: number;
  sent: number;
  delivered: number;
  read: number;
  followUpsSent: number;
  confirmationRateSent: number;
  confirmationRateConfirmed: number;
}

/** Stage durations of one dashboard read, in milliseconds. */
type DashboardReadTimings = {
  pageKind?: 'first' | 'continuation';
  returnedRows?: number;
  includeContext?: boolean;
} & Partial<Record<'sourcesMs' | 'pageMs' | 'enrichMs', number>>;

import {
  DepositWorkflowRepository,
  type DepositListRecord,
} from '../../infrastructure/database/repositories/deposit-workflow.repository';
import { depositView } from '../deposits/deposit-workflow.service';

@Injectable()
export class VerificationsService {
  private readonly logger = new Logger(VerificationsService.name);

  constructor(
    private readonly verificationsRepo: VerificationsRepository,
    private readonly billingEntitlements: BillingEntitlementService,
    private readonly integrationsRepo: IntegrationsRepository,
    private readonly ordersRepo: OrdersRepository,
    private readonly commerceOutcomes: CommerceOutcomeRegistryService,
    private readonly verificationHub: VerificationHubService,
    @Optional()
    private readonly outcomeSyncs?: CommerceOutcomeSyncsRepository,
    @Optional()
    private readonly autoCancellations?: VerificationAutoCancellationsRepository,
    @Optional()
    private readonly changeRequests?: VerificationChangeRequestsRepository,
    @Optional()
    private readonly shippingNotifications?: ShippingNotificationsRepository,
    @Optional()
    private readonly shipping?: ShippingNotificationsService,
    @Optional()
    private readonly config?: ConfigService,
    @Optional() private readonly deposits?: DepositWorkflowRepository,
    @Optional()
    private readonly customerCancellations?: CustomerCancellationsRepository,
    @Optional() private readonly inquiries?: CustomerInquiriesRepository,
    @Optional() private readonly phoneHasher?: CustomerPhoneHasher,
    @Optional()
    private readonly phoneArchive?: CustomerPhoneArchiveRepository,
  ) {}

  async listByOrg(
    orgId: string,
    query: GetVerificationsQueryDto,
  ): Promise<PaginatedResponse<VerificationListItemDto>> {
    return this.loggedRead('verifications-list-read', (timings) =>
      this.readList(orgId, query, timings),
    );
  }

  /**
   * One numeric timing line per dashboard read: stage durations, the request's
   * database counters, and no tenant identity.
   */
  private async loggedRead<T>(
    action: 'verifications-list-read' | 'verifications-overview-read',
    read: (timings: DashboardReadTimings) => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    const timings: DashboardReadTimings = {};
    let succeeded = false;
    try {
      const result = await read(timings);
      succeeded = true;
      return result;
    } finally {
      this.logger.log(
        buildBackendLog(VerificationsService.name, {
          action,
          outcome: succeeded ? 'success' : 'failure',
          durationMs: Date.now() - startedAt,
          ...timings,
          ...dbCounters(),
        }),
      );
    }
  }

  async progress(
    orgId: string,
    { kind, ids = [] }: VerificationProgressQueryDto,
  ) {
    const [changed, budget] = await Promise.all([
      kind === 'row'
        ? ids.slice(0, 1)
        : this.verificationsRepo.completedProgress(orgId, ids, kind),
      kind === 'capacity'
        ? this.dashboardSources(orgId).then((sources) =>
            this.resolvePageBudget(
              orgId,
              sources.filter((source) => source.isActive === true),
            ),
          )
        : undefined,
    ]);
    const data = changed.length
      ? (await this.readList(orgId, { limit: changed.length }, {}, changed))
          .data
      : [];
    return {
      data,
      ...(budget
        ? { capacity: budget.capacity ?? null, usage: budget.usage }
        : {}),
    };
  }

  private async readList(
    orgId: string,
    query: GetVerificationsQueryDto,
    timings: DashboardReadTimings,
    targets?: string[],
  ): Promise<PaginatedResponse<VerificationListItemDto>> {
    const statuses = query.messages
      ? undefined
      : this.parseStatuses(query.status);
    const dateRange = query.date_range ?? DEFAULT_STATS_DATE_RANGE;
    const limit = query.limit ?? DEFAULT_VERIFICATIONS_PAGE_SIZE;
    const cursor = query.messages
      ? decodeMessageCursor(query.cursor)
      : decodeCursor(query.cursor);

    const includeContext =
      !targets && (!cursor || query.include_context !== 'false');
    timings.pageKind = cursor ? 'continuation' : 'first';
    timings.includeContext = includeContext;
    // The reporting timezone has to be known before the date range can be
    // resolved, so this read is not part of the parallel batch below.
    const sourcesStartedAt = Date.now();
    const fullSources = includeContext
      ? await this.dashboardSources(orgId)
      : undefined;
    const integrations =
      fullSources ?? (await this.integrationsRepo.findListSources(orgId));
    timings.sourcesMs = Date.now() - sourcesStartedAt;
    const reportingTimezone = this.resolveReportingTimezone(integrations);
    const activeIntegrations = integrations.filter(
      (integration) => integration.isActive === true,
    );
    const contextSources = fullSources?.filter(
      (source) => source.isActive === true,
    );
    const filterPeriod = resolveDashboardDateRangeBounds(
      dateRange,
      reportingTimezone,
    );

    // Held orders live outside `verifications` -- an import creates none --
    // so the page is two sorted streams merged on (created_at, id) rather
    // than one query. Either side is skipped when the status filter excludes
    // it, so the common case still costs exactly what it did before.
    const verificationStatuses = statuses?.filter(
      (status): status is VerificationStatus => status !== HELD_STATUS,
    );
    const tab = query.tab && query.tab !== 'all' ? query.tab : undefined;
    const searchDigits = toSearchDigits(query.q);
    const wantsVerifications =
      !verificationStatuses || verificationStatuses.length > 0;
    // A held order has no verification, so it belongs to no outcome tab, and
    // it has not been messaged, so a search for "who did we message" skips it.
    const wantsHeld =
      !targets &&
      !query.messages &&
      (!statuses || statuses.includes(HELD_STATUS)) &&
      !tab &&
      !searchDigits &&
      !query.reason;
    const importBatchId = query.importBatchId;
    const reason = query.reason;
    const details =
      !cursor && query.known_details
        ? { knownDetails: query.known_details }
        : {};
    const refinement = {
      tab,
      searchDigits,
      reason,
      withActionReason: true,
      ...details,
    };
    const reuseTabCount =
      !query.messages && !statuses && !searchDigits && !reason;
    const messagePage = query.messages
      ? await this.inquiries!.page(
          orgId,
          query.messages,
          limit,
          cursor,
          searchDigits,
          includeContext,
        )
      : undefined;
    const selectedIds = targets ?? messagePage?.items.map((item) => item.id);

    const pageStartedAt = Date.now();
    const [
      verifications,
      filteredCount,
      heldRows,
      heldCount,
      budget,
      tabCounts,
    ] = await Promise.all([
      selectedIds
        ? selectedIds.length
          ? this.verificationsRepo.findByOrg(orgId, undefined, undefined, {
              verificationIds: selectedIds,
              ...details,
              limit: limit + 1,
              withActionReason: true,
            })
          : []
        : wantsVerifications
          ? this.verificationsRepo.findByOrg(
              orgId,
              verificationStatuses,
              filterPeriod,
              {
                cursor,
                limit: limit + 1,
                importBatchId,
                ...refinement,
              },
            )
          : [],
      !includeContext
        ? 0
        : messagePage
          ? messagePage.total
          : wantsVerifications && !reuseTabCount
            ? this.verificationsRepo.countByOrg(
                orgId,
                verificationStatuses,
                filterPeriod,
                importBatchId,
                refinement,
              )
            : 0,
      wantsHeld
        ? this.verificationsRepo.findHeldByOrg(orgId, filterPeriod, {
            cursor,
            limit: limit + 1,
            importBatchId,
          })
        : [],
      includeContext
        ? this.verificationsRepo.countHeldByOrg(
            orgId,
            filterPeriod,
            importBatchId,
          )
        : 0,
      contextSources
        ? this.resolvePageBudget(orgId, contextSources)
        : undefined,
      includeContext
        ? this.verificationsRepo.countByTab(orgId, filterPeriod, importBatchId)
        : undefined,
    ]);
    timings.pageMs = Date.now() - pageStartedAt;
    const totalCount =
      reuseTabCount && tabCounts ? tabCounts[tab ?? 'all'] : filteredCount;

    if (selectedIds)
      verifications.sort(
        (a, b) => selectedIds.indexOf(a.id) - selectedIds.indexOf(b.id),
      );
    const merged = mergeByRecency(
      verifications,
      heldRows.map(toHeldListRow),
      limit + 1,
    );
    const hasMore = merged.length > limit;
    const items = hasMore ? merged.slice(0, limit) : merged;

    timings.returnedRows = items.length;
    const nextCursor =
      hasMore && items.length > 0
        ? encodeCursor(
            messagePage?.items[items.length - 1] ?? items[items.length - 1],
          )
        : null;

    // One query for the page. Sources that do not track synchronization
    // have no rows, and their items report null.
    const verificationIds = items
      .filter((item) => !isHeldRow(item))
      .map((item) => item.id);
    const enrichStartedAt = Date.now();
    const [
      syncRows,
      historyOf,
      autoCancelRows,
      changeRequestOf,
      shippingOf,
      deposits,
      customerCancellations,
      inquiries,
      duplicateOf,
    ] = await Promise.all([
      this.outcomeSyncs?.findByCorrelationIds(orgId, verificationIds) ?? [],
      this.loadCustomerHistory(orgId, items),
      this.autoCancellations?.findByVerificationIds(orgId, verificationIds) ??
        [],
      this.loadChangeRequests(orgId, verificationIds),
      this.loadShipping(orgId, verificationIds),
      this.deposits?.forList(orgId, verificationIds),
      this.customerCancellations?.findByVerificationIds(
        orgId,
        verificationIds,
      ) ?? Promise.resolve<CustomerCancellationRow[]>([]),
      this.inquiries?.forList(orgId, verificationIds),
      this.loadDuplicateOf(
        orgId,
        items.map((item) => (isHeldRow(item) ? null : item.duplicateOfOrderId)),
      ),
    ]);
    const customerCancellationByVerification = new Map(
      customerCancellations.map(
        (row) =>
          [
            row.verificationId,
            {
              status:
                row.status === 'queued' || row.status === 'submitted'
                  ? ('pending' as const)
                  : row.status,
              reason: row.reason,
            },
          ] as const,
      ),
    );
    timings.enrichMs = Date.now() - enrichStartedAt;
    const autoCancelOf = (verificationId: string) =>
      autoCancelRows.find((row) => row.verificationId === verificationId);

    const now = new Date();
    const sourceOf = (integrationId: string | null | undefined) =>
      integrations.find((integration) => integration.id === integrationId);

    return {
      data: items
        .map((verification) => ({
          // A held order offers nothing to cancel or retry: nothing has been
          // sent, and only POST /start may move it. The single-order read
          // already reports it non-retryable, so the list agrees with it.
          capabilities: isHeldRow(verification)
            ? []
            : this.resolveRowCapabilities(
                verification,
                orgId,
                activeIntegrations,
              ),
          cancellation_operation: this.readCancellationOperation(
            verification.metadata,
          ),
          remote_sync: this.readRemoteSync(
            verification,
            syncRows,
            changeRequestOf(verification.id),
          ),
          id: verification.id,
          ...(!isHeldRow(verification) && inquiries?.has(verification.id)
            ? { customer_messages: inquiries.get(verification.id) }
            : {}),
          ...depositSummary(deposits?.get(verification.id)),
          ...(!isHeldRow(verification) && verification.duplicateOfOrderId
            ? { duplicate_of: duplicateOf(verification.duplicateOfOrderId) }
            : {}),
          status: verification.status as VerificationStatus,
          reason: readVerificationReason(verification.metadata),
          order_id: verification.orderId,
          order_number: verification.order?.orderNumber ?? null,
          is_test: isSyntheticOrder(verification.order),
          customer_name: verification.order?.customerName ?? null,
          customer_phone: verification.order?.customerPhone ?? null,
          ...(!isHeldRow(verification) &&
          typeof verification.order?.detailsVersion === 'string'
            ? {
                details_version: verification.order.detailsVersion,
                reuse_details: verification.order.reuseDetails === true,
              }
            : {}),
          line_items:
            verification.order?.lineItems?.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              unit_price: item.unitPrice,
              options: (item.options ?? []).map((option) => ({
                ...(option.name !== undefined ? { name: option.name } : {}),
                value: option.value,
              })),
            })) ?? null,
          shipping_region: verification.order?.shippingRegion ?? null,
          shipping_address: verification.order?.shippingAddress ?? null,
          total_price: verification.order?.totalPrice
            ? verification.order.totalPrice.toString()
            : null,
          currency: verification.order?.currency ?? null,
          created_at: verification.createdAt ?? null,
          last_sent_at: verification.lastSentAt ?? null,
          delivered_at: verification.deliveredAt ?? null,
          read_at: verification.readAt ?? null,
          confirmed_at: verification.confirmedAt ?? null,
          canceled_at: verification.canceledAt ?? null,
          expired_at: verification.expiredAt ?? null,
          no_reply_at: verification.noReplyAt ?? null,
          no_whatsapp_at: verification.noWhatsappAt ?? null,
          follow_up_attempts: verification.followUpAttempts ?? 0,
          follow_up_sent_at: verification.followUpSentAt ?? null,
          external_order_id: verification.order?.externalOrderId ?? null,
          platform: this.resolvePlatform(
            verification.order?.integrationId,
            integrations,
          ),
          action_reason: isHeldRow(verification)
            ? null
            : (verification.actionReason ?? null),
          failure_code:
            (isHeldRow(verification) ? null : verification.deliveryErrorCode) ??
            readProviderErrorCode(verification.metadata),
          confirmation_source: isHeldRow(verification)
            ? null
            : readConfirmationSource(verification.confirmationSource),
          cancellation_source: isHeldRow(verification)
            ? null
            : (verification.cancellationSource ?? null),
          ...(customerCancellationByVerification.has(verification.id)
            ? {
                customer_cancellation: customerCancellationByVerification.get(
                  verification.id,
                ),
              }
            : {}),
          canceled_in_store:
            verification.status === 'canceled' &&
            this.readCancellationOperation(verification.metadata) !== undefined,
          updated_at: isHeldRow(verification)
            ? verification.createdAt
            : (verification.updatedAt ?? verification.createdAt ?? null),
          scheduled_for: isHeldRow(verification)
            ? resolveHeldScheduledFor(
                verification.status,
                sourceOf(verification.order?.integrationId),
                now,
              )
            : resolveScheduledFor(verification, now),
          follow_up_scheduled_for: isHeldRow(verification)
            ? null
            : resolveFollowUpScheduledFor(
                verification,
                sourceOf(verification.order?.integrationId),
                now,
              ),
          customer_history: historyOf(verification),
          auto_cancel: isHeldRow(verification)
            ? null
            : resolveAutoCancelView(
                verification,
                sourceOf(verification.order?.integrationId),
                autoCancelOf(verification.id),
                isSyntheticOrder(verification.order),
                now,
              ),
          change_request: isHeldRow(verification)
            ? null
            : changeRequestOf(verification.id),
          shipping: isHeldRow(verification)
            ? null
            : shippingOf(verification.id),
        }))
        .map((item) => this.withAutoCancelCapability(item)),
      next_cursor: nextCursor,
      ...(fullSources && contextSources && budget && tabCounts
        ? {
            total_count: totalCount + (wantsHeld ? heldCount : 0),
            page_context: {
              source: this.resolveDashboardSourceState(fullSources),
              reporting_timezone: reportingTimezone,
              automation:
                this.resolveDashboardAutomationSettings(contextSources),
              // Several active sources have no one answer; the line is left out.
              settings:
                contextSources.length === 1
                  ? this.resolveSettingsSummary(contextSources[0])
                  : undefined,
              usage: budget.usage,
              capacity: budget.capacity,
              tab_counts: {
                ...tabCounts,
                all: tabCounts.all + heldCount,
              },
            },
          }
        : {}),
    };
  }

  /**
   * Everything the embedded dashboard shows, in one request.
   *
   * Counts and sums are computed in SQL over the period's real orders; this
   * only composes them. The needs-action rule is the same SQL expression the
   * confirmations list filters on, so the card and the tab always agree.
   */
  async getOverview(
    orgId: string,
    query: GetVerificationOverviewQueryDto,
  ): Promise<VerificationOverviewDto> {
    return this.loggedRead('verifications-overview-read', (timings) =>
      this.readOverview(orgId, query, timings),
    );
  }

  private async readOverview(
    orgId: string,
    query: GetVerificationOverviewQueryDto,
    timings: DashboardReadTimings,
  ): Promise<VerificationOverviewDto> {
    const dateRange = query.date_range ?? DEFAULT_STATS_DATE_RANGE;
    const sourcesStartedAt = Date.now();
    const integrations = await this.dashboardSources(orgId);
    timings.sourcesMs = Date.now() - sourcesStartedAt;
    const activeIntegrations = integrations.filter(
      (integration) => integration.isActive === true,
    );
    if (activeIntegrations.length > 1)
      throw new ConflictException(
        'Multiple active commerce sources require staff review',
      );
    const reportingTimezone = this.resolveReportingTimezone(integrations);
    const period = resolveDashboardDateRangeBounds(
      dateRange,
      reportingTimezone,
    );
    const now = new Date().toISOString();
    const source = activeIntegrations[0];

    const pageStartedAt = Date.now();
    const [
      counts,
      confirmedValue,
      canceledValue,
      replyTiming,
      topRows,
      receiptsToReview,
      budget,
      depositCounts,
      orderCurrency,
    ] = await Promise.all([
      this.verificationsRepo.getOverviewCounts(orgId, period),
      this.verificationsRepo.getConfirmedValueByCurrency(orgId, period),
      this.verificationsRepo.getCanceledValueByCurrency(orgId, period),
      this.verificationsRepo.getReplyTiming(orgId, period),
      this.verificationsRepo.findNeedsActionTop(
        orgId,
        period,
        NEEDS_ACTION_TOP_LIMIT,
        query.reason,
      ),
      this.verificationsRepo.countNeedsActionReason(
        orgId,
        period,
        'deposit_receipt_review',
      ),
      source ? this.readCapacityBudget(orgId, source, new Date(now)) : null,
      this.deposits?.counts(orgId, period.startAt, period.endAt),
      source?.refusedOrderCost
        ? null
        : source
          ? this.ordersRepo.findLatestOrderCurrency(orgId, source.id)
          : null,
    ]);
    const entitlement = budget?.entitlement;
    const refusedOrderCost = resolveRefusedOrderCost({
      merchantCost: source?.refusedOrderCost,
      merchantCurrency: source?.refusedOrderCostCurrency,
      orderCurrency,
    });
    timings.pageMs = Date.now() - pageStartedAt;
    const enrichStartedAt = Date.now();
    const [historyOf, changeRequestOf, shippingOf, deposits, duplicateOf] =
      await Promise.all([
        this.loadCustomerHistory(orgId, topRows),
        this.loadChangeRequests(
          orgId,
          topRows.map((row) => row.id),
        ),
        this.loadShipping(
          orgId,
          topRows.map((row) => row.id),
        ),
        this.deposits?.forList(
          orgId,
          topRows.map((row) => row.id),
        ),
        this.loadDuplicateOf(
          orgId,
          topRows.map((row) => row.duplicateOfOrderId),
        ),
      ]);
    timings.enrichMs = Date.now() - enrichStartedAt;

    return {
      date_range: dateRange,
      ...(depositCounts && Object.values(depositCounts).some(Boolean)
        ? { deposits: depositCounts }
        : {}),
      reporting_timezone: reportingTimezone,
      source: this.resolveDashboardSourceState(integrations),
      settings: this.resolveSettingsSummary(source),
      usage: entitlement
        ? {
            ...resolveUsage(
              displayedUsage(entitlement).used,
              displayedUsage(entitlement).limit,
            ),
            pools: entitlement.pools ?? null,
          }
        : null,
      capacity: budget?.capacity ?? null,
      kpis: {
        confirmed: { count: counts.confirmed, value: confirmedValue },
        canceled_before_shipping: {
          count: counts.customerCanceled,
          value: canceledValue,
        },
        confirmation_rate: {
          rate: rateOfSent(
            counts.confirmationRateConfirmed,
            counts.confirmationRateSent,
          ),
          confirmed: counts.confirmationRateConfirmed,
          sent: counts.confirmationRateSent,
        },
      },
      savings: {
        orders: counts.savedOrders,
        cost: refusedOrderCost,
        amount: moneySaved(counts.savedOrders, refusedOrderCost),
        currency:
          refusedOrderCost?.currency ?? orderCurrency?.toUpperCase() ?? null,
      },
      funnel: buildMessageFunnel(counts),
      reply_time: {
        median_seconds: resolveTypicalReplySeconds(
          replyTiming.medianSeconds,
          replyTiming.replies,
        ),
        replies: replyTiming.replies,
      },
      needs_action: {
        count: counts.needsAction,
        ...(receiptsToReview === null
          ? {}
          : { receipts_to_review: receiptsToReview }),
        ...(query.reason ? { reason: query.reason } : {}),
        items: topRows.map((row) => ({
          ...this.toNeedsActionItem(
            row,
            orgId,
            activeIntegrations,
            integrations,
            now,
            changeRequestOf(row.id),
          ),
          shipping: shippingOf(row.id),
          ...depositSummary(deposits?.get(row.id)),
          customer_history: historyOf(row),
          ...(row.duplicateOfOrderId
            ? { duplicate_of: duplicateOf(row.duplicateOfOrderId) }
            : {}),
        })),
      },
    };
  }

  /**
   * Orders waiting for capacity and what unblocks them. Only a prepaid-credit
   * entitlement carries `credits`, so that is what decides the mode.
   */
  private resolveCapacity(
    entitlement: Awaited<
      ReturnType<BillingEntitlementService['readEntitlement']>
    >,
    blockedCount: number,
    heldOrdersState: HeldOrdersState | null,
    billingStatus: string | null | undefined,
  ): CapacitySummaryDto {
    const mode = 'credits' in entitlement ? 'credits' : 'plan';
    const credits = 'credits' in entitlement ? entitlement.credits : null;
    // Counts the spare like the billing summary, so both show one balance.
    const remaining =
      mode === 'credits'
        ? toDisplayedBalance(
            Math.max(credits?.availableCredits ?? 0, 0),
            credits?.spareCredit,
          )
        : Math.max(entitlement.includedLimit - entitlement.consumedCount, 0);
    return {
      blocked_count: blockedCount,
      held_orders_state: heldOrdersState,
      mode,
      remaining,
      action: capacityAction({ mode, planId: entitlement.planId }),
      renew_plan_id:
        mode === 'plan' && heldOrdersState === 'out_of_capacity'
          ? renewableSubscriptionPlanId({
              planId: entitlement.planId,
              billingStatus,
            })
          : null,
      reset_at: mode === 'plan' ? entitlement.periodEnd : null,
    };
  }

  /**
   * The confirmations list as a CSV file, for handing confirmed orders to a
   * courier. Same filters as the list; refuses rather than truncates when the
   * set is larger than one file holds.
   */
  async exportByOrg(
    orgId: string,
    query: ExportVerificationsQueryDto,
  ): Promise<string> {
    const integrations = await this.integrationsRepo.findByOrg(orgId);
    const reportingTimezone = this.resolveReportingTimezone(integrations);
    const period = resolveDashboardDateRangeBounds(
      query.date_range ?? DEFAULT_STATS_DATE_RANGE,
      reportingTimezone,
    );
    const rows = await this.verificationsRepo.findForExport(
      orgId,
      period,
      {
        tab: query.tab && query.tab !== 'all' ? query.tab : undefined,
        searchDigits: toSearchDigits(query.q),
        importBatchId: query.importBatchId,
      },
      VERIFICATION_EXPORT_ROW_LIMIT + 1,
    );
    if (rows.length > VERIFICATION_EXPORT_ROW_LIMIT) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Too many orders to export at once. Narrow the period or tab.',
        code: 'VERIFICATION_EXPORT_TOO_LARGE',
      });
    }
    return buildVerificationsCsv(rows, reportingTimezone);
  }

  /**
   * Track records for a page of rows: one grouped read of this org's orders
   * and, alongside it, one read of the same phones at other stores.
   *
   * Test rows describe no customer and get null. A held row has no
   * verification, so the totals never counted it and nothing is subtracted.
   */
  private async loadCustomerHistory<
    Row extends {
      status: string | null;
      order?: {
        customerPhone?: string | null;
        isTest?: boolean | null;
        externalOrderId?: string | null;
      } | null;
    },
  >(orgId: string, rows: Row[]): Promise<(row: Row) => CustomerHistory | null> {
    const phones = [
      ...new Set(
        rows
          .filter((row) => !isSyntheticOrder(row.order))
          .map((row) => row.order?.customerPhone)
          .filter((phone): phone is string => Boolean(phone)),
      ),
    ];
    const [ownTotals, otherStores] = await Promise.all([
      this.verificationsRepo.getCustomerHistoryByPhones(orgId, phones),
      this.loadOtherStoresHistory(orgId, phones),
    ]);
    const totals = new Map(ownTotals.map((row) => [row.phone, row]));
    return (row) => {
      const phone = row.order?.customerPhone;
      if (!phone || isSyntheticOrder(row.order)) return null;
      return addOtherStores(
        resolveCustomerHistory(totals.get(phone), {
          status: row.status,
          countsItself: !isHeldRow(row),
        }),
        otherStores.get(phone),
      );
    };
  }

  /**
   * Each phone's orders at every other store, live and deleted, keyed by the
   * phone as the page has it. The other stores add to the history but are not
   * needed for the list, so a failed read leaves this store's history alone.
   */
  private async loadOtherStoresHistory(
    orgId: string,
    phones: string[],
  ): Promise<Map<string, OtherStoresHistory>> {
    const byPhone = new Map<string, OtherStoresHistory>();
    const hasher = this.phoneHasher;
    const archive = this.phoneArchive;
    if (!hasher || !archive || phones.length === 0) return byPhone;
    try {
      const hashOf = new Map(
        phones.flatMap((phone) => {
          const hash = hasher.hash(phone);
          return hash ? [[phone, hash] as const] : [];
        }),
      );
      const hashes = [...new Set(hashOf.values())];
      const byHash = new Map<string, OtherStoresHistory>();
      for (
        let start = 0;
        start < hashes.length;
        start += PHONE_HISTORY_BATCH_MAX
      )
        for (const [hash, counts] of await archive.findPhoneHistory(
          hashes.slice(start, start + PHONE_HISTORY_BATCH_MAX),
          { excludeOrgId: orgId },
        ))
          byHash.set(hash, counts);
      for (const [phone, hash] of hashOf) {
        const counts = byHash.get(hash);
        if (counts) byPhone.set(phone, counts);
      }
    } catch (error) {
      this.logger.warn(
        buildBackendLog(VerificationsService.name, {
          action: 'customer-history-other-stores-read',
          outcome: 'failure',
          orgId,
          ...normalizeError(error),
        }),
      );
      byPhone.clear();
    }
    return byPhone;
  }

  /** How confirmations behave for one source; all off when there is none. */
  private resolveSettingsSummary(
    source: IntegrationRecord | undefined,
  ): DashboardSettingsSummaryDto {
    return {
      auto_verify_enabled: source?.isAutoVerifyEnabled ?? false,
      follow_up_enabled: source?.followUpEnabled ?? false,
      follow_up_delay_minutes:
        source?.followUpDelayMinutes ?? DEFAULT_FOLLOW_UP_DELAY_MINUTES,
      quiet_hours_enabled:
        source?.quietHoursEnabled ?? DEFAULT_QUIET_HOURS_ENABLED,
      quiet_hours_start: source?.quietHoursStart ?? null,
      quiet_hours_end: source?.quietHoursEnd ?? null,
      // Only where the feature exists: the env switch and a shipping source.
      ...(source && this.shipping?.isAvailableFor(source.platformType)
        ? {
            shipping_notifications_enabled:
              source.shippingNotificationsEnabled === true,
          }
        : {}),
    };
  }

  /**
   * The merchant confirms an order by hand (they called the customer, say).
   *
   * Lands on exactly the path a customer's "confirm" reply takes after the
   * status write -- `finalizeVerification` -- so the store receives the same
   * tag. The row records that it was manual; pending follow-up and no-reply
   * jobs see a final status and do nothing.
   */
  async confirmManually(
    user: AuthenticatedUser,
    verificationId: string,
  ): Promise<ManualConfirmationResponse> {
    assertOrganizationWriteAllowed(user.role, {
      message: 'Owner or admin role is required to confirm an order.',
      code: 'VERIFICATION_ROLE_REQUIRED',
    });
    const orgId = user.orgId;
    const verification = await this.verificationsRepo.findByIdForOrg(
      verificationId,
      orgId,
    );
    if (!verification || verification.orgId !== orgId) {
      throw new NotFoundException({
        message: 'Verification not found',
        code: 'VERIFICATION_NOT_FOUND',
      });
    }
    if (verification.status === 'confirmed') {
      return {
        success: true,
        verificationId,
        status: 'confirmed',
        alreadyConfirmed: true,
      };
    }
    if (!MANUALLY_CONFIRMABLE_STATUSES.includes(verification.status)) {
      throw new ConflictException({
        message: `A verification with status '${verification.status}' cannot be confirmed manually`,
        code: 'VERIFICATION_NOT_CONFIRMABLE',
      });
    }

    // A customer who asked for a change is confirmed by the merchant after
    // contact: the request closes with the confirmation, in one transaction.
    const openRequest = await this.changeRequests?.findOpenForVerification(
      verificationId,
      orgId,
    );
    const updated =
      openRequest && this.changeRequests
        ? await this.confirmOpenChangeRequest(
            this.changeRequests,
            user,
            verificationId,
          )
        : await this.verificationsRepo.markMerchantConfirmed(
            verificationId,
            orgId,
            user.userId,
          );
    if (!updated) {
      throw new ConflictException({
        message: 'The verification changed before it could be confirmed',
        code: 'VERIFICATION_NOT_CONFIRMABLE',
      });
    }

    this.logger.log(
      buildBackendLog(VerificationsService.name, {
        action: 'verification-manual-confirm',
        outcome: 'success',
        orgId,
        verificationId,
      }),
    );
    await this.verificationHub.finalizeVerification(
      verificationId,
      'confirmed',
    );
    return { success: true, verificationId, status: 'confirmed' };
  }

  /**
   * Sends an order held as a possible duplicate: the merchant decided it is a
   * real order. It takes the normal send path, so the send delay, quiet hours,
   * capacity and billing apply as for any new order. If the hand-off fails the
   * order goes back on hold and the merchant can try again.
   */
  async releaseHeldOrder(
    user: AuthenticatedUser,
    verificationId: string,
  ): Promise<HoldReleaseResponse> {
    assertOrganizationWriteAllowed(user.role, {
      message: 'Owner or admin role is required to send an order.',
      code: 'VERIFICATION_ROLE_REQUIRED',
    });
    const orgId = user.orgId;
    const verification = await this.verificationsRepo.findByIdForOrg(
      verificationId,
      orgId,
    );
    if (!verification || verification.orgId !== orgId) {
      throw new NotFoundException({
        message: 'Verification not found',
        code: 'VERIFICATION_NOT_FOUND',
      });
    }
    const order = await this.ordersRepo.findById(verification.orderId);
    if (
      !order?.integration ||
      order.orgId !== orgId ||
      order.integration.orgId !== orgId ||
      order.integration.id !== order.integrationId
    ) {
      throw new NotFoundException({
        message: 'Verification not found',
        code: 'VERIFICATION_NOT_FOUND',
      });
    }
    const released =
      verification.status === 'on_hold' &&
      (await this.verificationsRepo.releaseHeld(
        verificationId,
        orgId,
        user.userId,
      ));
    if (!released) {
      throw new ConflictException({
        message: 'This order is no longer on hold',
        code: 'VERIFICATION_NOT_ON_HOLD',
      });
    }

    try {
      await this.verificationHub.resumeInitialSend(
        verificationId,
        { id: order.id, orgId },
        order.integration,
      );
    } catch (error) {
      await this.verificationsRepo.returnToHold(verificationId, orgId);
      this.logger.warn(
        buildBackendLog(VerificationsService.name, {
          action: 'verification-hold-release',
          outcome: 'failure',
          orgId,
          verificationId,
          ...normalizeError(error),
        }),
      );
      throw new ServiceUnavailableException({
        message: 'The order could not be sent. Try again.',
        code: 'VERIFICATION_HOLD_RELEASE_FAILED',
      });
    }

    this.logger.log(
      buildBackendLog(VerificationsService.name, {
        action: 'verification-hold-release',
        outcome: 'success',
        orgId,
        verificationId,
      }),
    );
    const after = await this.verificationsRepo.findByIdForOrg(
      verificationId,
      orgId,
    );
    return {
      success: true,
      verificationId,
      status: after?.status ?? 'pending',
    };
  }

  private async confirmOpenChangeRequest(
    changeRequests: VerificationChangeRequestsRepository,
    user: AuthenticatedUser,
    verificationId: string,
  ): Promise<{ id: string } | null> {
    const result = await changeRequests.resolveByMerchantConfirmation({
      orgId: user.orgId,
      verificationId,
      actorUserId: user.userId,
    });
    return result.outcome === 'resolved' ? result.verification : null;
  }

  /**
   * The open change requests of a page of rows, as a lookup. Without the
   * repository (a narrow test module) every row reads as having none.
   */
  /** The page's Shipped records, one query. */
  private async loadShipping(
    orgId: string,
    verificationIds: string[],
  ): Promise<(verificationId: string) => ShippingSummaryDto | null> {
    const rows =
      (await this.shippingNotifications?.findForVerifications(
        orgId,
        verificationIds,
      )) ?? [];
    return (verificationId) => {
      const row = rows.find((entry) => entry.verificationId === verificationId);
      return row ? toShippingSummary(row) : null;
    };
  }

  /** The earlier orders that held rows matched, as a lookup by order id. */
  private async loadDuplicateOf(
    orgId: string,
    orderIds: readonly (string | null | undefined)[],
  ): Promise<
    (orderId: string | null | undefined) => DuplicateOfSummaryDto | null
  > {
    const ids = [...new Set(orderIds.filter((id): id is string => !!id))];
    const rows =
      ids.length > 0
        ? await this.ordersRepo.findDuplicateSummaries(orgId, ids)
        : [];
    return (orderId) => {
      const row = orderId ? rows.find((entry) => entry.id === orderId) : null;
      return row
        ? {
            order_id: row.id,
            order_number: row.orderNumber,
            created_at: row.createdAt,
            status: row.status,
            verification_id: row.verificationId,
          }
        : null;
    };
  }

  private async loadChangeRequests(
    orgId: string,
    verificationIds: string[],
  ): Promise<(verificationId: string) => ChangeRequestSummaryDto | null> {
    const rows =
      (await this.changeRequests?.findOpenSummaries(orgId, verificationIds)) ??
      [];
    return (verificationId) => {
      const row = rows.find(
        (entry) => entry.request.verificationId === verificationId,
      );
      return row ? toChangeRequestSummary(row) : null;
    };
  }

  private toNeedsActionItem(
    row: NeedsActionRow,
    orgId: string,
    activeIntegrations: IntegrationRecord[],
    integrations: IntegrationRecord[],
    now: string,
    changeRequest: ChangeRequestSummaryDto | null = null,
  ): NeedsActionItemDto {
    const type = row.actionReason ?? 'no_reply';
    const since =
      type === 'change_requested'
        ? (changeRequest?.opened_at ?? row.updatedAt ?? null)
        : type === 'read_no_reply'
          ? row.readAt
          : type === 'no_whatsapp'
            ? (row.noWhatsappAt ?? row.lastSentAt ?? row.createdAt ?? null)
            : (row.lastSentAt ?? row.createdAt ?? null);
    const hours = since
      ? Math.max(
          Math.floor((Date.parse(now) - Date.parse(since)) / MS_PER_HOUR),
          0,
        )
      : null;
    return {
      verification_id: row.id,
      order_id: row.orderId,
      external_order_id: row.order.externalOrderId ?? null,
      platform: this.resolvePlatform(row.order.integrationId, integrations),
      order_number: row.order.orderNumber ?? null,
      customer_name: row.order.customerName ?? null,
      customer_phone: row.order.customerPhone ?? null,
      total_price: row.order.totalPrice ?? null,
      currency: row.order.currency ?? null,
      created_at: row.createdAt ?? null,
      // The newest event rather than `updatedAt` alone, so a step recorded
      // without touching that column still moves the dashboard's time.
      updated_at: latestTimestamp([
        row.createdAt,
        row.updatedAt,
        row.lastSentAt,
        row.deliveredAt,
        row.readAt,
        row.followUpSentAt,
        row.noReplyAt,
        row.noWhatsappAt,
      ]),
      reason: {
        type,
        since,
        hours: Number.isFinite(hours) ? hours : null,
        failure_code:
          type === 'delivery_failed' || type === 'no_whatsapp'
            ? readProviderErrorCode(row.metadata)
            : null,
      },
      capabilities: this.resolveRowCapabilities(row, orgId, activeIntegrations),
      change_request: changeRequest,
    };
  }

  private resolvePlatform(
    integrationId: string | null | undefined,
    integrations: Pick<IntegrationRecord, 'id' | 'platformType'>[],
  ): string | null {
    if (!integrationId) return null;
    return (
      integrations.find((integration) => integration.id === integrationId)
        ?.platformType ?? null
    );
  }

  /**
   * Included-verification budget for the source this page is showing.
   *
   * Served on the listing rather than only on `/stats` so the client can decide
   * whether to offer order creation from the same response that already tells
   * it whether the merchant is allowed to create one -- previously the
   * permission was known and the budget was not, so the action stayed enabled
   * at the limit and failed only after the merchant had filled the form.
   *
   * Reports nothing when there is no single active source; that ambiguity is
   * already surfaced through `source`, and inventing a zero budget here would
   * read as "limit reached".
   */
  /**
   * The entitlement of a source row this request has just loaded: the row
   * seeds the read set, so the integration is not read a second time.
   */
  private readEntitlementOf(source: typeof integrations.$inferSelect) {
    return this.billingEntitlements.readEntitlement(
      source,
      this.billingEntitlements.beginReads(source, source),
    );
  }

  private async resolvePageBudget(
    orgId: string,
    activeIntegrations: (typeof integrations.$inferSelect)[],
  ): Promise<{
    usage?: DashboardUsageBudgetDto;
    capacity?: CapacitySummaryDto;
  }> {
    const source =
      activeIntegrations.length === 1 ? activeIntegrations[0] : null;
    if (!source) return {};
    const { entitlement, capacity } = await this.readCapacityBudget(
      orgId,
      source,
      new Date(),
    );
    return { usage: this.toUsageBudget(entitlement), capacity };
  }

  private async readCapacityBudget(
    orgId: string,
    source: IntegrationRecord,
    now: Date,
  ) {
    const reads = this.billingEntitlements.beginReads(source, source);
    const [entitlement, blockedCount] = await Promise.all([
      this.billingEntitlements.readEntitlement(source, reads),
      this.verificationsRepo.countBlocked(orgId),
    ]);
    let heldOrdersState: HeldOrdersState | null = null;
    if (blockedCount > 0) {
      const config = readUsageAlertsConfig(
        this.config ?? { get: () => undefined },
      );
      const hasCandidate =
        await this.verificationsRepo.hasRecoverableBlockedOrder(
          orgId,
          source.id,
          blockedOrderCutoff(now, config.blockedOrderMaxAgeHours).toISOString(),
          // Recovery sends only explicit requests while auto-confirm is off.
          { explicitOnly: source.isAutoVerifyEnabled !== true },
        );
      const readiness = hasCandidate
        ? await capacityRecoveryReadiness(
            source,
            this.billingEntitlements,
            reads,
          )
        : 'waiting';
      heldOrdersState =
        readiness === 'exhausted'
          ? 'out_of_capacity'
          : readiness === 'ready' && config.recoveryEnabled
            ? 'sending'
            : 'waiting';
    }
    return {
      entitlement,
      capacity: this.resolveCapacity(
        entitlement,
        blockedCount,
        heldOrdersState,
        source.billingStatus,
      ),
    };
  }

  private toUsageBudget(
    entitlement: Awaited<
      ReturnType<BillingEntitlementService['readEntitlement']>
    >,
  ): DashboardUsageBudgetDto {
    return {
      ...displayedUsage(entitlement),
      period_end:
        'credits' in entitlement ? null : (entitlement.periodEnd ?? null),
      ...('creditDenial' in entitlement
        ? { credit_denial: entitlement.creditDenial }
        : {}),
    };
  }

  /**
   * Row actions the merchant may take, reported as capabilities rather than
   * inferred by the client from the status.
   *
   * Both dashboard skins render their action set straight from this list, so
   * an action can never be offered in one runtime mode and missing in the
   * other, and a new platform opts in by supporting the outcome rather than by
   * a UI change.
   */
  private resolveRowCapabilities(
    verification: {
      status: VerificationStatus | null;
      metadata: unknown;
      order?: {
        orgId?: string;
        integrationId?: string | null;
        isTest?: boolean | null;
        externalOrderId?: string | null;
      } | null;
    },
    orgId: string,
    activeIntegrations: Pick<
      IntegrationRecord,
      'id' | 'orgId' | 'isActive' | 'platformType'
    >[],
  ): VerificationRowCapability[] {
    const ownedByOrg =
      !isSyntheticOrder(verification.order) &&
      verification.order?.orgId === orgId;
    const integration = activeIntegrations.find(
      (candidate) =>
        candidate.id === verification.order?.integrationId &&
        candidate.orgId === orgId &&
        candidate.isActive === true,
    );

    return [
      {
        action: 'merchant_no_reply_cancellation',
        supported:
          ownedByOrg &&
          integration !== undefined &&
          this.commerceOutcomes.supports(
            integration.platformType,
            'merchant_no_reply_cancellation',
          ),
      },
      {
        action: 'retry_verification',
        supported:
          ownedByOrg &&
          integration !== undefined &&
          canRetryVerification(
            verification.status,
            readVerificationReason(verification.metadata),
          ),
      },
      {
        action: 'merchant_manual_confirmation',
        supported:
          ownedByOrg &&
          integration !== undefined &&
          verification.status !== null &&
          MANUALLY_CONFIRMABLE_STATUSES.includes(verification.status),
      },
      {
        action: 'send_held_duplicate',
        supported:
          ownedByOrg &&
          integration !== undefined &&
          verification.status === 'on_hold',
      },
    ];
  }

  /**
   * The merchant may keep an order out of the automatic cancellation, or let
   * it back in, before the verification reaches no reply or is settled,
   * while the store uses it and cancellation has not reached the store.
   */
  private withAutoCancelCapability<
    T extends {
      capabilities: VerificationRowCapability[];
      auto_cancel: AutoCancelView | null;
      status: string;
    },
  >(item: T): T {
    const view = item.auto_cancel;
    if (view === null) return item;
    const supported =
      item.status !== 'no_reply' &&
      item.status !== 'confirmed' &&
      item.status !== 'canceled' &&
      !VerificationAutoCancellationsRepository.isCommitted(
        view.state === 'projected' ? null : view.state,
      );
    return {
      ...item,
      capabilities: [
        ...item.capabilities,
        { action: 'auto_cancel_exclusion', supported },
      ],
    };
  }

  /** The guard has already read the Shopify row. Check the complete source
   * set before reusing it so a second store cannot disappear from the page. */
  private async dashboardSources(orgId: string): Promise<IntegrationRecord[]> {
    const remembered = recallAuthIntegration();
    if (
      remembered?.orgId === orgId &&
      remembered.platformType === 'shopify' &&
      remembered.isActive
    ) {
      const sources = await this.integrationsRepo.findListSources(orgId);
      const [only] = sources;
      if (
        sources.length === 1 &&
        only.id === remembered.id &&
        only.orgId === orgId &&
        only.isActive &&
        only.updatedAt === remembered.updatedAt &&
        recallAuthIntegration() === remembered
      )
        return [remembered];
    }
    return this.integrationsRepo.findByOrg(orgId);
  }

  private resolveReportingTimezone(
    integrations: Pick<IntegrationRecord, 'isActive' | 'timezone'>[],
  ): string {
    const source =
      integrations.find((integration) => integration.isActive === true) ??
      integrations[0];
    return resolveDashboardTimezone(
      source?.timezone ?? DEFAULT_REPORTING_TIMEZONE,
    );
  }

  async getStatsByOrg(
    orgId: string,
    query: GetVerificationStatsQueryDto,
  ): Promise<VerificationStatsDto> {
    const dateRange = query.date_range ?? DEFAULT_STATS_DATE_RANGE;

    const integrations = await this.integrationsRepo.findByOrg(orgId);
    const reportingTimezone = this.resolveReportingTimezone(integrations);
    const filterPeriod = resolveDashboardDateRangeBounds(
      dateRange,
      reportingTimezone,
    );

    const filteredCounts =
      await this.verificationsRepo.getFunnelCountsByOrgAndPeriod(
        orgId,
        filterPeriod.startAt,
        filterPeriod.endAt,
      );
    const activeIntegrations = integrations.filter(
      (integration) => integration.isActive === true,
    );

    if (activeIntegrations.length > 1)
      throw new ConflictException(
        'Multiple active commerce sources require staff review',
      );
    const usage = activeIntegrations[0]
      ? await this.readEntitlementOf(activeIntegrations[0])
      : {
          consumedCount: 0,
          includedLimit: 0,
          periodStart: null,
          periodEnd: null,
        };
    const confirmedInPeriod = usage.periodStart
      ? await this.verificationsRepo.getConfirmedTotalsByOrgSince(
          orgId,
          usage.periodStart,
        )
      : { count: 0, value: '0' };
    const replyRate = this.calculateReplyRate(filteredCounts);
    const confirmationRate = this.calculateConfirmationRate(filteredCounts);
    const shippingSettings =
      this.resolveDashboardShippingSettings(activeIntegrations);
    const automationSettings =
      this.resolveDashboardAutomationSettings(activeIntegrations);
    const moneySaved = Number(
      (filteredCounts.canceled * shippingSettings.avgShippingCost).toFixed(2),
    );

    return {
      date_range: dateRange,
      reporting_timezone: reportingTimezone,
      source: this.resolveDashboardSourceState(integrations),
      automation: automationSettings,
      totals: {
        total: filteredCounts.total,
        in_progress: filteredCounts.inProgress,
        needs_attention: filteredCounts.needsAttention,
        pending: filteredCounts.pending,
        failed: filteredCounts.failed,
        awaiting_reply: filteredCounts.awaitingReply,
        confirmed: filteredCounts.confirmed,
        canceled: filteredCounts.canceled,
        customer_canceled: filteredCounts.customerCanceled,
        sent: filteredCounts.sent,
        delivered: filteredCounts.delivered,
        read: filteredCounts.read,
        follow_ups_sent: filteredCounts.followUpsSent,
        reply_rate: replyRate,
        confirmation_rate: confirmationRate,
      },
      usage: {
        used: displayedUsage(usage).used,
        limit: displayedUsage(usage).limit,
        period_start: usage.periodStart ?? null,
        period_end: usage.periodEnd ?? null,
        confirmed_in_period: confirmedInPeriod.count,
        confirmed_value_in_period: confirmedInPeriod.value,
      },
      savings: {
        avg_shipping_cost: shippingSettings.avgShippingCost,
        currency: shippingSettings.currency,
        money_saved: moneySaved,
      },
    };
  }

  /**
   * Asks the store again for a result it failed to take. The local result is
   * not touched: only the failed sync of the verification's current result is
   * reopened, and it goes through the same registry as the first try.
   */
  async retryOutcomeSync(
    user: AuthenticatedUser,
    verificationId: string,
  ): Promise<OutcomeSyncRetryResponse> {
    assertOrganizationWriteAllowed(user.role, {
      message: 'Owner or admin role is required to retry a store update.',
      code: 'VERIFICATION_ROLE_REQUIRED',
    });
    const orgId = user.orgId;
    const verification = await this.verificationsRepo.findByIdForOrg(
      verificationId,
      orgId,
    );
    if (!verification || verification.orgId !== orgId) {
      throw new NotFoundException({
        message: 'Verification not found',
        code: 'VERIFICATION_NOT_FOUND',
      });
    }
    const notRetryable = () =>
      new ConflictException({
        message: 'This verification has no failed store update to retry',
        code: 'OUTCOME_SYNC_NOT_RETRYABLE',
      });
    const failed = selectOutcomeSync(
      verification,
      (await this.outcomeSyncs?.findByCorrelationIds(orgId, [
        verificationId,
      ])) ?? [],
    );
    if (!failed || !toRemoteSync(failed).retryable) throw notRetryable();
    // Only one of two concurrent retries reopens the row.
    const reopened = await this.outcomeSyncs?.resetForRetry(failed.id, orgId);
    if (!reopened) throw notRetryable();

    await this.commerceOutcomes.dispatch({
      orgId,
      integrationId: reopened.integrationId,
      externalOrderId: reopened.externalOrderId,
      action: reopened.action as CommerceOutcomeAction,
      correlationId: verificationId,
      retryInBackground: true,
    });
    const current = await this.outcomeSyncs?.findByIdForOrg(reopened.id, orgId);
    this.logger.log(
      buildBackendLog(VerificationsService.name, {
        action: 'verification-outcome-sync-retry',
        outcome:
          current?.state === 'succeeded'
            ? 'success'
            : current?.state === 'pending'
              ? 'retry'
              : current?.state === 'unsupported'
                ? 'skipped'
                : 'failure',
        orgId,
        verificationId,
        synchronizationState: current?.state,
      }),
    );
    return {
      success: true,
      verificationId,
      remote_sync: current ? toRemoteSync(current) : null,
    };
  }

  private readRemoteSync(
    verification: {
      id: string;
      status: string | null;
      cancellationSource?: string | null;
      confirmationCycle?: number;
    },
    rows: Parameters<typeof selectOutcomeSync>[1],
    changeRequest: ChangeRequestSummaryDto | null = null,
  ): RemoteSyncDto | null {
    if (isHeldRow(verification)) return null;
    const row = selectOutcomeSync(
      {
        id: verification.id,
        status: verification.status,
        cancellationSource: verification.cancellationSource,
      },
      rows,
    );
    if (!row) return null;
    const requestId = changeRequest?.id ?? row.desiredRevision?.split(':')[1];
    const revision = requestId
      ? changeRequestSyncRevision({
          confirmationCycle: verification.confirmationCycle ?? 1,
          requestId,
          open: Boolean(changeRequest),
          status: verification.status,
        })
      : undefined;
    return toRemoteSync(row, revision);
  }

  async cancelNoReplyOrder(
    user: AuthenticatedUser,
    verificationId: string,
  ): Promise<CancelOrderResponse> {
    assertOrganizationWriteAllowed(user.role, {
      message: 'Owner or admin role is required to cancel an order.',
      code: 'VERIFICATION_ROLE_REQUIRED',
    });
    const orgId = user.orgId;
    const verification = await this.verificationsRepo.findByIdForOrg(
      verificationId,
      orgId,
    );
    if (!verification || verification.orgId !== orgId) {
      throw new NotFoundException('Verification not found');
    }
    if (
      verification.status === 'canceled' &&
      isMerchantCancellationSource(verification.cancellationSource) &&
      verification.merchantCanceledAt
    ) {
      return this.cancellationResponse(
        verificationId,
        this.readCancellationOperation(verification.metadata),
        true,
      );
    }
    if (
      !(NO_REPLY_CANCELLABLE_STATUSES as readonly string[]).includes(
        verification.status ?? '',
      )
    ) {
      throw new BadRequestException(
        `Cannot cancel verification with status '${verification.status}'; only unanswered verifications can be canceled`,
      );
    }
    const order = await this.ordersRepo.findById(verification.orderId);
    if (!order) throw new BadRequestException('Cannot cancel: order not found');
    if (!order.integration || !order.integrationId) {
      throw new BadRequestException(
        'Cannot cancel: order has no linked integration',
      );
    }
    if (
      order.orgId !== orgId ||
      order.integration.orgId !== orgId ||
      order.integration.id !== order.integrationId
    ) {
      throw new BadRequestException('Cannot cancel: source identity mismatch');
    }
    if (!order.externalOrderId)
      throw new BadRequestException(
        'Cannot cancel: order has no external order ID',
      );
    // Akeed is already canceling the order in its store; a second request
    // would cancel, and notify, twice.
    const autoCancel = await this.autoCancellations?.findByVerification(
      verificationId,
      orgId,
    );
    if (
      VerificationAutoCancellationsRepository.isCommitted(autoCancel?.status)
    ) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'The store is already canceling this order.',
        code: 'AUTO_CANCEL_ALREADY_IN_PROGRESS',
      });
    }
    // Checked before the store is touched: the atomic write re-checks it, but
    // by then the order would already be canceled in the store.
    const reason = await this.verificationsRepo.findNeedsActionReason(
      verificationId,
      orgId,
    );
    if (
      !reason ||
      !(NO_REPLY_CANCELLABLE_REASONS as readonly string[]).includes(reason)
    ) {
      throw new BadRequestException(
        'Cannot cancel: the order has not been escalated to no reply yet',
      );
    }
    const command = {
      orgId,
      integrationId: order.integrationId,
      externalOrderId: order.externalOrderId,
      correlationId: verificationId,
    };
    const result = await this.commerceOutcomes.dispatch({
      ...command,
      action: 'merchant_no_reply_cancellation',
    });
    if (result.status === 'unsupported') {
      throw new BadRequestException({
        message: 'Order cancellation is not supported by this source',
        code: result.reason,
        operation: { status: result.status, reason: result.reason },
      });
    }
    if (result.status === 'permanent_failure') {
      throw new BadRequestException({
        message: 'Order cancellation could not be dispatched',
        code: result.errorCode,
        operation: { status: result.status, errorCode: result.errorCode },
      });
    }
    if (result.status === 'retryable_failure') {
      throw new BadGatewayException({
        message: 'Order cancellation failed',
        code: result.errorCode,
        operation: { status: result.status, errorCode: result.errorCode },
      });
    }
    const operation: CommerceOutcomeOperationResult =
      result.status === 'pending_provider_operation'
        ? {
            status: result.status,
            providerOperationId: result.providerOperationId,
          }
        : { status: result.status };
    const updated = await this.verificationsRepo.markMerchantNoReplyCanceled(
      verificationId,
      orgId,
      new Date().toISOString(),
      operation,
    );
    if (!updated) {
      const reloaded = await this.verificationsRepo.findByIdForOrg(
        verificationId,
        orgId,
      );
      if (
        reloaded?.status === 'canceled' &&
        isMerchantCancellationSource(reloaded.cancellationSource)
      ) {
        return this.cancellationResponse(
          verificationId,
          this.readCancellationOperation(reloaded.metadata) ?? operation,
          true,
        );
      }
      this.logger.warn(
        buildBackendLog(VerificationsService.name, {
          action: 'verification-no-reply-cancel-mark-local',
          outcome: 'retry',
          orgId,
          verificationId,
          reason: 'status_changed_during_cancellation',
          providerOperationId:
            result.status === 'pending_provider_operation'
              ? result.providerOperationId
              : undefined,
        }),
      );
      throw new BadRequestException({
        message:
          'Verification status changed during cancellation; the provider accepted the request. Check order status before retrying.',
        operation,
      });
    }
    try {
      await this.commerceOutcomes.dispatch({
        ...command,
        action: 'merchant_cancellation_tagging',
      });
    } catch (error) {
      this.logger.warn(
        buildBackendLog(VerificationsService.name, {
          action: 'verification-no-reply-cancel-tag-order',
          outcome: 'retry',
          orgId,
          verificationId,
          ...normalizeError(error),
        }),
      );
    }
    return this.cancellationResponse(verificationId, operation);
  }

  private cancellationResponse(
    verificationId: string,
    operation?: CommerceOutcomeOperationResult,
    alreadyCanceled?: boolean,
  ): CancelOrderResponse {
    return {
      success: true,
      verificationId,
      status: 'canceled',
      ...(alreadyCanceled ? { alreadyCanceled } : {}),
      ...(operation ? { operation } : {}),
      ...(operation?.status === 'pending_provider_operation'
        ? { providerOperationId: operation.providerOperationId }
        : {}),
    };
  }

  private readCancellationOperation(
    metadata: unknown,
  ): CommerceOutcomeOperationResult | undefined {
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      !('commerceCancellation' in metadata)
    )
      return undefined;
    const operation = metadata.commerceCancellation;
    if (!operation || typeof operation !== 'object' || !('status' in operation))
      return undefined;
    if (operation.status === 'applied') return { status: 'applied' };
    if (operation.status === 'accepted_without_reference')
      return { status: operation.status };
    if (
      operation.status === 'pending_provider_operation' &&
      'providerOperationId' in operation &&
      typeof operation.providerOperationId === 'string'
    ) {
      return {
        status: operation.status,
        providerOperationId: operation.providerOperationId,
      };
    }
    return undefined;
  }

  private parseStatuses(input?: string): ListStatusFilter[] | undefined {
    if (!input) return undefined;

    const statuses = input
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean) as ListStatusFilter[];

    if (statuses.length === 0) return undefined;

    const invalid = statuses.filter(
      (status) => !ALLOWED_LIST_STATUSES.includes(status),
    );

    if (invalid.length > 0) {
      throw new BadRequestException(
        `Invalid status filter: ${invalid.join(', ')}`,
      );
    }

    return statuses;
  }

  /**
   * Reply rate = (confirmed + customer-canceled) / sent.
   * Merchant no-reply cancellations are excluded from the numerator.
   */
  private calculateReplyRate(counts: VerificationStatusCounts): number {
    return this.percentageOfSent(
      counts.confirmed + counts.customerCanceled,
      counts.sent,
    );
  }

  private calculateConfirmationRate(counts: VerificationStatusCounts): number {
    return (
      rateOfSent(
        counts.confirmationRateConfirmed,
        counts.confirmationRateSent,
      ) ?? 0
    );
  }

  /**
   * Expresses an outcome count as a share of the messages that were sent.
   *
   * The numerator and the denominator are counted off different columns
   * (`confirmed_at`/`canceled_at` against `last_sent_at`), so a row carrying a
   * customer's reply but no recorded send drags the ratio above 100% — which
   * is how the dashboard came to advertise a 150% reply rate. Rows like that
   * are a data defect, not a real outcome, and the send path is fixed so they
   * cannot recur; but a percentage of sends is bounded by definition, so this
   * refuses to render an impossible number regardless of what the columns say.
   */
  private percentageOfSent(outcomeCount: number, sent: number): number {
    if (sent <= 0) {
      return 0;
    }

    return Number(Math.min((outcomeCount / sent) * 100, 100).toFixed(1));
  }

  /**
   * Derives the current 30-day billing period start from the earliest active
   * integration's activation date, matching Shopify's rolling 30-day cycle.
   * Falls back to the 1st of the current UTC calendar month when no
   * activation date is available.
   */
  private resolveDashboardShippingSettings(
    activeIntegrations: IntegrationRecord[],
  ): {
    currency: string;
    avgShippingCost: number;
  } {
    const withSettings = activeIntegrations.find((integration) => {
      return (
        typeof integration.shippingCurrency === 'string' ||
        typeof integration.avgShippingCost === 'string' ||
        typeof integration.avgShippingCost === 'number'
      );
    });

    const currency = (
      withSettings?.shippingCurrency ?? DEFAULT_SHIPPING_CURRENCY
    )
      .trim()
      .toUpperCase();

    const rawAvgShippingCost =
      withSettings?.avgShippingCost ?? DEFAULT_AVG_SHIPPING_COST;

    const parsedAvgShippingCost =
      typeof rawAvgShippingCost === 'number'
        ? rawAvgShippingCost
        : typeof rawAvgShippingCost === 'string'
          ? Number.parseFloat(rawAvgShippingCost)
          : Number.NaN;

    const avgShippingCost =
      Number.isFinite(parsedAvgShippingCost) && parsedAvgShippingCost >= 0
        ? Number(parsedAvgShippingCost.toFixed(2))
        : DEFAULT_AVG_SHIPPING_COST;

    return {
      currency,
      avgShippingCost,
    };
  }

  private resolveDashboardAutomationSettings(
    activeIntegrations: IntegrationRecord[],
  ): VerificationStatsDto['automation'] {
    const withSettings = activeIntegrations[0];

    return {
      is_auto_verify_enabled: withSettings?.isAutoVerifyEnabled ?? false,
      follow_up_enabled: withSettings?.followUpEnabled ?? false,
      quiet_hours_enabled:
        withSettings?.quietHoursEnabled ?? DEFAULT_QUIET_HOURS_ENABLED,
    };
  }

  private resolveDashboardSourceState(
    integrations: IntegrationRecord[],
  ): DashboardSourceState {
    const active = integrations.find(
      (integration) => integration.isActive === true,
    );
    const source = active ?? integrations[0];

    return {
      status: active ? 'connected' : source ? 'disconnected' : 'not_connected',
      integration_id: source?.id ?? null,
      platform_type: source?.platformType ?? null,
    };
  }
}

function toChangeRequestSummary(row: {
  request: ChangeRequestRow;
  acknowledgment: ChangeRequestEffectRow | null;
  merchantEmail?: ChangeRequestEffectRow | null;
}): ChangeRequestSummaryDto {
  return {
    id: row.request.id,
    opened_at: row.request.openedAt,
    confirmation_cycle: row.request.confirmationCycle,
    merchant_email: row.merchantEmail
      ? {
          status: row.merchantEmail.status,
          reason: row.merchantEmail.reason ?? null,
        }
      : null,
    acknowledgment: row.acknowledgment
      ? {
          status: row.acknowledgment.status,
          reason: row.acknowledgment.reason ?? null,
        }
      : null,
    reconfirmation: {
      state: row.request.reconfirmationState ?? null,
      scheduled_for: row.request.reconfirmationScheduledFor ?? null,
      last_error: row.request.lastReconfirmationError ?? null,
    },
  };
}
