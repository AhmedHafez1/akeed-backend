import {
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  canEditCustomerOrder,
  CustomerOrderEditorRepository,
} from '../../infrastructure/database/repositories/customer-order-editor.repository';
import { VerificationMessageDispatchesRepository } from '../../infrastructure/database/repositories/verification-message-dispatches.repository';
import {
  CUSTOMER_ORDER_EDITOR,
  customerOrderEditMode,
  OrderEditShippingUnverifiedError,
  OrderEditStaleError,
  OrderEditVariantUnavailableError,
  type CustomerOrderEditChanges,
  type CustomerOrderEditorPort,
  type OrderEditTarget,
  type ProductOrderEditDraft,
  type PreparedCustomerOrderEdit,
  type PreparedProductOrderEdit,
} from '../../shared/ports/customer-order-editor.port';
import {
  MESSAGING_PORT,
  type MessagingPort,
} from '../../shared/ports/messaging.port';
import {
  readOrderEditLink,
  signOrderEditLink,
} from './customer-order-edit-access';
import {
  orderEditDifference,
  readOrderEditReview,
  signOrderEditReview,
} from './customer-order-edit-review';
import { DepositConfirmPlanner } from '../deposits/deposit-confirm-planner';
import { VerificationHubService } from '../verification-core/verification-hub.service';
import {
  decryptToken,
  encryptToken,
} from '../../shared/utils/token-encryption.util';
import { buildBackendLog } from '../../shared/logging/backend-log.util';
import { withSerializableRetry } from '../../shared/database/serializable-retry';
import { CUSTOMER_SERVICE_WINDOW_MS } from '../../shared/messaging/message-texts.types';
import { AdminStoreLifecyclesRepository } from '../../infrastructure/database/repositories/admin-store-lifecycles.repository';

const LINK_TEXT = {
  ar: 'استخدم هذا الرابط لتغيير المقاس أو اللون وتأكيد طلبك:',
  en: 'Use this link to change the size or color and confirm your order:',
  ur: 'سائز یا رنگ تبدیل کرنے اور اپنے آرڈر کی تصدیق کرنے کے لیے یہ لنک استعمال کریں:',
  es: 'Usa este enlace para cambiar la talla o el color y confirmar tu pedido:',
  fr: 'Utilisez ce lien pour changer la taille ou la couleur et confirmer votre commande :',
  tr: 'Beden veya rengi değiştirip siparişinizi onaylamak için bu bağlantıyı kullanın:',
};
type Context = NonNullable<
  Awaited<ReturnType<CustomerOrderEditorRepository['findLink']>>
>;
type Attempt = NonNullable<
  Awaited<ReturnType<CustomerOrderEditorRepository['claim']>>
>;
type SourceDispatch = Context['source'];
const REVIEW_REQUIRED = 'CUSTOMER_ORDER_EDIT_REVIEW_REQUIRED';
const TOTAL_CHANGED = 'CUSTOMER_ORDER_EDIT_TOTAL_CHANGED';
const SHIPPING_UNVERIFIED = 'CUSTOMER_ORDER_EDIT_SHIPPING_UNVERIFIED';
const EDIT_REJECTED = 'CUSTOMER_ORDER_EDIT_REJECTED';

function editPreparationCode(error: unknown) {
  if (error instanceof ConflictException) {
    const detail = error.getResponse() as { code?: string };
    if (detail.code) return detail.code;
  }
  if (error instanceof OrderEditStaleError) return 'CUSTOMER_ORDER_EDIT_STALE';
  if (error instanceof OrderEditVariantUnavailableError)
    return 'CUSTOMER_ORDER_EDIT_VARIANT_UNAVAILABLE';
  if (error instanceof OrderEditShippingUnverifiedError)
    return SHIPPING_UNVERIFIED;
  return 'CUSTOMER_ORDER_EDIT_PROVIDER_UNAVAILABLE';
}

function orderSource(context: Context) {
  return {
    connection: context.store,
    externalOrderId: context.order.externalOrderId,
  };
}

@Injectable()
export class CustomerOrderEditorService {
  private readonly logger = new Logger(CustomerOrderEditorService.name);
  private sweeping = false;

