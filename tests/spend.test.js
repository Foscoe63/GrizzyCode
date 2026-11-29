const test = require('node:test');
const assert = require('node:assert');
const spend = require('../src/main/spend');

const now = new Date('2026-11-15T12:00:00Z');
const usage = { days: { '2026-11-02': { cost: 4 }, '2026-11-14': { cost: 6 }, '2026-10-30': { cost: 100 } } };

test('only this month counts', () => assert.strictEqual(spend.monthToDate(usage, now), 10));
test('a limit of zero or nothing is off', () => {
  assert.strictEqual(spend.status({ monthlyLimitUSD: 0 }, usage, now).state, 'off');
  assert.strictEqual(spend.status({}, usage, now).state, 'off');
  assert.strictEqual(spend.block({ monthlyLimitUSD: 0 }, usage, now), null);
});
test('states follow the share of the limit used', () => {
  assert.strictEqual(spend.status({ monthlyLimitUSD: 20 }, usage, now).state, 'ok');
  assert.strictEqual(spend.status({ monthlyLimitUSD: 12 }, usage, now).state, 'nearing');
  assert.strictEqual(spend.status({ monthlyLimitUSD: 10 }, usage, now).state, 'reached');
});
test('reaching the limit blocks with a message that says what to do', () => {
  const msg = spend.block({ monthlyLimitUSD: 10 }, usage, now);
  assert.match(msg, /Spend limit reached: \$10\.00 of \$10\.00/);
  assert.match(msg, /model on this Mac/);
  assert.strictEqual(spend.block({ monthlyLimitUSD: 11 }, usage, now), null);
});
test('a missing ledger is zero, not an error', () => {
  assert.strictEqual(spend.monthToDate(undefined, now), 0);
  assert.strictEqual(spend.monthToDate({}, now), 0);
});
test('the limit is validated as a non-negative number', () => {
  const { cleanSettings } = require('../src/main/validate');
  assert.strictEqual(cleanSettings({ monthlyLimitUSD: 25.456 }).out.monthlyLimitUSD, 25.46);
  assert.ok(cleanSettings({ monthlyLimitUSD: -1 }).bad.includes('monthlyLimitUSD'));
  assert.ok(cleanSettings({ monthlyLimitUSD: 'lots' }).bad.includes('monthlyLimitUSD'));
});
