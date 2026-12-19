import { addOtherStores } from './customer-history';

describe('addOtherStores', () => {
  const own = { confirmed: 3, refused: 1, no_reply: 0 };
  const other = { confirmed: 0, refused: 0, no_reply: 0, other_stores: 1 };

  it.each([{ confirmed: 1 }, { refused: 1 }, { no_reply: 1 }, {}])(
    'keeps fewer than two eligible outcomes private: %j',
    (counts) => {
      expect(addOtherStores(own, { ...other, ...counts })).toEqual({
        ...own,
        other_stores: 0,
      });
    },
  );

  it('counts two eligible outcomes at a single other store without naming a store count', () => {
    expect(addOtherStores(own, { ...other, refused: 1, no_reply: 1 })).toEqual({
      confirmed: 3,
      refused: 2,
      no_reply: 1,
      other_stores: 0,
    });
  });

  it('shows the store count once two stores contributed', () => {
    expect(
      addOtherStores(own, { ...other, confirmed: 2, other_stores: 2 }),
    ).toEqual({ confirmed: 5, refused: 1, no_reply: 0, other_stores: 2 });
  });
});
