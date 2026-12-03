import { buildFreeFormPayload } from './free-form-payload';

describe('buildFreeFormPayload', () => {
  it('sends plain text without a button', () => {
    expect(buildFreeFormPayload({ to: '201000000000', body: 'Hi' })).toEqual({
      messaging_product: 'whatsapp',
      to: '201000000000',
      type: 'text',
      text: { body: 'Hi' },
    });
  });

  it('sends an interactive cta_url message with a button', () => {
    expect(
      buildFreeFormPayload({
        to: '201000000000',
        body: 'Pay the deposit',
        urlButton: {
          displayText: ' Pay with InstaPay ',
          url: 'https://ipn.eg/S/x',
        },
      }),
    ).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '201000000000',
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        body: { text: 'Pay the deposit' },
        action: {
          name: 'cta_url',
          parameters: {
            display_text: 'Pay with InstaPay',
            url: 'https://ipn.eg/S/x',
          },
        },
      },
    });
  });

  it.each([
    ['a long body', 'x'.repeat(1025), 'Pay', 'https://ipn.eg/S/x'],
    ['an empty label', 'Pay', '  ', 'https://ipn.eg/S/x'],
    ['a long label', 'Pay', 'x'.repeat(21), 'https://ipn.eg/S/x'],
    ['a plain http link', 'Pay', 'Pay', 'http://ipn.eg/S/x'],
  ])('sends nothing for %s', (_case, body, displayText, url) => {
    expect(
      buildFreeFormPayload({ to: '1', body, urlButton: { displayText, url } }),
    ).toBeNull();
  });
});
