// GET /hoods/at (server/src/hoods.mjs): neighborhood maps on demand. Queues one build per
// map cell, remembers the answer, and keeps to a daily budget.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lambdaAdapter } from '../server/src/core.mjs';
import { cellOf, createHoodsService, dynamoCells, memoryCells } from '../server/src/hoods.mjs';

function setup({ dailyBuilds = 40, t = Date.UTC(2026, 11, 2, 12) } = {}) {
  const cells = memoryCells();
  const queued = [];
  const clock = { t };
  const svc = createHoodsService({ cells, enqueue: async (job) => queued.push(job), dailyBuilds, now: () => clock.t });
  return { svc, cells, queued, clock };
}

test('cells are 0.1° squares', () => {
  assert.equal(cellOf(30.2672, -97.7431), '302_-978');
  assert.equal(cellOf(-33.8688, 151.2093), '-339_1512');
});

test('the first ask queues one build; asking again just reports it', async () => {
  const { svc, queued } = setup();
  assert.equal((await svc.at({ lat: '30.27', lon: '-97.74' })).status, 'queued');
  assert.equal((await svc.at({ lat: '30.26', lon: '-97.71' })).status, 'queued'); // same cell
  assert.deepEqual(queued, [{ lat: 30.27, lon: -97.74, cell: '302_-978' }]);
});

test("the builder's answer comes back, with the city's index line", async () => {
  const { svc, cells, clock } = setup();
  await svc.at({ lat: '52.52', lon: '13.40' });
  const city = { id: 'berlin-de', name: 'Berlin', file: 'berlin-de.json', bbox: [[13, 52.3], [13.8, 52.7]] };
  await cells.put('525_134', { status: 'ready', at: 'x', expiresAt: clock.t / 1000 + 86400, city: JSON.stringify(city) });
  const res = await svc.at({ lat: '52.52', lon: '13.40' });
  assert.equal(res.status, 'ready');
  assert.deepEqual(res.city, city);
});

test('an expired answer is asked for again (a stuck build, or a month-old "none")', async () => {
  const { svc, queued, clock } = setup();
  await svc.at({ lat: '1.05', lon: '1.05' });
  clock.t += 3 * 3600 * 1000; // queued answers last 2 hours
  assert.equal((await svc.at({ lat: '1.05', lon: '1.05' })).status, 'queued');
  assert.equal(queued.length, 2);
});

test('a daily budget: once it is spent, "busy" (and nothing queued)', async () => {
  const { svc, queued } = setup({ dailyBuilds: 2 });
  await svc.at({ lat: '10.05', lon: '10.05' });
  await svc.at({ lat: '11.05', lon: '11.05' });
  assert.equal((await svc.at({ lat: '12.05', lon: '12.05' })).status, 'busy');
  assert.equal(queued.length, 2);
});

test('bad coordinates are a 400; answers in progress are not cached by browsers', async () => {
  const { svc } = setup();
  const bad = await svc.handle({ lat: 'north', lon: '1' });
  assert.equal(bad.status, 400);
  const ok = await svc.handle({ lat: '1', lon: '1' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['Cache-Control'], 'no-store');
});

test('the Lambda adapter routes /hoods/at', async () => {
  const { svc } = setup();
  const handler = lambdaAdapter({ handle: async () => ({ status: 404, headers: {}, body: '' }) }, { '/hoods/at': (q) => svc.handle(q) });
  const res = await handler({ requestContext: { http: { method: 'GET' } }, rawPath: '/hoods/at', rawQueryString: 'lat=1&lon=2' });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).status, 'queued');
});

test('DynamoDB: a claim is a conditional put; the budget a conditional counter', async () => {
  const calls = [];
  const fail = Object.assign(new Error('no'), { name: 'ConditionalCheckFailedException' });
  const client = {
    get: async () => ({}),
    put: async (p) => {
      calls.push(['put', p]);
      if (p.ConditionExpression) throw fail;
    },
    update: async (p) => {
      calls.push(['update', p]);
      throw fail;
    },
  };
  const cells = dynamoCells({ client, tableName: 'T' });
  assert.equal(await cells.claim('1_1', { status: 'queued', expiresAt: 5 }, 1), false);
  assert.equal(await cells.countBuild('2026-12-02', 40, 9), false);
  assert.match(calls[0][1].ConditionExpression, /attribute_not_exists\(pk\) OR expiresAt < :now/);
  assert.equal(calls[1][1].Key.pk, 'builds#2026-12-02');
});
