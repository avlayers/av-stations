import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindyData } from '../src/data.ts';
import { createIndexedDbSnapshotStore, createMemorySnapshotStore } from '../src/persistence.ts';

const capabilities = { gustLull: true, temperature: true, conditions: false, history: true };
const station = (id, longitude = 0) => ({
  uid: id, vendor: 'windnerd', nativeId: id, name: id, latitude: 0, longitude,
  elevationM: null, country: null, region: null, timeZone: null, pageUrl: null,
  capabilities, samplingWindowSeconds: 60, recommendedPollSeconds: 60, locator: {},
});
const document = stations => ({ schemaVersion: 1, generatedAt: '2026-10-26T12:00:00Z', regions: [], stations });
const snapshot = {
  version: 1,
  savedAtWallMs: 1_000,
  catalogue: document([]),
  readings: [],
};
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const clock = () => ({ now: () => 0, random: () => 0, setTimeout: () => 0, clearTimeout: () => {} });

test('the memory store round-trips a snapshot', async () => {
  const store = createMemorySnapshotStore();
  assert.equal(await store.load(), null);
  await store.save(snapshot);
  assert.deepEqual(await store.load(), snapshot);
});

test('the IndexedDB store falls back to memory when IndexedDB is unavailable', async () => {
  // Node has no `indexedDB`; the factory must still produce a working store.
  assert.equal(typeof indexedDB, 'undefined');
  const store = createIndexedDbSnapshotStore({ databaseName: 'test-db' });
  assert.equal(await store.load(), null);
  await store.save(snapshot);
  assert.deepEqual(await store.load(), snapshot);
});

