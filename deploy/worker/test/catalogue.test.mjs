import assert from 'node:assert/strict';
import test from 'node:test';
import {
  catalogueKeys,
  catalogueManifestKey,
  createHydratedCatalogueLoader,
  createRevisionedCatalogue,
  getPublicCatalogueObject,
  revisionCatalogueKeys,
} from '../catalogue.ts';
import { PROVIDER_SECRET_NAMES, credentialsFromEnv } from '../credentials.ts';

const DOCUMENT = { schemaVersion: 1, generatedAt: '2026-10-27T00:00:00.000Z', regions: ['US'], stations: [] };

function fakeStore(initial) {
  const store = {
    objects: new Map(Object.entries(initial)),
    calls: [],
    async head(key) {
      store.calls.push(['head', key]);
      const object = store.objects.get(key);
      return object ? { httpEtag: object.etag, size: object.text.length } : null;
    },
    async get(key, options) {
      store.calls.push(['get', key, options?.onlyIf?.get('If-None-Match') ?? null]);
      const object = store.objects.get(key);
      if (!object) return null;
      const base = { httpEtag: object.etag, size: object.text.length };
      if (options?.onlyIf?.get('If-None-Match') === object.etag) return base;
      return { ...base, body: new Blob([object.text]).stream(), text: async () => object.text };
    },
  };
  return store;
}

test('catalogueKeys derives the seven object keys from the configured prefix', () => {
  assert.deepEqual(catalogueKeys('catalogue/stations'), {
    hydrated: 'catalogue/stations.hydrated.json',
    json: 'catalogue/stations.public.json',
    geojson: 'catalogue/stations.public.geojson',
    live: 'catalogue/stations.live.json.gz',
    liveGeojson: 'catalogue/stations.live.geojson.gz',
    mapDirectory: 'catalogue/stations.map-directory.bin.gz',
    mapDirectoryAll: 'catalogue/stations.map-directory-all.bin.gz',
  });
});

test('hydrated loader downloads once, revalidates by etag and shares in-flight loads', async () => {
  let nowMs = 1_000;
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const load = createHydratedCatalogueLoader({ store, key: 'hydrated', revalidateMs: 300_000, now: () => nowMs });

  const [first, second] = await Promise.all([load(), load()]);
  assert.equal(first, second);
  assert.equal(first.generatedAt, DOCUMENT.generatedAt);
  assert.deepEqual(store.calls, [['get', 'hydrated', null]]);

  nowMs += 100_000;
  assert.equal(await load(), first, 'within the interval the document is served from memory');
  assert.equal(store.calls.length, 1);

  nowMs += 300_000;
  assert.equal(await load(), first, 'an unchanged etag keeps the parsed document');
  assert.deepEqual(store.calls.at(-1), ['head', 'hydrated']);
  assert.equal(store.calls.length, 2);

  store.objects.set('hydrated', { etag: '"v2"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00.000Z' }) });
  nowMs += 300_000;
  const refreshed = await load();
  assert.notEqual(refreshed, first);
  assert.equal(refreshed.generatedAt, '2026-10-28T00:00:00.000Z');
  assert.deepEqual(store.calls.slice(2), [['head', 'hydrated'], ['get', 'hydrated', null]]);
});

test('hydrated loader keeps the last document when a refresh fails and surfaces first-load errors', async () => {
  let nowMs = 0;
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const load = createHydratedCatalogueLoader({ store, key: 'hydrated', revalidateMs: 1_000, now: () => nowMs });
  const doc = await load();

  store.objects.delete('hydrated');
  nowMs = 5_000;
  assert.equal(await load(), doc, 'a missing object after a successful load keeps serving');
  nowMs = 5_500;
  assert.equal(await load(), doc);
  assert.equal(store.calls.filter(([method]) => method === 'head').length, 1, 'failed refreshes wait a full interval');

  const empty = createHydratedCatalogueLoader({ store: fakeStore({}), key: 'hydrated' });
  await assert.rejects(empty(), /missing/);

  const invalid = createHydratedCatalogueLoader({
    store: fakeStore({ hydrated: { etag: '"x"', text: JSON.stringify({ schemaVersion: 2, stations: [] }) } }),
    key: 'hydrated',
  });
  await assert.rejects(invalid(), /not a station catalogue document/);
});

test('hydrated revalidation serves the last document immediately and belongs to the current request', async () => {
  let nowMs = 0;
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const load = createHydratedCatalogueLoader({ store, key: 'hydrated', revalidateMs: 1000, now: () => nowMs });
  const first = await load();
  let release;
  const head = store.head;
  store.head = async key => {
    await new Promise(resolve => { release = resolve; });
    return head(key);
  };
  store.objects.set('hydrated', { etag: '"v2"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00Z' }) });
  nowMs = 1000;
  const tasks = [];
  const context = { waitUntil: task => tasks.push(task) };
  assert.equal(await load(context), first, 'foreground does not await R2');
  assert.equal(await load(context), first);
  assert.equal(tasks[0], tasks[1], 'concurrent refresh callers share bounded work');
  release();
  await Promise.all(tasks);
  const refreshed = await load();
  assert.notEqual(refreshed, first);
  assert.equal(refreshed.generatedAt, '2026-10-28T00:00:00Z');
});

