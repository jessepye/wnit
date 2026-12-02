// GET /hoods/at?lat=..&lon=..: "is there a neighborhood map here? If not, please make one."
// The site asks when it's looking at a place no map covers. Answers:
//
//   {status: 'queued' | 'building', since}   the map is being made: ask again in a little while
//   {status: 'ready', city: {...}}            done; `city` is its line in hoods/index.json
//   {status: 'none'}                          nothing to map here (no neighborhood names)
//   {status: 'failed'}                        the last try failed (it's tried again after a day)
//   {status: 'busy'}                          today's build budget is spent (try again later)
//
// The answer is remembered per map cell (0.1° ≈ 11 km, "build#<cell>" in DynamoDB), so asking
// again costs one read, and a cell is only ever queued once at a time. The builder
// (scripts/hoodmap/aws_builder.py) updates the cell as it goes. Pure JavaScript with the
// storage and queue injected, like core.mjs.
import { HttpError, num } from './core.mjs';

export const HOUR = 3600;

/** The map cell of a point: 0.1° squares, "302_-978" for Austin. */
export function cellOf(lat, lon) {
  return `${Math.floor(lat * 10)}_${Math.floor(lon * 10)}`;
}

export function createHoodsService({ cells, enqueue, dailyBuilds = 40, now = () => Date.now(), log = () => {} }) {
  const answer = (item) => ({
    status: item.status,
    ...(item.at ? { since: item.at } : {}),
    ...(item.city ? { city: JSON.parse(item.city) } : {}),
    ...(item.name ? { name: item.name } : {}),
  });

  async function at(query) {
    const lat = num(query.lat, 'lat', -85, 85);
    const lon = num(query.lon, 'lon', -180, 180);
    const cell = cellOf(lat, lon);
    const t = now();
    const sec = Math.floor(t / 1000);
    const known = await cells.get(cell);
    if (known && known.expiresAt > sec) return answer(known);
    const since = new Date(t).toISOString().replace(/\.\d+Z$/, 'Z');
    // Claim the cell, so two visitors arriving together queue one build.
    const claimed = await cells.claim(cell, { status: 'queued', at: since, expiresAt: sec + 2 * HOUR }, sec);
    if (!claimed) return answer((await cells.get(cell)) || { status: 'queued', at: since });
    if (!(await cells.countBuild(since.slice(0, 10), dailyBuilds, sec + 2 * 86400))) {
      await cells.put(cell, { status: 'busy', at: since, expiresAt: sec + HOUR });
      log('daily build budget spent');
      return { status: 'busy', since };
    }
    await enqueue({ lat: +lat.toFixed(5), lon: +lon.toFixed(5), cell });
    return { status: 'queued', since };
  }

  /** Transport-neutral entry point, like core.mjs's: returns {status, headers, body}. */
  async function handle(query) {
    try {
      const body = await at(query);
      const wait = body.status === 'queued' || body.status === 'building';
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': wait ? 'no-store' : 'public, max-age=300' },
        body: JSON.stringify(body),
      };
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log('hoods/at failed', err);
      return {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        body: JSON.stringify({ error: status === 500 ? 'Internal error' : err.message }),
      };
    }
  }

  return { at, handle };
}

// ------------------------------------------------------------------ storage

/** Cells in DynamoDB (the lookup cache's table). `client` is handler.mjs's thin get/put/update wrapper. */
export function dynamoCells({ client, tableName }) {
  const conditionFailed = (err) => err?.name === 'ConditionalCheckFailedException';
  return {
    async get(cell) {
      const { Item } = await client.get({ TableName: tableName, Key: { pk: `build#${cell}` }, ConsistentRead: true });
      return Item || null;
    },
    async claim(cell, item, nowSec) {
      try {
        await client.put({
          TableName: tableName,
          Item: { pk: `build#${cell}`, ...item },
          ConditionExpression: 'attribute_not_exists(pk) OR expiresAt < :now',
          ExpressionAttributeValues: { ':now': nowSec },
        });
        return true;
      } catch (err) {
        if (conditionFailed(err)) return false;
        throw err;
      }
    },
    async put(cell, item) {
      await client.put({ TableName: tableName, Item: { pk: `build#${cell}`, ...item } });
    },
    async countBuild(day, cap, expiresAt) {
      try {
        await client.update({
          TableName: tableName,
          Key: { pk: `builds#${day}` },
          UpdateExpression: 'ADD n :one SET expiresAt = :exp',
          ConditionExpression: 'attribute_not_exists(n) OR n < :cap',
          ExpressionAttributeValues: { ':one': 1, ':cap': cap, ':exp': expiresAt },
        });
        return true;
      } catch (err) {
        if (conditionFailed(err)) return false;
        throw err;
      }
    },
  };
}

/** Cells in memory, for the local dev server and tests. */
export function memoryCells() {
  const items = new Map();
  const builds = new Map();
  return {
    items,
    async get(cell) {
      return items.get(cell) || null;
    },
    async claim(cell, item, nowSec) {
      const old = items.get(cell);
      if (old && old.expiresAt >= nowSec) return false;
      items.set(cell, item);
      return true;
    },
    async put(cell, item) {
      items.set(cell, item);
    },
    async countBuild(day, cap) {
      const n = builds.get(day) || 0;
      if (n >= cap) return false;
      builds.set(day, n + 1);
      return true;
    },
  };
}
