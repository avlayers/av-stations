import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCatalogueStation } from '@stations/contracts';
import { inferRegionCode } from '@stations/geography';
import {
  INITIAL_SEED_STATIONS,
  classifySynopticResponse,
  discoverStations,
  filterCatalogueStations,
  loadAwcStation,
  loadHolfuyStation,
  loadStationCurrent,
  memoryCache,
  parseAwcMetarEntry,
  parseAwcMetarList,
  parseEcccSwobStations,
  parseIemNetworkGeoJson,
  parseOpenWindMapArchive,
  parseSynopticStationEntry,
  parseWindsMobiEntry,
  parseZephyrStations,
  toStationConfig,
} from '../dist/index.js';
import { parseClimateNetDeviceList } from '../dist/armenia.js';

const seattle = INITIAL_SEED_STATIONS.find(station => station.uid === 'awc:KSEA');
const yerevan = INITIAL_SEED_STATIONS.find(station => station.uid === 'awc:UDYZ');
const holfuy = INITIAL_SEED_STATIONS.find(station => station.uid === 'holfuy:1652');
const tempest = INITIAL_SEED_STATIONS.find(station => station.vendor === 'tempest');
assert.ok(seattle && yerevan && holfuy && tempest);

// Synthetic payloads exercise failure handling; they do not verify real station identities.
const metar = {
  icaoId: 'KSEA',
  lat: seattle.latitude,
  lon: seattle.longitude,
  obsTime: 1793037600,
  wspd: 10,
};
const pioupiou = {
  id: 999,
  meta: { name: 'Synthetic Armenian test station' },
  location: { latitude: 40.1, longitude: 44.4 },
  measurements: {
    date: '2026-10-26T18:00:00Z',
    wind_speed_avg: 18,
    wind_speed_max: 25.2,
    wind_speed_min: 10.8,
    pressure: null,
  },
};

function environmentFor(payload, logs = []) {
  return {
    now: () => new Date('2026-10-26T18:05:00Z'),
    cache: memoryCache(),
    logger: event => logs.push(event),
    fetch: async () => new Response(JSON.stringify(payload)),
  };
}

test('AWC missing and malformed wind remains unavailable while explicit zero means calm', async () => {
  for (const wspd of [undefined, null, 'unknown', Number.NaN]) {
    assert.equal(parseAwcMetarEntry({ ...metar, wspd }), null);
    const loaded = await loadAwcStation(
      { station: seattle },
      { environment: environmentFor([{ ...metar, wspd }]) },
    );
    assert.equal(loaded.status, 'unavailable');
    assert.equal(loaded.reading, null);
  }
  assert.equal(parseAwcMetarEntry({ ...metar, wspd: 0 }).reading.windAvgMps, 0);
});

test('batch parsers retain valid observations and report each malformed row once', () => {
  const awcFailures = [];
  const awc = parseAwcMetarList(
    JSON.stringify([metar, { ...metar, icaoId: 'BAD1', wspd: -1 }, {}, metar]),
    (error, index) => awcFailures.push({ error, index }),
  );
  assert.equal(awc.length, 2);
  assert.deepEqual(awcFailures.map(failure => failure.index), [1, 2]);
  assert.ok(awcFailures.every(failure => failure.error instanceof Error));

  const owmFailures = [];
  const owm = parseOpenWindMapArchive(
    JSON.stringify({ data: [
      pioupiou,
      { ...pioupiou, id: 998, measurements: { ...pioupiou.measurements, wind_speed_avg: -1 } },
      {},
    ] }),
    (error, index) => owmFailures.push({ error, index }),
  );
  assert.equal(owm.length, 1);
  assert.deepEqual(owmFailures.map(failure => failure.index), [1, 2]);
  assert.throws(() => parseAwcMetarList('{}'), /JSON array/);
  assert.throws(() => parseOpenWindMapArchive('{}'), /data array/);
});

test('remote discovery logs malformed rows without discarding healthy stations', async () => {
  const logs = [];
  const catalogue = await discoverStations({
    vendors: ['openwindmap'],
    regions: ['AM'],
    seeds: [],
    includeRemoteDiscovery: true,
    environment: environmentFor({ data: [
      pioupiou,
      { ...pioupiou, id: 998, measurements: { ...pioupiou.measurements, wind_speed_avg: 10000 } },
    ] }, logs),
  });
  assert.deepEqual(catalogue.stations.map(station => station.uid), ['openwindmap:999']);
  assert.equal(catalogue.stations[0].country, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /Skipped invalid OpenWindMap discovery entry/);
});

