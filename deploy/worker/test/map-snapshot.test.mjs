import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  CATALOGUE_SCHEMA_VERSION,
  assertMapSnapshotMatchesDirectory,
  decodeMapDirectory,
  decodeMapSnapshot,
} from '@stations/contracts';
import {
  INITIAL_SEED_STATIONS,
  buildMapDirectoryForCatalogue,
  memoryCache,
} from '@stations/providers';
import {
  catalogueManifestKey,
  createRevisionedCatalogue,
  getPublicCatalogueObject,
  mapSnapshotKey,
  revisionCatalogueKeys,
} from '../catalogue.ts';
import { createWorkerRouter } from '../router.ts';
import { publishScheduledMapSnapshots } from '../snapshot.ts';

const ORIGIN = 'https://www.windmark.app';

function hydratedDocument() {
  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt: '2026-10-27T00:00:00.000Z',
    regions: ['US', 'CA'],
    stations: INITIAL_SEED_STATIONS,
  };
}

function fakeR2Store() {
  const objects = new Map();
  let seq = 0;
  return {
    objects,
    async head(key) {
      const entry = objects.get(key);
      return entry
        ? { httpEtag: entry.etag, size: entry.bytes.byteLength, customMetadata: entry.customMetadata }
        : null;
    },
    async get(key, options) {
      const entry = objects.get(key);
      if (!entry) return null;
      const base = {
        httpEtag: entry.etag,
        size: entry.bytes.byteLength,
        customMetadata: entry.customMetadata,
      };
      if (options?.onlyIf?.get('If-None-Match') === entry.etag) return base;
      return {
        ...base,
        body: new Blob([entry.bytes]).stream(),
        text: async () => new TextDecoder().decode(entry.bytes),
      };
    },
    async put(key, value, options) {
      seq += 1;
      const bytes = value instanceof Uint8Array
        ? value
        : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, {
        etag: `"r2-${seq}"`,
        bytes,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      });
    },
  };
}

function responseCache() {
  const entries = new Map();
  return {
    async match(key) { return entries.get(key.url)?.clone(); },
    async put(key, response) {
      entries.set(key.url, new Response(await response.arrayBuffer(), { headers: response.headers }));
    },
  };
}

