import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SYNOPTIC_WITHIN_MINUTES,
  createProviderFetch,
  createStationsApiHandler,
  loadSynopticStation,
  memoryCache,
} from '../dist/index.js';

const NOW_ISO = '2026-12-14T12:00:00Z';
const NOW_MS = Date.parse(NOW_ISO);
const RECENT_ISO = '2026-12-14T11:45:00Z';
const RECENT_EPOCH_SEC = Math.floor(Date.parse(RECENT_ISO) / 1000);
const STALE_12_DAYS_ISO = '2026-12-02T11:45:00Z';

function makeStation(vendor, nativeId, index = 0) {
  return {
    uid: `${vendor}:${nativeId}`,
    vendor,
    nativeId,
    name: `${vendor.toUpperCase()} ${nativeId}`,
    latitude: 45 + index * 0.01,
    longitude: -122 - index * 0.01,
    elevationM: 100,
    country: 'US',
    region: 'WA',
    timeZone: 'America/Los_Angeles',
    pageUrl: null,
    capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
    samplingWindowSeconds: 300,
    recommendedPollSeconds: 120,
    locator: vendor === 'awc' ? { icaoId: nativeId } : { stid: nativeId },
  };
}

function makeCatalogue(stations) {
  return {
    schemaVersion: 1,
    generatedAt: NOW_ISO,
    regions: ['US'],
    stations,
  };
}

function makeAwcStations(count) {
  return Array.from({ length: count }, (_, i) =>
    makeStation('awc', `K${String(i + 1).padStart(3, '0')}`, i),
  );
}

function makeSynopticStations(count) {
  return Array.from({ length: count }, (_, i) =>
    makeStation('synoptic', `C${String(5700 + i)}`, i),
  );
}

function makeAwcRow(icaoId) {
  return {
    icaoId,
    lat: 47.45,
    lon: -122.31,
    elev: 130,
    obsTime: RECENT_EPOCH_SEC,
    wdir: 210,
    wspd: 10,
    wgst: 14,
    temp: 12,
    dewp: 8,
    slp: 1015,
  };
}

function makeSynopticRow(stid, dateTime = RECENT_ISO) {
  return {
    STID: stid,
    NAME: `Station ${stid}`,
    LATITUDE: '47.45',
    LONGITUDE: '-122.31',
    OBSERVATIONS: {
      wind_speed_value_1: { value: 6.2, date_time: dateTime },
      wind_direction_value_1: { value: 225, date_time: dateTime },
      air_temp_value_1: { value: 11.5, date_time: dateTime },
    },
  };
}

function fastFetch(impl) {
  return createProviderFetch({
    minIntervalMs: 0,
    baseDelayMs: 0,
    maxAttempts: 1,
    fetch: impl,
  });
}

