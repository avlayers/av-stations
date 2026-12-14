import assert from 'node:assert/strict';
import test from 'node:test';
import { createStationsApiHandler, memoryCache } from '../dist/index.js';

function station(id, overrides = {}) {
  return {
    uid: `custom:${id}`, vendor: 'custom', nativeId: id, name: id,
    latitude: 40, longitude: 44, elevationM: null, country: 'AM',
    region: null, timeZone: null, pageUrl: null,
    capabilities: { gustLull: false, temperature: false, conditions: false, history: false },
    samplingWindowSeconds: null, recommendedPollSeconds: 60, locator: {},
    ...overrides,
  };
}

function catalogue(stations) {
  return { schemaVersion: 1, generatedAt: '2026-10-26T12:00:00Z', regions: ['US', 'CA', 'MX', 'AM', 'NZ'], stations };
}

const request = path => new Request(`https://stations.test/api/stations/${path}`);

test('public catalogue strips all private locators and unexpected fields without mutating the source', async () => {
  const secret = 'FAKE_REVIEW_SECRET';
  const original = station('private', {
    locator: { token: secret, password: secret, arbitraryCredential: secret, locationId: 201 },
    privateKey: secret,
  });
  const handler = createStationsApiHandler({ catalogue: catalogue([original]), basePath: '/api/stations' });
  for (const suffix of ['', '?format=geojson']) {
    const response = await handler(request(`catalogue${suffix}`));
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(secret), false);
    if (!suffix) assert.deepEqual(JSON.parse(text).stations[0].locator, {});
  }
  assert.equal(original.locator.token, secret);
  assert.equal(original.locator.locationId, 201);
});

test('near searches filter country and vendor before limit for both catalogue and feed', async () => {
  const stations = [
    station('closest', { uid: 'awc:TEST', vendor: 'awc', nativeId: 'TEST', country: 'US' }),
    station('wrong-country', { latitude: 40.01, country: 'CA' }),
    station('match', { latitude: 40.02, country: 'US' }),
  ];
  const handler = createStationsApiHandler({ catalogue: catalogue(stations), basePath: '/api/stations' });
  for (const route of ['catalogue', 'feed']) {
    const response = await handler(request(`${route}?near=40,44,20&country=US&vendor=custom&limit=1`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.stations.map(station => station.uid ?? station.id), ['custom:match']);
  }
});

test('invalid filters fail closed and repeated station IDs are deduplicated', async () => {
  const handler = createStationsApiHandler({ catalogue: catalogue([station('one')]), basePath: '/api/stations' });
  for (const query of ['country=typo', 'country=', 'vendor=custom,typo', 'vendor=']) {
    assert.equal((await handler(request(`catalogue?${query}`))).status, 400);
  }
  const body = await (await handler(request('feed?ids=custom:one,custom:one'))).json();
  assert.equal(body.stations.length, 1);
  assert.equal((await handler(request('catalogue?country=am&vendor=CUSTOM'))).status, 200);
});

test('catalogue indexes are reused and invalidated for changed revisions or station arrays', async () => {
  let latitudeReads = 0;
  const entry = station('one');
  Object.defineProperty(entry, 'latitude', { get() { latitudeReads += 1; return 40; } });
  let document = catalogue([entry]);
  const handler = createStationsApiHandler({ catalogue: () => document, basePath: '/api/stations' });
  assert.equal((await handler(request('current?station=missing'))).status, 404);
  const initialReads = latitudeReads;
  assert.ok(initialReads > 0);
  assert.equal((await handler(request('current?station=missing'))).status, 404);
  assert.equal(latitudeReads, initialReads);
  document = { ...document, generatedAt: '2026-10-26T13:00:00Z' };
  await handler(request('current?station=missing'));
  assert.ok(latitudeReads > initialReads);
  document = { ...document, stations: [station('replacement', { longitude: 45 })] };
  const body = await (await handler(request('catalogue?bbox=44.9,39.9,45.1,40.1'))).json();
  assert.deepEqual(body.stations.map(station => station.uid), ['custom:replacement']);
});

test('world bounds include catalogue stations away from the antimeridian', async () => {
  const handler = createStationsApiHandler({ catalogue: catalogue([station('one')]), basePath: '/api/stations' });
  const body = await (await handler(request('catalogue?bbox=-180,-90,180,90'))).json();
  assert.deepEqual(body.stations.map(station => station.uid), ['custom:one']);
});

test('aliases resolve consistently for catalogue, current, history and live routes', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([station('canonical', { aliases: ['custom:legacy'] })]),
    basePath: '/api/stations',
  });
  const current = await handler(request('current?station=custom:legacy'));
  assert.equal(current.status, 200);
  assert.equal((await current.json()).station.id, 'custom:canonical');
  const history = await handler(request('history?station=custom:legacy&from=2026-10-25T00:00:00Z&to=2026-10-25T01:00:00Z&period=5'));
  assert.equal((await history.json()).error, 'station has no browsable archive');
  const live = await handler(request('live?station=custom:legacy'));
  assert.equal((await live.json()).error, 'station has no live stream');
});

test('GeoJSON and JSON feeds apply the same history-window validation', async () => {
  const handler = createStationsApiHandler({ catalogue: catalogue([station('one')]), basePath: '/api/stations', maxHistoryHours: 2 });
  for (const suffix of ['', '&format=geojson']) {
    for (const hours of ['3', '0', 'NaN']) {
      const response = await handler(request(`feed?hours=${hours}${suffix}`));
      assert.equal(response.status, 400);
    }
    assert.equal((await handler(request(`feed?hours=1${suffix}`))).status, 200);
  }
});

