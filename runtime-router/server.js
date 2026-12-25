// Panel runtime router.
//
// Panel knows one runtime URL (PANEL_RUNTIME_URL). A free Render service has
// 512 MB of memory, so the applications run on more than one runtime host.
// This router sends each Panel runtime call to the right host:
//   - POST /deployments          -> host chosen by body.projectSlug
//   - /deployments/{id}[/...]    -> host that owns deployment {id}
//   - /proxy/{id}/...            -> host that owns deployment {id}
// An application can move to another host while an older deployment of it stays
// on the previous one. When the owner does not know a deployment, stop, delete
// and status calls are offered to the other hosts, so it can still be removed.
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
const ALL_HOSTS = [...new Set([DEFAULT_HOST, ...Object.values(BY_SLUG).map((h) => String(h).replace(/\/+$/, ''))].filter(Boolean))];
const CONTROL_TIMEOUT_MS = 20000;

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

// One control call to one host, answered in memory. Null when the host did not answer.
async function controlCall(base, req, body) {
  const headers = {};
  for (const name of ['authorization', 'content-type', 'accept']) if (req.headers[name]) headers[name] = req.headers[name];
  try {
    const res = await fetch(new URL(req.url, base + '/'), {
      method: req.method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    return { status: res.status, type: res.headers.get('content-type') || 'application/json', body: Buffer.from(await res.arrayBuffer()) };
  } catch {
    return null;
  }
}

// The owner first. Only its "not found" is worth asking the others about: any other
// answer, or none, is the owner's to give.
async function controlDeployment(req, res, owner) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req, MAX_DEPLOY_BODY);
  let answer = await controlCall(owner, req, body);
  if (answer && answer.status === 404) {
    const others = await Promise.all(ALL_HOSTS.filter((h) => h !== owner).map((h) => controlCall(h, req, body)));
    answer = others.find((a) => a && a.status >= 200 && a.status < 300) || answer;
  }
  if (!answer) answer = { status: 502, type: 'application/json', body: Buffer.from(JSON.stringify({ error: 'runtime host unreachable' })) };
  res.writeHead(answer.status, { 'content-type': answer.type });
  res.end(answer.body);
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
      if (pathname.startsWith('/deployments/')) return await controlDeployment(req, res, base);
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
