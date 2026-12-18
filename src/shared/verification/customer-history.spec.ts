import {
  addOtherStores,
  CROSS_STORE_HISTORY_MIN_ORDERS,
  resolveCustomerHistory,
} from './customer-history';

describe('resolveCustomerHistory', () => {
  it('reads a first order as no other orders', () => {
    expect(
      resolveCustomerHistory(
        { orders: 1, confirmed: 1, canceled: 0, noReply: 0 },
        { status: 'confirmed', countsItself: true },
      ),
    ).toEqual({
      other_orders: 0,
      confirmed: 0,
      canceled: 0,
      no_reply: 0,
      other_stores: 0,
    });
  });

  it('takes only the row itself out of the totals', () => {
    expect(
      resolveCustomerHistory(
        { orders: 5, confirmed: 3, canceled: 1, noReply: 1 },
        { status: 'canceled', countsItself: true },
      ),
    ).toEqual({
      other_orders: 4,
      confirmed: 3,
      canceled: 0,
      no_reply: 1,
      other_stores: 0,
    });
  });

  it('subtracts nothing for a row the totals never counted', () => {
    expect(
      resolveCustomerHistory(
        { orders: 2, confirmed: 1, canceled: 1, noReply: 0 },
        { status: 'awaiting_start', countsItself: false },
      ),
    ).toEqual({
      other_orders: 2,
      confirmed: 1,
      canceled: 1,
      no_reply: 0,
      other_stores: 0,
    });
  });

  it('never goes below zero when the phone has no totals', () => {
    expect(
      resolveCustomerHistory(undefined, {
        status: 'sent',
        countsItself: true,
      }),
    ).toEqual({
      other_orders: 0,
      confirmed: 0,
      canceled: 0,
      no_reply: 0,
      other_stores: 0,
    });
  });
});

describe('addOtherStores', () => {
  const own = {
    other_orders: 3,
    confirmed: 2,
    canceled: 1,
    no_reply: 0,
    other_stores: 0,
  };
  const elsewhere = (orders: number) => ({
    orders,
    confirmed: 0,
    canceled_by_customer: 0,
    canceled_other: 0,
    no_reply: 0,
    stores: 1,
  });

  it('needs two orders at other stores', () => {
    expect(CROSS_STORE_HISTORY_MIN_ORDERS).toBe(2);
  });

  it('leaves the history alone with no other stores', () => {
    expect(addOtherStores(own, undefined)).toBe(own);
  });

  it('leaves the history alone with one order elsewhere', () => {
    expect(addOtherStores(own, { ...elsewhere(1), confirmed: 1 })).toBe(own);
  });

  it('adds the other stores from two orders, every cancel as canceled', () => {
    expect(
      addOtherStores(own, {
        orders: 6,
        confirmed: 2,
        canceled_by_customer: 1,
        canceled_other: 1,
        no_reply: 1,
        stores: 3,
      }),
    ).toEqual({
      other_orders: 9,
      confirmed: 4,
      canceled: 3,
      no_reply: 1,
      other_stores: 3,
    });
  });

  it('gives a first-time customer here the other stores history', () => {
    expect(
      addOtherStores(
        {
          other_orders: 0,
          confirmed: 0,
          canceled: 0,
          no_reply: 0,
          other_stores: 0,
        },
        { ...elsewhere(2), no_reply: 2, stores: 2 },
      ),
    ).toEqual({
      other_orders: 2,
      confirmed: 0,
      canceled: 0,
      no_reply: 2,
      other_stores: 2,
    });
  });
});
