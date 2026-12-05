// The cost breaker: switches WNIT's AWS side off when it costs more than you said it may.
//
// Every 5 minutes it reads AWS's usage counters (CloudWatch metrics: how often each Lambda
// ran and for how long, DynamoDB reads and writes, CloudFront requests and bytes), prices
// them with AWS's list prices, and trips when the last hour or the last day comes to more
// than the limits in server/deploy.sh. The counters lag by a few minutes; AWS's bill lags by
// up to a day, so the bill can't be the fast trigger. It is the backstop instead: an AWS
// Budget trips the breaker too (an SNS message) when the month's actual bill passes its limit.
//
// Tripped means:
//   - the lookup API answers nothing (its Lambda may run 0 copies at once),
//   - the map builder stops (0 copies; its queue and its daily city list are paused),
//   - CloudFront is disabled (the neighborhood and world maps).
// The site keeps working from its own files and the basemap's labels; what it can't do is
// ask OpenStreetMap about new places. It stays off until someone turns it back on: the
// "AWS breaker" workflow on GitHub, or the payload {"action": "on"}. Turning it on starts
// the count again from that moment, so the spending that tripped it doesn't trip it again.
//
// The estimate ignores free tiers, so it runs high, never low. Wired to AWS in
// breaker-handler.mjs; tested in tests/breaker.test.mjs. The whole story: server/README.md,
// "The cost breaker".

export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
export const PERIOD_S = 300; // usage counted in 5-minute buckets

// List prices in us-east-1 (December 2026), in dollars.
export const PRICES = {
  lambdaGbSecond: 0.0000133334, // arm64
  lambdaRun: 0.2 / 1e6,
  logsPerRun: (0.5 / 1e9) * 1000, // about 1 KB of log per run, at $0.50 per GB
  dynamoRead: 0.125 / 1e6, // on-demand, per read unit
  dynamoWrite: 0.625 / 1e6, // per write unit
  cdnGb: 0.085, // data to visitors, North America and Europe
  cdnRequest: 0.01 / 1e4, // HTTPS
};

/** The usage counters to read, keyed by what they count. */
export function metricsFor(cfg) {
  const fn = (FunctionName) => ({ FunctionName });
  const table = { TableName: cfg.tableName };
  const cdn = { DistributionId: cfg.distributionId, Region: 'Global' };
  return [
    { key: 'apiRuns', ns: 'AWS/Lambda', name: 'Invocations', dims: fn(cfg.apiFunction) },
    { key: 'apiMs', ns: 'AWS/Lambda', name: 'Duration', dims: fn(cfg.apiFunction) },
    { key: 'builderRuns', ns: 'AWS/Lambda', name: 'Invocations', dims: fn(cfg.builderFunction) },
    { key: 'builderMs', ns: 'AWS/Lambda', name: 'Duration', dims: fn(cfg.builderFunction) },
    { key: 'reads', ns: 'AWS/DynamoDB', name: 'ConsumedReadCapacityUnits', dims: table },
    { key: 'writes', ns: 'AWS/DynamoDB', name: 'ConsumedWriteCapacityUnits', dims: table },
    // CloudFront's counters live in us-east-1, wherever the stack is.
    { key: 'cdnRequests', ns: 'AWS/CloudFront', name: 'Requests', dims: cdn, global: true },
    { key: 'cdnBytes', ns: 'AWS/CloudFront', name: 'BytesDownloaded', dims: cdn, global: true },
  ].filter((m) => Object.values(m.dims).every(Boolean));
}

const cents = (x) => Math.round(x * 10000) / 10000;

