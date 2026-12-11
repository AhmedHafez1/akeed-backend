import {
  PG_ARRAY_TYPES,
  parsePgArrayLiteral,
  serializePgArray,
} from './pg-array-types';

describe('pg-array-types', () => {
  it('parses plain, quoted, empty and NULL elements', () => {
    expect(parsePgArrayLiteral('{}')).toEqual([]);
    expect(parsePgArrayLiteral('{a,b}')).toEqual(['a', 'b']);
    expect(parsePgArrayLiteral('{"a b","c,d",NULL,"NULL"}')).toEqual([
      'a b',
      'c,d',
      null,
      'NULL',
    ]);
    const bs = String.fromCharCode(92);
    expect(
      parsePgArrayLiteral(`{"say ${bs}"hi${bs}"","back${bs}${bs}slash"}`),
    ).toEqual(['say "hi"', `back${bs}slash`]);
    expect(parsePgArrayLiteral('{""}')).toEqual(['']);
  });

  it('parses nested arrays and explicit bounds', () => {
    expect(parsePgArrayLiteral('{{a,b},{c,NULL}}')).toEqual([
      ['a', 'b'],
      ['c', null],
    ]);
    expect(parsePgArrayLiteral('[0:1]={x,y}')).toEqual(['x', 'y']);
  });

  it('parses element types like postgres.js defaults', () => {
    expect(PG_ARRAY_TYPES.textArray.parse('{store_uninstalled,idle}')).toEqual([
      'store_uninstalled',
      'idle',
    ]);
    expect(PG_ARRAY_TYPES.textArray.from).toContain(2951);
    expect(PG_ARRAY_TYPES.numberArray.parse('{1,-2,3.5}')).toEqual([
      1, -2, 3.5,
    ]);
    expect(PG_ARRAY_TYPES.booleanArray.parse('{t,f,NULL}')).toEqual([
      true,
      false,
      null,
    ]);
    expect(PG_ARRAY_TYPES.jsonArray.parse('{"{\\"a\\":1}",NULL}')).toEqual([
      { a: 1 },
      null,
    ]);
  });

  it('round-trips through the serializer', () => {
    const bs = String.fromCharCode(92);
    const values = ['a b', 'c,d', 'say "hi"', `back${bs}slash`, null, ''];
    expect(parsePgArrayLiteral(serializePgArray(values))).toEqual(values);
  });
});
