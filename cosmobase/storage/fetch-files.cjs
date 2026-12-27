// Fetches every file in storage.objects that is not on this disk yet, checks it, and puts it where storage-api looks:
// <root>/<GLOBAL_S3_BUCKET>/<tenant>/<bucket>/<name>/<version>, with its type and cache rule as file attributes.
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises'); const { Readable, Transform } = require('node:stream');
const { Client } = require('pg'); const xattr = require('fs-xattr');
const FROM = process.env.FILES_FROM.replace(/\/+$/, ''); const KEY = process.env.FILES_FROM_KEY;
const ROOT = path.resolve(process.env.STORAGE_FILE_BACKEND_PATH || process.env.FILE_STORAGE_BACKEND_PATH, process.env.STORAGE_S3_BUCKET || process.env.GLOBAL_S3_BUCKET, process.env.TENANT_ID);
const AT_ONCE = Number(process.env.FILES_AT_ONCE || 6);

async function fetchOne(o) {
  const file = path.resolve(ROOT, o.bucket_id, o.name, o.version);
  if (!file.startsWith(ROOT + path.sep)) throw new Error('unsafe name');
  const size = Number(o.metadata?.size ?? -1);
  try { if (fs.statSync(file).size === size) return 0; } catch { /* not here yet */ }
  const url = `${FROM}/storage/v1/object/authenticated/${encodeURIComponent(o.bucket_id)}/${o.name.split('/').map(encodeURIComponent).join('/')}`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${KEY}`, apikey: KEY }, signal: AbortSignal.timeout(900_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const part = path.join(path.dirname(file), `.${o.version}.part`); const md5 = crypto.createHash('md5'); let n = 0;
  await pipeline(Readable.fromWeb(res.body), new Transform({ transform(c, _, cb) { md5.update(c); n += c.length; cb(null, c); } }), fs.createWriteStream(part));
  const etag = String(o.metadata?.eTag || '').replace(/"/g, '');
  if (size >= 0 && n !== size) throw new Error(`size ${n}, expected ${size}`);
  if (/^[0-9a-f]{32}$/.test(etag) && md5.digest('hex') !== etag) throw new Error('checksum differs');
  xattr.setAttributeSync(part, 'user.supabase.content-type', o.metadata?.mimetype || 'application/octet-stream');
  xattr.setAttributeSync(part, 'user.supabase.cache-control', o.metadata?.cacheControl || 'no-cache');
  fs.renameSync(part, file);
  return n;
}

(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const { rows } = await db.query("select bucket_id, name, version, metadata from storage.objects where version is not null order by (metadata->>'size')::bigint nulls first");
  await db.end();
  let i = 0, got = 0, here = 0, bytes = 0; const failed = []; const started = Date.now();
  const say = (done) => console.log(`[files] ${done ? 'DONE ' : ''}${rows.length} listed, ${here} already here, ${got} fetched, ${(bytes / 1073741824).toFixed(2)} GB, ${failed.length} failed ${failed.slice(0, 3).join(' ; ')}`);
  const timer = setInterval(say, 20_000);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (i < rows.length) {
      const o = rows[i++];
      for (let a = 1; ; a++) {
        try { const n = await fetchOne(o); if (n) { got++; bytes += n; } else here++; break; } catch (e) {
          if (a >= 3) { failed.push(`${o.bucket_id}/${o.name}: ${e.message}`.slice(0, 160)); break; }
          await new Promise((r) => setTimeout(r, 2000 * a));
        }
      }
    }
  }));
  clearInterval(timer); if (got || failed.length || Date.now() - started > 15_000 || !fs.existsSync('/tmp/said')) { say(true); fs.writeFileSync('/tmp/said', '1'); }
})().catch((e) => { console.log('[files] stopped:', e.message); process.exit(1); });
