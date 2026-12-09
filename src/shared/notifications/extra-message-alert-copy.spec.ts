import { buildExtraMessageAlertEmail } from './extra-message-alert-copy';
import {
  USAGE_ALERT_LANGUAGES,
  buildUsageAlertEmail,
} from './usage-alert-copy';

const base = {
  storeName: 'Nile Shop',
  limit: 1000,
  rateMicros: 25_000,
  capMicros: 25_000_000,
  periodCount: 12,
  periodMicros: 300_000,
  pause: null,
  blockedCount: 0,
  canUpgrade: true,
  resetDate: '2026-12-31',
  dashboardUrl: 'https://app.example.test/dashboard',
};

describe('buildExtraMessageAlertEmail', () => {
  it('tells a merchant extra messages started, at what rate and up to what limit', () => {
    const email = buildExtraMessageAlertEmail('en', {
      ...base,
      level: 'started',
    });
    expect(email.subject).toBe('Akeed is now sending extra messages');
    expect(email.text).toContain('all 1000 messages included');
    expect(email.text).toContain('$0.025');
    expect(email.text).toContain('up to your limit of $25 this period');
    expect(email.text).toContain('Extra messages this period: 12, $0.30');
  });

  it('says confirmations paused at the cap, with the held orders and the ways on', () => {
    const email = buildExtraMessageAlertEmail('en', {
      ...base,
      level: 'cap_reached',
      blockedCount: 4,
    });
    expect(email.subject).toBe('Akeed has paused order confirmations');
    expect(email.text).toContain('reached your $25 limit');
    expect(email.text).toContain('4 orders are waiting');
    expect(email.text).toContain('Raise your limit in Akeed or upgrade');
    expect(email.text).toContain('2026-12-31');
  });

  it('offers no upgrade on the top plan', () => {
    const email = buildExtraMessageAlertEmail('en', {
      ...base,
      level: 'cap_reached',
      canUpgrade: false,
    });
    expect(email.text).toContain(
      'Raise your limit in Akeed to keep confirming',
    );
    expect(email.text).not.toContain('upgrade');
  });

  it('invites a store to switch on, or to accept a raised rate', () => {
    const off = buildExtraMessageAlertEmail('en', {
      ...base,
      level: 'not_authorized',
      pause: 'off',
      capMicros: null,
    });
    expect(off.text).toContain('Switch on extra messages');
    expect(off.text).toContain('Upgrade your plan');
    const raised = buildExtraMessageAlertEmail('en', {
      ...base,
      level: 'not_authorized',
      pause: 'rate_raised',
      rateMicros: 40_000,
    });
    expect(raised.text).toContain('$0.04 each. Accept the new rate');
  });

  it.each(USAGE_ALERT_LANGUAGES)(
    'writes every level in %s with no missing value, in its direction',
    (language) => {
      for (const level of [
        'started',
        'cap_near',
        'cap_reached',
        'not_authorized',
      ] as const) {
        const email = buildExtraMessageAlertEmail(language, {
          ...base,
          level,
          blockedCount: 3,
          pause: level === 'not_authorized' ? 'off' : null,
        });
        expect(email.subject.length).toBeGreaterThan(0);
        expect(`${email.subject}${email.text}${email.html}`).not.toMatch(
          /undefined|null|NaN/,
        );
        expect(email.html).toContain(
          `dir="${language === 'ar' || language === 'ur' ? 'rtl' : 'ltr'}"`,
        );
        expect(email.text).toContain(base.dashboardUrl);
      }
    },
  );

  it.each(USAGE_ALERT_LANGUAGES)(
    'uses the plan alert subject for a pause in %s',
    (language) => {
      const paused = buildUsageAlertEmail(language, {
        level: '100',
        storeName: null,
        blockedCount: 0,
        action: 'upgrade',
        resetDate: null,
        dashboardUrl: null,
      }).subject;
      expect(
        buildExtraMessageAlertEmail(language, {
          ...base,
          level: 'cap_reached',
        }).subject,
      ).toBe(paused);
    },
  );
});
