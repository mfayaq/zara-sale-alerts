const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFilter } = require('../src/filter');

const family = (id, label) => ({ id: String(id), key: `K${id}`, label });

test('blank filter is null so the run behaves exactly as before', () => {
  assert.equal(parseFilter(undefined), null);
  assert.equal(parseFilter(''), null);
  assert.equal(parseFilter('  '), null);
});

test('section wildcard keeps every category id of that section only', () => {
  const filter = parseFilter('woman:*');
  assert.equal(filter.keeps('woman', '111'), true);
  assert.equal(filter.keeps('woman', '999'), true);
  assert.equal(filter.keeps('man', '111'), false);
  assert.equal(filter.hasSection('man'), false);
});

test('explicit category ids keep only those ids', () => {
  const filter = parseFilter('woman:111,woman:222');
  assert.equal(filter.keeps('woman', '111'), true);
  assert.equal(filter.keeps('woman', '222'), true);
  assert.equal(filter.keeps('woman', '333'), false);
  assert.deepEqual(filter.sectionIds(), ['woman']);
});

test('sections are case-insensitive and men/women map to the section ids', () => {
  const filter = parseFilter('Women:111, Men:*');
  assert.equal(filter.hasSection('woman'), true);
  assert.equal(filter.hasSection('man'), true);
  assert.equal(filter.keeps('woman', '111'), true);
  assert.equal(filter.keeps('woman', '222'), false);
  assert.equal(filter.keeps('man', '222'), true);
});

test('unknown ids are reported against the ids the tree gave this run', () => {
  const filter = parseFilter('woman:111,woman:222');
  const known = new Set([String(family(111).id)]);
  assert.deepEqual(filter.unknownKeys('woman', known), ['222']);
});

test('malformed tokens fail loudly instead of being ignored', () => {
  assert.throws(() => parseFilter('111'), /must be section:category/);
  assert.throws(() => parseFilter('woman:'), /must be section:category/);
  assert.throws(() => parseFilter(':111'), /must be section:category/);
});

test('describe round-trips the filter for the log line', () => {
  assert.equal(parseFilter('woman:111,man:*').describe(), 'woman:111,man:*');
});