test('publishScheduledMapSnapshots writes pre-gzipped default and all snapshots to R2 and router serves them with zero upstream calls', async () => {
  const store = fakeR2Store();
  const prefix = 'catalogue/stations';
  let upstreamCalls = 0;

  const mockFetch = async input => {
    upstreamCalls += 1;
    const url = String(input);
    if (url.includes('aviationweather.gov')) {
      return new Response(
        JSON.stringify([{
          icaoId: 'KSEA',
          name: 'Seattle-Tacoma',
          lat: 47.449,
          lon: -122.309,
          elev: 132,
          obsTime: Math.floor(Date.parse('2026-10-27T12:00:00Z') / 1000),
          wdir: 210,
          wspd: 12,
          wgst: 18,
          temp: 14.5,
          dewp: 8.0,
          slp: 1016.2,
        }]),
        { status: 200 },
      );
    }
    return new Response('', { status: 200 });
  };

  const published = await publishScheduledMapSnapshots({
    loadHydrated: async () => hydratedDocument(),
    store,
    prefix,
    credentials: {},
    environment: {
      fetch: mockFetch,
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:04:00Z'),
      logger: () => {},
    },
  });

  assert.equal(published.published.length, 2);
  assert.ok(store.objects.has(mapSnapshotKey(prefix, 'default')));
  assert.ok(store.objects.has(mapSnapshotKey(prefix, 'all')));

  const callsAfterCron = upstreamCalls;
  let nowMs = Date.parse('2026-10-27T12:04:00Z');
  const router = createWorkerRouter({
    loadHydrated: async () => hydratedDocument(),
    getPublicObject: async () => null, // exercises rollout-safe fallback for map-directory.bin
    getMapSnapshot: (scope, ifNoneMatch) =>
      getPublicCatalogueObject(store, mapSnapshotKey(prefix, scope), ifNoneMatch),
    assetsFetch: async () => new Response('asset'),
    credentials: {},
    corsOrigin: ORIGIN,
    responseCache: responseCache(),
    environment: {
      fetch: mockFetch,
      cache: memoryCache(),
      now: () => new Date(nowMs),
      logger: () => {},
    },
  });

  // 1. Fetch map-directory.bin (gzip) and decode
  const dirRes = await router(
    new Request('https://stations.windmark.app/api/stations/map-directory.bin?utm=ignored', {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'gzip' },
    }),
  );
  assert.equal(dirRes.status, 200);
  assert.equal(dirRes.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(dirRes.headers.get('Content-Encoding'), 'gzip');
  assert.equal(dirRes.headers.get('Cache-Control'), 'public, max-age=86400, stale-while-revalidate=604800');
  assert.equal(dirRes.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  const dirBytes = new Uint8Array(gunzipSync(Buffer.from(await dirRes.arrayBuffer())));
  const dir = decodeMapDirectory(dirBytes);

  // 2. Fetch map-snapshot.bin (gzip) and verify revision matches directory
  const snapRes = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin?ignored=1', {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'gzip' },
    }),
  );
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(snapRes.headers.get('Content-Encoding'), 'gzip');
  assert.equal(snapRes.headers.get('Cache-Control'), 'public, max-age=45, stale-while-revalidate=120');
  assert.equal(snapRes.headers.get('X-Station-Catalogue-Revision'), dir.catalogueRevisionHex);
  const snapEtag = snapRes.headers.get('ETag');
  assert.ok(snapEtag);
  const snapBytes = new Uint8Array(gunzipSync(Buffer.from(await snapRes.arrayBuffer())));
  const snap = decodeMapSnapshot(snapBytes);
  assert.doesNotThrow(() => assertMapSnapshotMatchesDirectory(dir, snap));

  // 3. Edge cache hit + identity decompression + HEAD + 304
  nowMs += 5_000;
  const identityHit = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(identityHit.status, 200);
  assert.equal(identityHit.headers.get('Content-Encoding'), null);
  assert.equal(identityHit.headers.get('Age'), '5');
  const identitySnap = decodeMapSnapshot(new Uint8Array(await identityHit.arrayBuffer()));
  assert.equal(identitySnap.catalogueRevisionHex, dir.catalogueRevisionHex);

  const notModified = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      headers: { Origin: ORIGIN, 'If-None-Match': snapEtag },
    }),
  );
  assert.equal(notModified.status, 304);

  const headRes = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      method: 'HEAD',
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'gzip' },
    }),
  );
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');

  // 4. Invalid scope fails closed with 400; non-GET returns 405; OPTIONS returns 204
  const badScope = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin?scope=bogus', {
      headers: { Origin: ORIGIN },
    }),
  );
  assert.equal(badScope.status, 400);

  const postRes = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      method: 'POST',
      headers: { Origin: ORIGIN },
    }),
  );
  assert.equal(postRes.status, 405);

  const preflight = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      method: 'OPTIONS',
      headers: {
        Origin: ORIGIN,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'cache-control',
      },
    }),
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal(
    preflight.headers.get('Access-Control-Allow-Headers'),
    'Cache-Control, Pragma, If-None-Match',
  );

  // Zero upstream fetches occurred during client requests!
  assert.equal(upstreamCalls, callsAfterCron);
});

