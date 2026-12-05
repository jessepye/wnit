// The cost breaker (server/src/breaker.mjs): pricing usage, when it trips, what it switches
// off and back on, the AWS Budgets backstop, and keeping the account ID out of its answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DAY, HOUR, PRICES, breakerHandler, createBreaker, estimate, metricsFor, scrub, totals } from '../server/src/breaker.mjs';

const NOW = Date.parse('2026-12-05T12:00:00Z');

const CONFIG = {
  functionName: 'wnit-BreakerFunction-x',
  tableName: 'wnit-CacheTable-x',
  apiFunction: 'wnit-ApiFunction-x',
  apiConcurrency: 0,
  builderFunction: 'wnit-BuilderFunction-x',
  builderMapping: 'uuid-1',
  seedRule: 'wnit-BuilderFunctionSeed-x',
  distributionId: 'E123',
  hourly: 1,
  daily: 5,
  monthly: 20,
};

// A fake AWS: usage is a list of {key, t, sum}; everything the breaker does is recorded.
function fakeAws({ usage = [], state = null, fail = {} } = {}) {
  const calls = [];
  const aws = {
    state,
    notes: [],
    calls,
    async stats(metric, from, to) {
      calls.push(['stats', metric.key, from, to]);
      return usage.filter((u) => u.key === metric.key && u.t >= from - 300_000 && u.t <= to).map(({ t, sum }) => ({ t, sum }));
    },
    async getState() {
      return aws.state;
    },
    async putState(s) {
      aws.state = { ...s };
    },
    async setConcurrency(fn, n) {
      if (fail[fn]) throw Object.assign(new Error(fail[fn]), { name: 'AccessDeniedException' });
      calls.push(['concurrency', fn, n]);
    },
    async setMapping(uuid, on) {
      calls.push(['mapping', uuid, on]);
    },
    async setRule(name, on) {
      calls.push(['rule', name, on]);
    },
    async setCdn(id, on) {
      calls.push(['cdn', id, on]);
    },
    async notify(subject, text) {
      aws.notes.push({ subject, text });
    },
  };
  return aws;
}

const switches = (aws) => aws.calls.filter((c) => c[0] !== 'stats');

test('estimate: list prices, before free tiers', () => {
  // A million API runs of 50 ms at 256 MB, and 10 GB from CloudFront in 100,000 requests.
  const e = estimate({ apiRuns: 1e6, apiMs: 50e6, cdnBytes: 10e9, cdnRequests: 1e5, reads: 1e6, writes: 1e5 });
  const api = 1e6 * (PRICES.lambdaRun + PRICES.logsPerRun) + 50e3 * 0.25 * PRICES.lambdaGbSecond;
  assert.ok(Math.abs(e.api - api) < 1e-4, `${e.api} vs ${api}`);
  assert.equal(e.cdn, 0.85 + 0.1);
  assert.equal(e.table, 0.125 + 0.0625);
  assert.equal(e.builder, 0);
  assert.ok(Math.abs(e.total - (e.api + e.cdn + e.table)) < 1e-3);
  // An hour of two builds at once, 3008 MB each, is about 28 cents.
  assert.equal(Math.round(estimate({ builderRuns: 40, builderMs: 2 * 3600e3 }).builder * 100), 28);
  assert.deepEqual(estimate({}), { api: 0, builder: 0, table: 0, cdn: 0, total: 0 });
});

test('metricsFor: what it reads, and CloudFront from us-east-1', () => {
  const m = metricsFor(CONFIG);
  assert.deepEqual(m.map((x) => x.key), ['apiRuns', 'apiMs', 'builderRuns', 'builderMs', 'reads', 'writes', 'cdnRequests', 'cdnBytes']);
  assert.deepEqual(m.find((x) => x.key === 'cdnBytes').dims, { DistributionId: 'E123', Region: 'Global' });
  assert.ok(m.filter((x) => x.global).every((x) => x.ns === 'AWS/CloudFront'));
  // Without a CloudFront distribution, it doesn't ask about one.
  assert.equal(metricsFor({ ...CONFIG, distributionId: '' }).length, 6);
});

