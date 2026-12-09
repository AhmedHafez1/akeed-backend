import {
  formatUsdRate,
  type ExtraMessageAlertLevel,
  type ExtraMessagePause,
} from '../billing/overage.policy';
import {
  renderAlertEmail,
  sharedAlertCopy,
  type UsageAlertEmail,
  type UsageAlertLanguage,
} from './usage-alert-copy';

/**
 * Emails about extra messages: messages past the plan allowance, billed on
 * the merchant's store-platform bill up to a cap the merchant chose.
 */

export interface ExtraMessageAlertEmailFacts {
  level: ExtraMessageAlertLevel;
  storeName: string | null;
  /** Messages included in the plan this period. */
  limit: number;
  rateMicros: number;
  capMicros: number | null;
  periodCount: number;
  periodMicros: number;
  pause: ExtraMessagePause | null;
  blockedCount: number;
  /** False on the top plan: nothing to upgrade to. */
  canUpgrade: boolean;
  resetDate: string | null;
  dashboardUrl: string | null;
}

interface Copy {
  subject: Record<'started' | 'cap_near', string>;
  includedUsed: (limit: number) => string;
  continuing: (rate: string, cap: string) => string;
  spent: (count: number, spent: string, cap: string) => string;
  raiseLimitLater: string;
  capReached: (cap: string) => string;
  raise: string;
  raiseOrUpgrade: string;
  switchOn: (rate: string) => string;
  confirmRate: (rate: string) => string;
}

