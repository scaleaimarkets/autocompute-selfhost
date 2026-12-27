// Runs the function named in the address, after checking the caller's token where the function wants one.
const OPEN = new Set(['noceiling-worker']); // checks its own secret
const SECRET = await crypto.subtle.importKey('raw', new TextEncoder().encode(Deno.env.get('JWT_SECRET')!), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));

async function valid(req: Request): Promise<boolean> {
  try {
    const [h, p, s] = (req.headers.get('authorization') || '').replace(/^Bearer /i, '').split('.');
    if (JSON.parse(new TextDecoder().decode(bytes(h))).alg !== 'HS256') return false;
    if (!(await crypto.subtle.verify('HMAC', SECRET, bytes(s), new TextEncoder().encode(`${h}.${p}`)))) return false;
    const exp = JSON.parse(new TextDecoder().decode(bytes(p))).exp;
    return !exp || exp > Date.now() / 1000;
  } catch {
    return false;
  }
}
const say = (status: number, message: string) => new Response(JSON.stringify({ message }), { status, headers: { 'content-type': 'application/json' } });
const envVars = Object.entries(Deno.env.toObject()).filter(([k]) => k !== 'JWT_SECRET');

Deno.serve(async (req: Request) => {
  const name = new URL(req.url).pathname.split('/')[1] || '';
  if (name === 'health') return say(200, 'ok');
  if (!/^[a-z][a-z0-9-]*$/.test(name) || name === 'main') return say(404, 'Function not found');
  if (req.method !== 'OPTIONS' && !OPEN.has(name) && !(await valid(req))) return say(401, 'Invalid JWT');
  try {
    // @ts-ignore: provided by the runtime
    const worker = await EdgeRuntime.userWorkers.create({ servicePath: `/home/deno/functions/${name}`, memoryLimitMb: 256, workerTimeoutMs: 150_000, noModuleCache: false, envVars });
    return await worker.fetch(req);
  } catch (e) {
    const missing = /could not find|No such file|entrypoint/i.test(String(e));
    if (!missing) console.error(name, e);
    return say(missing ? 404 : 500, missing ? 'Function not found' : 'The function failed');
  }
});
