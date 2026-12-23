// Panel runtime router.
//
// Panel knows one runtime URL (PANEL_RUNTIME_URL). A free Render service has
// 512 MB of memory, so the applications run on more than one runtime host.
// This router sends each Panel runtime call to the right host:
//   - POST /deployments          -> host chosen by body.projectSlug
//   - /deployments/{id}[/...]    -> host that owns deployment {id}
//   - /proxy/{id}/...            -> host that owns deployment {id}
// Deployment -> project slug comes from CosmoBase REST and is cached.
//
// Environment:
//   RUNTIME_ROUTES  JSON: {"default":"https://host-1","bySlug":{"app08":"https://host-2"}}
//   STATE_URL       CosmoBase REST base, e.g. https://autocompute-gateway.onrender.com/rest/v1
//   STATE_KEY       CosmoBase service_role key
//   PORT            listen port (Render sets it)

const http = require('node:http');
const https = require('node:https');

const PORT = Number(process.env.PORT || 8080);
const ROUTES = JSON.parse(process.env.RUNTIME_ROUTES || '{}');
const DEFAULT_HOST = String(ROUTES.default || '').replace(/\/+$/, '');
const BY_SLUG = ROUTES.bySlug || {};
const STATE_URL = String(process.env.STATE_URL || '').replace(/\/+$/, '');
const STATE_KEY = String(process.env.STATE_KEY || '');
const MAX_DEPLOY_BODY = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 240000;
const hostCache = new Map();

function hostForSlug(slug) {
  const m = slug && BY_SLUG[slug];
  return String(m || DEFAULT_HOST).replace(/\/+$/, '');
}

async function lookupSlug(id) {
  if (!STATE_URL || !STATE_KEY) return '';
  const url =
    `${STATE_URL}/panel_deployments?id=eq.${encodeURIComponent(id)}` +
    `&select=project:panel_projects(slug)`;
  const res = await fetch(url, {
    headers: { apikey: STATE_KEY, Authorization: `Bearer ${STATE_KEY}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return '';
  const rows = await res.json();
  return rows && rows[0] && rows[0].project ? String(rows[0].project.slug || '') : '';
}

async function hostForDeployment(id) {
  if (hostCache.has(id)) return hostCache.get(id);
  let slug = '';
  try {
    slug = await lookupSlug(id);
  } catch {}
  const host = hostForSlug(slug);
  if (slug) hostCache.set(id, host);
  return host;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function forward(req, res, base, method, body) {
  let target;
  try {
    target = new URL(req.url, base + '/');
  } catch {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'no runtime host for this request' }));
    return;
  }
  const lib = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  if (body !== null) headers['content-length'] = String(body.length);
  const preq = lib.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      method,
      path: target.pathname + target.search,
      headers,
      timeout: UPSTREAM_TIMEOUT_MS,
    },
    (pres) => {
      res.writeHead(pres.statusCode || 502, pres.headers);
      pres.pipe(res);
    },
  );
  preq.on('timeout', () => preq.destroy(new Error('runtime host timeout')));
  preq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'runtime host unreachable', detail: String(err.message || err) }));
    } else {
      res.destroy();
    }
  });
  if (body !== null) preq.end(body);
  else req.pipe(preq);
}

const server = http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://router.local').pathname;

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, defaultHost: Boolean(DEFAULT_HOST), slugs: Object.keys(BY_SLUG) }));
      return;
    }

    if (req.method === 'POST' && pathname === '/deployments') {
      const body = await readBody(req, MAX_DEPLOY_BODY);
      let slug = '';
      let id = '';
      try {
        const j = JSON.parse(body.toString('utf8'));
        slug = String(j.projectSlug || '');
        id = String(j.deploymentId || '');
      } catch {}
      const base = hostForSlug(slug);
      if (id && BY_SLUG[slug]) hostCache.set(id, base);
      forward(req, res, base, req.method, body);
      return;
    }

    const m = pathname.match(/^\/proxy\/([^/]+)/) || pathname.match(/^\/deployments\/([^/]+)/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const base = await hostForDeployment(id);
      forward(req, res, base, req.method, null);
      return;
    }

    forward(req, res, DEFAULT_HOST, req.method, null);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'router error', detail: String((err && err.message) || err) }));
    } else {
      res.destroy();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;
server.listen(PORT, '0.0.0.0', () => console.log(`runtime-router listening on ${PORT}`));
