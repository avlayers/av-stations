import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CATALOGUE_SCHEMA_VERSION,
  assertMapSnapshotMatchesDirectory,
  decodeMapDirectory,
  decodeMapSnapshot,
} from '@stations/contracts';
import {
  assembleMapSnapshot,
  buildMapDirectoryForCatalogue,
  memoryCache,
} from '../dist/index.js';

function makeCatalogue() {
  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt: '2026-10-27T00:00:00.000Z',
    regions: ['US', 'CA', 'NZ'],
    stations: [
      {
        uid: 'awc:KSEA',
        vendor: 'awc',
        nativeId: 'KSEA',
        name: 'Seattle-Tacoma International',
        shortName: 'KSEA',
        latitude: 47.449,
        longitude: -122.309,
        elevationM: 132,
        country: 'US',
        region: 'WA',
        timeZone: 'America/Los_Angeles',
        pageUrl: null,
        capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
        samplingWindowSeconds: 120,
        recommendedPollSeconds: 120,
        category: 'synoptic',
        place: 'airport',
        landform: 'flat',
        locator: { icaoId: 'KSEA' },
      },
      {
        uid: 'ndbc:46041',
        vendor: 'ndbc',
        nativeId: '46041',
        name: 'Cape Elizabeth',
        latitude: 47.353,
        longitude: -124.731,
        elevationM: 0,
        country: 'US',
        region: 'WA',
        timeZone: null,
        pageUrl: null,
        capabilities: { gustLull: true, temperature: true, conditions: true, history: true },
        samplingWindowSeconds: 480,
        recommendedPollSeconds: 180,
        category: 'marine',
        locator: { stationId: '46041' },
      },
      {
        uid: 'holfuy:1652',
        vendor: 'holfuy',
        nativeId: '1652',
        name: 'Annecy Forclaz',
        shortName: 'Forclaz',
        latitude: 45.806,
        longitude: 6.246,
        elevationM: 1250,
        country: 'FR',
        region: null,
        timeZone: 'Europe/Paris',
        pageUrl: null,
        capabilities: { gustLull: true, temperature: true, conditions: false, history: false },
        samplingWindowSeconds: 60,
        recommendedPollSeconds: 60,
        category: 'freeflight',
        landform: 'ridge',
        locator: { stationId: 1652 },
      },
      {
        uid: 'synoptic:FLAT1',
        vendor: 'synoptic',
        nativeId: 'FLAT1',
        name: 'Flatland Synoptic',
        latitude: 40.0,
        longitude: -105.0,
        elevationM: 1600,
        country: 'US',
        region: 'CO',
        timeZone: 'America/Denver',
        pageUrl: null,
        capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
        samplingWindowSeconds: 300,
        recommendedPollSeconds: 120,
        category: 'synoptic',
        locator: { stid: 'FLAT1' },
      },
    ],
  };
}