  constructor(
    private readonly editor: CustomerOrderEditorRepository,
    @Inject(CUSTOMER_ORDER_EDITOR)
    private readonly provider: CustomerOrderEditorPort,
    @Inject(MESSAGING_PORT) private readonly messaging: MessagingPort,
    private readonly dispatches: VerificationMessageDispatchesRepository,
    private readonly deposit: DepositConfirmPlanner,
    private readonly hub: VerificationHubService,
    private readonly config: ConfigService,
    private readonly lifecycles: AdminStoreLifecyclesRepository,
  ) {}

  async handleChangeButton(
    source: Pick<SourceDispatch, 'id' | 'orgId' | 'automaticOrderEditButton'>,
    eventId: string,
    occurredAt: string,
  ): Promise<boolean> {
    const context = await this.editor.sourceContext(source.orgId, source.id);
    if (!context || context.store.platformType !== 'shopify') return false;
    const mode = customerOrderEditMode(context.store);
    if (mode !== 'automatic')
      return mode === 'off' && source.automaticOrderEditButton;
    if (
      !this.provider.available() ||
      !this.publicOrigin() ||
      !this.secret() ||
      !canEditCustomerOrder(context) ||
      Date.now() - Date.parse(occurredAt) >= CUSTOMER_SERVICE_WINDOW_MS ||
      (await this.needsDeposit(context.verification.id, source.orgId))
    )
      return true;
    const issued = await this.editor.issue({
      orgId: source.orgId,
      dispatchId: source.id,
      eventId,
      now: new Date(),
    });
    if (issued) await this.send(issued);
    return true;
  }

  async load(token: string) {
    const context = await this.context(token);
    this.assertOpen(context);
    const productEdits = await this.provider
      .productEditsAvailable(orderSource(context))
      .catch(() => false);
    const order = await this.providerRead(() =>
      this.provider.load(orderSource(context), { priceChanges: productEdits }),
    );
    if (!order)
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_INELIGIBLE' });
    const { number, revision, total, lines } = order;
    return {
      number,
      revision,
      total,
      ...(productEdits && { productEdits }),
      lines: lines.map(
        ({
          id,
          title,
          variantTitle,
          quantity,
          attributes,
          options,
          removable,
        }) => ({
          id,
          title,
          variantTitle,
          quantity,
          attributes,
          options,
          ...(productEdits && { removable: Boolean(removable) }),
        }),
      ),
    };
  }

  async catalog(token: string, search: string, after?: string) {
    const context = await this.context(token);
    this.assertOpen(context);
    await this.assertProductEdits(context);
    return this.providerRead(() =>
      this.provider.catalog(orderSource(context), search, after),
    );
  }

  async review(token: string, draft: ProductOrderEditDraft) {
    const context = await this.context(token);
    this.assertOpen(context);
    await this.assertProductEdits(context);
    if (await this.needsDeposit(context.verification.id, context.link.orgId))
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_INELIGIBLE' });
    try {
      const prepared = await this.provider.prepareProductEdit(
        orderSource(context),
        draft,
      );
      if (!prepared) throw new ConflictException({ code: EDIT_REJECTED });
      return this.buildReview(context, draft, prepared);
    } catch (error) {
      const code = editPreparationCode(error);
      if (code === 'CUSTOMER_ORDER_EDIT_PROVIDER_UNAVAILABLE')
        throw new ServiceUnavailableException({ code });
      throw new ConflictException({ code });
    }
  }

  async submit(
    token: string,
    submissionId: string,
    changes: CustomerOrderEditChanges,
  ) {
    return this.submitPrepared(token, submissionId, (context) =>
      this.provider.prepare(orderSource(context), changes),
    );
  }

  async submitProductEdit(
    token: string,
    submissionId: string,
    draft: ProductOrderEditDraft,
    reviewToken: string,
  ) {
    return this.submitPrepared(token, submissionId, async (context) => {
      await this.assertProductEdits(context);
      const reviewed = readOrderEditReview(
        this.secret(),
        context.link.id,
        draft,
        reviewToken,
      );
      if (!reviewed) throw new ConflictException({ code: REVIEW_REQUIRED });
      const prepared = await this.provider.prepareProductEdit(
        orderSource(context),
        draft,
      );
      if (!prepared) return null;
      const latest = this.buildReview(context, draft, prepared);
      if (
        !this.sameTotal(reviewed.originalTotal, latest.originalTotal) ||
        !this.sameTotal(reviewed.updatedTotal, latest.updatedTotal)
      )
        throw new ConflictException({ code: TOTAL_CHANGED, review: latest });
      return prepared;
    });
  }

