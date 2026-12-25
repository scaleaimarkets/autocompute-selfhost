// node --test runtime-router/test.mjs   Starts the router against stand-in hosts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const servers = [];
const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${s.address().port}`)); servers.push(s); });
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

function host(name, ids) {
  const calls = [];
  const has = new Set(ids);
  const handler = (req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push(`${req.method} ${req.url} ${req.headers.authorization || '-'}`);
    const m = u.pathname.match(/^\/(deployments|proxy)\/([^/]+)/);
    if (!m) return json(res, 200, { host: name });
    if (name === 'broken') return json(res, 500, { error: 'broken' });
    if (!has.has(m[2])) return json(res, m[1] === 'proxy' ? 502 : 404, { error: 'none', host: name });
    if (req.method === 'DELETE') has.delete(m[2]);
    json(res, 200, { host: name, path: u.pathname });
  };
  return { calls, has, handler };
}

const one = host('one', ['live-one', 'left-behind']);
const two = host('two', ['live-app']);
const broken = host('broken', []);
const [u1, u2, u3] = await Promise.all([one, two, broken].map((h) => listen(h.handler)));
const slugs = { 'live-one': 'other', 'left-behind': 'app', 'live-app': 'app', 'on-broken': 'bad', gone: 'app' };
const state = await listen((req, res) => { const id = new URL(req.url, 'http://x').searchParams.get('id').replace('eq.', ''); json(res, 200, slugs[id] ? [{ project: { slug: slugs[id] } }] : []); });

const port = 18000 + Math.floor(Math.random() * 2000);
const child = spawn(process.execPath, [fileURLToPath(new URL('server.js', import.meta.url))], { env: { ...process.env, PORT: String(port), STATE_URL: state, STATE_KEY: 'k', RUNTIME_ROUTES: JSON.stringify({ default: u1, bySlug: { app: u2, bad: u3 } }) } });
await new Promise((ok) => child.stdout.once('data', ok));
after(() => { child.kill(); servers.forEach((s) => s.close()); });
const call = async (method, path) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: 'Bearer t' } }); return [r.status, await r.json()]; };

test('a deployment on its own host is handled there, and nobody else is asked', async () => {
  const before = one.calls.length;
  assert.equal((await call('GET', '/deployments/live-app/logs'))[1].host, 'two');
  assert.equal(one.calls.length, before);
});
test('a copy left on the previous host can be removed', async () => {
  const [status, body] = await call('DELETE', '/deployments/left-behind?purge=1');
  assert.equal(status, 200);
  assert.equal(body.host, 'one');
  assert.equal(one.has.has('left-behind'), false);
  assert.ok(one.calls.includes('DELETE /deployments/left-behind?purge=1 Bearer t'), 'query and authorization are passed on');
  assert.ok(two.has.has('live-app'), 'the live deployment is untouched');
});
test('a deployment nobody has is still not found', async () => {
  assert.equal((await call('DELETE', '/deployments/gone'))[0], 404);
});
test('a failing owner is reported, not worked around', async () => {
  const before = one.calls.length;
  assert.equal((await call('DELETE', '/deployments/on-broken'))[0], 500);
  assert.equal(one.calls.length, before);
});
test('application traffic goes to the owner only', async () => {
  const before = one.calls.length;
  assert.equal((await call('GET', '/proxy/gone/page'))[0], 502);
  assert.equal(one.calls.length, before);
  assert.equal((await call('GET', '/proxy/live-app/page'))[1].host, 'two');
});
