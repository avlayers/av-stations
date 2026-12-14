import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { CATALOGUE_SCHEMA_VERSION } from '@stations/contracts';
import { getPlatformProxy, unstable_startWorker } from 'wrangler';

test('workerd serves pre-gzipped live catalogue without double/triple compression on miss, cache hit, HEAD, 304 and identity', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'stations-workerd-gzip-'));
  const liveDocument = {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt: '2026-10-27T00:00:00.000Z',
    regions: ['US'],
    stations: [],
  };
  const compressed = gzipSync(Buffer.from(JSON.stringify(liveDocument)));
  let worker;
  try {
    const proxy = await getPlatformProxy({
      configPath: 'wrangler.json',
      persist: { path: join(persist, 'v3') },
    });
    try {
      await proxy.env.CATALOGUE.put('catalogue/stations.live.json.gz', compressed, {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          contentEncoding: 'gzip',
        },
      });
    } finally {
      await proxy.dispose();
    }

    worker = await unstable_startWorker({
      config: 'wrangler.json',
      dev: { server: { port: 0 }, inspector: false, remote: false, persist, logLevel: 'none' },
    });
    const baseUrl = await worker.url;
    const liveUrl = new URL('/api/stations/catalogue?profile=live', baseUrl);

    // 1. Cold miss with Accept-Encoding: gzip — fetch decodes one gzip layer cleanly into JSON.
    const cold = await fetch(liveUrl, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(cold.status, 200);
    assert.equal(cold.headers.get('Content-Encoding'), 'gzip');
    assert.equal(cold.headers.get('Access-Control-Expose-Headers'), 'Age, ETag');
    const etag = cold.headers.get('ETag');
    assert.ok(etag, 'ETag header is present on cold miss');
    const coldBytes = new Uint8Array(await cold.arrayBuffer());
    assert.notEqual(coldBytes[0], 0x1f, 'no residual gzip header byte 0x1f after standard HTTP decoding');
    assert.deepEqual(JSON.parse(new TextDecoder().decode(coldBytes)), liveDocument);

    // 2. Warm edge cache hit — must still decode cleanly with zero residual gzip bytes.
    const warm = await fetch(liveUrl, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(warm.status, 200);
    assert.notEqual(warm.headers.get('Age'), null, 'warm response served from edge cache');
    assert.equal(warm.headers.get('Content-Encoding'), 'gzip');
    assert.equal(warm.headers.get('Access-Control-Expose-Headers'), 'Age, ETag');
    const warmBytes = new Uint8Array(await warm.arrayBuffer());
    assert.notEqual(warmBytes[0], 0x1f, 'no residual gzip header byte 0x1f on warm cache hit');
    assert.deepEqual(JSON.parse(new TextDecoder().decode(warmBytes)), liveDocument);

    // 3. HEAD request
    const head = await fetch(liveUrl, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Encoding'), 'gzip');
    assert.equal(head.headers.get('ETag'), etag);
    assert.equal(await head.text(), '');

    // 4. Conditional If-None-Match (304)
    const notModified = await fetch(liveUrl, {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': etag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('ETag'), etag);
    assert.equal(await notModified.text(), '');

    // 5. Client omitting gzip from Accept-Encoding receives decompressed JSON without Content-Encoding
    const identity = await fetch(liveUrl, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(identity.status, 200);
    assert.equal(identity.headers.get('Content-Encoding'), null);
    assert.deepEqual(await identity.json(), liveDocument);
  } finally {
    if (worker) await worker.dispose();
    rmSync(persist, { recursive: true, force: true });
  }
});
