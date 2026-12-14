import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyStationOverrides,
  catalogueStationSchema, parseCatalogueStation, parseStationCatalogue,
  parseStationOverrides,
  plausibleElevationM,
  serializeCatalogueNdjson, toPublicCatalogueStation, toPublicStationCatalogue,
  applyLandforms, classifyLandform, deduplicateCatalogueStations, defaultPlaceForStation,
  detectStationRelocations,
  enrichStationsWithLaunches,
  normalizeBoundaryLongitude,
  parseCatalogueNdjson,
  SHORT_NAME_MAX_LENGTH,
  validIanaTimeZone,
} from '../dist/index.js';

const station = {
  uid: 'custom:sample', vendor: 'custom', nativeId: 'sample', name: 'Sample',
  latitude: 40, longitude: 44, elevationM: null, country: null,
  region: null, timeZone: null, pageUrl: null,
  capabilities: { gustLull: false, temperature: false, conditions: false, history: false },
  samplingWindowSeconds: null, recommendedPollSeconds: 60, locator: {},
};

test('schema and nullable parsers reject whitespace IDs without throwing', () => {
  for (const nativeId of ['', ' ', '\t\n']) {
    const invalid = { ...station, nativeId };
    assert.equal(catalogueStationSchema.safeParse(invalid).success, false);
    assert.equal(parseCatalogueStation(invalid), null);
    assert.equal(parseStationCatalogue({
      schemaVersion: 1, generatedAt: '2026-10-26T12:00:00Z', regions: [], stations: [invalid],
    }), null);
  }
  assert.equal(parseCatalogueStation({ ...station, nativeId: ' sample ' }).nativeId, 'sample');
});

test('public JSON and NDJSON serialization cannot expose adapter credentials', () => {
  const secret = 'FAKE_REVIEW_SECRET';
  const privateStation = { ...station, locator: { token: secret, password: secret }, apiKey: secret };
  const document = { schemaVersion: 1, generatedAt: '2026-10-26T12:00:00Z', regions: [], stations: [privateStation] };
  for (const text of [
    JSON.stringify(toPublicCatalogueStation(privateStation)),
    JSON.stringify(toPublicStationCatalogue(document)),
    serializeCatalogueNdjson([privateStation]),
  ]) assert.equal(text.includes(secret), false);
  assert.deepEqual(toPublicCatalogueStation(privateStation).locator, {});
  assert.equal(privateStation.locator.token, secret);
});


function record(vendor, nativeId, overrides = {}) {
  return { ...station, vendor, nativeId, uid: `${vendor}:${nativeId}`, name: `${vendor} ${nativeId}`, ...overrides };
}

test('deduplication merges shared aliases and transitive bridges independently of input order', () => {
  const first = record('holfuy', '1', { aliases: ['custom:shared'], locator: { stationId: '1' } });
  const second = record('windsmobi', '2', { aliases: ['custom:shared', 'windspion:3'], locator: { windsMobiId: '2', token: 'PRIVATE' } });
  const third = record('windspion', '3');
  const expected = deduplicateCatalogueStations([first, second, third]);
  assert.equal(expected.length, 1);
  assert.equal(expected[0].uid, first.uid);
  assert.deepEqual(expected[0].aliases, ['custom:shared', second.uid, third.uid]);
  assert.deepEqual(expected[0].locator, { stationId: '1' });
  assert.deepEqual(deduplicateCatalogueStations([third, second, first]), expected);
  // A bridge discovered after both higher-priority endpoints must collapse both groups.
  const a = record('holfuy', '10');
  const b = record('openwindmap', '20');
  const bridge = record('windsmobi', '30', { aliases: [a.uid, b.uid] });
  assert.equal(deduplicateCatalogueStations([a, b, bridge]).length, 1);
});