test('30-ID AWC feed receiving HTTP 403 makes 1 upstream request (not 31)', async () => {
  const stations = makeAwcStations(30);
  const requestedUrls = [];
  const handler = createStationsApiHandler({
    catalogue: makeCatalogue(stations),
    basePath: '/api/stations',
    maxFeedStations: 30,
    environment: {
      now: () => new Date(NOW_MS),
      cache: memoryCache(),
      logger: () => {},
      fetch: fastFetch(async input => {
        requestedUrls.push(String(input instanceof Request ? input.url : input));
        return new Response('Forbidden', { status: 403 });
      }),
    },
  });

  const ids = stations.map(s => s.uid).join(',');
  const response = await handler(new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(requestedUrls.length, 1, 'expected exactly 1 batch upstream request on 403');
  assert.equal(body.stations.length, 30);
  assert.ok(body.stations.every(s => s.status === 'unavailable' && s.reason === 'upstream_error'));
});

test('30-ID Synoptic feed receiving HTTP 403, 401, 429, or 200 auth-denied summary makes 1 upstream request', async () => {
  const cases = [
    { label: 'HTTP 403', response: () => new Response('Forbidden', { status: 403 }), expectedReason: 'upstream_error' },
    { label: 'HTTP 401', response: () => new Response('Unauthorized', { status: 401 }), expectedReason: 'upstream_error' },
    { label: 'HTTP 429', response: () => new Response('Rate limited', { status: 429 }), expectedReason: 'rate_limited' },
    {
      label: 'HTTP 200 SUMMARY 401',
      response: () =>
        new Response(
          JSON.stringify({ SUMMARY: { RESPONSE_CODE: 401, RESPONSE_MESSAGE: 'Invalid token' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      expectedReason: 'upstream_error',
    },
  ];

  for (const tc of cases) {
    const stations = makeSynopticStations(30);
    const requestedUrls = [];
    const handler = createStationsApiHandler({
      catalogue: makeCatalogue(stations),
      credentials: { synopticToken: 'test-synoptic-token' },
      basePath: '/api/stations',
      maxFeedStations: 30,
      environment: {
        now: () => new Date(NOW_MS),
        cache: memoryCache(),
        logger: () => {},
        fetch: fastFetch(async input => {
          requestedUrls.push(String(input instanceof Request ? input.url : input));
          return tc.response();
        }),
      },
    });

    const ids = stations.map(s => s.uid).join(',');
    const response = await handler(new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`));
    assert.equal(response.status, 200, tc.label);
    const body = await response.json();
    assert.equal(requestedUrls.length, 1, `${tc.label}: expected 1 upstream request`);
    assert.equal(body.stations.length, 30, tc.label);
    assert.ok(
      body.stations.every(s => s.status === 'unavailable' && s.reason === tc.expectedReason),
      `${tc.label}: expected all 30 stations unavailable with reason ${tc.expectedReason}`,
    );
  }
});

test('30-ID healthy AWC batch with failing cache.put still returns all 30 ok readings from 1 upstream request', async () => {
  const stations = makeAwcStations(30);
  const requestedUrls = [];
  const waitUntilTasks = [];
  const failingCache = {
    async get() {
      return null;
    },
    async put() {
      throw new Error('simulated cache write failure');
    },
  };

  const handler = createStationsApiHandler({
    catalogue: makeCatalogue(stations),
    basePath: '/api/stations',
    maxFeedStations: 30,
    environment: {
      now: () => new Date(NOW_MS),
      cache: failingCache,
      logger: () => {},
      fetch: fastFetch(async input => {
        requestedUrls.push(String(input instanceof Request ? input.url : input));
        return new Response(JSON.stringify(stations.map(s => makeAwcRow(s.nativeId))), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    },
  });

  const ids = stations.map(s => s.uid).join(',');
  const response = await handler(
    new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`),
    { waitUntil: task => waitUntilTasks.push(task) },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(requestedUrls.length, 1, 'expected exactly 1 upstream batch request');
  assert.equal(body.stations.length, 30);
  assert.ok(body.stations.every(s => s.status === 'ok' && s.reading.windAvgMps > 0));
  assert.ok(waitUntilTasks.length > 0, 'expected async cache persistence via waitUntil');
  await Promise.allSettled(waitUntilTasks);
});

test('30-ID healthy Synoptic batch with timing-out cache.put still returns all 30 ok readings from 1 upstream request', async () => {
  const stations = makeSynopticStations(30);
  const requestedUrls = [];
  const stallingCache = {
    async get() {
      return null;
    },
    put() {
      return new Promise(() => {}); // Never resolves; hits 100ms cacheTimeoutMs deadline
    },
  };

  const handler = createStationsApiHandler({
    catalogue: makeCatalogue(stations),
    credentials: { synopticToken: 'test-synoptic-token' },
    basePath: '/api/stations',
    maxFeedStations: 30,
    cachePolicy: { cacheTimeoutMs: 15 },
    environment: {
      now: () => new Date(NOW_MS),
      cache: stallingCache,
      logger: () => {},
      fetch: fastFetch(async input => {
        requestedUrls.push(String(input instanceof Request ? input.url : input));
        return new Response(
          JSON.stringify({
            SUMMARY: { RESPONSE_CODE: 1 },
            STATION: stations.map(s => makeSynopticRow(s.nativeId)),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    },
  });

  const ids = stations.map(s => s.uid).join(',');
  const response = await handler(new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(requestedUrls.length, 1, 'expected exactly 1 upstream batch request');
  assert.equal(body.stations.length, 30);
  assert.ok(body.stations.every(s => s.status === 'ok' && s.reading.windAvgMps === 6.2));
});

test('stations omitted from a valid 200 batch response do not trigger individual re-fetches', async () => {
  const awcStations = makeAwcStations(10);
  const awcUrls = [];
  const awcHandler = createStationsApiHandler({
    catalogue: makeCatalogue(awcStations),
    basePath: '/api/stations',
    environment: {
      now: () => new Date(NOW_MS),
      cache: memoryCache(),
      logger: () => {},
      fetch: fastFetch(async input => {
        awcUrls.push(String(input instanceof Request ? input.url : input));
        // Return only the first 7 stations; omit the last 3
        return new Response(
          JSON.stringify(awcStations.slice(0, 7).map(s => makeAwcRow(s.nativeId))),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    },
  });

  const awcRes = await awcHandler(
    new Request(`https://stations.test/api/stations/feed?ids=${awcStations.map(s => s.uid).join(',')}&history=0`),
  );
  const awcBody = await awcRes.json();
  assert.equal(awcUrls.length, 1, 'AWC must not re-fetch omitted stations individually');
  assert.equal(awcBody.stations.filter(s => s.status === 'ok').length, 7);
  assert.equal(awcBody.stations.filter(s => s.status === 'unavailable').length, 3);

  const synStations = makeSynopticStations(10);
  const synUrls = [];
  const synHandler = createStationsApiHandler({
    catalogue: makeCatalogue(synStations),
    credentials: { synopticToken: 'test-synoptic-token' },
    basePath: '/api/stations',
    environment: {
      now: () => new Date(NOW_MS),
      cache: memoryCache(),
      logger: () => {},
      fetch: fastFetch(async input => {
        synUrls.push(String(input instanceof Request ? input.url : input));
        return new Response(
          JSON.stringify({
            SUMMARY: { RESPONSE_CODE: 1 },
            STATION: synStations.slice(0, 6).map(s => makeSynopticRow(s.nativeId)),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    },
  });

  const synRes = await synHandler(
    new Request(`https://stations.test/api/stations/feed?ids=${synStations.map(s => s.uid).join(',')}&history=0`),
  );
  const synBody = await synRes.json();
  assert.equal(synUrls.length, 1, 'Synoptic must not re-fetch omitted stations individually');
  assert.equal(synBody.stations.filter(s => s.status === 'ok').length, 6);
  assert.equal(synBody.stations.filter(s => s.status === 'unavailable').length, 4);
});

test('Synoptic current-mode requests include within= and reject multi-day-old observations', async () => {
  const station = makeStation('synoptic', 'C5741');
  const requestedUrls = [];
  const env = {
    now: () => new Date(NOW_MS),
    cache: memoryCache(),
    logger: () => {},
    fetch: fastFetch(async input => {
      requestedUrls.push(new URL(String(input instanceof Request ? input.url : input)));
      return new Response(
        JSON.stringify({
          SUMMARY: { RESPONSE_CODE: 1 },
          STATION: [makeSynopticRow('C5741', STALE_12_DAYS_ISO)],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }),
  };

  const staleLoaded = await loadSynopticStation(
    { station, token: 'test-synoptic-token' },
    { environment: env, mode: 'current' },
  );
  assert.equal(requestedUrls.length, 1);
  assert.equal(requestedUrls[0].searchParams.get('within'), String(DEFAULT_SYNOPTIC_WITHIN_MINUTES));
  assert.equal(staleLoaded.status, 'unavailable', '12-day-old Synoptic reading must not be ok');

  // Batch feed with custom synopticWithinMinutes also passes within= and rejects stale readings
  const pair = [makeStation('synoptic', 'C5741', 0), makeStation('synoptic', 'C5742', 1)];
  const batchUrls = [];
  const handler = createStationsApiHandler({
    catalogue: makeCatalogue(pair),
    credentials: { synopticToken: 'test-synoptic-token' },
    basePath: '/api/stations',
    synopticWithinMinutes: 90,
    environment: {
      now: () => new Date(NOW_MS),
      cache: memoryCache(),
      logger: () => {},
      fetch: fastFetch(async input => {
        batchUrls.push(new URL(String(input instanceof Request ? input.url : input)));
        return new Response(
          JSON.stringify({
            SUMMARY: { RESPONSE_CODE: 1 },
            STATION: [
              makeSynopticRow('C5741', STALE_12_DAYS_ISO),
              makeSynopticRow('C5742', RECENT_ISO),
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    },
  });

  const res = await handler(
    new Request('https://stations.test/api/stations/feed?ids=synoptic:C5741,synoptic:C5742&history=0'),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(batchUrls.length, 1);
  assert.equal(batchUrls[0].searchParams.get('within'), '90');
  const byId = new Map(body.stations.map(s => [s.id, s]));
  assert.equal(byId.get('synoptic:C5741').status, 'unavailable');
  assert.equal(byId.get('synoptic:C5742').status, 'ok');
});

test('mixed-case nativeId normalizes on reads/writes and batch cache keys are hashed', async () => {
  const stations = [
    makeStation('synoptic', 'c5741', 0),
    makeStation('synoptic', ' c5742 ', 1),
    makeStation('synoptic', 'C5743', 2),
  ];
  const inner = memoryCache();
  const seenKeys = [];
  const spyCache = {
    async get(key) {
      seenKeys.push(key);
      return inner.get(key);
    },
    async put(key, value, ttl) {
      seenKeys.push(key);
      return inner.put(key, value, ttl);
    },
  };
  let fetches = 0;
  const waitUntilTasks = [];
  const handler = createStationsApiHandler({
    catalogue: makeCatalogue(stations),
    credentials: { synopticToken: 'test-synoptic-token' },
    basePath: '/api/stations',
    cachePolicy: { freshSeconds: 0, maxAgeSeconds: 0 },
    environment: {
      now: () => new Date(NOW_MS),
      cache: spyCache,
      logger: () => {},
      fetch: fastFetch(async () => {
        fetches += 1;
        return new Response(
          JSON.stringify({
            SUMMARY: { RESPONSE_CODE: 1 },
            STATION: [
              makeSynopticRow('C5741', RECENT_ISO),
              makeSynopticRow('C5742', RECENT_ISO),
              makeSynopticRow('C5743', RECENT_ISO),
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    },
  });

  const ids = encodeURIComponent(stations.map(s => s.uid).join(','));
  const first = await handler(
    new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`),
    { waitUntil: task => waitUntilTasks.push(task) },
  );
  assert.equal(first.status, 200);
  assert.equal(fetches, 1);
  const firstBody = await first.json();
  assert.ok(firstBody.stations.every(s => s.status === 'ok'));
  await Promise.all(waitUntilTasks);

  // Batch cache key must use SHA-256 hash, never raw comma-joined IDs
  const batchKeys = seenKeys.filter(k => k.includes('synoptic/latest/batch/'));
  assert.ok(batchKeys.length > 0, 'expected a Synoptic batch cache key');
  for (const key of batchKeys) {
    assert.equal(key.includes('C5741,C5742'), false, `batch key must be hashed, got ${key}`);
    assert.match(key, /\/[0-9a-f]{64}$/);
  }

  // Second request (even with stationCache disabled) hits per-station normalized keys with 0 new fetches
  const second = await handler(
    new Request(`https://stations.test/api/stations/feed?ids=${ids}&history=0`),
  );
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.ok(secondBody.stations.every(s => s.status === 'ok'));
  assert.equal(fetches, 1, 'mixed-case nativeId should hit normalized per-station cache entries');
});