test('upstream failure fallback applies the same bounds and unknown-country coverage', async () => {
  const unknownCountrySeed = { ...yerevan, uid: 'awc:TEST', nativeId: 'TEST', country: null };
  const seeds = [seattle, yerevan, unknownCountrySeed];
  const options = { vendors: ['awc'], regions: ['US', 'AM'], bounds: [43, 38, 47, 42], seeds };
  const offline = await discoverStations({ ...options, includeRemoteDiscovery: false });
  const failed = await discoverStations({
    ...options,
    includeRemoteDiscovery: true,
    environment: {
      cache: memoryCache(),
      logger: () => {},
      fetch: async () => new Response('', { status: 502 }),
    },
  });
  assert.deepEqual(failed.stations, offline.stations);
  assert.deepEqual(failed.stations.map(station => station.uid), ['awc:TEST', 'awc:UDYZ']);
});

test('remote discovery preserves seed country and timezone without inventing either', async () => {
  const parsed = parseAwcMetarEntry(metar);
  assert.equal(parsed.station.timeZone, null);
  assert.equal(parsed.station.country, null);
  const owm = parseOpenWindMapArchive(JSON.stringify({ data: [pioupiou] }))[0];
  assert.equal(owm.station.timeZone, null);
  assert.equal(owm.station.country, null);

  const catalogue = await discoverStations({
    vendors: ['awc'],
    regions: ['US'],
    bounds: [-123, 47, -122, 48],
    seeds: [seattle],
    includeRemoteDiscovery: true,
    environment: environmentFor([metar]),
  });
  assert.equal(catalogue.stations[0].timeZone, 'America/Los_Angeles');
  assert.equal(catalogue.stations[0].country, 'US');
  assert.deepEqual(filterCatalogueStations([yerevan], { regions: ['US'] }), []);
});

test('toStationConfig preserves full station name without overwriting with shortName', () => {
  const catalogueStation = {
    ...holfuy,
    name: 'Hatis 300 Launch',
    shortName: 'Hatis',
  };
  const config = toStationConfig(catalogueStation);
  assert.equal(config.name, 'Hatis 300 Launch');
  assert.equal(catalogueStation.name, 'Hatis 300 Launch');
  assert.equal(catalogueStation.shortName, 'Hatis');
});

test('catalogue secrets never become upstream credentials', async () => {
  const legacyTempest = { ...tempest, locator: { ...tempest.locator, token: 'catalogue-secret' } };
  const unconfiguredTempest = toStationConfig(legacyTempest);
  assert.equal(unconfiguredTempest.vendor, 'custom');
  assert.equal((await unconfiguredTempest.load()).reason, 'not_configured');
  const configuredTempest = toStationConfig(legacyTempest, {
    tempestToken: 'shared-server-secret',
    tempestTokens: { [tempest.nativeId]: 'station-server-secret' },
  });
  let tempestRequest;
  await configuredTempest.load({
    environment: {
      ...environmentFor({}),
      fetch: async input => {
        tempestRequest = new URL(input);
        return new Response('', { status: 403 });
      },
    },
    mode: 'current',
    historyHours: 1,
  });
  assert.equal(tempestRequest.searchParams.get('token'), 'station-server-secret');

  const legacyHolfuy = {
    ...holfuy,
    locator: { ...holfuy.locator, password: 'catalogue-secret', requiresPassword: false },
  };
  const unconfiguredHolfuy = toStationConfig(legacyHolfuy);
  let request;
  const publicResult = await unconfiguredHolfuy.load({
    environment: {
      ...environmentFor({}),
      fetch: async input => {
        request = new URL(input);
        return new Response(JSON.stringify({ stationId: Number(holfuy.nativeId), dateTime: '2026-10-26 18:00:00', wind: { speed: 2 } }));
      },
    },
    mode: 'current',
    historyHours: 1,
  });
  assert.equal(publicResult.status, 'ok');
  assert.equal(request.searchParams.has('pw'), false);
  const configuredHolfuy = toStationConfig(legacyHolfuy, {
    holfuyPasswords: { [holfuy.nativeId]: 'station-server-secret' },
  });
  await configuredHolfuy.load({
    environment: {
      ...environmentFor({ stationId: Number(holfuy.nativeId), dateTime: '2026-10-26 18:00:00', wind: { speed: 2 } }),
      fetch: async input => {
        request = new URL(input);
        return new Response(JSON.stringify({ stationId: Number(holfuy.nativeId), dateTime: '2026-10-26 18:00:00', wind: { speed: 2 } }));
      },
    },
    mode: 'current',
    historyHours: 1,
  });
  assert.equal(request.searchParams.get('pw'), 'station-server-secret');
});