  private async submitPrepared(
    token: string,
    submissionId: string,
    prepare: (context: Context) => Promise<PreparedCustomerOrderEdit | null>,
  ) {
    const context = await this.context(token);
    const previous = await this.editor.attemptFor(context, submissionId);
    if (previous) return this.result(previous);
    this.assertOpen(context);
    const source = orderSource(context);
    if (await this.needsDeposit(context.verification.id, context.link.orgId))
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_INELIGIBLE' });
    const attempt = await this.editor.claim(context, submissionId);
    if (!attempt) {
      const replay = await this.editor.attemptFor(context, submissionId);
      if (replay) return this.result(replay);
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_CLOSED' });
    }
    let prepared: PreparedCustomerOrderEdit | null;
    try {
      prepared = await prepare(context);
    } catch (error) {
      const code = editPreparationCode(error);
      const failed = await this.fail(attempt, code);
      if (failed.code === TOTAL_CHANGED && error instanceof ConflictException) {
        const { review } = error.getResponse() as {
          review?: ReturnType<CustomerOrderEditorService['buildReview']>;
        };
        if (review) return { ...failed, review };
      }
      return failed;
    }
    if (!prepared) return this.fail(attempt, 'CUSTOMER_ORDER_EDIT_REJECTED');
    if (await this.needsDeposit(context.verification.id, context.link.orgId))
      return this.fail(attempt, 'CUSTOMER_ORDER_EDIT_INELIGIBLE');
    const submitted = await this.editor.markSubmitted(
      attempt,
      encryptToken(JSON.stringify(prepared.target), this.secret()),
    );
    if (!submitted)
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_CLOSED' });
    try {
      if (
        (await this.provider.commit(source, prepared.sessionId)) === 'rejected'
      )
        return this.fail(submitted, 'CUSTOMER_ORDER_EDIT_REJECTED');
      if (await this.provider.verify(source, prepared.target))
        return this.confirm(submitted);
    } catch {
      this.pendingLog(submitted);
    }
    return this.result(submitted);
  }

  private async assertProductEdits(context: Context) {
    const allowed = await this.providerRead(() =>
      this.provider.productEditsAvailable(orderSource(context)),
    );
    if (!allowed)
      throw new ConflictException({
        code: 'CUSTOMER_ORDER_EDIT_PRODUCT_EDITS_UNAVAILABLE',
      });
  }

  private buildReview(
    context: Context,
    draft: ProductOrderEditDraft,
    prepared: PreparedProductOrderEdit,
  ) {
    const totals = {
      originalTotal: prepared.originalTotal,
      updatedTotal: prepared.target.total,
    };
    const difference = orderEditDifference(totals);
    if (!difference) throw new ConflictException({ code: EDIT_REJECTED });
    return {
      ...totals,
      difference,
      reviewToken: signOrderEditReview(
        this.secret(),
        context.link.id,
        draft,
        totals,
      ),
    };
  }

  private sameTotal(
    originalTotal: OrderEditTarget['total'],
    updatedTotal: OrderEditTarget['total'],
  ) {
    const difference = orderEditDifference({ originalTotal, updatedTotal });
    return Boolean(difference && /^0(?:\.0+)?$/.test(difference.amount));
  }

  async status(token: string, submissionId: string) {
    const context = await this.context(token);
    const attempt = await this.editor.attemptFor(context, submissionId);
    if (!attempt) throw this.expired();
    return this.result(attempt);
  }

  async cancel(token: string) {
    const context = await this.context(token);
    if (
      context.verification.status === 'canceled' &&
      context.verification.customerActionEventId === context.link.id
    ) {
      if (!context.link.cancellationFinalizedAt)
        await this.finalizeCancellation(context.link);
      return { state: 'canceled' as const };
    }
    this.assertOpen(context);
    if (!(await this.editor.cancel(context)))
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_CLOSED' });
    await this.finalizeCancellation(context.link);
    return { state: 'canceled' as const };
  }

