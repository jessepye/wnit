// Zero-dependency static server for local development: `npm start`.
// Geolocation needs a secure context; http://localhost counts as one.
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.pmtiles': 'application/vnd.pmtiles',
};

/**
 * `blankConfig`: serve index.html with the wnit-api / wnit-hoods / wnit-ads meta tags emptied, so the
 * page doesn't call the deployed AWS side (tests/e2e.mjs passes its own with ?api=, ?hoodsBase=).
 */
export function startServer(port = 8000, host = '127.0.0.1', { blankConfig = false } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = normalize(join(ROOT, path));
      if (file !== ROOT && !file.startsWith(ROOT + sep)) throw Object.assign(new Error('forbidden'), { code: 'EACCES' });
      // /neighborhoods/austin-tx is neighborhoods/austin-tx.html, as on GitHub Pages
      if (!extname(file) && !existsSync(file) && existsSync(`${file}.html`)) file = `${file}.html`;
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
      let body = await readFile(file);
      if (blankConfig && extname(file) === '.html') {
        body = body.toString('utf8').replace(/(<meta name="wnit-(?:api|hoods|ads)" content=")[^"]*"/g, '$1"');
      }
      const type = TYPES[extname(file)] || 'application/octet-stream';
      // Byte ranges, like GitHub Pages and CloudFront: map tiles in one file (.pmtiles) are read a piece at a time.
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(range[2] ? Number(range[2]) : Infinity, body.length - 1);
        if (start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${body.length}` });
          res.end();
          return;
        }
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Cache-Control': 'no-cache' });
        res.end(body.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' });
      res.end(body);
    } catch (err) {
      res.writeHead(err.code === 'EACCES' ? 403 : 404, { 'Content-Type': 'text/plain' });
      res.end(err.code === 'EACCES' ? 'Forbidden' : 'Not found');
    }
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8000;
  startServer(port).then(() => console.log(`WNIT running at http://localhost:${port}`));
}
