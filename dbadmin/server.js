// Bootstrap SQL runner. It answers only to requests that carry DBADMIN_TOKEN.
const http = require('http');
const { Client } = require('pg');

const TOKEN = process.env.DBADMIN_TOKEN || '';
const PORT = Number(process.env.PORT || 8080);

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
  if (req.method !== 'POST' || req.url !== '/sql') return send(res, 404, { error: 'not found' });
  if (!TOKEN || req.headers.authorization !== 'Bearer ' + TOKEN) return send(res, 401, { error: 'unauthorized' });
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 20 * 1024 * 1024) req.destroy(); });
  req.on('end', async () => {
    let body;
    try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'bad json' }); }
    const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'off' ? false : { rejectUnauthorized: false }, connectionTimeoutMillis: 20000 });
    try {
      await client.connect();
      const r = await client.query(body.sql);
      const rows = Array.isArray(r) ? r[r.length - 1].rows : r.rows;
      send(res, 200, { ok: true, rows: rows || [], rowCount: (Array.isArray(r) ? r[r.length - 1] : r).rowCount });
    } catch (e) {
      send(res, 200, { ok: false, error: e.message });
    } finally {
      await client.end().catch(() => {});
    }
  });
}).listen(PORT, '0.0.0.0', () => console.log('dbadmin on ' + PORT));