test('canonical-code dedup considers every location and does not infer ICAO for non-airport IEM networks', () => {
  const distant = record('awc', 'KABC', { latitude: 0, longitude: 0 });
  const near = record('nws', 'KABC', { latitude: 40, longitude: 44 });
  const duplicate = record('iem', 'ABC', { country: 'US', latitude: 40, longitude: 44, locator: { network: 'WA_ASOS' } });
  const merged = deduplicateCatalogueStations([distant, near, duplicate]);
  assert.equal(merged.length, 2);
  assert.ok(merged.find(item => item.uid === duplicate.uid).aliases.includes(near.uid));
  const dcp = { ...duplicate, locator: { network: 'WA_DCP' } };
  assert.equal(deduplicateCatalogueStations([near, dcp]).length, 2);
});

test('co-location matches across the date line but does not merge separate same-vendor instruments', () => {
  const a = record('holfuy', '1', { name: 'Summit Station', latitude: 0, longitude: 179.9999 });
  const b = record('windsmobi', '2', { name: 'Summit Station', latitude: 0, longitude: -179.9999 });
  assert.equal(deduplicateCatalogueStations([a, b]).length, 1);
  const sameVendor = { ...b, vendor: 'holfuy', uid: 'holfuy:2' };
  assert.equal(deduplicateCatalogueStations([a, sameVendor]).length, 2);
});

test('launch enrichment replaces obsolete contexts and defines bearing from launch to station', () => {
  const launch = { slug: 'launch', name: 'Launch', latitude: 40, longitude: 44 };
  const point = { ...station, latitude: 40.01 };
  const [enriched] = enrichStationsWithLaunches([point], [launch], 5);
  assert.equal(enriched.launchContext.nearestLaunchSlug, 'launch');
  assert.equal(enriched.launchContext.bearingDeg, 0);
  assert.equal(enrichStationsWithLaunches([enriched], [], 5)[0].launchContext, null);
  assert.equal(enrichStationsWithLaunches([enriched], [launch], 0)[0].launchContext, null);
  assert.throws(() => enrichStationsWithLaunches([point], [launch], NaN), RangeError);
});

test('schema validates ISO timestamps and canonical alias IDs; NDJSON skips malformed records', () => {
  for (const aliases of [['bad'], ['unknown:1'], ['holfuy: 1'], ['holfuy:']]) {
    assert.equal(parseCatalogueStation({ ...station, aliases }), null);
  }
  for (const generatedAt of ['0', 'October 26, 2026', '2026-02-30T12:00:00Z']) {
    assert.equal(parseStationCatalogue({ schemaVersion: 1, generatedAt, regions: [], stations: [] }), null);
  }
  assert.ok(parseStationCatalogue({ schemaVersion: 1, generatedAt: '2026-10-26T12:00:00+04:00', regions: [], stations: [] }));
  const valid = JSON.stringify(station);
  assert.deepEqual(parseCatalogueNdjson(`\n${valid}\r\n{\n{}\n${JSON.stringify({ ...station, latitude: 95 })}\n`), [station]);
});


test('shortName accepts eleven characters and rejects blank or overlong values', () => {
  const eleven = 'A'.repeat(SHORT_NAME_MAX_LENGTH);
  assert.equal(parseCatalogueStation({ ...station, shortName: eleven })?.shortName, eleven);
  assert.ok(parseCatalogueStation(station));
  assert.equal(parseCatalogueStation({ ...station, shortName: '' }), null);
  assert.equal(parseCatalogueStation({ ...station, shortName: ' ' }), null);
  assert.equal(parseCatalogueStation({ ...station, shortName: eleven + 'x' }), null);
});