  async recover(): Promise<void> {
    if (this.sweeping || !this.provider.available() || !this.secret()) return;
    this.sweeping = true;
    try {
      const now = new Date();
      for (const attempt of await this.editor.recoverable(now)) {
        if (attempt.state === 'preparing') {
          await this.fail(attempt, 'CUSTOMER_ORDER_EDIT_PROVIDER_UNAVAILABLE');
          continue;
        }
        const source = await this.editor.sourceForAttempt(attempt);
        if (!source || !attempt.encryptedTarget) continue;
        await this.editor.markChecked(attempt, now);
        try {
          const target = JSON.parse(
            decryptToken(attempt.encryptedTarget, this.secret()),
          ) as OrderEditTarget;
          if (await this.provider.verify(source, target))
            await this.confirm(attempt);
          else this.pendingLog(attempt);
        } catch {
          this.pendingLog(attempt);
        }
      }
      for (const attempt of await this.editor.confirmationsToFinalize())
        await this.finalizeConfirmation(attempt);
      for (const link of await this.editor.cancellationsToFinalize())
        await this.finalizeCancellation(link);
      for (const { id } of await this.editor.pendingLinks(now)) {
        const context = await this.editor.findLink(id);
        if (context && canEditCustomerOrder(context)) await this.send(context);
      }
      await this.editor.pruneExpired(now);
    } catch {
      this.logger.error(
        buildBackendLog(CustomerOrderEditorService.name, {
          action: 'customer-order-edit-recover',
          outcome: 'retry',
        }),
      );
    } finally {
      this.sweeping = false;
    }
  }

  private async send(context: Context) {
    const { link, source, order, store } = context;
    const language = source.resolvedLanguage;
    const origin = this.publicOrigin();
    const key = this.secret();
    if (
      !language ||
      !origin ||
      !key ||
      !this.messaging.sendFreeFormText ||
      !(await this.editor.startSend(link))
    )
      return;
    const claimed = await withSerializableRetry(() =>
      this.dispatches.claim({
        orgId: link.orgId,
        integrationId: store.id,
        verificationId: link.verificationId,
        kind: 'order_edit_link',
        serviceMessageId: link.id,
        confirmationCycle: source.confirmationCycle,
        templateName: null,
        languageCode: language,
        leaseUntil: new Date(Date.now() + 120_000).toISOString(),
        sender: {
          kind: source.senderKind,
          connectionId: source.senderConnectionId,
          reason: 'service_message',
          units: 1,
        },
      }),
    );
    if (claimed.outcome !== 'claimed') return;
    const dispatch = claimed.dispatch;
    if (
      dispatch.senderPhoneNumberId !== source.senderPhoneNumberId ||
      dispatch.senderConnectionId !== source.senderConnectionId ||
      dispatch.senderConnectionGeneration !== source.senderConnectionGeneration
    ) {
      await withSerializableRetry(() =>
        this.dispatches.resolveNotAccepted(dispatch.id, undefined, true),
      );
      return;
    }
    const url = `${origin}/${language}/order-edit#${signOrderEditLink(link.id, key)}`;
    let result: Awaited<
      ReturnType<NonNullable<MessagingPort['sendFreeFormText']>>
    >;
    try {
      result = await this.messaging.sendFreeFormText({
        to: order.customerPhone,
        body: `${LINK_TEXT[language]}\n${url}`,
        sensitiveBody: true,
        verificationId: link.verificationId,
        dispatchContext: { orgId: link.orgId, dispatchId: dispatch.id },
        ...(source.senderKind === 'merchant_own'
          ? {
              sender: {
                kind: 'merchant_own' as const,
                orgId: link.orgId,
                serviceMessageId: link.id,
                connectionId: source.senderConnectionId!,
                phoneNumberId: source.senderPhoneNumberId!,
                signupGeneration: source.senderConnectionGeneration!,
              },
            }
          : {}),
      });
    } catch {
      result = { outcome: 'failed', code: 'provider_error' };
    }
    if (result.outcome === 'accepted') {
      const acceptance = {
        providerMessageId: result.providerMessageId,
        sentAt: new Date().toISOString(),
      };
      try {
        await withSerializableRetry(() =>
          this.dispatches.markAccepted({
            ...acceptance,
            dispatchId: dispatch.id,
            verificationId: link.verificationId,
            kind: 'order_edit_link',
            generation: dispatch.generation,
          }),
        );
      } catch {
        await this.dispatches.markOutcomeUnknown(
          dispatch.id,
          'acceptance_persistence_failed',
          acceptance.providerMessageId,
        );
      }
    } else if (result.outcome === 'failed') {
      const code = result.code;
      await withSerializableRetry(() =>
        this.dispatches.markFailedProviderOutcome(dispatch.id, code),
      );
    } else {
      await withSerializableRetry(() =>
        this.dispatches.resolveNotAccepted(dispatch.id, undefined, true),
      );
    }
  }

