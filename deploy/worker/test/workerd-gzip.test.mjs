import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  CATALOGUE_SCHEMA_VERSION,
  assertMapSnapshotMatchesDirectory,
  decodeMapDirectory,
  decodeMapSnapshot,
  encodeMapDirectory,
  encodeMapSnapshot,
} from '@stations/contracts';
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

test('workerd serves pre-gzipped map-directory.bin and map-snapshot.bin without double compression', async () => {
  const persist = mkdtempSync(join(tmpdir(), 'stations-workerd-map-bin-'));
  const dirRaw = encodeMapDirectory({
    scope: 'default',
    generatedAt: '2026-10-27T00:00:00.000Z',
    stations: [],
  });
  const decodedDir = decodeMapDirectory(dirRaw);
  const snapRaw = encodeMapSnapshot({
    scope: 'default',
    catalogueRevision: decodedDir.catalogueRevision,
    generatedAt: '2026-10-27T12:00:00.000Z',
    records: [],
  });
  const dirGz = gzipSync(Buffer.from(dirRaw));
  const snapGz = gzipSync(Buffer.from(snapRaw));

  let worker;
  try {
    const proxy = await getPlatformProxy({
      configPath: 'wrangler.json',
      persist: { path: join(persist, 'v3') },
    });
    try {
      await proxy.env.CATALOGUE.put('catalogue/stations.map-directory.bin.gz', dirGz, {
        httpMetadata: { contentType: 'application/octet-stream', contentEncoding: 'gzip' },
        customMetadata: { catalogueRevision: decodedDir.catalogueRevisionHex },
      });
      await proxy.env.CATALOGUE.put('catalogue/stations/snapshots/map-snapshot.bin.gz', snapGz, {
        httpMetadata: { contentType: 'application/octet-stream', contentEncoding: 'gzip' },
        customMetadata: { catalogueRevision: decodedDir.catalogueRevisionHex },
      });
    } finally {
      await proxy.dispose();
    }

    worker = await unstable_startWorker({
      config: 'wrangler.json',
      dev: { server: { port: 0 }, inspector: false, remote: false, persist, logLevel: 'none' },
    });
    const baseUrl = await worker.url;

    const dirUrl = new URL('/api/stations/map-directory.bin', baseUrl);
    const snapUrl = new URL('/api/stations/map-snapshot.bin', baseUrl);

    const dirRes = await fetch(dirUrl, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(dirRes.status, 200);
    assert.equal(dirRes.headers.get('Content-Encoding'), 'gzip');
    assert.equal(dirRes.headers.get('Cache-Control'), 'public, max-age=86400, stale-while-revalidate=604800');
    const dirBytes = new Uint8Array(await dirRes.arrayBuffer());
    assert.notEqual(dirBytes[0], 0x1f, 'no residual gzip byte on map-directory.bin');
    const dir = decodeMapDirectory(dirBytes);

    const snapCold = await fetch(snapUrl, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(snapCold.status, 200);
    assert.equal(snapCold.headers.get('Content-Encoding'), 'gzip');
    assert.equal(snapCold.headers.get('Cache-Control'), 'public, max-age=45, stale-while-revalidate=120');
    assert.equal(snapCold.headers.get('X-Station-Catalogue-Revision'), dir.catalogueRevisionHex);
    const snapColdBytes = new Uint8Array(await snapCold.arrayBuffer());
    assert.notEqual(snapColdBytes[0], 0x1f, 'no residual gzip byte on cold map-snapshot.bin');
    const snap = decodeMapSnapshot(snapColdBytes);
    assert.doesNotThrow(() => assertMapSnapshotMatchesDirectory(dir, snap));

    // Warm edge cache hit must also decode cleanly without double compression
    const snapWarm = await fetch(snapUrl, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(snapWarm.status, 200);
    assert.notEqual(snapWarm.headers.get('Age'), null);
    assert.equal(snapWarm.headers.get('Content-Encoding'), 'gzip');
    const snapWarmBytes = new Uint8Array(await snapWarm.arrayBuffer());
    assert.notEqual(snapWarmBytes[0], 0x1f, 'no residual gzip byte on warm map-snapshot.bin');
    assert.equal(decodeMapSnapshot(snapWarmBytes).catalogueRevisionHex, dir.catalogueRevisionHex);

    // Identity client decodes cleanly to the exact binary snapshot with no residual gzip bytes
    const snapIdentity = await fetch(snapUrl, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(snapIdentity.status, 200);
    const snapIdentityBytes = new Uint8Array(await snapIdentity.arrayBuffer());
    assert.notEqual(snapIdentityBytes[0], 0x1f, 'no residual gzip byte on identity map-snapshot.bin');
    assert.equal(decodeMapSnapshot(snapIdentityBytes).catalogueRevisionHex, dir.catalogueRevisionHex);
  } finally {
    if (worker) await worker.dispose();
    rmSync(persist, { recursive: true, force: true });
  }
});