test('defaultPlaceForStation marks aerodromes and leaves terrain unlabeled', () => {
  assert.equal(
    defaultPlaceForStation({ vendor: 'awc', name: 'Seattle', locator: { icaoId: 'KSEA' } }),
    'airport',
  );
  assert.equal(
    defaultPlaceForStation({
      vendor: 'iem',
      name: 'Palmer',
      locator: { network: 'AK_ASOS', stationId: 'PAAQ' },
    }),
    'airport',
  );
  assert.equal(
    defaultPlaceForStation({
      vendor: 'iem',
      name: 'Remote',
      locator: { network: 'WA_DCP', stationId: 'X' },
    }),
    null,
  );
  assert.equal(
    defaultPlaceForStation({ vendor: 'raws', name: 'Lookout', locator: {} }),
    null,
  );
  assert.equal(
    defaultPlaceForStation({ vendor: 'snotel', name: 'High Plateau', locator: {} }),
    null,
  );
  assert.equal(
    defaultPlaceForStation({
      vendor: 'raws',
      name: 'Airport Mesa RAWS',
      locator: {},
    }),
    'airport',
  );
});

test('classifyLandform uses the 1 km ring, not elevation above sea level', () => {
  const peak = classifyLandform(1000, [800, 820, 790, 810, 800, 805, 795, 815]);
  assert.equal(peak.landform, 'summit');
  assert.ok(peak.tpiM > 150);

  // Crest runs north-south; east and west fall away. Absolute height is modest.
  const ridge = classifyLandform(610, [640, 500, 280, 450, 600, 460, 300, 520]);
  assert.equal(ridge.landform, 'ridge');

  const valley = classifyLandform(200, [400, 420, 380, 410, 390, 405, 395, 415]);
  assert.equal(valley.landform, 'valley');

  // Hatis: 2014 m, lower than the 1 km ring because the summit is inside it,
  // but mid-height in the 5 km window. That is a slope, not a valley floor.
  const hatisNear = [2017, 2025, 2033, 2091, 2149, 2136, 2197, 2003];
  const hatisFar = [1900, 2100, 1800, 2244, 1750, 2000, 2100, 1700];
  assert.equal(classifyLandform(2014, hatisNear, hatisFar).landform, 'slope');

  const flat = classifyLandform(1518, [1510, 1512, 1516, 1520, 1514, 1511, 1519, 1515]);
  assert.equal(flat.landform, 'flat');

  const slope = classifyLandform(500, [700, 650, 500, 400, 300, 400, 500, 650]);
  assert.equal(slope.landform, 'slope');
  assert.equal(classifyLandform(1, [1, 2, 3]), null);
});

test('applyLandforms fills only a missing elevation from the DEM sample', () => {
  const bare = { ...station, uid: 'custom:bare', elevationM: null };
  const reported = { ...station, uid: 'custom:reported', elevationM: 610 };
  const [filled, kept] = applyLandforms([bare, reported], {
    'custom:bare': { landform: 'ridge', tpiM: 165, elevationM: 561.4 },
    'custom:reported': { landform: 'ridge', tpiM: 40, elevationM: 100 },
  });
  assert.equal(filled.elevationM, 561);
  assert.equal(filled.landform, 'ridge');
  assert.equal(kept.elevationM, 610);
});

