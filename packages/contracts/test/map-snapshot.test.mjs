import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  MAP_AGE_MINUTES_NULL,
  MAP_BINARY_FORMAT_VERSION,
  MAP_DIRECTION_NULL,
  MAP_ELEVATION_NULL,
  MAP_REVISION_DIGEST_BYTES,
  MAP_TEMP_NULL,
  MAP_WIND_NULL,
  MapRevisionMismatchError,
  assertMapSnapshotMatchesDirectory,
  computeMapCatalogueRevision,
  decodeMapDirectory,
  decodeMapDirectoryFlags,
  decodeMapSnapshot,
  dequantizeAgeMinutes,
  dequantizeElevationM,
  dequantizeTemperatureC,
  dequantizeWindDirectionDeg,
  dequantizeWindMps,
  encodeMapDirectory,
  encodeMapSnapshot,
  formatMapRevisionHex,
  mapSnapshotMatchesDirectory,
  parseMapRevisionHex,
  quantizeAgeMinutes,
  quantizeElevationM,
  quantizeTemperatureC,
  quantizeWindDirectionDeg,
  quantizeWindMps,
  selectMapDirectoryStations,
} from '../dist/index.js';

function makeStation(overrides = {}) {
  return {
    uid: 'holfuy:1001',
    vendor: 'holfuy',
    nativeId: '1001',
    name: 'Test Launch',
    shortName: 'TestLnch',
    latitude: 45.89923,
    longitude: 6.12938,
    elevationM: 1245,
    country: 'FR',
    region: null,
    timeZone: 'Europe/Paris',
    pageUrl: 'https://holfuy.com/en/weather/1001',
    capabilities: { gustLull: true, temperature: true, conditions: false, history: false },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    category: 'freeflight',
    place: null,
    landform: 'ridge',
    launchContext: {
      nearestLaunchSlug: 'col-de-la-forclaz',
      nearestLaunchName: 'Col de la Forclaz',
      distanceKm: 0.2,
      bearingDeg: 180,
    },
    locator: {},
    ...overrides,
  };
}

test('computeMapCatalogueRevision matches Node SHA-256 bit-for-bit and changes when UID order shifts', () => {
  const generatedAt = '2026-10-27T00:00:00.000Z';
  const uids = ['awc:KSEA', 'holfuy:1001', 'ndbc:46041'];
  const digest = computeMapCatalogueRevision(generatedAt, 'default', uids);
  assert.equal(digest.byteLength, MAP_REVISION_DIGEST_BYTES);

  const expected = createHash('sha256')
    .update(`av-stations:map-directory:v1\0default\0${generatedAt}\0${uids.join('\0')}`)
    .digest('hex');
  const hex = formatMapRevisionHex(digest);
  assert.equal(hex, expected);
  assert.deepEqual(parseMapRevisionHex(hex), digest);
  assert.equal(parseMapRevisionHex('not-hex'), null);

  // Any UID addition, removal, or reorder produces a distinct revision digest.
  const shifted = computeMapCatalogueRevision(generatedAt, 'default', ['awc:KSEA', 'ndbc:46041']);
  assert.notEqual(formatMapRevisionHex(shifted), hex);
  const differentScope = computeMapCatalogueRevision(generatedAt, 'all', uids);
  assert.notEqual(formatMapRevisionHex(differentScope), hex);
});