/** Dollars for some usage: {api, builder, table, cdn, total}. */
export function estimate(u, { apiMemoryMb = 256, builderMemoryMb = 3008 } = {}, p = PRICES) {
  const n = (k) => Number(u[k]) || 0;
  const lambda = (runs, ms, mb) => runs * (p.lambdaRun + p.logsPerRun) + (ms / 1000) * (mb / 1024) * p.lambdaGbSecond;
  const parts = {
    api: lambda(n('apiRuns'), n('apiMs'), apiMemoryMb),
    builder: lambda(n('builderRuns'), n('builderMs'), builderMemoryMb),
    table: n('reads') * p.dynamoRead + n('writes') * p.dynamoWrite,
    cdn: (n('cdnBytes') / 1e9) * p.cdnGb + n('cdnRequests') * p.cdnRequest,
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return Object.fromEntries([...Object.entries(parts), ['total', total]].map(([k, v]) => [k, cents(v)]));
}

/** Adds up each counter's 5-minute buckets that overlap [from, now]. */
export function totals(series, from) {
  const out = {};
  for (const [key, points] of Object.entries(series)) {
    out[key] = points.filter((pt) => pt.t + PERIOD_S * 1000 > from).reduce((a, pt) => a + (Number(pt.sum) || 0), 0);
  }
  return out;
}

// The results go to a public place (the workflow's summary on GitHub), and AWS error
// messages carry ARNs: keep the account ID out.
export const scrub = (text) => String(text).replace(/\b\d{12}\b/g, '<account>');

const money = (x) => `$${x.toFixed(2)}`;

/**
 * @param {object} o
 * @param {object} o.aws  stats(metric, from, to, periodS) -> [{t, sum}]; getState(); putState(s);
 *                        setConcurrency(fn, n | null); setMapping(uuid, on); setRule(name, on);
 *                        setCdn(id, on); notify(subject, text)
 * @param {object} o.config  apiFunction, apiConcurrency, apiMemoryMb, builderFunction, builderMemoryMb,
 *                           builderMapping, seedRule, distributionId, tableName, hourly, daily,
 *                           monthly, functionName
 */
export function createBreaker({ aws, config, now = () => Date.now(), log = () => {} }) {
  const cfg = { hourly: 0, daily: 0, ...config };
  const metrics = metricsFor(cfg);

  // The switches, in the order they're flipped. Each one is tried even if another fails.
  const switches = [
    ['the lookup API', (on) => aws.setConcurrency(cfg.apiFunction, on ? Number(cfg.apiConcurrency) || null : 0), cfg.apiFunction],
    ['the map builder', (on) => aws.setConcurrency(cfg.builderFunction, on ? null : 0), cfg.builderFunction],
    ['its build queue', (on) => aws.setMapping(cfg.builderMapping, on), cfg.builderMapping],
    ['its daily city list', (on) => aws.setRule(cfg.seedRule, on), cfg.seedRule],
    ['CloudFront (the maps)', (on) => aws.setCdn(cfg.distributionId, on), cfg.distributionId],
  ].filter(([, , target]) => target);

  async function flip(on) {
    const done = [];
    const failed = [];
    for (const [name, set] of switches) {
      try {
        await set(on);
        done.push(name);
      } catch (err) {
        failed.push(`${name}: ${err?.name || 'Error'}: ${err?.message || err}`);
        log(`[breaker] couldn't switch ${on ? 'on' : 'off'} ${name}:`, err);
      }
    }
    return { done, failed };
  }

  async function spending(state) {
    const t = now();
    const resetAt = Number(state?.resetAt) || 0;
    const from = Math.max(t - DAY, resetAt);
    const hourFrom = Math.max(t - HOUR, resetAt);
    const series = Object.fromEntries(
      await Promise.all(metrics.map(async (m) => [m.key, await aws.stats(m, from, t, PERIOD_S)])),
    );
    return {
      hour: estimate(totals(series, hourFrom), cfg),
      day: estimate(totals(series, from), cfg),
      since: resetAt > t - DAY ? new Date(resetAt).toISOString() : undefined,
    };
  }

  function overLimit({ hour, day }) {
    if (cfg.hourly > 0 && hour.total > cfg.hourly) return `about ${money(hour.total)} in the last hour (the limit is ${money(cfg.hourly)})`;
    if (cfg.daily > 0 && day.total > cfg.daily) return `about ${money(day.total)} in the last day (the limit is ${money(cfg.daily)})`;
    return null;
  }

  const limits = () => ({ hourly: cfg.hourly, daily: cfg.daily, monthly: cfg.monthly || undefined });

  async function trip(reason, spent) {
    const { done, failed } = await flip(false);
    const at = new Date(now()).toISOString();
    try {
      await aws.putState({ tripped: true, trippedAt: at, reason });
    } catch (err) {
      log('[breaker] couldn\'t save that it tripped:', err);
    }
    const lines = [
      `WNIT's cost breaker switched off its AWS side at ${at}: ${reason}.`,
      '',
      `Off now: ${done.join(', ') || 'nothing'}.`,
      ...(failed.length ? ['', 'These did NOT switch off. Switch them off in the AWS console:', ...failed.map((f) => `  - ${f}`)] : []),
      '',
      'The site still works from its own files and the map\'s labels. What it can\'t do until',
      'you turn this back on is look up new places with OpenStreetMap, or show the colored maps.',
      ...(spent ? ['', `Estimated from usage, before free tiers: ${money(spent.hour.total)} in the last hour, ${money(spent.day.total)} in the last day.`] : []),
      '',
      'Before turning it back on, find out what happened: server/README.md, "The cost breaker".',
      'To turn it back on: GitHub -> Actions -> AWS breaker -> Run workflow -> "on".',
      'Or in AWS CloudShell:',
      `  aws lambda invoke --function-name ${cfg.functionName || '<BreakerFunctionName>'} --payload '{"action": "on"}' --cli-binary-format raw-in-base64-out out.json && cat out.json`,
    ];
    try {
      await aws.notify('WNIT switched off its AWS side', lines.join('\n'));
    } catch (err) {
      log('[breaker] couldn\'t send the email:', err);
    }
    log(`[breaker] TRIPPED: ${reason}`);
    return { tripped: true, trippedAt: at, reason, off: done, failed, ...(spent || {}), limits: limits() };
  }

  async function check({ dryRun = false } = {}) {
    const state = await aws.getState();
    if (state?.tripped) {
      return { tripped: true, trippedAt: state.trippedAt, reason: state.reason, limits: limits() };
    }
    const spent = await spending(state);
    log(JSON.stringify({ hour: spent.hour.total, day: spent.day.total }));
    const over = overLimit(spent);
    if (over && !dryRun) return trip(`estimated spending reached ${over}`, spent);
    return { tripped: false, ...spent, limits: limits(), ...(over ? { wouldTrip: over } : {}) };
  }

  async function reset() {
    const { done, failed } = await flip(true);
    const at = new Date(now()).toISOString();
    await aws.putState({ tripped: false, resetAt: now() });
    try {
      await aws.notify(
        'WNIT\'s AWS side is back on',
        [`Turned back on at ${at}: ${done.join(', ') || 'nothing'}.`, ...failed.map((f) => `Couldn't turn on ${f}`),
          '', 'CloudFront takes a few minutes to answer again.'].join('\n'),
      );
    } catch (err) {
      log('[breaker] couldn\'t send the email:', err);
    }
    return { tripped: false, on: done, failed, countingFrom: at, limits: limits() };
  }

  async function handle(event = {}) {
    // AWS Budgets publishes to SNS when the month's bill passes the limit. Its message names
    // the account, so it isn't passed on.
    if (Array.isArray(event.Records) && event.Records.some((r) => r?.Sns || r?.EventSource === 'aws:sns')) {
      const limit = cfg.monthly ? ` of ${money(Number(cfg.monthly))}` : '';
      return trip(`AWS Budgets says this month's bill passed its limit${limit}`);
    }
    switch (event.action) {
      case 'check':
        return check();
      case 'status':
        return check({ dryRun: true });
      case 'off':
        return trip('switched off by hand');
      case 'on':
        return reset();
      default:
        throw new Error(`Unknown action ${JSON.stringify(event.action)}: use "status", "check", "off" or "on".`);
    }
  }

  return { handle, check, trip, reset };
}

/** Lambda entry: runs the breaker and keeps the account ID out of what it returns. */
export function breakerHandler(breaker) {
  return async (event) => JSON.parse(scrub(JSON.stringify(await breaker.handle(event))));
}