const COPY: Record<UsageAlertLanguage, Copy> = {
  en: {
    subject: {
      started: 'Akeed is now sending extra messages',
      cap_near: 'Your extra messages are close to your limit',
    },
    includedUsed: (limit) =>
      `You have used all ${limit} messages included in your plan this period.`,
    continuing: (rate, cap) =>
      `Akeed keeps confirming your orders. Each extra message costs $${rate} on your Shopify bill, up to your limit of $${cap} this period.`,
    spent: (count, spent, cap) =>
      `Extra messages this period: ${count}, $${spent} of your $${cap} limit.`,
    raiseLimitLater:
      'To keep confirming orders after that, raise your limit in Akeed.',
    capReached: (cap) =>
      `You have reached your $${cap} limit for extra messages this period.`,
    raise: 'Raise your limit in Akeed to keep confirming orders.',
    raiseOrUpgrade:
      'Raise your limit in Akeed or upgrade your plan to keep confirming orders.',
    switchOn: (rate) =>
      `Switch on extra messages in Akeed to keep confirming orders, at $${rate} each on your Shopify bill, up to a limit you choose.`,
    confirmRate: (rate) =>
      `Extra messages on your plan cost $${rate} each. Accept the new rate in Akeed to keep confirming orders.`,
  },
  ar: {
    subject: {
      started: 'بدأ أكيد إرسال رسائل إضافية',
      cap_near: 'رسائلك الإضافية تقترب من حدك',
    },
    includedUsed: (limit) =>
      `استخدمت كل الرسائل المضمنة في باقتك لهذه الفترة وعددها ${limit}.`,
    continuing: (rate, cap) =>
      `يواصل أكيد تأكيد طلباتك. تكلفة كل رسالة إضافية $${rate} في فاتورة Shopify، بحد أقصى $${cap} في هذه الفترة.`,
    spent: (count, spent, cap) =>
      `الرسائل الإضافية في هذه الفترة: ${count}، بقيمة $${spent} من حدك البالغ $${cap}.`,
    raiseLimitLater: 'لمواصلة تأكيد الطلبات بعد ذلك، ارفع حدك من أكيد.',
    capReached: (cap) =>
      `وصلت إلى حدك للرسائل الإضافية في هذه الفترة وهو $${cap}.`,
    raise: 'ارفع حدك من أكيد لمواصلة تأكيد الطلبات.',
    raiseOrUpgrade: 'ارفع حدك من أكيد أو رقِّ باقتك لمواصلة تأكيد الطلبات.',
    switchOn: (rate) =>
      `فعّل الرسائل الإضافية من أكيد لمواصلة تأكيد الطلبات، بتكلفة $${rate} للرسالة في فاتورة Shopify، وبحد أقصى تختاره أنت.`,
    confirmRate: (rate) =>
      `تكلفة الرسالة الإضافية في باقتك $${rate}. وافق على السعر الجديد من أكيد لمواصلة تأكيد الطلبات.`,
  },
  ur: {
    subject: {
      started: 'اکید اب اضافی پیغامات بھیج رہا ہے',
      cap_near: 'آپ کے اضافی پیغامات آپ کی حد کے قریب ہیں',
    },
    includedUsed: (limit) =>
      `آپ نے اس مدت میں اپنے پلان میں شامل تمام ${limit} پیغامات استعمال کر لیے ہیں۔`,
    continuing: (rate, cap) =>
      `اکید آپ کے آرڈرز کی تصدیق جاری رکھے ہوئے ہے۔ ہر اضافی پیغام کی قیمت $${rate} ہے جو آپ کے Shopify بل میں شامل ہوگی، اس مدت میں زیادہ سے زیادہ $${cap} تک۔`,
    spent: (count, spent, cap) =>
      `اس مدت کے اضافی پیغامات: ${count}، آپ کی $${cap} کی حد میں سے $${spent}۔`,
    raiseLimitLater:
      'اس کے بعد بھی آرڈرز کی تصدیق جاری رکھنے کے لیے اکید میں اپنی حد بڑھائیں۔',
    capReached: (cap) =>
      `آپ اس مدت میں اضافی پیغامات کی اپنی $${cap} کی حد تک پہنچ گئے ہیں۔`,
    raise: 'آرڈرز کی تصدیق جاری رکھنے کے لیے اکید میں اپنی حد بڑھائیں۔',
    raiseOrUpgrade:
      'آرڈرز کی تصدیق جاری رکھنے کے لیے اکید میں اپنی حد بڑھائیں یا اپنا پلان اپ گریڈ کریں۔',
    switchOn: (rate) =>
      `آرڈرز کی تصدیق جاری رکھنے کے لیے اکید میں اضافی پیغامات آن کریں، فی پیغام $${rate} آپ کے Shopify بل میں، آپ کی منتخب کردہ حد تک۔`,
    confirmRate: (rate) =>
      `آپ کے پلان پر ہر اضافی پیغام کی قیمت $${rate} ہے۔ آرڈرز کی تصدیق جاری رکھنے کے لیے اکید میں نئی قیمت منظور کریں۔`,
  },
  es: {
    subject: {
      started: 'Akeed ya está enviando mensajes adicionales',
      cap_near: 'Tus mensajes adicionales están cerca de tu límite',
    },
    includedUsed: (limit) =>
      `Ya usaste los ${limit} mensajes incluidos en tu plan en este periodo.`,
    continuing: (rate, cap) =>
      `Akeed sigue confirmando tus pedidos. Cada mensaje adicional cuesta $${rate} en tu factura de Shopify, hasta tu límite de $${cap} en este periodo.`,
    spent: (count, spent, cap) =>
      `Mensajes adicionales en este periodo: ${count}, $${spent} de tu límite de $${cap}.`,
    raiseLimitLater:
      'Para seguir confirmando pedidos después, sube tu límite en Akeed.',
    capReached: (cap) =>
      `Llegaste a tu límite de $${cap} para mensajes adicionales en este periodo.`,
    raise: 'Sube tu límite en Akeed para seguir confirmando pedidos.',
    raiseOrUpgrade:
      'Sube tu límite en Akeed o mejora tu plan para seguir confirmando pedidos.',
    switchOn: (rate) =>
      `Activa los mensajes adicionales en Akeed para seguir confirmando pedidos, a $${rate} cada uno en tu factura de Shopify, hasta el límite que elijas.`,
    confirmRate: (rate) =>
      `Cada mensaje adicional de tu plan cuesta $${rate}. Acepta la nueva tarifa en Akeed para seguir confirmando pedidos.`,
  },
  fr: {
    subject: {
      started: 'Akeed envoie désormais des messages supplémentaires',
      cap_near: 'Vos messages supplémentaires approchent de votre limite',
    },
    includedUsed: (limit) =>
      `Vous avez utilisé les ${limit} messages inclus dans votre offre pour cette période.`,
    continuing: (rate, cap) =>
      `Akeed continue de confirmer vos commandes. Chaque message supplémentaire coûte ${rate} $ sur votre facture Shopify, dans la limite de ${cap} $ pour cette période.`,
    spent: (count, spent, cap) =>
      `Messages supplémentaires sur cette période : ${count}, soit ${spent} $ sur votre limite de ${cap} $.`,
    raiseLimitLater:
      'Pour continuer à confirmer vos commandes ensuite, augmentez votre limite dans Akeed.',
    capReached: (cap) =>
      `Vous avez atteint votre limite de ${cap} $ pour les messages supplémentaires de cette période.`,
    raise:
      'Augmentez votre limite dans Akeed pour continuer à confirmer vos commandes.',
    raiseOrUpgrade:
      'Augmentez votre limite dans Akeed ou passez à une offre supérieure pour continuer à confirmer vos commandes.',
    switchOn: (rate) =>
      `Activez les messages supplémentaires dans Akeed pour continuer à confirmer vos commandes, à ${rate} $ l’unité sur votre facture Shopify, dans la limite que vous choisissez.`,
    confirmRate: (rate) =>
      `Chaque message supplémentaire de votre offre coûte ${rate} $. Acceptez ce nouveau tarif dans Akeed pour continuer à confirmer vos commandes.`,
  },
  tr: {
    subject: {
      started: 'Akeed artık ek mesaj gönderiyor',
      cap_near: 'Ek mesajlarınız limitinize yaklaşıyor',
    },
    includedUsed: (limit) =>
      `Bu dönem planınıza dahil olan ${limit} mesajın tamamını kullandınız.`,
    continuing: (rate, cap) =>
      `Akeed siparişlerinizi onaylamaya devam ediyor. Her ek mesaj Shopify faturanıza $${rate} olarak yansır; bu dönem en fazla $${cap} limitinize kadar.`,
    spent: (count, spent, cap) =>
      `Bu dönemki ek mesajlar: ${count}; $${cap} limitinizin $${spent} kadarı kullanıldı.`,
    raiseLimitLater:
      'Sonrasında da siparişleri onaylamaya devam etmek için Akeed’de limitinizi artırın.',
    capReached: (cap) =>
      `Bu dönem ek mesajlar için $${cap} limitinize ulaştınız.`,
    raise:
      'Siparişleri onaylamaya devam etmek için Akeed’de limitinizi artırın.',
    raiseOrUpgrade:
      'Siparişleri onaylamaya devam etmek için Akeed’de limitinizi artırın veya planınızı yükseltin.',
    switchOn: (rate) =>
      `Siparişleri onaylamaya devam etmek için Akeed’de ek mesajları açın; her biri Shopify faturanıza $${rate} olarak yansır ve seçtiğiniz limiti aşmaz.`,
    confirmRate: (rate) =>
      `Planınızda her ek mesaj $${rate}. Siparişleri onaylamaya devam etmek için Akeed’de yeni ücreti onaylayın.`,
  },
};