test('assembleMapSnapshot gathers bulk endpoints within subrequest budget and matches directory revisions', async () => {
  const catalogue = makeCatalogue();
  const nowIso = '2026-10-27T12:10:00.000Z';
  const nowMs = Date.parse(nowIso);
  const obs5MinAgo = new Date(nowMs - 5 * 60_000);
  const requests = [];

  const mockFetch = async input => {
    const url = String(input);
    requests.push(url);

    if (url.includes('ndbc.noaa.gov/data/latest_obs/latest_obs.txt')) {
      return new Response(
        '#STN LAT LON YYYY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES PTDY ATMP WTMP DEWP VIS TIDE\n' +
        '46041 47.353 -124.731 2026 10 27 12 05 240 8.5 11.0 MM MM MM MM 1015.2 MM 12.1 MM 9.0 MM MM\n',
        { status: 200 },
      );
    }
    if (url.includes('aviationweather.gov/api/data/metar')) {
      return new Response(
        JSON.stringify([{
          icaoId: 'KSEA',
          name: 'Seattle-Tacoma',
          lat: 47.449,
          lon: -122.309,
          elev: 132,
          obsTime: Math.floor(obs5MinAgo.getTime() / 1000),
          wdir: 200,
          wspd: 10,
          wgst: 16,
          temp: 14,
          dewp: 8,
          slp: 1016,
        }]),
        { status: 200 },
      );
    }
    if (url.includes('api.holfuy.com/live/')) {
      return new Response(
        JSON.stringify({
          measurements: [{
            stationId: 1652,
            dateTime: '2026-10-27 12:08:00',
            wind: { speed: 6.0, gust: 9.0, min: 3.5, direction: 310, unit: 'm/s' },
            temperature: 10.2,
          }],
        }),
        { status: 200 },
      );
    }
    if (url.includes('api.synopticdata.com/v2/stations/latest')) {
      assert.ok(url.includes('within=180'), 'Synoptic bulk query must bound recency with within=180');
      return new Response(
        JSON.stringify({
          SUMMARY: { RESPONSE_CODE: 1, RESPONSE_MESSAGE: 'OK' },
          STATION: [{
            STID: 'FLAT1',
            NAME: 'Flatland Synoptic',
            LATITUDE: '40.0',
            LONGITUDE: '-105.0',
            ELEVATION: '5249',
            OBSERVATIONS: {
              wind_speed_value_1: { value: 4.0, date_time: '2026-10-27T11:50:00Z' },
              wind_direction_value_1: { value: 180, date_time: '2026-10-27T11:50:00Z' },
              air_temp_value_1: { value: 16.0, date_time: '2026-10-27T11:50:00Z' },
            },
          }],
        }),
        { status: 200 },
      );
    }
    return new Response('unexpected', { status: 404 });
  };

  const dirDefault = decodeMapDirectory(buildMapDirectoryForCatalogue(catalogue, 'default').bytes);
  const dirAll = decodeMapDirectory(buildMapDirectoryForCatalogue(catalogue, 'all').bytes);

  const assembled = await assembleMapSnapshot({
    catalogue,
    credentials: { synopticToken: 'syn-token', holfuyApiKey: 'holfuy-key' },
    environment: {
      fetch: mockFetch,
      cache: memoryCache(),
      now: () => new Date(nowMs),
      logger: () => {},
    },
  });

  assert.equal(assembled.stats.failedVendors.length, 0);
  assert.ok(assembled.stats.subrequests <= 15, `expected bounded subrequests, got ${assembled.stats.subrequests}`);

  const snapDefault = decodeMapSnapshot(assembled.scopes.default.bytes);
  const snapAll = decodeMapSnapshot(assembled.scopes.all.bytes);

  assert.doesNotThrow(() => assertMapSnapshotMatchesDirectory(dirDefault, snapDefault));
  assert.doesNotThrow(() => assertMapSnapshotMatchesDirectory(dirAll, snapAll));

  // Default scope has 3 stations (awc:KSEA, holfuy:1652, ndbc:46041); all has 4 (+ synoptic:FLAT1)
  assert.equal(dirDefault.stationCount, 3);
  assert.equal(snapDefault.recordCount, 3);
  assert.equal(dirAll.stationCount, 4);
  assert.equal(snapAll.recordCount, 4);

  // Verify Holfuy reading freshness (2 min old freeflight -> live)
  const holfuyIndex = dirDefault.uids.indexOf('holfuy:1652');
  const holfuyRec = snapDefault.records.find(r => r.dirIndex === holfuyIndex);
  assert.equal(holfuyRec.windAvgMps, 6);
  assert.equal(holfuyRec.windGustMps, 9);
  assert.equal(holfuyRec.windDirectionDeg, 310);
  assert.equal(holfuyRec.freshness, 'live');
  assert.equal(holfuyRec.ageMinutes, 2);

  // Verify Synoptic reading in scope=all (20 min old synoptic -> aging)
  const synopticIndex = dirAll.uids.indexOf('synoptic:FLAT1');
  const synopticRec = snapAll.records.find(r => r.dirIndex === synopticIndex);
  assert.equal(synopticRec.windAvgMps, 4);
  assert.equal(synopticRec.freshness, 'aging');
  assert.equal(synopticRec.ageMinutes, 20);
});

test('assembleMapSnapshot isolates Synoptic auth_denied to 1 call without breaking other vendors', async () => {
  const catalogue = makeCatalogue();
  let synopticCalls = 0;

  const mockFetch = async input => {
    const url = String(input);
    if (url.includes('api.synopticdata.com')) {
      synopticCalls += 1;
      return new Response(
        JSON.stringify({ SUMMARY: { RESPONSE_CODE: 403, RESPONSE_MESSAGE: 'Invalid token' } }),
        { status: 200 },
      );
    }
    if (url.includes('ndbc.noaa.gov')) {
      return new Response(
        '#STN LAT LON YYYY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES PTDY ATMP WTMP DEWP VIS TIDE\n' +
        '46041 47.353 -124.731 2026 10 27 12 05 240 8.5 11.0 MM MM MM MM 1015.2 MM 12.1 MM 9.0 MM MM\n',
        { status: 200 },
      );
    }
    return new Response('[]', { status: 200 });
  };

  const assembled = await assembleMapSnapshot({
    catalogue,
    credentials: { synopticToken: 'bad-token' },
    environment: {
      fetch: mockFetch,
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:10:00.000Z'),
      logger: () => {},
    },
    scopes: ['all'],
  });

  assert.equal(synopticCalls, 1, 'auth_denied stops remaining Synoptic regional batches after 1 call');
  assert.ok(assembled.stats.failedVendors.includes('synoptic'));
  assert.equal(assembled.scopes.all.reportingCount, 1, 'NDBC still succeeded despite Synoptic auth failure');
});

test('assembleMapSnapshot records Holfuy HTTP 200 error envelope as a failed vendor with warning log', async () => {
  const catalogue = makeCatalogue();
  const logs = [];

  const assembled = await assembleMapSnapshot({
    catalogue,
    credentials: { holfuyApiKey: 'bad-password' },
    environment: {
      fetch: async input => {
        const url = String(input);
        if (url.includes('api.holfuy.com/live/')) {
          return new Response(JSON.stringify({ error: 'wrong password' }), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      },
      cache: memoryCache(),
      now: () => new Date('2026-10-27T12:10:00.000Z'),
      logger: entry => logs.push(entry),
    },
    scopes: ['default'],
  });

  assert.ok(assembled.stats.failedVendors.includes('holfuy'));
  assert.ok(
    logs.some(entry => entry.level === 'warn' && entry.detail?.vendor === 'holfuy'),
    'Holfuy HTTP 200 error envelope must emit a warning log',
  );
});
