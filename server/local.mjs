// Run the lookup cache on your own machine (in-memory, no AWS needed):
//   npm run api            -> http://localhost:8787
// then open the site with  http://localhost:8000/?api=http://localhost:8787
// (the ?api= override only works on localhost).
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCacheService, memoryLimiter, memoryStore } from './src/core.mjs';
import { createHoodsService, memoryCells } from './src/hoods.mjs';

/**
 * `builder(job, cells)`, if given, stands in for the AWS map builder: it gets each job that
 * GET /hoods/at queues, and the cells to mark (tests/e2e.mjs uses it). Without one, jobs
 * just stay queued.
 */
export function startApiServer({ port = 8787, host = '127.0.0.1', builder = null, ...options } = {}) {
  const service = createCacheService({ store: memoryStore(), limiter: memoryLimiter(), ...options });
  const cells = memoryCells();
  const hoods = createHoodsService({ cells, enqueue: async (job) => builder?.(job, cells) });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Expose-Headers': 'X-WNIT-Cache',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors).end();
      return;
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }).end('{"ok":true,"service":"wnit-cache"}');
      return;
    }
    const query = Object.fromEntries(url.searchParams);
    const out = url.pathname === '/hoods/at' ? await hoods.handle(query) : await service.handle(url.pathname, query);
    res.writeHead(out.status, { ...cors, ...out.headers }).end(out.body);
  });
  server.hoodCells = cells;
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8787;
  startApiServer({ port, log: console.error }).then(() => console.log(`WNIT lookup cache on http://localhost:${port}`));
}