test('selectMapDirectoryStations enforces default corridor+freeflight/mountain/airport/marine scope vs all', () => {
  const stations = [
    makeStation({ uid: 'holfuy:1001', vendor: 'holfuy', category: 'freeflight', launchContext: null }),
    makeStation({ uid: 'raws:TT029', vendor: 'raws', nativeId: 'TT029', category: 'mountain', launchContext: null }),
    makeStation({ uid: 'ndbc:46041', vendor: 'ndbc', nativeId: '46041', category: 'marine', launchContext: null }),
    makeStation({ uid: 'awc:KSEA', vendor: 'awc', nativeId: 'KSEA', category: 'synoptic', place: 'airport', launchContext: null }),
    makeStation({ uid: 'cwop:CW0001', vendor: 'cwop', nativeId: 'CW0001', category: 'pws', launchContext: { nearestLaunchSlug: 'tiger', nearestLaunchName: 'Tiger', distanceKm: 2, bearingDeg: 90 } }),
    makeStation({ uid: 'cwop:CW9999', vendor: 'cwop', nativeId: 'CW9999', category: 'pws', launchContext: null }),
    makeStation({ uid: 'synoptic:FLAT1', vendor: 'synoptic', nativeId: 'FLAT1', category: 'synoptic', place: null, launchContext: null }),
    // Null Island station must always be dropped
    makeStation({ uid: 'holfuy:9999', vendor: 'holfuy', nativeId: '9999', latitude: 0, longitude: 0 }),
  ];

  const defaultList = selectMapDirectoryStations(stations, 'default');
  assert.deepEqual(
    defaultList.map(s => s.uid),
    ['awc:KSEA', 'cwop:CW0001', 'holfuy:1001', 'ndbc:46041', 'raws:TT029'],
  );

  const allList = selectMapDirectoryStations(stations, 'all');
  assert.deepEqual(
    allList.map(s => s.uid),
    ['awc:KSEA', 'cwop:CW0001', 'cwop:CW9999', 'holfuy:1001', 'ndbc:46041', 'raws:TT029', 'synoptic:FLAT1'],
  );
});

test('quantization preserves absence vs zero, calm direction nulling, and Int16 elevation sanitization', () => {
  // Wind speed: 0 m/s is distinct from null (255)
  assert.equal(quantizeWindMps(0), 0);
  assert.equal(dequantizeWindMps(0), 0);
  assert.equal(quantizeWindMps(null), MAP_WIND_NULL);
  assert.equal(dequantizeWindMps(MAP_WIND_NULL), null);
  assert.equal(dequantizeWindMps(quantizeWindMps(12.25)), 12.25);
  assert.equal(dequantizeWindMps(quantizeWindMps(90)), 63.5);

  // Wind direction: calm (< 0.5 m/s) or null -> 255 -> null; 2-deg steps wrap cleanly
  assert.equal(quantizeWindDirectionDeg(180, 0.2), MAP_DIRECTION_NULL);
  assert.equal(quantizeWindDirectionDeg(null, 5), MAP_DIRECTION_NULL);
  assert.equal(dequantizeWindDirectionDeg(MAP_DIRECTION_NULL), null);
  assert.equal(dequantizeWindDirectionDeg(quantizeWindDirectionDeg(210, 5)), 210);
  assert.equal(dequantizeWindDirectionDeg(quantizeWindDirectionDeg(359.6, 5)), 0);

  // Temperature: -60..60 °C, null/out-of-range -> -128 -> null
  assert.equal(quantizeTemperatureC(0), 0);
  assert.equal(dequantizeTemperatureC(0), 0);
  assert.equal(quantizeTemperatureC(-12.4), -12);
  assert.equal(dequantizeTemperatureC(-12), -12);
  assert.equal(quantizeTemperatureC(null), MAP_TEMP_NULL);
  assert.equal(quantizeTemperatureC(99), MAP_TEMP_NULL);
  assert.equal(dequantizeTemperatureC(MAP_TEMP_NULL), null);

  // Elevation: sanitizes corrupt FLT_MAX / Unix timestamps / bathymetry before Int16
  assert.equal(quantizeElevationM(0), 0);
  assert.equal(dequantizeElevationM(0), 0);
  assert.equal(quantizeElevationM(1234.6), 1235);
  assert.equal(quantizeElevationM(null), MAP_ELEVATION_NULL);
  assert.equal(quantizeElevationM(1.037e38), MAP_ELEVATION_NULL);
  assert.equal(quantizeElevationM(1.13e9), MAP_ELEVATION_NULL);
  assert.equal(quantizeElevationM(-5371), MAP_ELEVATION_NULL);
  assert.equal(dequantizeElevationM(MAP_ELEVATION_NULL), null);

  // Age minutes
  assert.equal(quantizeAgeMinutes(0), 0);
  assert.equal(dequantizeAgeMinutes(0), 0);
  assert.equal(quantizeAgeMinutes(null), MAP_AGE_MINUTES_NULL);
  assert.equal(dequantizeAgeMinutes(MAP_AGE_MINUTES_NULL), null);
});