test('a timed-out catalogue refresh applies a late success and still allows another attempt', async () => {
  let nowMs = 0;
  let release = () => {};
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const load = createHydratedCatalogueLoader({
    store, key: 'hydrated', revalidateMs: 1_000, timeoutMs: 15, now: () => nowMs,
  });
  assert.equal((await load()).generatedAt, DOCUMENT.generatedAt);
  const get = store.get;
  store.get = async (...args) => {
    await new Promise(resolve => { release = resolve; });
    return get(...args);
  };
  store.objects.set('hydrated', {
    etag: '"v2"',
    text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00.000Z' }),
  });
  nowMs = 1_000;
  assert.equal((await load()).generatedAt, DOCUMENT.generatedAt, 'a timed-out refresh keeps the previous document');
  release();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const refreshed = await load();
  assert.equal(refreshed.generatedAt, '2026-10-28T00:00:00.000Z');
  assert.equal(store.calls.filter(([method]) => method === 'get').length, 2);
});

test('a stalled catalogue load times out and permits a later retry', async () => {
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const get = store.get;
  store.get = () => new Promise(() => {});
  const load = createHydratedCatalogueLoader({ store, key: 'hydrated', timeoutMs: 5 });
  await assert.rejects(load(), /timed out/);
  store.get = get;
  assert.equal((await load()).generatedAt, DOCUMENT.generatedAt);
  assert.throws(() => createHydratedCatalogueLoader({ store, key: 'x', revalidateMs: -1 }), /timings/);
});

test('getPublicCatalogueObject forwards If-None-Match and reports matches as a null body', async () => {
  const store = fakeStore({ pub: { etag: '"p1"', text: '{}' } });

  const fresh = await getPublicCatalogueObject(store, 'pub', null);
  assert.equal(fresh.etag, '"p1"');
  assert.equal(fresh.size, 2);
  assert.equal(fresh.contentEncoding, null);
  assert.ok(fresh.body instanceof ReadableStream);
  assert.equal(await new Response(fresh.body).text(), '{}');

  const matched = await getPublicCatalogueObject(store, 'pub', '"p1"');
  assert.equal(matched.body, null);
  assert.equal(matched.etag, '"p1"');
  assert.deepEqual(store.calls.at(-1), ['get', 'pub', '"p1"']);

  // A `.gz` key is reported as gzip-coded so the router can echo it.
  const gzStore = fakeStore({ 'pub.gz': { etag: '"gz"', text: 'compressed' } });
  const gz = await getPublicCatalogueObject(gzStore, 'pub.gz', null);
  assert.equal(gz.contentEncoding, 'gzip');

  assert.equal(await getPublicCatalogueObject(store, 'absent', null), null);
});

test('a timed-out catalogue load resolving late never overwrites a newer loaded revision', async () => {
  let nowMs = 0;
  let releaseSlowV2 = () => {};
  let getAttempt = 0;
  const store = fakeStore({ hydrated: { etag: '"v1"', text: JSON.stringify(DOCUMENT) } });
  const baseGet = store.get.bind(store);
  store.get = async (...args) => {
    getAttempt += 1;
    if (getAttempt === 2) {
      const v2Text = JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00.000Z' });
      await new Promise(resolve => { releaseSlowV2 = resolve; });
      return { httpEtag: '"v2"', size: v2Text.length, body: new Blob([v2Text]).stream(), text: async () => v2Text };
    }
    return baseGet(...args);
  };
  const load = createHydratedCatalogueLoader({
    store, key: 'hydrated', revalidateMs: 1_000, timeoutMs: 15, now: () => nowMs,
  });

  // Initial load gets v1.
  assert.equal((await load()).generatedAt, '2026-10-27T00:00:00.000Z');

  // Revalidation attempt 2 starts slow v2 and times out; caller still receives v1.
  store.objects.set('hydrated', { etag: '"v2"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00.000Z' }) });
  nowMs = 1_000;
  assert.equal((await load()).generatedAt, '2026-10-27T00:00:00.000Z');

  // Revalidation attempt 3 loads newer v3 quickly.
  store.objects.set('hydrated', { etag: '"v3"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-29T00:00:00.000Z' }) });
  const v3 = await load();
  assert.equal(v3.generatedAt, '2026-10-29T00:00:00.000Z');

  // Late v2 resolves after v3 is already active — must NOT roll state backward.
  releaseSlowV2();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assert.equal((await load()).generatedAt, '2026-10-29T00:00:00.000Z');
});