test('map-snapshot.bin returns 503 with Retry-After when no snapshot has been published yet', async () => {
  const router = createWorkerRouter({
    loadHydrated: async () => hydratedDocument(),
    getPublicObject: async () => null,
    getMapSnapshot: async () => null,
    assetsFetch: async () => new Response('asset'),
    credentials: {},
    corsOrigin: ORIGIN,
  });

  const res = await router(
    new Request('https://stations.windmark.app/api/stations/map-snapshot.bin', {
      headers: { Origin: ORIGIN },
    }),
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Retry-After'), '30');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('publishScheduledMapSnapshots preserves last-good R2 snapshot when all upstreams fail with 0 reporting stations', async () => {
  const store = fakeR2Store();
  const prefix = 'catalogue/stations';
  const goodFetch = async input => {
    if (String(input).includes('aviationweather.gov')) {
      return new Response(
        JSON.stringify([{
          icaoId: 'KSEA',
          name: 'Seattle-Tacoma',
          lat: 47.449,
          lon: -122.309,
          elev: 132,
          obsTime: Math.floor(Date.parse('2026-10-27T12:00:00Z') / 1000),
          wdir: 210,
          wspd: 12,
          wgst: 18,
          temp: 14.5,
          dewp: 8.0,
          slp: 1016.2,
        }]),
        { status: 200 },
      );
    }
    return new Response('', { status: 200 });
  };

  const first = await publishScheduledMapSnapshots({
    loadHydrated: async () => hydratedDocument(),
    store,
    prefix,
    credentials: {},
    environment: {
      fetch: goodFetch,
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:04:00Z'),
      logger: () => {},
    },
  });
  assert.equal(first.published.length, 2);
  assert.equal(first.skippedScopes.length, 0);
  const previousDefault = store.objects.get(mapSnapshotKey(prefix, 'default'));
  assert.ok(previousDefault);

  // Next cron tick suffers a total upstream outage (502 everywhere -> 0 reporting stations)
  const warnings = [];
  const outage = await publishScheduledMapSnapshots({
    loadHydrated: async () => hydratedDocument(),
    store,
    prefix,
    credentials: {},
    environment: {
      fetch: async () => new Response('upstream down', { status: 502 }),
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:06:00Z'),
      logger: entry => warnings.push(entry),
    },
  });

  assert.equal(outage.published.length, 0);
  assert.deepEqual(outage.skippedScopes, ['default', 'all']);
  assert.ok(outage.stats.failedVendors.length > 0);
  assert.equal(
    store.objects.get(mapSnapshotKey(prefix, 'default')).etag,
    previousDefault.etag,
    'last-good R2 snapshot must remain intact during an upstream outage',
  );
  assert.ok(warnings.some(w => w.message.includes('Skipping R2 map-snapshot overwrite')));
});

test('map-directory.bin honors Cache-Control: no-cache and ?rev=<hex> to bypass stale edge cache on catalogue rollover', async () => {
  const cache = responseCache();
  let doc = hydratedDocument();
  const router = createWorkerRouter({
    loadHydrated: async () => doc,
    getPublicObject: async () => null,
    assetsFetch: async () => new Response('asset'),
    credentials: {},
    corsOrigin: ORIGIN,
    responseCache: cache,
    catalogueCacheSeconds: 300,
    environment: {
      fetch: async () => new Response('', { status: 200 }),
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:00:00Z'),
      logger: () => {},
    },
  });

  // Prime edge cache with v1 directory
  const v1Res = await router(
    new Request('https://stations.windmark.app/api/stations/map-directory.bin', {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(v1Res.status, 200);
  const v1Dir = decodeMapDirectory(new Uint8Array(await v1Res.arrayBuffer()));

  // Weekly catalogue refresh switches active revision to v2
  doc = { ...doc, generatedAt: '2026-11-03T00:00:00.000Z' };

  // 1. Client mismatch recovery with Cache-Control: no-cache bypasses stale v1 cache and refreshes it
  const reloadedRes = await router(
    new Request('https://stations.windmark.app/api/stations/map-directory.bin', {
      headers: {
        Origin: ORIGIN,
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-cache',
      },
    }),
  );
  assert.equal(reloadedRes.status, 200);
  const v2Dir = decodeMapDirectory(new Uint8Array(await reloadedRes.arrayBuffer()));
  assert.notEqual(v2Dir.catalogueRevisionHex, v1Dir.catalogueRevisionHex);
  assert.equal(v2Dir.generatedAt, '2026-11-03T00:00:00.000Z');

  // 2. Subsequent ?rev=<v2Rev> request is keyed separately and returns v2
  const pinnedRes = await router(
    new Request(`https://stations.windmark.app/api/stations/map-directory.bin?rev=${v2Dir.catalogueRevisionHex}`, {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(pinnedRes.status, 200);
  const pinnedDir = decodeMapDirectory(new Uint8Array(await pinnedRes.arrayBuffer()));
  assert.equal(pinnedDir.catalogueRevisionHex, v2Dir.catalogueRevisionHex);

  // 3. Invalid ?rev fails closed with 400
  const badRev = await router(
    new Request('https://stations.windmark.app/api/stations/map-directory.bin?rev=not-a-hex-digest', {
      headers: { Origin: ORIGIN },
    }),
  );
  assert.equal(badRev.status, 400);
});

test('prebuilt R2 map-directory.bin emits manifest revision, force-revalidates on rollover before 300s, and refuses ?rev= cache poisoning', async () => {
  const store = fakeR2Store();
  const prefix = 'catalogue/stations';
  let nowMs = Date.parse('2026-10-27T12:00:00Z');

  async function publishCatalogueRevision(doc, revisionId) {
    const keys = revisionCatalogueKeys(prefix, revisionId);
    const dirDefault = buildMapDirectoryForCatalogue(doc, 'default');
    const dirAll = buildMapDirectoryForCatalogue(doc, 'all');
    // Put pre-gzipped binary directories WITHOUT customMetadata to prove manifest carries the revision
    await store.put(keys.hydrated, JSON.stringify(doc));
    await store.put(keys.json, JSON.stringify(doc));
    await store.put(keys.geojson, '{"type":"FeatureCollection","features":[]}');
    await store.put(keys.live, gzipSync(Buffer.from(JSON.stringify(doc))));
    await store.put(keys.mapDirectory, gzipSync(Buffer.from(dirDefault.bytes)));
    await store.put(keys.mapDirectoryAll, gzipSync(Buffer.from(dirAll.bytes)));
    await store.put(
      catalogueManifestKey(prefix),
      JSON.stringify({
        schemaVersion: 1,
        revisionId,
        generatedAt: doc.generatedAt,
        publishedAt: new Date(nowMs).toISOString(),
        keys,
        mapDirectoryRevision: dirDefault.catalogueRevisionHex,
        mapDirectoryAllRevision: dirAll.catalogueRevisionHex,
      }),
    );
    return { dirDefault, dirAll };
  }

  const docV1 = hydratedDocument();
  const v1 = await publishCatalogueRevision(docV1, 'rev-1');

  const catalogue = createRevisionedCatalogue({
    store,
    prefix,
    revalidateMs: 300_000,
    now: () => nowMs,
  });

  const cacheEntries = new Map();
  const cache = {
    async match(key) { return cacheEntries.get(key.url)?.clone(); },
    async put(key, response) {
      cacheEntries.set(key.url, new Response(await response.arrayBuffer(), { headers: response.headers }));
    },
  };

  const router = createWorkerRouter({
    loadHydrated: context => catalogue.loadHydrated(context),
    getPublicObject: (kind, ifNoneMatch, options) => catalogue.getPublicObject(kind, ifNoneMatch, options),
    assetsFetch: async () => new Response('asset'),
    credentials: {},
    corsOrigin: ORIGIN,
    responseCache: cache,
    catalogueCacheSeconds: 300,
    environment: {
      fetch: async () => new Response('', { status: 200 }),
      cache: memoryCache(),
      now: () => new Date(nowMs),
      logger: () => {},
    },
  });

  // 1. Cold fetch primes isolate's v1 manifest and edge cache; X-Station-Catalogue-Revision comes from manifest
  const resV1 = await router(
    new Request('https://stations.windmark.app/api/stations/map-directory.bin', {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(resV1.status, 200);
  assert.equal(resV1.headers.get('X-Station-Catalogue-Revision'), v1.dirDefault.catalogueRevisionHex);

  // 2. Roll over R2 manifest to v2 only 10 seconds later (well within 300s revalidateMs!)
  nowMs += 10_000;
  const docV2 = { ...docV1, generatedAt: '2026-11-03T00:00:00.000Z' };
  const v2 = await publishCatalogueRevision(docV2, 'rev-2');

  // 3. Client requesting ?rev=<v2Rev> forces manifest revalidation immediately and gets v2
  const resV2 = await router(
    new Request(`https://stations.windmark.app/api/stations/map-directory.bin?rev=${v2.dirDefault.catalogueRevisionHex}`, {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(resV2.status, 200);
  assert.equal(resV2.headers.get('X-Station-Catalogue-Revision'), v2.dirDefault.catalogueRevisionHex);
  const decodedV2 = decodeMapDirectory(new Uint8Array(await resV2.arrayBuffer()));
  assert.equal(decodedV2.catalogueRevisionHex, v2.dirDefault.catalogueRevisionHex);

  // 4. Second ?rev=<v2Rev> request hits edge cache cleanly (Age header present)
  nowMs += 5_000;
  const resV2Hit = await router(
    new Request(`https://stations.windmark.app/api/stations/map-directory.bin?rev=${v2.dirDefault.catalogueRevisionHex}`, {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(resV2Hit.status, 200);
  assert.equal(resV2Hit.headers.get('Age'), '5');
  assert.equal(resV2Hit.headers.get('X-Station-Catalogue-Revision'), v2.dirDefault.catalogueRevisionHex);

  // 5. Bogus 64-hex ?rev= must NOT be stored under its ?rev= cache key (no cache poisoning/churn)
  const bogusRev = 'f'.repeat(64);
  const cacheSizeBeforeBogus = cacheEntries.size;
  const resBogus = await router(
    new Request(`https://stations.windmark.app/api/stations/map-directory.bin?rev=${bogusRev}`, {
      headers: { Origin: ORIGIN, 'Accept-Encoding': 'identity' },
    }),
  );
  assert.equal(resBogus.status, 200);
  assert.equal(resBogus.headers.get('X-Station-Catalogue-Revision'), v2.dirDefault.catalogueRevisionHex);
  assert.equal(cacheEntries.size, cacheSizeBeforeBogus, 'non-matching ?rev= response must not be cached under bogus key');
});