test('totals: adds up the buckets that overlap the window', () => {
  const series = { apiRuns: [{ t: NOW - 2 * HOUR, sum: 5 }, { t: NOW - HOUR - 120_000, sum: 7 }, { t: NOW - 600_000, sum: 11 }] };
  assert.deepEqual(totals(series, NOW - HOUR), { apiRuns: 18 }); // the bucket that started 62 minutes ago overlaps
  assert.deepEqual(totals(series, NOW - DAY), { apiRuns: 23 });
});

test('check: under the limits, it only reports', async () => {
  const aws = fakeAws({ usage: [{ key: 'apiRuns', t: NOW - 600_000, sum: 1000 }, { key: 'apiMs', t: NOW - 600_000, sum: 40_000 }] });
  const b = createBreaker({ aws, config: CONFIG, now: () => NOW });
  const r = await b.handle({ action: 'check' });
  assert.equal(r.tripped, false);
  assert.ok(r.hour.total > 0 && r.hour.total < 0.01);
  assert.equal(r.hour.total, r.day.total);
  assert.deepEqual(r.limits, { hourly: 1, daily: 5, monthly: 20 });
  assert.deepEqual(switches(aws), []);
  assert.equal(aws.notes.length, 0);
  // It reads the last day.
  const [, , from, to] = aws.calls.find((c) => c[0] === 'stats');
  assert.equal(to - from, DAY);
});

test('check: over the hourly limit, it switches everything off and says so', async () => {
  // 20 GB an hour from CloudFront: $1.70.
  const aws = fakeAws({ usage: [{ key: 'cdnBytes', t: NOW - 1800_000, sum: 20e9 }] });
  const b = createBreaker({ aws, config: CONFIG, now: () => NOW });
  const r = await b.handle({ action: 'check' });
  assert.equal(r.tripped, true);
  assert.match(r.reason, /about \$1\.70 in the last hour \(the limit is \$1\.00\)/);
  assert.deepEqual(switches(aws), [
    ['concurrency', 'wnit-ApiFunction-x', 0],
    ['concurrency', 'wnit-BuilderFunction-x', 0],
    ['mapping', 'uuid-1', false],
    ['rule', 'wnit-BuilderFunctionSeed-x', false],
    ['cdn', 'E123', false],
  ]);
  assert.equal(r.off.length, 5);
  assert.deepEqual(r.failed, []);
  assert.equal(aws.state.tripped, true);
  assert.equal(aws.notes.length, 1);
  assert.match(aws.notes[0].text, /GitHub -> Actions -> AWS breaker/);
  assert.match(aws.notes[0].text, /--function-name wnit-BreakerFunction-x/);

  // Once tripped, the next checks leave it alone.
  aws.calls.length = 0;
  const again = await b.handle({ action: 'check' });
  assert.equal(again.tripped, true);
  assert.equal(again.reason, r.reason);
  assert.deepEqual(aws.calls, []);
  assert.equal(aws.notes.length, 1);
});

test('check: a slow day trips the daily limit', async () => {
  // $0.50 an hour for 12 hours, spread out: never over $1 in an hour, $6 in the day.
  const usage = [];
  for (let h = 1; h <= 12; h++) usage.push({ key: 'cdnBytes', t: NOW - h * HOUR, sum: 0.5 / PRICES.cdnGb * 1e9 });
  const aws = fakeAws({ usage });
  const r = await createBreaker({ aws, config: CONFIG, now: () => NOW }).handle({ action: 'check' });
  assert.equal(r.tripped, true);
  assert.match(r.reason, /in the last day \(the limit is \$5\.00\)/);
});

test('status: reports what a check would do, without doing it', async () => {
  const aws = fakeAws({ usage: [{ key: 'cdnBytes', t: NOW - 1800_000, sum: 20e9 }] });
  const r = await createBreaker({ aws, config: CONFIG, now: () => NOW }).handle({ action: 'status' });
  assert.equal(r.tripped, false);
  assert.match(r.wouldTrip, /last hour/);
  assert.deepEqual(switches(aws), []);
});

test('a limit of 0 means no limit', async () => {
  const aws = fakeAws({ usage: [{ key: 'cdnBytes', t: NOW - 1800_000, sum: 200e9 }] });
  const r = await createBreaker({ aws, config: { ...CONFIG, hourly: 0, daily: 0 }, now: () => NOW }).handle({ action: 'check' });
  assert.equal(r.tripped, false);
});