test('createRevisionedCatalogue follows manifest switches and falls back to legacy keys when manifest is absent', async () => {
  let nowMs = 0;
  const legacy = catalogueKeys('catalogue/stations');
  const manifestKey = catalogueManifestKey('catalogue/stations');
  const rev1 = revisionCatalogueKeys('catalogue/stations', 'rev-1');
  const rev2 = revisionCatalogueKeys('catalogue/stations', 'rev-2');

  // Legacy fallback when no manifest exists yet.
  const legacyStore = fakeStore({
    [legacy.hydrated]: { etag: '"leg-h"', text: JSON.stringify(DOCUMENT) },
    [legacy.json]: { etag: '"leg-j"', text: '{"rev":"legacy"}' },
  });
  const legacyCat = createRevisionedCatalogue({ store: legacyStore, prefix: 'catalogue/stations', revalidateMs: 1_000, now: () => nowMs });
  assert.equal((await legacyCat.loadHydrated()).generatedAt, DOCUMENT.generatedAt);
  const legPub = await legacyCat.getPublicObject('json', null);
  assert.equal(await new Response(legPub.body).text(), '{"rev":"legacy"}');

  // Revisioned store with atomic manifest pointer.
  const store = fakeStore({
    [rev1.hydrated]: { etag: '"r1-h"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-27T00:00:00.000Z' }) },
    [rev1.json]: { etag: '"r1-j"', text: '{"rev":1}' },
    [rev1.geojson]: { etag: '"r1-g"', text: '{"type":"FeatureCollection","rev":1}' },
    [rev1.live]: { etag: '"r1-l"', text: 'gz-1' },
    [manifestKey]: {
      etag: '"m1"',
      text: JSON.stringify({
        schemaVersion: 1,
        revisionId: 'rev-1',
        generatedAt: '2026-10-27T00:00:00.000Z',
        publishedAt: '2026-10-27T00:05:00.000Z',
        keys: rev1,
        previous: null,
      }),
    },
  });
  const cat = createRevisionedCatalogue({ store, prefix: 'catalogue/stations', revalidateMs: 1_000, now: () => nowMs });
  assert.equal((await cat.loadHydrated()).generatedAt, '2026-10-27T00:00:00.000Z');
  assert.equal(await new Response((await cat.getPublicObject('json', null)).body).text(), '{"rev":1}');

  // Stage rev-2 objects without switching manifest -> Worker still serves rev-1.
  store.objects.set(rev2.hydrated, { etag: '"r2-h"', text: JSON.stringify({ ...DOCUMENT, generatedAt: '2026-10-28T00:00:00.000Z' }) });
  store.objects.set(rev2.json, { etag: '"r2-j"', text: '{"rev":2}' });
  nowMs = 2_000;
  assert.equal((await cat.loadHydrated()).generatedAt, '2026-10-27T00:00:00.000Z');
  assert.equal(await new Response((await cat.getPublicObject('json', null)).body).text(), '{"rev":1}');

  // Switch manifest atomically -> Worker switches both hydrated and public objects to rev-2.
  store.objects.set(manifestKey, {
    etag: '"m2"',
    text: JSON.stringify({
      schemaVersion: 1,
      revisionId: 'rev-2',
      generatedAt: '2026-10-28T00:00:00.000Z',
      publishedAt: '2026-10-28T00:05:00.000Z',
      keys: rev2,
      previous: { revisionId: 'rev-1', generatedAt: '2026-10-27T00:00:00.000Z', keys: rev1 },
    }),
  });
  nowMs = 4_000;
  assert.equal((await cat.loadHydrated()).generatedAt, '2026-10-28T00:00:00.000Z');
  assert.equal(await new Response((await cat.getPublicObject('json', null)).body).text(), '{"rev":2}');
});

test('credentialsFromEnv maps every secret name, trims values and ignores blanks', () => {
  assert.equal(PROVIDER_SECRET_NAMES.length, 8);
  assert.deepEqual(credentialsFromEnv({}), {});
  assert.deepEqual(
    credentialsFromEnv({
      HOLFUY_API_KEY: ' holfuy ',
      TEMPEST_TOKEN: 'tempest',
      WU_API_KEY: '',
      SYNOPTIC_TOKEN: 'syn-token',
      SYNOPTIC_API_KEY: 'deprecated-ignored',
      ECOWITT_APP_KEY: 'eco-app',
      ECOWITT_API_KEY: 'eco-api',
      AMBIENT_API_KEY: 'amb-api',
      AMBIENT_APP_KEY: 'amb-app',
      UNRELATED: 'ignored',
    }),
    {
      holfuyApiKey: 'holfuy',
      tempestToken: 'tempest',
      synopticToken: 'syn-token',
      ecowittApplicationKey: 'eco-app',
      ecowittApiKey: 'eco-api',
      ambientApiKey: 'amb-api',
      ambientApplicationKey: 'amb-app',
    },
  );
});