test('history=0 skips the history fetch and returns a current reading', async () => {
  const latest = JSON.stringify([
    { time: '2026-10-26T22:00:00', speed: 3.4, direction: 'SW', temperature: 8.5 },
  ]);
  const graph = JSON.stringify([
    { time_interval: '2026-10-26T21:45:00', speed: 2.1, direction: 'W' },
    { time_interval: '2026-10-26T22:00:00', speed: 3.4, direction: 'SW' },
  ]);
  const catalogueDoc = catalogue([station('17', {
    uid: 'climatenet:17', vendor: 'climatenet', nativeId: '17', timeZone: 'Asia/Yerevan',
  })]);
  const handlerFor = () => {
    const urls = [];
    const handler = createStationsApiHandler({
      catalogue: catalogueDoc,
      basePath: '/api/stations',
      environment: {
        fetch: async input => {
          const url = String(input instanceof Request ? input.url : input);
          urls.push(url);
          return new Response(url.includes('/graph/') ? graph : latest, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
        cache: memoryCache(),
        logger: () => {},
      },
    });
    return { handler, urls };
  };

  const full = handlerFor();
  const fullBody = await (await full.handler(request('feed?ids=climatenet:17'))).json();
  assert.equal(fullBody.stations[0].status, 'ok');
  assert.equal(fullBody.stations[0].history.points.length, 2);
  assert.equal(full.urls.some(url => url.includes('/graph/')), true);

  const current = handlerFor();
  const currentResponse = await current.handler(request('feed?ids=climatenet:17&history=0'));
  assert.equal(currentResponse.status, 200);
  const currentBody = await currentResponse.json();
  assert.equal(currentBody.stations[0].status, 'ok');
  assert.equal(currentBody.stations[0].reading.windAvgMps, 3.4);
  assert.equal(currentBody.stations[0].history, null);
  assert.equal(current.urls.some(url => url.includes('/latest/')), true);
  assert.equal(current.urls.some(url => url.includes('/graph/')), false);
  assert.equal((await current.handler(request('feed?history=maybe'))).status, 400);
});

test('invalid limits and incomplete near parameters cannot broaden expensive feed requests', async () => {
  for (const value of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createStationsApiHandler({ catalogue: catalogue([]), maxFeedStations: value }));
  }
  const handler = createStationsApiHandler({ catalogue: catalogue([station('one')]) });
  for (const query of ['near=,44,20', 'near=40,,20', 'limit=9007199254740992']) {
    assert.equal((await handler(request(`feed?${query}`))).status, 400);
  }
});

test('the live profile serves a lean, locator-free catalogue', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([station('TEST', {
      uid: 'awc:TEST', vendor: 'awc', nativeId: 'TEST', country: 'US',
      launchContext: { nearestLaunchSlug: 'x', nearestLaunchName: 'X', distanceKm: 1, bearingDeg: 0 },
      landform: 'ridge', tpiM: 12,
      locator: { icaoId: 'TEST' },
    })]),
    basePath: '/api/stations',
  });
  const response = await handler(request('catalogue?profile=live'));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.stations.map(entry => entry.uid), ['awc:TEST']);
  assert.deepEqual(body.stations[0].locator, {});
  assert.equal(body.stations[0].launchContext, undefined);
  assert.equal(body.stations[0].landform, undefined);
  assert.equal(body.stations[0].tpiM, undefined);
});

test('the live profile drops stations whose vendor has no live feed arm', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([station('one')]), // vendor 'custom' has no provider
    basePath: '/api/stations',
  });
  const body = await (await handler(request('catalogue?profile=live'))).json();
  assert.deepEqual(body.stations, []);
});

test('station snapshots skip repeated upstream loads and honour If-None-Match', async () => {
  let fetches = 0;
  const fetchImpl = async input => {
    fetches += 1;
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('aviationweather.gov')) {
      return new Response(JSON.stringify([
        { icaoId: 'KSEA', lat: 47.45, lon: -122.31, obsTime: Math.floor(Date.now() / 1000), wdir: 210, wspd: 12, temp: 14.5, slp: 1016.2 },
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('offline', { status: 502 });
  };
  const handler = createStationsApiHandler({
    catalogue: catalogue([station('KSEA', { uid: 'awc:KSEA', vendor: 'awc', nativeId: 'KSEA', country: 'US' })]),
    basePath: '/api/stations',
    environment: { fetch: fetchImpl, cache: memoryCache(), logger: () => {} },
  });
  const first = await handler(request('feed?ids=awc:KSEA&history=0'));
  assert.equal(first.status, 200);
  assert.ok(fetches > 0);
  assert.equal((await first.clone().json()).stations[0].status, 'ok');
  const etag = first.headers.get('ETag');
  const firstFetches = fetches;

  const second = await handler(request('feed?ids=awc:KSEA&history=0'));
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('X-Feed-Cache'), 'hit');
  assert.equal(fetches, firstFetches, 'a cached feed does not call upstream');

  if (etag) {
    const conditional = await handler(new Request(
      'https://stations.test/api/stations/feed?ids=awc:KSEA&history=0',
      { headers: { 'If-None-Match': etag } },
    ));
    assert.equal(conditional.status, 304);
  }
});

test('toLiveCatalogueDocument keeps every live vendor and never leaks a locator', async () => {
  const { toLiveCatalogueDocument, liveCatalogueVendors } = await import('../dist/index.js');
  const vendors = liveCatalogueVendors();
  const document = catalogue([
    station('TEST', { uid: 'awc:TEST', vendor: 'awc', nativeId: 'TEST', locator: { icaoId: 'TEST' } }),
    station('one'), // custom: no provider, must be dropped
  ]);
  const live = toLiveCatalogueDocument(document);
  assert.deepEqual(live.stations.map(entry => entry.uid), ['awc:TEST']);
  assert.ok(vendors.has('awc'));
  assert.equal(vendors.has('custom'), false);
  for (const entry of live.stations) {
    assert.equal(Object.keys(entry.locator).length, 0);
    assert.equal(entry.launchContext, undefined);
  }
});

test('catalogue profile validation fails closed and keeps filtered live queries filtered', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([
      station('TEST', { uid: 'awc:TEST', vendor: 'awc', nativeId: 'TEST', country: 'US' }),
      station('ONE', { country: 'US' }), // custom vendor: dropped only by the live profile
    ]),
    basePath: '/api/stations',
  });
  assert.equal((await handler(request('catalogue?profile=nope'))).status, 400);
  assert.equal((await handler(request('catalogue?profile=live&country=typo'))).status, 400);

  const filtered = await handler(request('catalogue?profile=live&country=US'));
  assert.equal(filtered.status, 200);
  const body = await filtered.json();
  assert.deepEqual(body.stations.map(entry => entry.uid), ['awc:TEST']);
});

