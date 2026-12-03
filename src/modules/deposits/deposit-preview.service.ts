import { BadRequestException, Injectable } from '@nestjs/common';
import { MessageTextsService } from '../message-texts/message-texts.service';
import {
  isTemplateLanguage,
  type TemplateLanguage,
} from '../../shared/messaging/template-registry.types';
import { formatOrderTotal } from '../../shared/messaging/message-values';
import type { DepositSettings } from '../../shared/deposits/deposit.types';
import { depositPayButtonLabel } from './deposit-button-labels';
import { fillDepositRequestText } from './deposit-message.policy';
import {
  computeDepositMinor,
  fromMinorUnits,
  minorPerUnit,
} from './deposit-amount.policy';
import { DEPOSIT_SETTINGS_ERROR_CODES } from './deposit-settings.policy';
import {
  DepositSettingsService,
  type DepositStore,
} from './deposit-settings.service';

/** The synthetic order every preview is filled for. */
export const DEPOSIT_PREVIEW_ORDER = { number: '#1042', totalUnits: 1000 };

export interface DepositPreviewStore extends DepositStore {
  storeName?: string | null;
  defaultLanguage?: string | null;
}

export interface DepositPreview {
  language: TemplateLanguage;
  body: string;
  button: { label: string } | null;
  orderNumber: string;
  orderTotal: string;
  depositAmount: string;
}

/**
 * The deposit request as a customer would get it, built from the merchant's
 * unsaved settings and a synthetic order. It reuses the checks of a save and
 * the text the request job sends, but saves nothing, queues nothing and
 * charges nothing.
 */
@Injectable()
export class DepositPreviewService {
  constructor(
    private readonly settings: DepositSettingsService,
    private readonly messageTexts: MessageTextsService,
  ) {}

  async preview(
    store: DepositPreviewStore,
    input: unknown,
    requestedLanguage?: unknown,
  ): Promise<DepositPreview> {
    const draft = await this.settings.prepare(store, input ?? {});
    const language = previewLanguage(requestedLanguage, store.defaultLanguage);
    const currency = this.settings.availability(store)?.currency ?? 'EGP';
    const totalMinor =
      DEPOSIT_PREVIEW_ORDER.totalUnits * minorPerUnit(currency);
    if (draft.amountType === null || draft.amountValue === null)
      throw incomplete(
        DEPOSIT_SETTINGS_ERROR_CODES.amountInvalid,
        'amountValue',
      );
    if (!draft.accountHolderName?.trim())
      throw incomplete(
        DEPOSIT_SETTINGS_ERROR_CODES.payeeRequired,
        'accountHolderName',
      );
    const amountMinor = computeDepositMinor({
      amountType: draft.amountType,
      amountValue: draft.amountValue,
      orderTotalMinor: totalMinor,
      currency,
    });
    const money = (minor: number) =>
      formatOrderTotal(fromMinorUnits(minor, currency), currency, language);
    const text = await this.messageTexts.resolve('deposit_request', language);
    const storeName =
      store.storeName?.trim() ||
      (
        await this.messageTexts.resolve('fallback_store_name', language)
      )?.body.trim();
    const body =
      text && storeName
        ? fillDepositRequestText(text.body, {
            order: DEPOSIT_PREVIEW_ORDER.number,
            store: storeName,
            amount: money(amountMinor),
            holder: draft.accountHolderName,
            wallet: draft.walletNumber,
            note: draft.note,
            hours: hoursLine(draft),
            instapay: draft.instapayUrl ? '' : null,
          })
        : null;
    if (!body)
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'The deposit message cannot be previewed in this language',
        code: 'SETTINGS_DEPOSIT_PREVIEW_UNAVAILABLE',
      });
    return {
      language,
      body,
      button: draft.instapayUrl
        ? { label: depositPayButtonLabel(language) }
        : null,
      orderNumber: DEPOSIT_PREVIEW_ORDER.number,
      orderTotal: money(totalMinor),
      depositAmount: money(amountMinor),
    };
  }
}

/** The cancellation line appears only when unpaid orders are canceled. */
function hoursLine(settings: DepositSettings): string | null {
  return settings.autoCancelUnpaid ? String(settings.overdueHours) : null;
}

export function previewLanguage(
  requested: unknown,
  storeDefault: string | null | undefined,
): TemplateLanguage {
  if (isTemplateLanguage(requested)) return requested;
  if (isTemplateLanguage(storeDefault)) return storeDefault;
  return 'ar';
}

function incomplete(code: string, field: string): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message: 'Complete the deposit amount and payee to preview the message',
    code,
    field,
  });
}
