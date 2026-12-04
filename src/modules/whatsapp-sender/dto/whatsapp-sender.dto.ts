import type { BillingPlanId } from '../../../shared/billing/billing-plan';
import type { SenderAlert } from '../../../shared/notifications/sender-alert.policy';
import type {
  LastAcceptedByMessage,
  LastAcceptedSender,
} from '../../../infrastructure/database/repositories/whatsapp-sender-read.repository';
/**
 * What the connect screen needs to launch Embedded Signup. Public Meta ids
 * only: never a token, PIN, ticket or ciphertext.
 */
export interface WhatsappSenderAvailabilityDto {
  sendingEnabled: boolean;
  permissions: { canDisconnect: boolean; canUpdateThankYou: boolean };
  /** The later of `lastAccepted.confirmation` and `lastAccepted.reminder`. */
  lastAcceptedSend: LastAcceptedSender | null;
  /** Historical, per message: never a statement of current readiness. */
  lastAccepted: LastAcceptedByMessage;
  alerts: SenderAlert[];
  /** Connect is on and this organization is allowed. */
  available: boolean;
  /** Meta app id; null unless `available`. */
  appId: string | null;
  /** Embedded Signup configuration id; null unless `available`. */
  configId: string | null;
  /** `available` and the member is the owner, who alone may connect. */
  canConnect: boolean;
  /** The store's plan doesn't include its own number; connect is refused. */
  planLocked: boolean;
  /** The plan to offer while `planLocked`; null otherwise. */
  requiredPlanId: BillingPlanId | null;
}