test('Holfuy requests battery telemetry only for a battery-capable station', async () => {
  for (const battery of [true, false]) {
    let request;
    await loadHolfuyStation(
      { station: { ...holfuy, capabilities: { ...holfuy.capabilities, battery } }, password: 'test-only' },
      { environment: {
        ...environmentFor({}),
        fetch: async input => {
          request = new URL(input);
          return new Response(JSON.stringify({ stationId: Number(holfuy.nativeId), dateTime: '2026-10-26 18:00:00', wind: { speed: 2 } }));
        },
      } },
    );
    assert.equal(request.searchParams.has('batt'), battery);
  }
});

for (const vendor of ['tempest', 'ecowitt']) {
  test(`${vendor} wrapper isolates cached observations by every credential`, async () => {
    const station = INITIAL_SEED_STATIONS.find(station => station.vendor === vendor);
    assert.ok(station);
    const variants = vendor === 'tempest'
      ? [
          { tempestToken: 'tempest-secret-one' },
          { tempestToken: 'tempest-secret-two' },
          { tempestToken: 'tempest-invalid-secret' },
        ]
      : [
          { ecowittApplicationKey: 'ecowitt-application-one', ecowittApiKey: 'ecowitt-api-one' },
          { ecowittApplicationKey: 'ecowitt-application-one', ecowittApiKey: 'ecowitt-api-two' },
          { ecowittApplicationKey: 'ecowitt-application-two', ecowittApiKey: 'ecowitt-api-one' },
          { ecowittApplicationKey: 'ecowitt-invalid-application', ecowittApiKey: 'ecowitt-invalid-api' },
        ];
    const secrets = variants.flatMap(credentials => Object.values(credentials));
    const underlying = memoryCache();
    const cacheKeys = [];
    let requests = 0;
    const environment = {
      now: () => new Date('2026-10-26T18:05:00Z'),
      logger: () => {},
      cache: {
        get(key) { cacheKeys.push(key); return underlying.get(key); },
        put(key, value, ttlSeconds) { cacheKeys.push(key); return underlying.put(key, value, ttlSeconds); },
      },
      fetch: async input => {
        requests += 1;
        const url = new URL(input);
        const variant = variants.findIndex(credentials => vendor === 'tempest'
          ? url.searchParams.get('token') === credentials.tempestToken
          : url.searchParams.get('application_key') === credentials.ecowittApplicationKey &&
            url.searchParams.get('api_key') === credentials.ecowittApiKey);
        if (variant < 0 || variant === variants.length - 1) return new Response('', { status: 403 });
        const speed = variant + 2;
        const payload = vendor === 'tempest'
          ? { station_id: Number(station.nativeId), obs: [{ timestamp: 1793037600, wind_avg: speed, wind_direction: 180, wind_gust: speed + 1, air_temperature: 20 }] }
          : { code: 0, data: { wind: { wind_speed: { value: speed, time: 1793037600 }, wind_direction: { value: 180 } } } };
        return new Response(JSON.stringify(payload));
      },
    };
    const load = credentials => loadStationCurrent({
      stations: [toStationConfig(station, credentials)], stationId: station.uid, environment,
    });
    const first = await Promise.all([load(variants[0]), load(variants[0])]);
    assert.ok(first.every(result => result.station.status === 'ok' && result.station.reading.windAvgMps === 2));
    assert.equal(requests, 1);
    for (let index = 1; index < variants.length - 1; index++) {
      const next = await load(variants[index]);
      assert.equal(next.station.status, 'ok');
      assert.equal(next.station.reading.windAvgMps, index + 2);
    }
    const rejected = await load(variants.at(-1));
    assert.equal(rejected.station.status, 'unavailable');
    assert.equal(requests, variants.length);
    assert.equal((await load(variants[0])).station.reading.windAvgMps, 2);
    assert.equal(requests, variants.length);
    assert.equal(new Set(cacheKeys).size, variants.length);
    assert.ok(cacheKeys.every(key => /^authenticated-[a-f0-9]{64}\//.test(key)));
    assert.ok(cacheKeys.every(key => secrets.every(secret => !key.includes(secret))));
  });
}

test('default seeds contain no executable example.com endpoints or public Holfuy bypass', () => {
  for (const station of INITIAL_SEED_STATIONS) {
    const urls = [station.pageUrl, station.locator.baseUrl].filter(Boolean);
    assert.ok(urls.every(url => !new URL(url).hostname.endsWith('example.com')));
    if (station.vendor === 'holfuy') assert.notEqual(station.locator.requiresPassword, false);
  }
});

test('default seeds exclude removed WindNerd stations and satisfy metadata and coordinate invariants', () => {
  const uids = new Set();
  const windnerdLocationIds = new Set();

  for (const station of INITIAL_SEED_STATIONS) {
    assert.ok(parseCatalogueStation(station), `${station.uid} must satisfy catalogue schema`);
    assert.equal(uids.has(station.uid), false, `duplicate seed uid ${station.uid}`);
    uids.add(station.uid);
    assert.equal(station.uid, `${station.vendor}:${station.nativeId}`);
    assert.equal(
      inferRegionCode({ latitude: station.latitude, longitude: station.longitude }, station.country),
      station.country,
      `${station.uid} coordinates must fall inside declared country ${station.country}`,
    );

    if (station.vendor === 'windnerd') {
      assert.equal(station.locator.stationKey, station.nativeId);
      assert.equal(station.pageUrl, `https://windnerd.net/en/${station.nativeId}`);
      assert.ok(
        Number.isSafeInteger(station.locator.locationId) && station.locator.locationId > 0,
        `${station.uid} must have a positive integer locationId`,
      );
      assert.equal(
        windnerdLocationIds.has(station.locator.locationId),
        false,
        `duplicate WindNerd locationId ${station.locator.locationId}`,
      );
      windnerdLocationIds.add(station.locator.locationId);
    }
  }

  assert.ok(windnerdLocationIds.size > 0);

  // Removed wrong-station / mismatched-coordinate / dead WindNerd seeds (#72).
  assert.equal(uids.has('windnerd:tiger-mountain'), false);
  assert.equal(uids.has('windnerd:sdpr'), false);
  assert.equal(uids.has('windnerd:sevan-tsovagyugh'), false);
  assert.equal(windnerdLocationIds.has(201), false);
  assert.equal(windnerdLocationIds.has(105), false);
  assert.equal(windnerdLocationIds.has(405), false);
});

test('providers convert USCRN feet, reject FLT_MAX/timestamp/feet-as-meters elevations, and filter inverted ocean coordinates', () => {
  // IEM USCRN feet -> meters, and AK_DCP Unix timestamp -> null
  const uscrnStations = parseIemNetworkGeoJson(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: '03047',
          geometry: { type: 'Point', coordinates: [-110.5, 35.2] },
          properties: { network: 'USCRN', country: 'US', state: 'AZ', elevation: 2724, sname: 'USCRN Test' },
        },
        {
          id: '03060',
          geometry: { type: 'Point', coordinates: [-105.5, 40.0] },
          properties: { network: 'USCRN', country: 'US', state: 'CO', elevation: 8402, sname: 'USCRN High' },
        },
        {
          id: 'BAD99',
          geometry: { type: 'Point', coordinates: [-105.5, 40.0] },
          properties: { network: 'USCRN', country: 'US', state: 'CO', elevation: -999, sname: 'USCRN Sentinel' },
        },
        {
          id: 'KNLA2',
          geometry: { type: 'Point', coordinates: [-149.9, 61.2] },
          properties: { network: 'AK_DCP', country: 'US', state: 'AK', elevation: 1125158800, sname: 'Timestamp Elev' },
        },
      ],
    }),
  );
  assert.equal(uscrnStations.find(s => s.uid === 'iem:USCRN:03047')?.elevationM, 830);
  assert.equal(uscrnStations.find(s => s.uid === 'iem:USCRN:03060')?.elevationM, 2561);
  assert.equal(uscrnStations.find(s => s.uid === 'iem:USCRN:BAD99')?.elevationM, null);
  assert.equal(uscrnStations.find(s => s.uid === 'iem:AK_DCP:KNLA2')?.elevationM, null);

  // AWC feet-as-meters airport elevations (> 4500 m) -> null, valid high AWOS preserved
  const nowSec = Math.floor(Date.parse('2026-10-26T12:00:00Z') / 1000);
  for (const [icaoId, elev, expected] of [
    ['KC24', 8680, null],
    ['KN24', 7700, null],
    ['KXNI', 6370, null],
    ['K0CO', 3804, 3804],
  ]) {
    const parsed = parseAwcMetarEntry({
      icaoId,
      lat: 37.82,
      lon: -106.93,
      elev,
      obsTime: nowSec,
      wspd: 10,
      wdir: 270,
    });
    assert.ok(parsed);
    assert.equal(parsed.station.elevationM, expected, `AWC ${icaoId}`);
  }

  // Winds.mobi out-of-range altitude and METAR feet-as-meters airport elevation -> null
  const wmBad = parseWindsMobiEntry({
    _id: 'wm-bad-alt',
    loc: { coordinates: [-106.93, 37.82] },
    alt: 8680,
  });
  assert.ok(wmBad);
  assert.equal(wmBad.station.elevationM, null);

  const wmMetarKxni = parseWindsMobiEntry({
    _id: 'metar-KXNI',
    name: 'Zuni Reserv Arpt',
    'pv-code': 'metar',
    'pv-id': 'KXNI',
    loc: { coordinates: [-108.9413, 35.058] },
    alt: 6370,
  });
  assert.ok(wmMetarKxni);
  assert.equal(wmMetarKxni.station.elevationM, null, 'Winds.mobi METAR >4500 m feet-as-meters must be nulled');

  const wmHighMountain = parseWindsMobiEntry({
    _id: 'holfuy-9999',
    name: 'High Peak',
    'pv-code': 'holfuy',
    'pv-id': '9999',
    loc: { coordinates: [-106.93, 37.82] },
    alt: 5000,
  });
  assert.ok(wmHighMountain);
  assert.equal(wmHighMountain.station.elevationM, 5000, 'Non-METAR high mountain station <= 6500 m preserved');

  // ECCC and Zephyr bound out-of-range elevations to null instead of failing schema validation
  const ecccStations = parseEcccSwobStations(
    JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          id: 'ECCC1',
          geometry: { type: 'Point', coordinates: [-123.1, 49.2, 99999] },
          properties: { iata_id: 'YVR', name: 'Vancouver Bad Elev', elevation: 99999 },
        },
        {
          id: 'ECCC2',
          geometry: { type: 'Point', coordinates: [-115.5, 51.2, 1400] },
          properties: { iata_id: 'YBA', name: 'Banff Good Elev', elevation: 1400, province_territory: 'AB' },
        },
        {
          id: 'ECCC3',
          geometry: { type: 'Point', coordinates: [-79.78, 44.23, 253] },
          properties: { iata_id: 'CT01', name: 'Test Site', elevation: 253, province_territory: ' ' },
        },
      ],
    }),
  );
  assert.equal(ecccStations.find(s => s.nativeId === 'YVR')?.elevationM, null);
  assert.equal(ecccStations.find(s => s.nativeId === 'YBA')?.elevationM, 1400);
  assert.equal(ecccStations.find(s => s.nativeId === 'YBA')?.region, 'AB');
  // A blank province must become null, not an empty string that fails the catalogue schema.
  assert.equal(ecccStations.find(s => s.nativeId === 'CT01')?.region, null);

  const nowMs = Date.parse('2026-10-26T12:00:00Z');
  const zephyrStations = parseZephyrStations(
    JSON.stringify([
      {
        _id: 'z-bad',
        name: 'Bad Zephyr',
        location: { coordinates: [174.78, -41.29] },
        lastUpdate: '2026-10-26T11:55:00Z',
        elevation: 1e9,
      },
      {
        _id: 'z-good',
        name: 'Good Zephyr',
        location: { coordinates: [174.78, -41.29] },
        lastUpdate: '2026-10-26T11:55:00Z',
        elevation: 420,
      },
    ]),
    nowMs,
  );
  assert.equal(zephyrStations.find(s => s.nativeId === 'z-bad')?.elevationM, null);
  assert.equal(zephyrStations.find(s => s.nativeId === 'z-good')?.elevationM, 420);

  // ClimateNet bounds out-of-range altitudes to null instead of failing schema validation
  const climateNetStations = parseClimateNetDeviceList(
    JSON.stringify([
      {
        generated_id: 'cn-bad',
        location_en: 'Bad Alt',
        region_en: 'Kotayk',
        latitude: 40.3,
        longitude: 44.7,
        altitude: 99999,
      },
      {
        generated_id: 'cn-good',
        location_en: 'Maralik',
        region_en: 'Shirak',
        latitude: 40.57,
        longitude: 43.87,
        altitude: 1689,
      },
    ]),
  );
  assert.equal(climateNetStations.find(s => s.nativeId === 'cn-bad')?.elevationM, null);
  assert.equal(climateNetStations.find(s => s.nativeId === 'cn-good')?.elevationM, 1689);

  // Synoptic FLT_MAX sentinel -> null, Null Island -> dropped, top-level UNITS respected
  const synClassified = classifySynopticResponse(
    JSON.stringify({
      SUMMARY: { RESPONSE_CODE: 1 },
      UNITS: { elevation: 'ft' },
      STATION: [
        { STID: '45190', LATITUDE: '41.5', LONGITUDE: '-81.7', ELEVATION: '3.4028235e38', COUNTRY: 'US' },
        { STID: 'CNEN7F2', LATITUDE: '0', LONGITUDE: '0', ELEVATION: '3743', COUNTRY: 'US' },
        { STID: 'GOOD1', LATITUDE: '40.0', LONGITUDE: '-105.2', ELEVATION: '5280', COUNTRY: 'US' },
      ],
    }),
  );
  assert.equal(synClassified.stations.find(s => s.station.nativeId === '45190')?.station.elevationM, null);
  assert.equal(synClassified.stations.find(s => s.station.nativeId === 'CNEN7F2'), undefined);
  assert.equal(synClassified.stations.find(s => s.station.nativeId === 'GOOD1')?.station.elevationM, 1609);

  // parseSynopticStationEntry respects explicit meters unit
  const synMetric = parseSynopticStationEntry(
    { STID: 'METRIC1', LATITUDE: '40.0', LONGITUDE: '-105.2', ELEVATION: '1609', COUNTRY: 'US' },
    { elevation: 'm' },
  );
  assert.equal(synMetric?.station.elevationM, 1609);

  // filterCatalogueStations rejects Null Island and inverted ocean points even with country: 'US',
  // while admitting western Aleutian PASY (+174.12°E) in US.
  const base = {
    uid: 'custom:base',
    vendor: 'custom',
    nativeId: 'base',
    name: 'Synthetic Base',
    latitude: 47.449,
    longitude: -122.309,
    elevationM: 100,
    country: 'US',
    region: 'WA',
    timeZone: 'America/Los_Angeles',
    pageUrl: null,
    capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    locator: {},
  };
  const candidates = [
    { ...base, uid: 'synoptic:CNEN7F2', vendor: 'synoptic', nativeId: 'CNEN7F2', country: 'US', latitude: 0, longitude: 0 },
    { ...base, uid: 'synoptic:E7440', vendor: 'synoptic', nativeId: 'E7440', country: 'US', latitude: 88.6905, longitude: 32.459 },
    { ...base, uid: 'synoptic:F1018', vendor: 'synoptic', nativeId: 'F1018', country: 'US', latitude: -41.86667, longitude: 89.48333 },
    { ...base, uid: 'synoptic:G0097', vendor: 'synoptic', nativeId: 'G0097', country: 'US', latitude: 46.00302, longitude: -11.93588 },
    { ...base, uid: 'iem:AK_ASOS:PASY', vendor: 'iem', nativeId: 'AK_ASOS:PASY', country: 'US', latitude: 52.7141, longitude: 174.1169 },
  ];
  const kept = filterCatalogueStations(candidates, { regions: ['US'] });
  assert.deepEqual(kept.map(s => s.uid), ['iem:AK_ASOS:PASY']);
});