test('a filtered live GeoJSON query returns the lean set, not the full catalogue', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([
      station('TEST', { uid: 'awc:TEST', vendor: 'awc', nativeId: 'TEST', country: 'US' }),
      station('ONE', { country: 'US' }),
    ]),
    basePath: '/api/stations',
  });
  const geojson = await handler(request('catalogue?profile=live&format=geojson'));
  assert.equal(geojson.status, 200);
  const body = await geojson.json();
  assert.equal(body.type, 'FeatureCollection');
  assert.deepEqual(body.features.map(feature => feature.properties.uid), ['awc:TEST']);
});

test('GeoJSON feed emits single-valued CORS and Cache-Control headers, and all routes set nosniff and OPTIONS max-age', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([
      station('1652', { uid: 'holfuy:1652', vendor: 'holfuy', nativeId: '1652', country: 'US' }),
    ]),
    basePath: '/api/stations',
    corsOrigin: '*',
    environment: {
      fetch: async () => new Response('offline', { status: 502 }),
      cache: memoryCache(),
      logger: () => {},
    },
  });

  const geojson = await handler(request('feed?ids=holfuy:1652&format=geojson'));
  assert.equal(geojson.status, 200);
  assert.equal(geojson.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(geojson.headers.get('Cache-Control'), 'no-store');
  assert.equal(geojson.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal((await geojson.json()).type, 'FeatureCollection');

  const jsonFeed = await handler(request('feed?ids=holfuy:1652'));
  assert.equal(jsonFeed.status, 200);
  assert.equal(jsonFeed.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(jsonFeed.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(jsonFeed.headers.get('Cache-Control'), 'no-store');

  const preflight = await handler(new Request('https://stations.test/api/stations/feed', { method: 'OPTIONS' }));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(preflight.headers.get('Access-Control-Max-Age'), '86400');
  assert.equal(preflight.headers.get('X-Content-Type-Options'), 'nosniff');
});

test('catalogue loader rejection returns 503 JSON with CORS, no-store and nosniff headers', async () => {
  const handler = createStationsApiHandler({
    catalogue: async () => { throw new Error('R2 cold-start timeout'); },
    basePath: '/api/stations',
    corsOrigin: 'https://windy.example',
  });
  const response = await handler(request('feed?ids=holfuy:1652'));
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://windy.example');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(await response.json(), { error: 'catalogue unavailable' });

  const head = await handler(new Request('https://stations.test/api/stations/feed?ids=holfuy:1652', { method: 'HEAD' }));
  assert.equal(head.status, 503);
  assert.equal(head.headers.get('Access-Control-Allow-Origin'), 'https://windy.example');
  assert.equal(head.headers.get('Cache-Control'), 'no-store');
  assert.equal(await head.text(), '');
});

test('profile=live filters on launch, landform, and alias ids before projecting lean records', async () => {
  const launchContext = { nearestLaunchSlug: 'am-hatis-300', nearestLaunchName: 'Hatis', distanceKm: 2.1, bearingDeg: 180 };
  const stations = [
    station('17', {
      uid: 'climatenet:17', vendor: 'climatenet', nativeId: '17', country: 'AM',
      launchContext, landform: 'ridge', tpiM: 42, aliases: ['windsmobi:alias-17'],
      locator: { deviceId: '17' },
    }),
    station('UDYZ', {
      uid: 'awc:UDYZ', vendor: 'awc', nativeId: 'UDYZ', country: 'AM',
      launchContext, landform: 'flat', tpiM: -2, aliases: ['windsmobi:alias-udyz'],
      locator: { icaoId: 'UDYZ' },
    }),
    station('offline-custom', {
      uid: 'custom:hatis', vendor: 'custom', nativeId: 'hatis', country: 'AM',
      launchContext, landform: 'ridge', tpiM: 30, aliases: ['windsmobi:alias-custom'],
      locator: {},
    }),
  ];
  const handler = createStationsApiHandler({ catalogue: catalogue(stations), basePath: '/api/stations' });

  for (const query of [
    'launch=am-hatis-300',
    'landform=ridge',
    'ids=windsmobi:alias-17,windsmobi:alias-udyz,windsmobi:alias-custom',
  ]) {
    const full = await (await handler(request(`catalogue?${query}`))).json();
    const live = await (await handler(request(`catalogue?${query}&profile=live`))).json();
    const expectedLiveUids = full.stations.filter(s => s.vendor !== 'custom').map(s => s.uid);
    assert.ok(expectedLiveUids.length > 0, `expected live matches for ${query}`);
    assert.deepEqual(live.stations.map(s => s.uid), expectedLiveUids);
    for (const entry of live.stations) {
      assert.deepEqual(entry.locator, {});
      assert.equal(entry.launchContext, undefined);
      assert.equal(entry.landform, undefined);
      assert.equal(entry.tpiM, undefined);
      assert.equal(entry.aliases, undefined);
    }
  }

  // `limit` with `profile=live` counts live-capable stations rather than dropping after slicing non-live ones.
  const limited = await (await handler(request('catalogue?landform=ridge&profile=live&limit=1'))).json();
  assert.deepEqual(limited.stations.map(s => s.uid), ['climatenet:17']);
});

test('/feed emits X-Feed-Requested, X-Feed-Truncated, and X-Feed-Unknown headers for JSON and GeoJSON', async () => {
  const stations = [
    station('a', { latitude: 40.01, longitude: 44.01 }),
    station('b', { latitude: 40.02, longitude: 44.02 }),
    station('c', { latitude: 40.03, longitude: 44.03 }),
    station('d', { latitude: 40.04, longitude: 44.04 }),
  ];
  const handler = createStationsApiHandler({
    catalogue: catalogue(stations),
    basePath: '/api/stations',
    maxFeedStations: 2,
  });

  // 3 known + 2 unknown (with duplicates), capped to 2 -> requested=5, truncated=1, unknown=2.
  const idsResp = await handler(request('feed?ids=custom:a,custom:b,custom:c,custom:a,custom:missing1,custom:missing2,custom:missing1'));
  assert.equal(idsResp.status, 200);
  assert.equal(idsResp.headers.get('X-Feed-Requested'), '5');
  assert.equal(idsResp.headers.get('X-Feed-Truncated'), '1');
  assert.equal(idsResp.headers.get('X-Feed-Unknown'), '2');
  const exposed = idsResp.headers.get('Access-Control-Expose-Headers') ?? '';
  assert.ok(exposed.includes('X-Feed-Requested'));
  assert.ok(exposed.includes('X-Feed-Truncated'));
  assert.ok(exposed.includes('X-Feed-Unknown'));
  assert.equal((await idsResp.json()).stations.length, 2);

  // Spatial query matching 4 stations with maxFeedStations=2 -> requested=4, truncated=2, unknown=0.
  const bboxResp = await handler(request('feed?bbox=43.9,39.9,44.2,40.2'));
  assert.equal(bboxResp.status, 200);
  assert.equal(bboxResp.headers.get('X-Feed-Requested'), '4');
  assert.equal(bboxResp.headers.get('X-Feed-Truncated'), '2');
  assert.equal(bboxResp.headers.get('X-Feed-Unknown'), '0');

  // Explicit limit below maxFeedStations is not truncated.
  const limitedResp = await handler(request('feed?bbox=43.9,39.9,44.2,40.2&limit=1'));
  assert.equal(limitedResp.status, 200);
  assert.equal(limitedResp.headers.get('X-Feed-Requested'), '1');
  assert.equal(limitedResp.headers.get('X-Feed-Truncated'), '0');
  assert.equal(limitedResp.headers.get('X-Feed-Unknown'), '0');

  // GeoJSON feed preserves the same feed headers.
  const geoResp = await handler(request('feed?ids=custom:a,custom:b,custom:c,custom:missing&format=geojson'));
  assert.equal(geoResp.status, 200);
  assert.equal(geoResp.headers.get('X-Feed-Requested'), '4');
  assert.equal(geoResp.headers.get('X-Feed-Truncated'), '1');
  assert.equal(geoResp.headers.get('X-Feed-Unknown'), '1');
});

test('/feed handles stations with longitude=180 and non-IANA timeZone without meteo config errors', async () => {
  const stations = [
    station('edge', {
      longitude: 180,
      timeZone: 'Not/A_Real_Zone',
    }),
    station('wn1', {
      uid: 'windnerd:wn1', vendor: 'windnerd', nativeId: 'wn1',
      longitude: 180, timeZone: 'Not/A_Real_Zone',
      locator: { stationKey: 'wn1', locationId: 42 },
    }),
    station('12345', {
      uid: 'tempest:12345', vendor: 'tempest', nativeId: '12345',
      longitude: 180, timeZone: 'Not/A_Real_Zone',
      locator: { stationId: 12345 },
    }),
    station('AA:BB:CC:DD:EE:FF', {
      uid: 'ecowitt:AA:BB:CC:DD:EE:FF', vendor: 'ecowitt', nativeId: 'AA:BB:CC:DD:EE:FF',
      elevationM: 200, longitude: 180, timeZone: 'Not/A_Real_Zone',
      locator: { mac: 'AA:BB:CC:DD:EE:FF' },
    }),
    station('campbell-bad-tz', {
      uid: 'campbell:bad-tz', vendor: 'campbell', nativeId: 'bad-tz',
      longitude: 180, timeZone: 'Not/A_Real_Zone',
      locator: { baseUrl: 'https://logger.example/data', source: 'bad-tz' },
    }),
    station('campbell-ok-tz', {
      uid: 'campbell:ok-tz', vendor: 'campbell', nativeId: 'ok-tz',
      longitude: 180, timeZone: 'Pacific/Auckland',
      locator: { baseUrl: 'https://logger.example/data', source: 'ok-tz' },
    }),
  ];
  const handler = createStationsApiHandler({
    catalogue: catalogue(stations),
    basePath: '/api/stations',
    credentials: {
      tempestToken: 'test-token',
      ecowittApplicationKey: 'test-app-key',
      ecowittApiKey: 'test-api-key',
    },
    environment: {
      fetch: async () => new Response('not found', { status: 404 }),
      cache: memoryCache(),
      logger: () => {},
    },
  });
  const ids = stations.map(s => s.uid).join(',');
  const response = await handler(request(`feed?ids=${encodeURIComponent(ids)}`));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.stations.length, stations.length);
  for (const entry of body.stations) {
    assert.equal(entry.longitude, -180, `${entry.id} longitude must normalize to -180`);
    if (entry.id === 'campbell:ok-tz') {
      assert.equal(entry.timeZone, 'Pacific/Auckland');
    } else {
      assert.equal(entry.timeZone, null, `${entry.id} invalid timeZone must null out`);
    }
    if (entry.id === 'campbell:bad-tz') {
      assert.equal(entry.reason, 'not_configured');
    } else if (entry.id !== 'custom:edge') {
      assert.equal(entry.reason, 'upstream_error', `${entry.id} must pass meteo config validation`);
    }
  }
});

test('catalogue country filter accepts any valid ISO-2 country code (e.g. CH, US,NZ) and rejects invalid codes', async () => {
  const handler = createStationsApiHandler({
    catalogue: catalogue([
      station('101', { uid: 'holfuy:101', vendor: 'holfuy', nativeId: '101', country: 'CH', latitude: 46.68, longitude: 7.86 }),
      station('102', { uid: 'holfuy:102', vendor: 'holfuy', nativeId: '102', country: 'FR', latitude: 45.9, longitude: 6.13 }),
      station('103', { uid: 'holfuy:103', vendor: 'holfuy', nativeId: '103', country: 'NZ', latitude: -44.93, longitude: 168.73 }),
      station('104', { uid: 'holfuy:104', vendor: 'holfuy', nativeId: '104', country: 'US', latitude: 47.5, longitude: -122.0 }),
    ]),
    basePath: '/api/stations',
  });

  const chRes = await handler(request('catalogue?country=CH'));
  assert.equal(chRes.status, 200);
  assert.deepEqual((await chRes.json()).stations.map(s => s.uid), ['holfuy:101']);

  const lowerRes = await handler(request('catalogue?country=ch'));
  assert.equal(lowerRes.status, 200);
  assert.deepEqual((await lowerRes.json()).stations.map(s => s.uid), ['holfuy:101']);

  const multiRes = await handler(request('catalogue?country=US,NZ'));
  assert.equal(multiRes.status, 200);
  assert.deepEqual(
    (await multiRes.json()).stations.map(s => s.uid).sort(),
    ['holfuy:103', 'holfuy:104'],
  );

  assert.equal((await handler(request('catalogue?country=USA'))).status, 400);
  assert.equal((await handler(request('catalogue?country=12'))).status, 400);
});

test('primary Synoptic 403 fails over to direct CWOP, NDBC, RAWS, and IEM alternates with accurate sourceLabel and separate caches', async () => {
  const now = new Date('2026-10-26T12:00:00Z');
  const observedIso = '2026-10-26T11:55:00Z';
  const observedMs = Date.parse(observedIso);
  const caps = { gustLull: true, temperature: true, conditions: false, history: false, live: false };

  const stations = [
    station('E5449', {
      uid: 'synoptic:E5449',
      vendor: 'synoptic',
      nativeId: 'E5449',
      name: 'EW5449 Seattle',
      latitude: 47.6,
      longitude: -122.3,
      aliases: ['cwop:EW5449'],
      locator: { stid: 'E5449' },
      alternateSources: [{
        uid: 'cwop:EW5449',
        vendor: 'cwop',
        nativeId: 'EW5449',
        locator: { callsign: 'EW5449' },
        capabilities: caps,
      }],
    }),
    station('NDBC45190', {
      uid: 'synoptic:NDBC45190',
      vendor: 'synoptic',
      nativeId: 'NDBC45190',
      name: 'Buoy 45190',
      latitude: 43.0,
      longitude: -86.2,
      aliases: ['ndbc:45190'],
      locator: { stid: 'NDBC45190' },
      alternateSources: [{
        uid: 'ndbc:45190',
        vendor: 'ndbc',
        nativeId: '45190',
        locator: { stationId: '45190' },
        capabilities: caps,
      }],
    }),
    station('AGLA2', {
      uid: 'synoptic:AGLA2',
      vendor: 'synoptic',
      nativeId: 'AGLA2',
      name: 'Angel Creek RAWS',
      latitude: 65.025,
      longitude: -146.23,
      aliases: ['raws:500742'],
      locator: { stid: 'AGLA2' },
      alternateSources: [{
        uid: 'raws:500742',
        vendor: 'raws',
        nativeId: '500742',
        locator: { wrccId: 'aang', nwsId: 'AGLA2' },
        capabilities: caps,
      }],
    }),
    station('APXA2', {
      uid: 'synoptic:APXA2',
      vendor: 'synoptic',
      nativeId: 'APXA2',
      name: 'Anchor Point',
      latitude: 59.77,
      longitude: -151.85,
      aliases: ['iem:AK_DCP:APXA2'],
      locator: { stid: 'APXA2' },
      alternateSources: [{
        uid: 'iem:AK_DCP:APXA2',
        vendor: 'iem',
        nativeId: 'AK_DCP:APXA2',
        locator: { network: 'AK_DCP', stationId: 'APXA2' },
        capabilities: caps,
      }],
    }),
  ];

  const fetchedUrls = [];
  const mockFetch = async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchedUrls.push(url);
    if (url.includes('api.synopticdata.com')) {
      return new Response(
        JSON.stringify({ SUMMARY: { RESPONSE_CODE: 403, RESPONSE_MESSAGE: 'Token unauthorized' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('findu.com')) {
      return new Response('EW5449>APRS,TCPIP*:@261155z4736.00N/12218.00W_270/010g015t055r000p000h50b10150', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }
    if (url.includes('ndbc.noaa.gov')) {
      return new Response(
        '#STN     LAT      LON  YYYY MM DD hh mm WDIR WSPD   GST WVHT  DPD APD MWD   PRES  PTDY  ATMP  WTMP  DEWP  VIS   TIDE\n' +
        '#text    deg      deg    yr mo dy hr mn degT  m/s   m/s    m  sec sec degT   hPa   hPa  degC  degC  degC  nmi     ft\n' +
        '45190  43.000  -86.200 2026 10 26 11 55  280  6.5   8.0   MM   MM  MM  MM 1015.0    MM  12.0    MM    MM   MM     MM\n',
        { status: 200, headers: { 'Content-Type': 'text/plain' } },
      );
    }
    if (url.includes('services3.arcgis.com')) {
      return new Response(
        JSON.stringify({
          features: [{
            geometry: { x: -146.23, y: 65.025 },
            attributes: {
              StationID: '500742',
              StationName: 'ANGEL CREEK',
              ObservationTime: observedMs,
              WindSpeed: 12,
              WindDirection: 210,
              WindGust: 18,
              AirTemperature: 50,
              Elevation: 1100,
            },
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('mesonet.agron.iastate.edu')) {
      return new Response(
        JSON.stringify({
          data: [{
            station: 'APXA2',
            utc_valid: observedIso,
            sknt: 10,
            drct: 190,
            gust: 14,
            tmpf: 48,
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const handler = createStationsApiHandler({
    catalogue: catalogue(stations),
    basePath: '/api/stations',
    credentials: { synopticToken: 'denied-token' },
    environment: { fetch: mockFetch, cache: memoryCache(), now: () => now, logger: () => {} },
  });

  // 1. Public /catalogue and /catalogue?profile=live strip alternateSources while retaining aliases.
  const pubCat = await (await handler(request('catalogue'))).json();
  for (const s of pubCat.stations) {
    assert.deepEqual(s.locator, {});
    assert.equal(s.alternateSources, undefined);
  }
  const liveCat = await (await handler(request('catalogue?profile=live'))).json();
  for (const s of liveCat.stations) {
    assert.deepEqual(s.locator, {});
    assert.equal(s.alternateSources, undefined);
  }

  // 2. /feed: Synoptic batch 403 fails over all 4 stations to CWOP, NDBC, RAWS, IEM.
  const ids = stations.map(s => s.uid).join(',');
  const feedRes = await handler(request(`feed?ids=${encodeURIComponent(ids)}&history=0`));
  assert.equal(feedRes.status, 200);
  const feed = await feedRes.json();
  assert.equal(feed.stations.length, 4);

  const byId = new Map(feed.stations.map(s => [s.id, s]));
  assert.equal(byId.get('synoptic:E5449').status, 'ok');
  assert.equal(byId.get('synoptic:E5449').sourceLabel, 'CWOP / APRS');
  assert.equal(byId.get('synoptic:NDBC45190').status, 'ok');
  assert.equal(byId.get('synoptic:NDBC45190').sourceLabel, 'NOAA NDBC');
  assert.equal(byId.get('synoptic:AGLA2').status, 'ok');
  assert.equal(byId.get('synoptic:AGLA2').sourceLabel, 'NIFC RAWS');
  assert.equal(byId.get('synoptic:APXA2').status, 'ok');
  assert.equal(byId.get('synoptic:APXA2').sourceLabel, 'IEM / ASOS-DCP');

  // 3. /current also fails over cleanly and serves cached alternate with canonical primary id.
  const currentRes = await handler(request('current?station=synoptic:NDBC45190'));
  assert.equal(currentRes.status, 200);
  const current = await currentRes.json();
  assert.equal(current.station.id, 'synoptic:NDBC45190');
  assert.equal(current.station.status, 'ok');
  assert.equal(current.station.sourceLabel, 'NOAA NDBC');
});

test('fresh + 6-day-stale APRS/CWOP pair fails over and serves the fresh reading', async () => {
  const now = new Date('2026-10-26T12:00:00Z');
  const staleIso = '2026-10-20T12:00:00Z';
  const freshIso = '2026-10-26T11:55:00.000Z';
  const caps = { gustLull: true, temperature: true, conditions: false, history: false, live: false };

  const pairStation = station('E5449', {
    uid: 'synoptic:E5449',
    vendor: 'synoptic',
    nativeId: 'E5449',
    name: 'EW5449 Seattle',
    latitude: 47.6,
    longitude: -122.3,
    aliases: ['synoptic:EW5449'],
    locator: { stid: 'E5449' },
    alternateSources: [{
      uid: 'synoptic:EW5449',
      vendor: 'synoptic',
      nativeId: 'EW5449',
      locator: { stid: 'EW5449' },
      capabilities: caps,
    }],
  });

  const mockFetch = async input => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const stid = (url.searchParams.get('stid') ?? '').toUpperCase();
    if (stid === 'E5449') {
      return new Response(
        JSON.stringify({
          SUMMARY: { RESPONSE_CODE: 1 },
          STATION: [{
            STID: 'E5449',
            OBSERVATIONS: {
              wind_speed_value_1: { value: 1.0, date_time: staleIso },
              wind_direction_value_1: { value: 90, date_time: staleIso },
            },
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (stid === 'EW5449') {
      return new Response(
        JSON.stringify({
          SUMMARY: { RESPONSE_CODE: 1 },
          STATION: [{
            STID: 'EW5449',
            OBSERVATIONS: {
              wind_speed_value_1: { value: 7.4, date_time: freshIso },
              wind_direction_value_1: { value: 265, date_time: freshIso },
            },
          }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const handler = createStationsApiHandler({
    catalogue: catalogue([pairStation]),
    basePath: '/api/stations',
    credentials: { synopticToken: 'valid-token' },
    // Allow 10-day window so the 6-day-stale primary returns status:'ok' with stale observedAt.
    synopticWithinMinutes: 14_400,
    environment: { fetch: mockFetch, cache: memoryCache(), now: () => now, logger: () => {} },
  });

  const feedRes = await handler(request('feed?ids=synoptic:E5449&history=0'));
  assert.equal(feedRes.status, 200);
  const feed = await feedRes.json();
  assert.equal(feed.stations.length, 1);
  assert.equal(feed.stations[0].id, 'synoptic:E5449');
  assert.equal(feed.stations[0].status, 'ok');
  assert.equal(feed.stations[0].reading.observedAt, freshIso);
  assert.equal(feed.stations[0].reading.windAvgMps, 7.4);

  const curRes = await handler(request('current?station=synoptic:E5449'));
  assert.equal(curRes.status, 200);
  const cur = await curRes.json();
  assert.equal(cur.station.id, 'synoptic:E5449');
  assert.equal(cur.station.status, 'ok');
  assert.equal(cur.station.reading.observedAt, freshIso);
});

test('revision-bound cursor pagination traverses full filtered sets deterministically and rejects revision mismatches with 409', async () => {
  const stations = Array.from({ length: 7 }, (_, idx) =>
    station(`us-${idx}`, {
      uid: `awc:K${String(idx).padStart(3, '0')}`,
      vendor: 'awc',
      nativeId: `K${String(idx).padStart(3, '0')}`,
      country: 'US',
      latitude: 40 + idx * 0.1,
      longitude: -120,
    }),
  );
  let doc = catalogue(stations);
  const handler = createStationsApiHandler({ catalogue: () => doc, basePath: '/api/stations' });

  // Unpaginated request preserves full-set response without pagination metadata.
  const fullResp = await handler(request('catalogue?country=US'));
  assert.equal(fullResp.status, 200);
  const fullBody = await fullResp.json();
  assert.equal(fullBody.stations.length, 7);
  assert.equal(fullBody.pagination, undefined);
  assert.equal(fullResp.headers.get('X-Catalogue-Next-Cursor'), null);

  // JSON pagination traversal.
  const visitedJson = [];
  let cursor = null;
  let pages = 0;
  do {
    const query = cursor ? `catalogue?country=US&limit=3&cursor=${encodeURIComponent(cursor)}` : 'catalogue?country=US&limit=3';
    const resp = await handler(request(query));
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('X-Station-Catalogue-Revision'), doc.generatedAt);
    assert.equal(resp.headers.get('X-Catalogue-Total'), '7');
    const body = await resp.json();
    assert.equal(body.pagination.revision, doc.generatedAt);
    assert.equal(body.pagination.total, 7);
    assert.equal(body.pagination.limit, 3);
    assert.equal(body.pagination.offset, pages * 3);
    visitedJson.push(...body.stations.map(s => s.uid));
    cursor = body.pagination.nextCursor;
    assert.equal(resp.headers.get('X-Catalogue-Next-Cursor'), cursor);
    pages += 1;
  } while (cursor !== null);
  assert.equal(pages, 3);
  assert.deepEqual(visitedJson, stations.map(s => s.uid));

  // GeoJSON pagination traversal.
  const visitedGeo = [];
  let geoCursor = null;
  do {
    const query = geoCursor
      ? `catalogue?country=US&format=geojson&limit=2&cursor=${encodeURIComponent(geoCursor)}`
      : 'catalogue?country=US&format=geojson&limit=2';
    const resp = await handler(request(query));
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('Content-Type'), 'application/geo+json; charset=utf-8');
    const body = await resp.json();
    assert.equal(body.type, 'FeatureCollection');
    visitedGeo.push(...body.features.map(f => f.properties.uid));
    geoCursor = body.pagination.nextCursor;
  } while (geoCursor !== null);
  assert.deepEqual(visitedGeo, stations.map(s => s.uid));

  // Malformed cursors fail closed with 400.
  for (const bad of ['', 'not-valid!!!', 'e30']) {
    const resp = await handler(request(`catalogue?country=US&limit=2&cursor=${encodeURIComponent(bad)}`));
    assert.equal(resp.status, 400);
  }

  // Revision switch mid-traversal returns 409 with reset instructions.
  const firstPage = await (await handler(request('catalogue?country=US&limit=2'))).json();
  assert.ok(firstPage.pagination.nextCursor);
  doc = { ...doc, generatedAt: '2026-10-27T00:00:00Z' };
  const conflict = await handler(
    request(`catalogue?country=US&limit=2&cursor=${encodeURIComponent(firstPage.pagination.nextCursor)}`),
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.headers.get('Cache-Control'), 'no-store');
  assert.equal(conflict.headers.get('X-Station-Catalogue-Revision'), '2026-10-27T00:00:00Z');
  const conflictBody = await conflict.json();
  assert.equal(conflictBody.code, 'CATALOGUE_REVISION_MISMATCH');
  assert.equal(conflictBody.cursorRevision, '2026-10-26T12:00:00Z');
  assert.equal(conflictBody.currentRevision, '2026-10-27T00:00:00Z');
  assert.match(conflictBody.action, /without the cursor/i);
});

test('maxMemoizedCatalogueStations caps in-memory byte memoization while preserving ETag and HEAD behavior', async () => {
  for (const bad of [-1, 1.5, Number.NaN, Infinity]) {
    assert.throws(() =>
      createStationsApiHandler({ catalogue: catalogue([]), maxMemoizedCatalogueStations: bad }),
    );
  }

  const stations = [
    station('1', { uid: 'awc:K001', vendor: 'awc', nativeId: 'K001', country: 'US', locator: { icaoId: 'K001' } }),
    station('2', { uid: 'awc:K002', vendor: 'awc', nativeId: 'K002', country: 'US', locator: { icaoId: 'K002' } }),
  ];
  const handler = createStationsApiHandler({
    catalogue: catalogue(stations),
    basePath: '/api/stations',
    maxMemoizedCatalogueStations: 0,
  });

  const geo = await handler(request('catalogue?format=geojson'));
  assert.equal(geo.status, 200);
  assert.equal(geo.headers.get('Content-Type'), 'application/geo+json; charset=utf-8');
  const etag = geo.headers.get('ETag');
  assert.ok(etag);
  const geoBody = await geo.json();
  assert.equal(geoBody.type, 'FeatureCollection');
  assert.equal(geoBody.features.length, 2);

  const notModified = await handler(
    new Request('https://stations.test/api/stations/catalogue?format=geojson', {
      headers: { 'If-None-Match': etag },
    }),
  );
  assert.equal(notModified.status, 304);

  const head = await handler(
    new Request('https://stations.test/api/stations/catalogue?format=geojson', { method: 'HEAD' }),
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');

  const liveJson = await handler(request('catalogue?profile=live'));
  assert.equal(liveJson.status, 200);
  assert.equal((await liveJson.json()).stations.length, 2);
});

test('streaming GeoJSON keeps peak heap delta <15 MiB on a 47,000-station snapshot under concurrent requests', async () => {
  const { setFlagsFromString } = await import('node:v8');
  const { runInNewContext } = await import('node:vm');
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc');

  const TOTAL = 47_000;
  const stations = Array.from({ length: TOTAL }, (_, idx) =>
    station(`s${idx}`, {
      uid: `awc:S${idx}`,
      vendor: 'awc',
      nativeId: `S${idx}`,
      name: `Station ${idx}`,
      country: 'US',
      region: 'WA',
      latitude: 45 + (idx % 100) * 0.01,
      longitude: -122 + (idx % 100) * 0.01,
      elevationM: 100 + (idx % 500),
      locator: { icaoId: `S${idx}` },
    }),
  );
  const doc = catalogue(stations);
  const handler = createStationsApiHandler({
    catalogue: doc,
    basePath: '/api/stations',
    maxMemoizedCatalogueStations: 5_000,
  });

  // Warm up the spatial index once so baseline excludes index construction.
  const warmup = await handler(request('catalogue?country=US&limit=1'));
  assert.equal(warmup.status, 200);
  await warmup.text();

  let peakLiveHeap = 0;
  const drainStream = async response => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'application/geo+json; charset=utf-8');
    const reader = response.body.getReader();
    let totalBytes = 0;
    let chunks = 0;
    let firstChunk = '';
    let lastChunk = '';
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      chunks += 1;
      if (chunks === 1) firstChunk = decoder.decode(value);
      lastChunk = decoder.decode(value);
      if (chunks % 25 === 0) {
        gc();
        const current = process.memoryUsage().heapUsed;
        if (current > peakLiveHeap) peakLiveHeap = current;
      }
    }
    return { totalBytes, chunks, firstChunk, lastChunk };
  };

  gc();
  const baselineHeap = process.memoryUsage().heapUsed;
  peakLiveHeap = baselineHeap;

  const results = await Promise.all([
    handler(request('catalogue?country=US&format=geojson')).then(drainStream),
    handler(request('catalogue?profile=live&format=geojson')).then(drainStream),
    handler(request('catalogue?format=geojson')).then(drainStream),
    handler(request('catalogue?country=US&format=geojson')).then(drainStream),
  ]);

  gc();
  const afterHeap = process.memoryUsage().heapUsed;
  const peakDeltaMiB = (peakLiveHeap - baselineHeap) / (1024 * 1024);
  const retainedDeltaMiB = (afterHeap - baselineHeap) / (1024 * 1024);
  for (const res of results) {
    assert.ok(res.chunks > 10, `expected batched streaming chunks, got ${res.chunks}`);
    assert.ok(res.totalBytes > 10_000_000, `expected full 47k GeoJSON payload, got ${res.totalBytes} bytes`);
    assert.ok(res.firstChunk.startsWith('{"type":"FeatureCollection","generatedAt":"2026-10-26T12:00:00Z","features":['));
    assert.ok(res.lastChunk.endsWith(']}'));
  }
  assert.ok(
    peakDeltaMiB < 15,
    `expected peak live heap delta < 15 MiB under 4 concurrent 47k GeoJSON streams, got ${peakDeltaMiB.toFixed(2)} MiB`,
  );
  assert.ok(
    retainedDeltaMiB < 5,
    `expected retained heap delta < 5 MiB after 4 concurrent 47k GeoJSON streams, got ${retainedDeltaMiB.toFixed(2)} MiB`,
  );
});

test('multi-origin CORS allowlist echoes allowed origins, supports localhost wildcards, and rejects disallowed origins across routes', async () => {
  const allowlist = [
    'https://www.windmark.app',
    'https://windy-av-preview.pages.dev',
    'https://www.windy.com',
    'https://app.windy.com',
    'http://localhost:*',
    'http://127.0.0.1:*',
  ].join(',');
  const handler = createStationsApiHandler({
    catalogue: catalogue([
      station('1652', { uid: 'holfuy:1652', vendor: 'holfuy', nativeId: '1652', country: 'US' }),
    ]),
    basePath: '/api/stations',
    corsOrigin: allowlist,
    environment: {
      fetch: async () => new Response('offline', { status: 502 }),
      cache: memoryCache(),
      logger: () => {},
    },
  });

  for (const origin of [
    'https://www.windmark.app',
    'https://windy-av-preview.pages.dev',
    'https://www.windy.com',
    'https://app.windy.com',
    'http://localhost:5173',
    'http://localhost',
    'http://127.0.0.1:8787',
  ]) {
    const preflight = await handler(new Request('https://stations.test/api/stations/feed', {
      method: 'OPTIONS',
      headers: { Origin: origin },
    }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(preflight.headers.get('Vary'), 'Origin');

    const feed = await handler(new Request('https://stations.test/api/stations/feed?ids=holfuy:1652&format=geojson', {
      headers: { Origin: origin },
    }));
    assert.equal(feed.status, 200);
    assert.equal(feed.headers.get('Access-Control-Allow-Origin'), origin);
    assert.equal(feed.headers.get('Vary'), 'Origin');
  }

  for (const denied of [
    'https://evil.example',
    'https://www.windy.com.evil.example',
    'http://localhost.evil.example:3000',
    'https://localhost:3000',
    'http://127.0.0.1.evil.example:8787',
  ]) {
    const res = await handler(new Request('https://stations.test/api/stations/catalogue', {
      headers: { Origin: denied },
    }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, `must reject ${denied}`);
    assert.equal(res.headers.get('Vary'), 'Origin');
    assert.equal(res.headers.get('Access-Control-Expose-Headers'), 'Age, ETag');
  }

  const noOrigin = await handler(request('catalogue'));
  assert.equal(noOrigin.status, 200);
  assert.equal(noOrigin.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(noOrigin.headers.get('Vary'), 'Origin');
});