test('applyStationOverrides stamps short names and place; fills only missing elevation/region', () => {
  const primary = {
    ...station,
    uid: 'wunderground:IHATIS1',
    vendor: 'wunderground',
    nativeId: 'IHATIS1',
    name: 'Hatis (IHATIS1)',
    elevationM: null,
    region: null,
    aliases: ['custom:hatis-alias'],
  };
  const withElev = {
    ...station,
    uid: 'climatenet:1',
    vendor: 'climatenet',
    nativeId: '1',
    name: 'Maralik (TUMO ClimateNet)',
    elevationM: 1689,
    region: 'Shirak',
  };
  const overrides = parseStationOverrides({
    schemaVersion: 1,
    stations: {
      'wunderground:IHATIS1': {
        shortName: 'Hatis',
        place: 'mountain',
        elevationM: 2529,
        region: 'Kotayk',
        latitude: 40.3,
        longitude: 44.7,
      },
      'custom:hatis-alias': { shortName: 'HatisAlt' },
      'climatenet:1': {
        shortName: 'Maralik',
        elevationM: 1,
        region: 'Elsewhere',
      },
      'custom:gone': { shortName: 'Gone' },
    },
  });

  const unmatched = [];
  const conflicts = [];
  const applied = applyStationOverrides(
    [{ ...primary, place: 'airport' }, withElev],
    overrides,
    {
      onUnmatched: uid => unmatched.push(uid),
      onConflict: (uid, keys) => conflicts.push({ uid, keys: [...keys] }),
    },
  );

  assert.equal(applied[0].shortName, 'Hatis');
  assert.equal(applied[0].place, 'mountain');
  assert.equal(applied[0].name, 'Hatis (IHATIS1)');
  assert.equal(applied[0].elevationM, 2529);
  assert.equal(applied[0].region, 'Kotayk');
  assert.equal(applied[0].latitude, primary.latitude);
  assert.equal(applied[0].longitude, primary.longitude);

  assert.equal(applied[1].shortName, 'Maralik');
  assert.equal(applied[1].elevationM, 1689);
  assert.equal(applied[1].region, 'Shirak');

  assert.deepEqual(unmatched, ['custom:hatis-alias', 'custom:gone']);
  assert.deepEqual(conflicts, []);

  const aliasOnly = applyStationOverrides(
    [{ ...primary, uid: 'holfuy:1', vendor: 'holfuy', nativeId: '1', aliases: ['custom:hatis-alias'] }],
    parseStationOverrides({
      schemaVersion: 1,
      stations: { 'custom:hatis-alias': { shortName: 'AliasHit' } },
    }),
  );
  assert.equal(aliasOnly[0].shortName, 'AliasHit');

  // Crawl discovery never carries shortName; removing an override clears it on
  // the next publish because apply starts from upstream records.
  assert.equal(
    applyStationOverrides(
      [primary],
      parseStationOverrides({ schemaVersion: 1, stations: {} }),
    )[0].shortName,
    undefined,
  );

  assert.throws(() => parseStationOverrides({ schemaVersion: 1, stations: { bad: { shortName: 'X' } } }));
  assert.throws(() => parseStationOverrides({
    schemaVersion: 1,
    stations: { 'custom:x': { latitude: 40 } },
  }));
  assert.throws(() => parseStationOverrides({
    schemaVersion: 1,
    stations: { 'custom:x': { shortName: 'TooLongLabel!' } },
  }));

  const publicRoundTrip = toPublicCatalogueStation({
    ...applied[0],
    locator: { token: 'secret' },
  });
  assert.equal(publicRoundTrip.shortName, 'Hatis');
  assert.equal(publicRoundTrip.elevationM, 2529);
  assert.deepEqual(publicRoundTrip.locator, {});
});

test('disagreeing alias overrides are skipped', () => {
  const stationWithAliases = {
    ...station,
    uid: 'holfuy:1',
    vendor: 'holfuy',
    nativeId: '1',
    aliases: ['custom:a', 'custom:b'],
  };
  const conflicts = [];
  const [result] = applyStationOverrides(
    [stationWithAliases],
    parseStationOverrides({
      schemaVersion: 1,
      stations: {
        'custom:a': { shortName: 'One' },
        'custom:b': { shortName: 'Two' },
      },
    }),
    { onConflict: (uid, keys) => conflicts.push({ uid, keys: [...keys] }) },
  );
  assert.equal(result.shortName, undefined);
  assert.deepEqual(conflicts, [{ uid: 'holfuy:1', keys: ['custom:a', 'custom:b'] }]);
});

