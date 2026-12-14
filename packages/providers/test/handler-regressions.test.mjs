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