  private async context(token: string) {
    const key = this.secret();
    const id = key ? readOrderEditLink(token, key) : null;
    const context =
      id && this.provider.available() ? await this.editor.findLink(id) : null;
    if (
      !context ||
      Date.parse(context.link.expiresAt) <= Date.now() ||
      customerOrderEditMode(context.store) !== 'automatic' ||
      context.store.isActive !== true ||
      context.source.confirmationCycle !==
        context.verification.confirmationCycle
    )
      throw this.expired();
    return context;
  }

  private assertOpen(context: Context) {
    if (
      !canEditCustomerOrder(context) ||
      context.verification.customerOrderEditClaimId
    )
      throw new ConflictException({ code: 'CUSTOMER_ORDER_EDIT_CLOSED' });
  }

  private async needsDeposit(verificationId: string, orgId: string) {
    return Boolean(
      await this.deposit.planForConfirm({ verificationId, orgId }),
    );
  }

  private async providerRead<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      throw new ServiceUnavailableException({
        code: 'CUSTOMER_ORDER_EDIT_PROVIDER_UNAVAILABLE',
      });
    }
  }

  private expired() {
    return new GoneException({ code: 'CUSTOMER_ORDER_EDIT_LINK_EXPIRED' });
  }

  private secret() {
    return (
      this.config.get<string>('SHOPIFY_TOKEN_ENCRYPTION_KEY')?.trim() ?? ''
    );
  }

  private publicOrigin() {
    const value = this.config.get<string>('FRONTEND_DASHBOARD_URL');
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' ? url.origin : null;
    } catch {
      return null;
    }
  }

  private async fail(attempt: Attempt, code: string) {
    this.submitLog(attempt, 'failure', code);
    const finished = await this.editor.finish(attempt, 'failed', code);
    return this.result(
      finished
        ? { ...attempt, state: 'failed', failureCode: code }
        : await this.editor.refreshAttempt(attempt),
    );
  }

  private async confirm(attempt: Attempt) {
    this.submitLog(attempt, 'success');
    if (!(await this.editor.finish(attempt, 'confirmed')))
      return this.result(await this.editor.refreshAttempt(attempt));
    await this.finalizeConfirmation(attempt);
    return this.result({ ...attempt, state: 'confirmed' });
  }

  private async finalizeConfirmation(attempt: Attempt) {
    await this.finalize(attempt.verificationId, 'confirmed');
    await this.editor.markConfirmedFinalized(attempt);
  }

  private async finalizeCancellation(
    link: Pick<Context['link'], 'id' | 'orgId' | 'verificationId'>,
  ) {
    await this.finalize(link.verificationId, 'canceled');
    await this.editor.markCanceledFinalized(link);
  }

  private async finalize(
    verificationId: string,
    status: 'confirmed' | 'canceled',
  ) {
    await this.hub.finalizeVerification(verificationId, status, {
      skipIfSynced: true,
    });
    await this.lifecycles.recordMessageStatus({
      verificationId,
      status,
      occurredAt: new Date().toISOString(),
    });
  }

  private submitLog(
    attempt: Attempt,
    outcome: 'success' | 'failure',
    errorCode?: string,
  ) {
    this.logger.log(
      buildBackendLog(CustomerOrderEditorService.name, {
        action: 'customer-order-edit-submit',
        outcome,
        orgId: attempt.orgId,
        verificationId: attempt.verificationId,
        attemptId: attempt.id,
        ...(errorCode ? { errorCode } : {}),
      }),
    );
  }

  private pendingLog(attempt: Attempt) {
    this.logger.warn(
      buildBackendLog(CustomerOrderEditorService.name, {
        action: 'customer-order-edit-shopify-verify',
        outcome: 'retry',
        orgId: attempt.orgId,
        verificationId: attempt.verificationId,
        attemptId: attempt.id,
      }),
    );
  }

  private result(attempt: Attempt) {
    return {
      state:
        attempt.state === 'preparing' || attempt.state === 'submitted'
          ? ('pending' as const)
          : attempt.state,
      ...(attempt.failureCode ? { code: attempt.failureCode } : {}),
    };
  }
}