test('network-qualified IEM airport IDs still deduplicate with direct aviation providers', () => {
  const awc = record('awc', 'KSEA', { country: 'US', locator: { icaoId: 'KSEA' } });
  const nws = record('nws', 'KSEA', { country: 'US' });
  const iem = record('iem', 'WA_ASOS:SEA', { country: 'US', locator: { network: 'WA_ASOS', stationId: 'SEA' } });
  const merged = deduplicateCatalogueStations([iem, nws, awc]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].uid, 'awc:KSEA');
  assert.deepEqual(merged[0].aliases, ['iem:WA_ASOS:SEA', 'nws:KSEA']);
  const caAwc = record('awc', 'CYVR', { country: 'CA' });
  const caIem = record('iem', 'CA_ASOS:CYVR', { country: 'CA', locator: { network: 'CA_ASOS', stationId: 'CYVR' } });
  assert.equal(deduplicateCatalogueStations([caAwc, caIem]).length, 1);
  assert.equal(deduplicateCatalogueStations([awc, { ...iem, locator: { network: 'WA_DCP', stationId: 'SEA' } }]).length, 2);
});

test('catalogueStationSchema and plausibleElevationM enforce [-450, 6500] m bounds and reject Null Island', () => {
  assert.equal(plausibleElevationM(-450), -450);
  assert.equal(plausibleElevationM(0), 0);
  assert.equal(plausibleElevationM(6500), 6500);
  assert.equal(plausibleElevationM(-451), null);
  assert.equal(plausibleElevationM(-5371), null);
  assert.equal(plausibleElevationM(6501), null);
  assert.equal(plausibleElevationM(1.037e38), null);
  assert.equal(plausibleElevationM(1_125_158_800), null);

  assert.ok(parseCatalogueStation({ ...station, elevationM: -450 }));
  assert.ok(parseCatalogueStation({ ...station, elevationM: 6500 }));
  assert.equal(parseCatalogueStation({ ...station, elevationM: -451 }), null);
  assert.equal(parseCatalogueStation({ ...station, elevationM: -5371 }), null);
  assert.equal(parseCatalogueStation({ ...station, elevationM: 6501 }), null);
  assert.equal(parseCatalogueStation({ ...station, elevationM: 1.037e38 }), null);
  assert.equal(parseCatalogueStation({ ...station, elevationM: 1_125_158_800 }), null);
  assert.equal(parseCatalogueStation({ ...station, latitude: 0, longitude: 0 }), null);
});

test('applyLandforms excludes marine buoys, guards negative bathymetry, and invalidates moved stations (>250 m)', () => {
  const buoy = record('ndbc', '41048', {
    category: 'marine',
    latitude: 31.878,
    longitude: -69.722,
    elevationM: null,
  });
  const bridge = record('iem', 'CA_DCP:GGBC1', {
    category: 'mountain',
    latitude: 37.8187,
    longitude: -122.4784,
    elevationM: null,
  });
  // C4629 relocated 2,802 km from OH (41.4, -81.7) to UT (40.76, -111.89)
  const c4629Moved = record('synoptic', 'C4629', {
    category: 'pws',
    latitude: 40.76,
    longitude: -111.89,
    elevationM: null,
  });
  // F7258 moved 2,802 km from UT to OH
  const f7258Moved = record('synoptic', 'F7258', {
    category: 'pws',
    latitude: 41.4,
    longitude: -81.7,
    elevationM: null,
  });
  // Minor GPS jitter (<250 m) keeps its landform
  const jittered = record('synoptic', 'JITTER1', {
    category: 'pws',
    latitude: 40.001,
    longitude: -105.0,
    elevationM: null,
  });

  const [buoyOut, bridgeOut, c4629Out, f7258Out, jitteredOut] = applyLandforms(
    [buoy, bridge, c4629Moved, f7258Moved, jittered],
    {
      'ndbc:41048': { landform: 'flat', tpiM: 0, elevationM: -5371, latitude: 31.878, longitude: -69.722 },
      'iem:CA_DCP:GGBC1': { landform: 'valley', tpiM: -50, elevationM: -95, latitude: 37.8187, longitude: -122.4784 },
      'synoptic:C4629': { landform: 'flat', tpiM: 2, elevationM: 210, latitude: 41.4, longitude: -81.7 },
      'synoptic:F7258': { landform: 'ridge', tpiM: 120, elevationM: 1600, latitude: 40.76, longitude: -111.89 },
      'synoptic:JITTER1': { landform: 'slope', tpiM: 15, elevationM: 1520, latitude: 40.0, longitude: -105.0 },
    },
  );

  assert.equal(buoyOut.landform, null);
  assert.equal(buoyOut.tpiM, null);
  assert.equal(buoyOut.elevationM, null);

  assert.equal(bridgeOut.landform, 'valley');
  assert.equal(bridgeOut.elevationM, null, 'negative bathymetry must not backfill elevationM');

  assert.equal(c4629Out.landform, null, 'relocated C4629 must invalidate stale OH landform');
  assert.equal(c4629Out.tpiM, null);
  assert.equal(c4629Out.elevationM, null);

  assert.equal(f7258Out.landform, null, 'relocated F7258 must invalidate stale UT landform');
  assert.equal(f7258Out.tpiM, null);
  assert.equal(f7258Out.elevationM, null);

  assert.equal(jitteredOut.landform, 'slope');
  assert.equal(jitteredOut.elevationM, 1520);
});

