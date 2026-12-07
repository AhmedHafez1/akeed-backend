export const WHATSAPP_TEMPLATE_SYNC_QUEUE = 'whatsapp-template-sync';
export const WHATSAPP_TEMPLATE_SYNC_JOB = 'sync-whatsapp-templates';
/**
 * The id predates the daily interval. Keeping it lets upsertJobScheduler
 * replace the live schedule instead of leaving the old one running too.
 */
export const WHATSAPP_TEMPLATE_SYNC_SCHEDULER = 'whatsapp-template-sync-6h';
/** One delayed job collects a burst of template webhooks into one sync. */
export const WHATSAPP_TEMPLATE_SYNC_WEBHOOK_JOB_ID =
  'whatsapp-template-sync-webhook';

/**
 * Once a day, plus on demand and a minute after template webhooks, which
 * report every status change.
 */
export const WHATSAPP_TEMPLATE_SYNC_EVERY_MS = 24 * 60 * 60_000;
/** How long after a template webhook the follow-up sync runs. */
export const WHATSAPP_TEMPLATE_SYNC_WEBHOOK_DELAY_MS = 60_000;

export interface WhatsappTemplateSyncJob {
  trigger: 'scheduled' | 'webhook';
}