test('a retained refresh-failed reading replays without flashing an error on warm start', async () => {
  const wall = Date.now();
  const store = createMemorySnapshotStore({
    version: 1,
    savedAtWallMs: wall,
    catalogue: document([station('a')]),
    readings: [{
      uid: 'a', status: 'refresh-failed', observation: null, unavailable: null,
      servedAt: null, receivedAtWallMs: wall, checkedAtWallMs: wall, retryAtWallMs: 0, failures: 3,
    }],
  });
  const changes = [];
  const data = createWindyData({
    client: {
      async loadCatalogueResult() { return { data: null, error: { kind: 'timeout', message: 'slow' } }; },
      async loadFeedResult() { return { data: null, error: { kind: 'timeout', message: 'slow' } }; },
    },
    onChange: value => changes.push(value),
    snapshotStore: store,
    ...clock(),
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  const warm = changes.find(value => value.catalogueStatus === 'ready');
  assert.ok(warm, 'the persisted catalogue paints before the network resolves');
  assert.equal(warm.degraded, false, 'a previous failure is not replayed as an error');
  data.destroy();
});

test('hydrate drops a reading whose station payload fails validation', async () => {
  const wall = Date.now();
  const feeds = [];
  const store = createMemorySnapshotStore({
    version: 1,
    savedAtWallMs: wall,
    catalogue: document([station('a')]),
    readings: [{
      uid: 'a', status: 'ok', observation: { id: 'broken' }, unavailable: null,
      servedAt: '2026-10-26T12:00:00Z', receivedAtWallMs: wall, checkedAtWallMs: wall,
      retryAtWallMs: 0, failures: 0,
    }],
  });
  const data = createWindyData({
    client: {
      async loadCatalogueResult() { return { data: document([station('a')]), error: null }; },
      async loadFeedResult(query) {
        feeds.push(query.ids);
        return { data: null, error: { kind: 'timeout', message: 'slow' } };
      },
    },
    onChange() {},
    snapshotStore: store,
    ...clock(),
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  const entry = data.getSnapshot().entries.find(item => item.station.uid === 'a');
  assert.equal(entry?.observation ?? null, null);
  assert.deepEqual(feeds, [['a']]);
  data.destroy();
});

test('a warm snapshot persists back through the same store', async () => {
  const store = createMemorySnapshotStore();
  const data = createWindyData({
    client: { async loadCatalogueResult() { return { data: document([station('a')]), error: null }; } },
    onChange() {},
    snapshotStore: store,
    ...clock(),
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  const saved = await store.load();
  assert.ok(saved, 'the catalogue is persisted for the next session');
  assert.deepEqual(saved.catalogue.stations.map(entry => entry.uid), ['a']);
  data.destroy();
});

const okStation = id => ({
  id, name: id, sourceLabel: 'Network', latitude: 0, longitude: 0, elevationM: 100,
  timeZone: null, pageUrl: null, capabilities, samplingWindowSeconds: 60, recommendedPollSeconds: 60,
  status: 'ok',
  reading: { observedAt: '2026-10-26T12:00:00Z', windAvgMps: 4, windGustMps: 6, windLullMps: null, windDirectionDeg: 180, temperatureC: 15, windChillC: null, conditions: null },
  history: null,
});

test('destroy persists initial readings within the throttle window and closes the store', async () => {
  let saved = null;
  let closed = 0;
  let wall = 10_000;
  let mono = 1_000;
  const store = {
    load: () => null,
    save: snap => { saved = snap; },
    close: () => { closed += 1; },
  };
  const data = createWindyData({
    client: {
      async loadCatalogueResult() { return { data: document([station('a')]), error: null }; },
      async loadFeedResult() {
        return { data: { schemaVersion: 1, servedAt: '2026-10-26T12:00:30Z', primaryStationId: null, stations: [okStation('a')] }, error: null };
      },
    },
    onChange() {},
    snapshotStore: store,
    apiBaseUrl: 'https://stations.example',
    now: () => mono,
    wallNow: () => wall,
    random: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  // Only 1s has elapsed since catalogue persist(true), well inside the 15s throttle window.
  wall += 1_000;
  mono += 1_000;
  assert.equal(saved.readings.length, 0, 'throttled persist skipped the reading');
  data.destroy();
  assert.equal(saved.readings.length, 1, 'destroy() flushes readings via persist(true)');
  assert.equal(saved.apiBaseUrl, 'https://stations.example');
  assert.equal(closed, 1, 'destroy() closes the snapshot store');
});

test('persisting refresh-failed preserves the original receivedAtWallMs instead of the failed check time', async () => {
  let saved = null;
  let wall = 1_000_000;
  let mono = 10_000;
  let failFeed = false;
  const store = { load: () => null, save: snap => { saved = snap; } };
  const data = createWindyData({
    client: {
      async loadCatalogueResult() { return { data: document([station('a')]), error: null }; },
      async loadFeedResult() {
        if (failFeed) return { data: null, error: { kind: 'timeout', message: 'slow' } };
        return { data: { schemaVersion: 1, servedAt: '2026-10-26T12:00:30Z', primaryStationId: null, stations: [okStation('a')] }, error: null };
      },
    },
    onChange() {},
    snapshotStore: store,
    now: () => mono,
    wallNow: () => wall,
    random: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  const goodWall = wall;
  // Advance 3 minutes and fail a refresh.
  wall += 180_000;
  mono += 180_000;
  failFeed = true;
  data.refresh();
  await flush();
  data.destroy();
  assert.equal(saved.readings.length, 1);
  assert.equal(saved.readings[0].status, 'ok');
  assert.equal(saved.readings[0].receivedAtWallMs, goodWall);
  assert.equal(saved.readings[0].checkedAtWallMs, goodWall);
});

test('warm-start wall-clock rollback avoids false live freshness and forces immediate re-poll', async () => {
  const savedWall = 2_000_000;
  // Device clock stepped backward by 1 hour.
  const rolledBackWall = savedWall - 3_600_000;
  const feeds = [];
  const store = createMemorySnapshotStore({
    version: 1,
    savedAtWallMs: savedWall,
    apiBaseUrl: 'https://stations.example',
    catalogue: document([station('a')]),
    readings: [{
      uid: 'a', status: 'ok', observation: okStation('a'), unavailable: null,
      servedAt: '2026-10-26T12:00:30Z', receivedAtWallMs: savedWall - 10_000, checkedAtWallMs: savedWall - 10_000,
      retryAtWallMs: 0, failures: 0,
    }],
  });
  const changes = [];
  const data = createWindyData({
    client: {
      async loadCatalogueResult() { return { data: null, error: { kind: 'timeout', message: 'slow' } }; },
      async loadFeedResult(query) {
        feeds.push(query.ids);
        return { data: null, error: { kind: 'timeout', message: 'slow' } };
      },
    },
    onChange: value => changes.push(value),
    snapshotStore: store,
    apiBaseUrl: 'https://stations.example',
    now: () => 50_000,
    wallNow: () => rolledBackWall,
    random: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  data.setViewport({ west: -180, south: -90, east: 180, north: 90 });
  data.resume();
  await flush();
  const warm = changes.find(value => value.catalogueStatus === 'ready');
  assert.ok(warm);
  assert.equal(warm.entries[0].receivedAtMs, null, 'rolled-back clock must not anchor reading as live');
  assert.deepEqual(feeds, [['a']], 'rolled-back clock forces immediate re-poll');
  data.destroy();
});

test('IndexedDB store registers onversionchange, closes handle, and stores apiBaseUrl', async t => {
  const previous = globalThis.indexedDB;
  const records = new Map();
  let openedName = null;
  let dbCloseCalls = 0;
  let lastDb = null;
  globalThis.indexedDB = {
    open(name) {
      openedName = name;
      const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        onversionchange: null,
        onclose: null,
        close() { dbCloseCalls += 1; },
        transaction() {
          const tx = {
            oncomplete: null, onabort: null, onerror: null,
            objectStore: () => ({
              get(key) {
                const r = { result: records.get(key), onsuccess: null };
                queueMicrotask(() => r.onsuccess?.());
                return r;
              },
              put(val, key) { records.set(key, val); },
              delete(key) { records.delete(key); },
            }),
          };
          queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
          return tx;
        },
      };
      lastDb = db;
      req.result = db;
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  t.after(() => { globalThis.indexedDB = previous; });

  const store = createIndexedDbSnapshotStore();
  await store.save({ ...snapshot, apiBaseUrl: 'https://api.example' });
  assert.equal(openedName, 'stations-windy');
  const loaded = await store.load();
  assert.equal(loaded.apiBaseUrl, 'https://api.example');
  assert.equal(typeof lastDb.onversionchange, 'function');
  lastDb.onversionchange();
  assert.equal(dbCloseCalls, 1);
  // Re-open on next load, then close via store.close().
  await store.load();
  store.close();
  assert.equal(dbCloseCalls, 2);
});