test('detectStationRelocations flags stations moved > 50 km and ignores small drifts', () => {
  const prev = [
    record('synoptic', 'C4629', { latitude: 41.4, longitude: -81.7 }),
    record('synoptic', 'F7258', { latitude: 40.76, longitude: -111.89 }),
    record('synoptic', 'STEADY', { latitude: 40.0, longitude: -105.0 }),
  ];
  const next = [
    record('synoptic', 'C4629', { latitude: 40.76, longitude: -111.89 }),
    record('synoptic', 'F7258', { latitude: 41.4, longitude: -81.7 }),
    record('synoptic', 'STEADY', { latitude: 40.05, longitude: -105.0 }),
  ];
  const relocations = detectStationRelocations(prev, next, 50);
  assert.equal(relocations.length, 2);
  assert.deepEqual(relocations.map(r => r.uid).sort(), ['synoptic:C4629', 'synoptic:F7258']);
  assert.ok(relocations.every(r => r.distanceKm > 2500));
});

test('terrain module has no circular runtime dependency on catalogue module', async () => {
  const terrain = await import('../dist/terrain.js');
  assert.deepEqual([...terrain.LANDFORMS], ['summit', 'ridge', 'slope', 'valley', 'flat']);
  assert.equal(typeof terrain.applyLandforms, 'function');
});

test('contract boundary normalizes longitude=180 to -180 and validates IANA timeZone values', () => {
  assert.equal(normalizeBoundaryLongitude(180), -180);
  assert.equal(normalizeBoundaryLongitude(-180), -180);
  assert.equal(normalizeBoundaryLongitude(44.5), 44.5);

  const normalized = parseCatalogueStation({ ...station, latitude: -16.8, longitude: 180, timeZone: 'Pacific/Fiji' });
  assert.ok(normalized);
  assert.equal(normalized.longitude, -180);
  assert.equal(normalized.timeZone, 'Pacific/Fiji');

  const overrides = parseStationOverrides({
    schemaVersion: 1,
    stations: {
      'custom:sample': { latitude: -16.8, longitude: 180 },
    },
  });
  assert.equal(overrides.stations['custom:sample'].longitude, -180);

  for (const invalidTz of ['Not/A_Zone', 'GMT+99', '', '   ']) {
    assert.equal(parseCatalogueStation({ ...station, timeZone: invalidTz }), null);
    assert.equal(validIanaTimeZone(invalidTz), null);
  }
  assert.equal(validIanaTimeZone(' America/Los_Angeles '), 'America/Los_Angeles');
  assert.equal(validIanaTimeZone(null), null);

  // Memoized IANA validation remains consistent across repeated calls and large batches.
  const zones = ['America/Los_Angeles', 'Pacific/Auckland', 'Asia/Yerevan', 'UTC', 'America/New_York'];
  const batch = Array.from({ length: 2_000 }, (_, i) => ({
    ...station,
    uid: `custom:tz-${i}`,
    nativeId: `tz-${i}`,
    timeZone: zones[i % zones.length],
  }));
  const parsedBatch = parseStationCatalogue({
    schemaVersion: 1,
    generatedAt: '2026-10-26T12:00:00Z',
    regions: [],
    stations: batch,
  });
  assert.equal(parsedBatch?.stations.length, 2_000);
});

