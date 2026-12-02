#!/usr/bin/env node

// Keeps the receiver code in the public Webhooks guide and the tested
// fixture the same thing. The outbound webhooks contract suite runs
// test/fixtures/outbound-webhooks/receiver-example.ts against real
// deliveries; the guide's first `ts` block under "Verify the Signature" must
// be the code between the fixture's guide markers.
//
//   node scripts/outbound-webhooks-guide.js           rewrites that block
//   node scripts/outbound-webhooks-guide.js --check   fails when it differs

const fs = require('fs');
const path = require('path');

const FRONTEND_ROOT = path.resolve(
  process.env.ORDER_API_GUIDE_FRONTEND_ROOT ??
    path.join(__dirname, '..', '..', 'akeed-frontend'),
);
const GUIDE = path.join(FRONTEND_ROOT, 'content', 'docs', 'en', 'webhooks.md');
const FIXTURE = path.join(
  __dirname,
  '..',
  'test',
  'fixtures',
  'outbound-webhooks',
  'receiver-example.ts',
);

const SECTION = '## Verify the Signature';

const lf = (text) => text.replace(/\r\n/g, '\n');

const fixture = lf(fs.readFileSync(FIXTURE, 'utf8'));
const marked = fixture.match(
  /\/\/ --- guide: verify ---\n([\s\S]*?)\n\/\/ --- end guide: verify ---/,
);
if (!marked) {
  console.error(`${FIXTURE}: guide markers not found`);
  process.exit(1);
}
const expected = marked[1];

const raw = fs.readFileSync(GUIDE, 'utf8');
const crlf = raw.includes('\r\n');
const guide = lf(raw);
const sectionAt = guide.indexOf(`\n${SECTION}\n`);
if (sectionAt < 0) {
  console.error(`${GUIDE}: "${SECTION}" not found`);
  process.exit(1);
}
const open = guide.indexOf('\n```ts\n', sectionAt);
const nextSection = guide.indexOf('\n## ', sectionAt + 1);
if (open < 0 || (nextSection >= 0 && open > nextSection)) {
  console.error(`${GUIDE}: no ts block under "${SECTION}"`);
  process.exit(1);
}
const start = open + '\n```ts\n'.length;
const end = guide.indexOf('\n```\n', start);
const current = guide.slice(start, end);

if (current === expected) {
  console.log('Webhooks guide receiver matches the tested fixture.');
  process.exit(0);
}
if (process.argv.includes('--check')) {
  console.error(
    'The Webhooks guide receiver differs from ' +
      'test/fixtures/outbound-webhooks/receiver-example.ts. ' +
      'Run npm run docs:outbound-webhooks-guide.',
  );
  process.exit(1);
}
const next = guide.slice(0, start) + expected + guide.slice(end);
fs.writeFileSync(GUIDE, crlf ? next.replace(/\n/g, '\r\n') : next);
console.log('Rewrote the Webhooks guide receiver from the fixture.');