/** Whole dollars without cents, otherwise two decimals: 25, 0.75, 12.50. */
function money(micros: number): string {
  const cents = Math.round(micros / 10_000);
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

export function buildExtraMessageAlertEmail(
  language: UsageAlertLanguage,
  facts: ExtraMessageAlertEmailFacts,
): UsageAlertEmail {
  const copy = COPY[language];
  const shared = sharedAlertCopy(language);
  const rate = formatUsdRate(facts.rateMicros);
  const cap = money(facts.capMicros ?? 0);
  const lines: string[] = [shared.greeting(facts.storeName)];
  const blocked = () => {
    if (facts.blockedCount > 0) lines.push(shared.blocked(facts.blockedCount));
  };
  const orWait = () => {
    if (facts.resetDate) lines.push(shared.orWaitReset(facts.resetDate));
  };
  let subject = shared.pausedSubject;

  switch (facts.level) {
    case 'started':
      subject = copy.subject.started;
      lines.push(
        copy.includedUsed(facts.limit),
        copy.continuing(rate, cap),
        copy.spent(facts.periodCount, money(facts.periodMicros), cap),
      );
      break;
    case 'cap_near':
      subject = copy.subject.cap_near;
      lines.push(
        copy.spent(facts.periodCount, money(facts.periodMicros), cap),
        copy.raiseLimitLater,
      );
      break;
    case 'cap_reached':
      lines.push(copy.capReached(cap));
      blocked();
      lines.push(facts.canUpgrade ? copy.raiseOrUpgrade : copy.raise);
      orWait();
      break;
    case 'not_authorized':
      lines.push(copy.includedUsed(facts.limit));
      blocked();
      if (facts.pause === 'rate_raised') lines.push(copy.confirmRate(rate));
      else {
        lines.push(copy.switchOn(rate));
        if (facts.canUpgrade) lines.push(shared.upgrade);
      }
      orWait();
      break;
  }
  return renderAlertEmail(language, subject, lines, facts.dashboardUrl);
}