test('verified cross-vendor deduplication merges NWSLI, NDBC, CWOP/APRS pairs, preserves alternateSources, and strips them from public outputs', () => {
  // 1. IEM DCP + RAWS + Synoptic sharing NWSLI within <= 50 m and agreeing elevation
  const iemDcp = record('iem', 'AK_DCP:AGLA2', {
    name: 'ANGEL CREEK RAWS',
    latitude: 65.025,
    longitude: -146.23,
    elevationM: 306,
    locator: { network: 'AK_DCP', stationId: 'AGLA2' },
  });
  const raws = record('raws', '500742', {
    name: 'ANGEL CREEK',
    latitude: 65.025,
    longitude: -146.23,
    elevationM: 335,
    aliases: ['synoptic:AGLA2'],
    locator: { wrccId: 'aang', nwsId: 'AGLA2' },
  });
  const synRaws = record('synoptic', 'AGLA2', {
    name: 'ANGEL CREEK',
    latitude: 65.025,
    longitude: -146.23,
    elevationM: 330,
    locator: { stid: 'AGLA2' },
  });

  // 2. NDBC + Synoptic (both NDBC-prefixed and 5-digit buoy ID)
  const ndbc = record('ndbc', '45190', {
    name: 'NDBC Station 45190',
    latitude: 43.0,
    longitude: -86.2,
    elevationM: 175,
    locator: { stationId: '45190' },
  });
  const synNdbc = record('synoptic', 'NDBC45190', {
    name: 'Lake Michigan Buoy',
    latitude: 43.0,
    longitude: -86.2,
    elevationM: 176,
    locator: { stid: 'NDBC45190' },
  });

  // 3. CWOP + Synoptic APRS/CWOP pair (E5449 <-> EW5449)
  const cwop = record('cwop', 'EW5449', {
    name: 'CWOP EW5449',
    latitude: 47.6,
    longitude: -122.3,
    elevationM: 100,
    locator: { callsign: 'EW5449' },
  });
  const synOld = record('synoptic', 'E5449', {
    name: 'EW5449 Seattle',
    latitude: 47.6,
    longitude: -122.3,
    elevationM: 102,
    locator: { stid: 'E5449' },
  });
  const synNew = record('synoptic', 'EW5449', {
    name: 'EW5449 Seattle',
    latitude: 47.6,
    longitude: -122.3,
    elevationM: 102,
    locator: { stid: 'EW5449' },
  });

  const merged = deduplicateCatalogueStations([
    synRaws, iemDcp, raws,
    synNdbc, ndbc,
    synOld, synNew, cwop,
  ]);
  assert.equal(merged.length, 3);

  const rawsPrimary = merged.find(s => s.uid === 'raws:500742');
  assert.ok(rawsPrimary);
  assert.deepEqual(rawsPrimary.aliases, ['iem:AK_DCP:AGLA2', 'synoptic:AGLA2']);
  assert.deepEqual(
    rawsPrimary.alternateSources?.map(s => s.uid),
    ['iem:AK_DCP:AGLA2', 'synoptic:AGLA2'],
  );
  assert.deepEqual(rawsPrimary.alternateSources?.[0]?.locator, { network: 'AK_DCP', stationId: 'AGLA2' });

  const ndbcPrimary = merged.find(s => s.uid === 'ndbc:45190');
  assert.ok(ndbcPrimary);
  assert.deepEqual(ndbcPrimary.aliases, ['synoptic:NDBC45190']);
  assert.deepEqual(ndbcPrimary.alternateSources?.map(s => s.uid), ['synoptic:NDBC45190']);

  const cwopPrimary = merged.find(s => s.uid === 'cwop:EW5449');
  assert.ok(cwopPrimary);
  assert.deepEqual(cwopPrimary.aliases, ['synoptic:E5449', 'synoptic:EW5449']);
  assert.deepEqual(cwopPrimary.alternateSources?.map(s => s.uid), ['synoptic:E5449', 'synoptic:EW5449']);

  // Public catalogue strips both locator and alternateSources while retaining aliases.
  const pub = toPublicCatalogueStation(rawsPrimary);
  assert.deepEqual(pub.locator, {});
  assert.equal(pub.alternateSources, undefined);
  assert.deepEqual(pub.aliases, ['iem:AK_DCP:AGLA2', 'synoptic:AGLA2']);
});

