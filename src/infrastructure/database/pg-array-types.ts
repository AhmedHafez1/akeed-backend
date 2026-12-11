/**
 * Array parsers for the built-in Postgres array types, registered up front so
 * the pool can run with `fetch_types: false`.
 *
 * By default postgres.js reads every array type from `pg_catalog.pg_type` on
 * each new connection (about 420 rows). Behind the transaction pooler that
 * lookup ran thousands of times a day and was the largest single source of
 * database egress. Drizzle array columns already accept either form; these
 * parsers keep raw SQL results that return arrays (for example the admin
 * health signals) as JavaScript arrays.
 *
 * Element types match postgres.js defaults: `int8` and `numeric` stay
 * strings. Drizzle registers its own pass-through parsers for date, time and
 * numeric arrays, so they are not listed here.
 */

type ElementParser = (value: string) => unknown;

const asString: ElementParser = (value) => value;
const asNumber: ElementParser = (value) => Number(value);
const asBoolean: ElementParser = (value) => value === 't';
const asJson: ElementParser = (value) => JSON.parse(value) as unknown;

/** Parse a Postgres array literal such as `{a,"b c",NULL}`. */
export function parsePgArrayLiteral(
  literal: string,
  parseElement: ElementParser = asString,
): unknown[] {
  let index = 0;
  // A literal may start with explicit bounds, e.g. `[0:1]={a,b}`.
  if (literal.startsWith('[')) index = literal.indexOf('=') + 1;

  const parseLevel = (): unknown[] => {
    const values: unknown[] = [];
    index += 1; // skip `{`
    while (index < literal.length) {
      const char = literal[index];
      if (char === '}') {
        index += 1;
        return values;
      }
      if (char === ',') {
        index += 1;
        continue;
      }
      if (char === '{') {
        values.push(parseLevel());
        continue;
      }
      if (char === '"') {
        let value = '';
        index += 1;
        while (index < literal.length && literal[index] !== '"') {
          if (literal[index] === '\\') index += 1;
          value += literal[index];
          index += 1;
        }
        index += 1; // skip closing quote
        values.push(parseElement(value));
        continue;
      }
      let end = index;
      while (
        end < literal.length &&
        literal[end] !== ',' &&
        literal[end] !== '}'
      ) {
        end += 1;
      }
      const raw = literal.slice(index, end);
      values.push(raw === 'NULL' ? null : parseElement(raw));
      index = end;
    }
    return values;
  };

  return parseLevel();
}

function quoteElement(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (Array.isArray(value)) return serializePgArray(value);
  const text =
    typeof value === 'object'
      ? JSON.stringify(value)
      : String(value as string | number | boolean | bigint);
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Serialize a JavaScript array as a Postgres array literal. */
export function serializePgArray(values: readonly unknown[]): string {
  return `{${values.map(quoteElement).join(',')}}`;
}

interface PgArrayType {
  to: number;
  from: number[];
  serialize: (value: unknown) => unknown;
  parse: (raw: string) => unknown;
}

const arrayType = (
  oids: number[],
  parseElement: ElementParser,
): PgArrayType => ({
  to: oids[0],
  from: oids,
  serialize: (value) =>
    Array.isArray(value) ? serializePgArray(value) : value,
  parse: (raw) => parsePgArrayLiteral(raw, parseElement),
});

/** postgres.js `types` option for the built-in array types. */
export const PG_ARRAY_TYPES = {
  // text[], varchar[], bpchar[], name[], uuid[], int8[]
  textArray: arrayType([1009, 1015, 1014, 1003, 2951, 1016], asString),
  // int2[], int4[], oid[], float4[], float8[]
  numberArray: arrayType([1005, 1007, 1028, 1021, 1022], asNumber),
  booleanArray: arrayType([1000], asBoolean),
  // json[], jsonb[]
  jsonArray: arrayType([199, 3807], asJson),
} satisfies Record<string, PgArrayType>;