test('on: switches everything back, and counts only from then', async () => {
  const usage = [{ key: 'cdnBytes', t: NOW - 1800_000, sum: 20e9 }];
  const aws = fakeAws({ usage, state: { tripped: true, trippedAt: 'earlier', reason: 'x' } });
  let t = NOW;
  const b = createBreaker({ aws, config: { ...CONFIG, apiConcurrency: 10 }, now: () => t });
  const r = await b.handle({ action: 'on' });
  assert.equal(r.tripped, false);
  assert.deepEqual(switches(aws), [
    ['concurrency', 'wnit-ApiFunction-x', 10], // back to the cap in deploy settings
    ['concurrency', 'wnit-BuilderFunction-x', null], // no cap
    ['mapping', 'uuid-1', true],
    ['rule', 'wnit-BuilderFunctionSeed-x', true],
    ['cdn', 'E123', true],
  ]);
  assert.deepEqual(aws.state, { tripped: false, resetAt: NOW });
  assert.match(aws.notes.at(-1).subject, /back on/);

  // Five minutes later, the spending from before doesn't count.
  t = NOW + 300_000;
  aws.calls.length = 0;
  const later = await b.handle({ action: 'check' });
  assert.equal(later.tripped, false);
  assert.equal(later.hour.total, 0);
  assert.equal(later.since, new Date(NOW).toISOString());
  // Without a cap, "on" removes the API's limit too.
  const aws2 = fakeAws();
  await createBreaker({ aws: aws2, config: CONFIG, now: () => NOW }).handle({ action: 'on' });
  assert.deepEqual(switches(aws2)[0], ['concurrency', 'wnit-ApiFunction-x', null]);
});

test('off: by hand', async () => {
  const aws = fakeAws();
  const r = await createBreaker({ aws, config: CONFIG, now: () => NOW }).handle({ action: 'off' });
  assert.equal(r.tripped, true);
  assert.equal(r.reason, 'switched off by hand');
  assert.equal(switches(aws).length, 5);
});

test('AWS Budgets backstop: an SNS message trips it, without passing on the message', async () => {
  const aws = fakeAws();
  const b = createBreaker({ aws, config: CONFIG, now: () => NOW });
  const r = await b.handle({
    Records: [{ EventSource: 'aws:sns', Sns: { Subject: 'AWS Budgets: wnit-breaker has exceeded your alert threshold', Message: 'AWS Account 123456789012 ...' } }],
  });
  assert.equal(r.tripped, true);
  assert.equal(r.reason, "AWS Budgets says this month's bill passed its limit of $20.00");
  assert.doesNotMatch(JSON.stringify(r) + aws.notes[0].text, /123456789012/);
});

test('one switch failing doesn\'t stop the others, and the answer hides the account ID', async () => {
  const aws = fakeAws({ fail: { 'wnit-ApiFunction-x': 'User: arn:aws:sts::123456789012:assumed-role/x is not authorized' } });
  const handler = breakerHandler(createBreaker({ aws, config: CONFIG, now: () => NOW }));
  const r = await handler({ action: 'off' });
  assert.deepEqual(r.off, ['the map builder', 'its build queue', 'its daily city list', 'CloudFront (the maps)']);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0], /^the lookup API: AccessDeniedException: User: arn:aws:sts::<account>:assumed-role/);
  assert.match(aws.notes[0].text, /did NOT switch off/);
  assert.equal(scrub('arn:aws:lambda:us-east-1:123456789012:function:x'), 'arn:aws:lambda:us-east-1:<account>:function:x');
});

test('pieces that aren\'t deployed are skipped', async () => {
  const aws = fakeAws();
  const r = await createBreaker({ aws, config: { ...CONFIG, builderMapping: '', seedRule: '', distributionId: '' }, now: () => NOW }).handle({ action: 'off' });
  assert.deepEqual(r.off, ['the lookup API', 'the map builder']);
});

test('an unknown action is an error', async () => {
  const b = createBreaker({ aws: fakeAws(), config: CONFIG, now: () => NOW });
  await assert.rejects(b.handle({ action: 'explode' }), /Unknown action "explode"/);
  await assert.rejects(b.handle({}), /Unknown action/);
});