test('distinct co-sited mountain sensors and elevation-mismatched IDs are never falsely merged', () => {
  const windnerd = record('windnerd', 'tiger-north', {
    name: 'Tiger Mtn North',
    latitude: 47.4995,
    longitude: -122.009,
    elevationM: 730,
  });
  const holfuy = record('holfuy', '9999', {
    name: 'Tiger Mtn South',
    latitude: 47.4995,
    longitude: -122.009,
    elevationM: 730,
  });
  const snotel = record('snotel', '888', {
    name: 'Tiger Summit SNOTEL',
    latitude: 47.4995,
    longitude: -122.009,
    elevationM: 730,
  });
  assert.equal(deduplicateCatalogueStations([windnerd, holfuy, snotel]).length, 3);

  // Reassigned ID with >150 m elevation disagreement at identical coordinates must not merge.
  const iemRwis = record('iem', 'CO_RWIS:CO069', {
    name: 'Punkin Center (47)',
    latitude: 39.63,
    longitude: -106.07,
    elevationM: 1630,
    locator: { network: 'CO_RWIS', stationId: 'CO069' },
  });
  const synRwis = record('synoptic', 'CO069', {
    name: 'Silverthorne RWIS',
    latitude: 39.63,
    longitude: -106.07,
    elevationM: 2747,
    locator: { stid: 'CO069' },
  });
  assert.equal(deduplicateCatalogueStations([iemRwis, synRwis]).length, 2);
});

test('moved station breaks outdated alias and identifier pairing', () => {
  const raws = record('raws', '500742', {
    name: 'ANGEL CREEK',
    latitude: 65.025,
    longitude: -146.23,
    elevationM: 335,
    aliases: ['synoptic:AGLA2'],
    alternateSources: [{
      uid: 'synoptic:AGLA2',
      vendor: 'synoptic',
      nativeId: 'AGLA2',
      locator: { stid: 'AGLA2' },
      capabilities: station.capabilities,
    }],
    locator: { wrccId: 'aang', nwsId: 'AGLA2' },
  });
  // synoptic:AGLA2 relocated ~11 km north.
  const movedSynoptic = record('synoptic', 'AGLA2', {
    name: 'ANGEL CREEK NEW SITE',
    latitude: 65.125,
    longitude: -146.23,
    elevationM: 340,
    locator: { stid: 'AGLA2' },
  });

  const result = deduplicateCatalogueStations([raws, movedSynoptic]);
  assert.equal(result.length, 2);
  const rawsOut = result.find(s => s.uid === 'raws:500742');
  const synOut = result.find(s => s.uid === 'synoptic:AGLA2');
  assert.ok(rawsOut && synOut);
  assert.equal(rawsOut.aliases, undefined);
  assert.equal(rawsOut.alternateSources, undefined);
});