test('map-directory.bin and map-snapshot.bin round-trip with shared catalogueRevision and mismatch rejection', () => {
  const stations = selectMapDirectoryStations([
    makeStation({
      uid: 'holfuy:1001',
      country: 'CH',
      shortName: 'Forclaz',
      recommendedPollSeconds: 30,
      landform: 'summit',
      elevationM: 1520,
    }),
    makeStation({
      uid: 'awc:KSEA',
      vendor: 'awc',
      nativeId: 'KSEA',
      shortName: null,
      country: 'US',
      latitude: 47.449,
      longitude: -122.309,
      elevationM: null,
      category: 'synoptic',
      place: 'airport',
      landform: 'flat',
      launchContext: null,
      recommendedPollSeconds: 120,
    }),
  ], 'default');

  const generatedAt = '2026-10-27T12:00:00.000Z';
  const dirBytes = encodeMapDirectory({ scope: 'default', generatedAt, stations });
  const dir = decodeMapDirectory(dirBytes);

  assert.equal(dir.version, MAP_BINARY_FORMAT_VERSION);
  assert.equal(dir.scope, 'default');
  assert.equal(dir.generatedAt, generatedAt);
  assert.equal(dir.stationCount, 2);
  assert.deepEqual(dir.uids, ['awc:KSEA', 'holfuy:1001']);
  assert.deepEqual(dir.shortNames, [null, 'Forclaz']);
  assert.deepEqual(dir.countries, ['US', 'CH']);
  assert.equal(dir.latE5[0], 4744900);
  assert.equal(dir.lonE5[0], -12230900);
  assert.equal(dequantizeElevationM(dir.elevationM[0]), null);
  assert.equal(dequantizeElevationM(dir.elevationM[1]), 1520);

  const flags0 = decodeMapDirectoryFlags(dir.flags[0]);
  assert.deepEqual(flags0, {
    category: 'synoptic',
    place: 'airport',
    landform: 'flat',
    inLaunchCorridor: false,
    sonic: false,
  });
  const flags1 = decodeMapDirectoryFlags(dir.flags[1]);
  assert.deepEqual(flags1, {
    category: 'freeflight',
    place: null,
    landform: 'summit',
    inLaunchCorridor: true,
    sonic: true,
  });

  const snapBytes = encodeMapSnapshot({
    scope: 'default',
    catalogueRevision: dir.catalogueRevision,
    generatedAt: '2026-10-27T12:04:00.000Z',
    records: [
      {
        dirIndex: 1,
        windAvgMps: 5.5,
        windGustMps: 8.25,
        windDirectionDeg: 270,
        temperatureC: 11,
        ageMinutes: 2,
        freshness: 'live',
      },
      {
        dirIndex: 0,
        windAvgMps: 0,
        windGustMps: null,
        windDirectionDeg: 180, // calm -> quantized to null
        temperatureC: null,
        ageMinutes: 18,
        freshness: 'aging',
      },
    ],
  });
  const snap = decodeMapSnapshot(snapBytes);
  assert.equal(snap.recordCount, 2);
  assert.equal(snap.catalogueRevisionHex, dir.catalogueRevisionHex);
  assert.equal(mapSnapshotMatchesDirectory(dir, snap), true);
  assert.doesNotThrow(() => assertMapSnapshotMatchesDirectory(dir, snap));

  // Records are sorted by dirIndex ascending
  assert.deepEqual(snap.records[0], {
    dirIndex: 0,
    windAvgMps: 0,
    windGustMps: null,
    windDirectionDeg: null,
    temperatureC: null,
    ageMinutes: 18,
    freshness: 'aging',
  });
  assert.deepEqual(snap.records[1], {
    dirIndex: 1,
    windAvgMps: 5.5,
    windGustMps: 8.25,
    windDirectionDeg: 270,
    temperatureC: 11,
    ageMinutes: 2,
    freshness: 'live',
  });

  // Mismatched revision must fail loudly with MapRevisionMismatchError
  const newerDir = decodeMapDirectory(
    encodeMapDirectory({
      scope: 'default',
      generatedAt: '2026-11-03T12:00:00.000Z',
      stations,
    }),
  );
  assert.equal(mapSnapshotMatchesDirectory(newerDir, snap), false);
  assert.throws(() => assertMapSnapshotMatchesDirectory(newerDir, snap), MapRevisionMismatchError);

  // Truncated or corrupt payloads fail closed
  assert.throws(() => decodeMapDirectory(dirBytes.subarray(0, 20)), /short/);
  assert.throws(() => decodeMapSnapshot(snapBytes.subarray(0, snapBytes.byteLength - 1)), /mismatch/);
});
