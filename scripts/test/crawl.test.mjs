import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createProviderFetch, memoryCache, openWindMapProvider, synopticProvider } from '@stations/providers';
import { annotateTerrain, sampleElevation } from '../annotate-terrain.mjs';
import {
  RUN_STATE_FILE,
  crawlCatalogue,
  loadKnownLaunches,
  selectVerificationSample,
} from '../crawl-na.mjs';
import { evaluatePublicationGates } from '../publication-gates.mjs';
import { uploadCheckpoints } from '../sync-crawl-checkpoints.mjs';

function station(id, country = 'US', overrides = {}) {
  return {
    uid: `windnerd:${id}`, vendor: 'windnerd', nativeId: id, name: id,
    latitude: 47.5, longitude: -122, elevationM: 100, country,
    region: null, timeZone: null, pageUrl: null,
    capabilities: { gustLull: false, temperature: false, conditions: false, history: false },
    samplingWindowSeconds: null, recommendedPollSeconds: 60, locator: { locationId: 101 },
    ...overrides,
  };
}

function setup(t, discover) {
  const directory = mkdtempSync(join(tmpdir(), 'stations-crawl-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return {
    output: join(directory, 'public'), cache: join(directory, 'private'),
    providers: { windnerd: { discover } }, vendors: ['windnerd'], regions: ['US'],
    launches: [], seeds: [], log: () => {}, verify: false,
    environment: { now: () => new Date('2026-10-26T12:00:00Z'), logger: () => {} },
  };
}
const json = path => JSON.parse(readFileSync(path, 'utf8'));

test('crawl applies curated short names and fill-only place fields from the overrides file', async t => {
  const options = setup(t, async () => [
    station('hatis', 'AM', {
      name: 'Hatis (IHATIS1)',
      elevationM: null,
      region: null,
      latitude: 40.3347,
      longitude: 44.73241,
    }),
    station('elevated', 'AM', {
      name: 'Already Elevated',
      latitude: 40.79,
      longitude: 43.85,
      elevationM: 1689,
      region: 'Shirak',
    }),
  ]);
  options.regions = ['AM'];
  options.overrides = join(options.output, '..', 'overrides.json');
  writeFileSync(options.overrides, `${JSON.stringify({
    schemaVersion: 1,
    stations: {
      'windnerd:hatis': { shortName: 'Hatis', elevationM: 2529, region: 'Kotayk' },
      'windnerd:elevated': { shortName: 'Maralik', elevationM: 1, region: 'Elsewhere' },
    },
  }, null, 2)}\n`);
  await crawlCatalogue(options);
  const output = json(join(options.output, 'stations.json'));
  const hatis = output.stations.find(item => item.uid === 'windnerd:hatis');
  const elevated = output.stations.find(item => item.uid === 'windnerd:elevated');
  assert.equal(hatis.shortName, 'Hatis');
  assert.equal(hatis.name, 'Hatis (IHATIS1)');
  assert.equal(hatis.elevationM, 2529);
  assert.equal(hatis.region, 'Kotayk');
  assert.equal(elevated.shortName, 'Maralik');
  assert.equal(elevated.elevationM, 1689);
  assert.equal(elevated.region, 'Shirak');

  options.overrides = join(options.output, '..', 'bad-overrides.json');
  writeFileSync(options.overrides, `${JSON.stringify({
    schemaVersion: 1,
    stations: { bad: { shortName: 'X' } },
  })}\n`);
  await assert.rejects(() => crawlCatalogue(options), /Invalid station overrides/);
});

test('crawl preserves unknown countries, keeps private locators outside public output, and hashes all artifacts', async t => {
  const secret = 'TEST_PRIVATE_LOCATOR';
  const options = setup(t, async () => [
    station('known', 'US', { locator: { locationId: 101, token: secret } }),
    station('unknown', null), station('canada', 'CA'),
  ]);
  const manifest = await crawlCatalogue(options);
  assert.equal(manifest.totalStations, 2);
  assert.equal(manifest.unknownCountryStations, 1);
  assert.equal(manifest.countsByRegion.US, 1);
  const output = json(join(options.output, 'stations.json'));
  assert.deepEqual(output.stations.map(station => station.country).sort(), ['US', null].sort());
  assert.ok(output.stations.every(station => Object.keys(station.locator).length === 0));
  const checkpointPath = join(options.cache, readdirSync(options.cache)[0]);
  assert.equal(json(checkpointPath).stations[0].locator.locationId, 101);
  assert.equal(statSync(checkpointPath).mode & 0o777, 0o600);
  for (const [path, artifact] of Object.entries(manifest.artifacts)) {
    const bytes = readFileSync(join(options.output, path));
    assert.equal(bytes.length, artifact.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    assert.equal((path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString().includes(secret), false);
  }
});

test('resume validates scope, seed revisions, and checkpoint records instead of trusting public shards', async t => {
  let calls = 0;
  const options = setup(t, async () => { calls += 1; return [station('us'), station('ca', 'CA')]; });
  await crawlCatalogue(options);
  const resumed = await crawlCatalogue({ ...options, resume: true });
  assert.equal(calls, 1);
  assert.equal(resumed.vendorRuns.windnerd.status, 'resumed');
  const ca = await crawlCatalogue({ ...options, regions: ['CA'], resume: true });
  assert.equal(calls, 2);
  assert.equal(ca.countsByRegion.CA, 1);
  assert.equal(readdirSync(join(options.output, 'regions')).includes('us.json'), false);
  await crawlCatalogue({ ...options, seeds: [station('new-seed')], resume: true });
  assert.equal(calls, 3);
  const checkpoint = readdirSync(options.cache).map(path => join(options.cache, path))
    .find(path => json(path).scope.regions[0] === 'US' && json(path).scope.seedDigest === createHash('sha256').update('[]').digest('hex'));
  const corrupted = json(checkpoint);
  corrupted.stations[0].nativeId = ' ';
  writeFileSync(checkpoint, JSON.stringify(corrupted));
  await crawlCatalogue({ ...options, resume: true });
  assert.equal(calls, 4);
});

test('failed or partial discovery never becomes a successful resume checkpoint and blocks last-good upload', async t => {
  let calls = 0;
  const options = setup(t, async () => {
    calls += 1;
    if (calls === 1) throw new Error('fixture failure');
    return [station('healthy'), { ...station('bad'), nativeId: ' ' }];
  });
  options.seeds = [station('fallback'), station('outside', 'CA')];
  const failed = await crawlCatalogue(options);
  assert.equal(failed.vendorRuns.windnerd.status, 'fallback');
  assert.equal(failed.totalStations, 1);
  assert.deepEqual(readdirSync(options.cache).filter(f => f !== RUN_STATE_FILE), []);
  assert.ok(readdirSync(options.cache).includes(RUN_STATE_FILE));
  assert.throws(
    () => uploadCheckpoints({ checkpointsDir: options.cache, log: () => {} }),
    /Refusing to overwrite last-good checkpoints\/stations-crawl\.tar\.gz.*windnerd/,
  );
  const partial = await crawlCatalogue({ ...options, resume: true });
  assert.equal(partial.vendorRuns.windnerd.status, 'partial');
  assert.equal(partial.totalStations, 1);
  assert.equal(calls, 2);
  assert.deepEqual(readdirSync(options.cache).filter(f => f !== RUN_STATE_FILE), []);
  assert.ok(readdirSync(options.cache).includes(RUN_STATE_FILE));
  assert.throws(
    () => uploadCheckpoints({ checkpointsDir: options.cache, log: () => {} }),
    /Refusing to overwrite last-good checkpoints\/stations-crawl\.tar\.gz.*windnerd/,
  );
});

test('invalid crawl options fail before invoking a provider or writing public checkpoints', async t => {
  const options = setup(t, () => { throw new Error('must not run'); });
  for (const overrides of [
    { regions: ['invalid'] }, { vendors: ['toString'] }, { vendors: [] },
    { corridorKm: -1 }, { maxLaunchKm: 10, corridorKm: 25 },
    { cache: join(options.output, 'private') },
  ]) await assert.rejects(crawlCatalogue({ ...options, ...overrides }));
});

test('symlinked cache roots and ancestors cannot place private checkpoints in public output', async t => {
  let calls = 0;
  const options = setup(t, async () => { calls += 1; return [station('private')]; });
  mkdirSync(options.output);
  symlinkSync(options.output, options.cache, 'dir');
  await assert.rejects(crawlCatalogue(options), /must be separate/);
  await assert.rejects(crawlCatalogue({ ...options, cache: join(options.cache, 'nested') }), /must be separate/);
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(options.output), ['nested']);
  assert.deepEqual(readdirSync(join(options.output, 'nested')), []);
});

test('direct provider metadata wins over unwrapped aggregators in either crawl order', async t => {
  const direct = station('42', 'US', {
    uid: 'holfuy:42', vendor: 'holfuy', name: 'Direct station', locator: { stationId: '42' },
  });
  const aggregate = station('copy', 'US', {
    uid: 'windsmobi:copy', vendor: 'windsmobi', name: 'Aggregator copy',
    latitude: 47.6, locator: { pvCode: 'holfuy', pvId: '42' },
  });
  const options = setup(t, async () => []);
  options.providers = {
    holfuy: { discover: async () => [direct] },
    windsmobi: { discover: async () => [aggregate] },
  };
  for (const vendors of [['holfuy', 'windsmobi'], ['windsmobi', 'holfuy']]) {
    await crawlCatalogue({ ...options, vendors });
    const { stations } = json(join(options.output, 'stations.json'));
    assert.equal(stations.length, 1);
    assert.equal(stations[0].name, 'Direct station');
    assert.equal(stations[0].latitude, direct.latitude);
    assert.ok(stations[0].aliases.includes('windsmobi:copy'));
  }
});

test('simulated HTTP 403 and HTTP 200 summary-denial Synoptic runs emit auth_denied, preserve prior checkpoint, and retry on --resume', async t => {
  const secretToken = 'SECRET_CRAWL_TOKEN_DO_NOT_LEAK';
  const obsTime = '2026-10-26T11:55:00Z';
  const okBody = JSON.stringify({
    SUMMARY: { RESPONSE_CODE: 1, RESPONSE_MESSAGE: 'OK' },
    STATION: [
      {
        STID: 'KSEA',
        NAME: 'Seattle Tacoma',
        LATITUDE: '47.45',
        LONGITUDE: '-122.30',
        ELEVATION: '433',
        STATE: 'WA',
        COUNTRY: 'US',
        TIMEZONE: 'America/Los_Angeles',
        MNET_ID: '1',
        UNITS: { elevation: 'ft' },
        OBSERVATIONS: {
          wind_speed_value_1: { value: 5.1, date_time: obsTime },
          wind_direction_value_1: { value: 180, date_time: obsTime },
        },
      },
    ],
  });

  for (const failureMode of ['http_403', 'summary_denial']) {
    const directory = mkdtempSync(join(tmpdir(), `stations-synoptic-${failureMode}-`));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let phase = 'healthy';
    let synopticCalls = 0;

    const makeEnv = isoTime => ({
      now: () => new Date(isoTime),
      cache: memoryCache(),
      logger: () => {},
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async () => {
          synopticCalls += 1;
          if (phase === 'healthy') {
            return new Response(okBody, { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (failureMode === 'http_403') {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response(
            JSON.stringify({ SUMMARY: { RESPONSE_CODE: 401, RESPONSE_MESSAGE: 'Invalid token' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      }),
    });

    const baseOpts = {
      output: join(directory, 'public'),
      cache: join(directory, 'private'),
      providers: { synoptic: synopticProvider },
      vendors: ['synoptic'],
      regions: ['US'],
      launches: [],
      seeds: [],
      credentials: { synopticCrawlToken: secretToken },
      verify: false,
      log: () => {},
    };

    // 1. Initial healthy crawl writes last-good checkpoint at T1.
    const t1 = '2026-10-26T12:00:00.000Z';
    const good = await crawlCatalogue({ ...baseOpts, environment: makeEnv(t1) });
    assert.equal(good.vendorRuns.synoptic.status, 'ok');
    assert.equal(good.totalStations, 1);
    const checkpointFile = readdirSync(baseOpts.cache).find(f => f.startsWith('synoptic-') && f.endsWith('.json'));
    assert.ok(checkpointFile);
    const savedBefore = readFileSync(join(baseOpts.cache, checkpointFile), 'utf8');

    // 2. Denied crawl with carryForward emits auth_denied, preserves prior good checkpoint, and preserves sourceGeneratedAt=T1.
    phase = 'denied';
    const t2 = '2026-10-27T12:00:00.000Z';
    const denied = await crawlCatalogue({ ...baseOpts, carryForward: true, environment: makeEnv(t2) });
    assert.equal(denied.vendorRuns.synoptic.status, 'auth_denied');
    assert.equal(denied.vendorRuns.synoptic.carriedForward, true);
    assert.equal(denied.vendorRuns.synoptic.sourceGeneratedAt, t1);
    assert.equal(denied.totalStations, 1);
    assert.ok(denied.vendorRuns.synoptic.diagnostics.some(d => d.outcome === 'auth_denied'));
    assert.equal(JSON.stringify(denied).includes(secretToken), false);
    assert.equal(readFileSync(join(baseOpts.cache, checkpointFile), 'utf8'), savedBefore);
    assert.ok(readdirSync(baseOpts.cache).includes(RUN_STATE_FILE));

    // 3. --resume retries Synoptic upstream (because it failed in run 2) and updates checkpoint once recovered.
    phase = 'healthy';
    const callsBeforeResume = synopticCalls;
    const t3 = '2026-10-28T12:00:00.000Z';
    const retried = await crawlCatalogue({ ...baseOpts, resume: true, environment: makeEnv(t3) });
    assert.ok(synopticCalls > callsBeforeResume, '--resume must retry failed vendor upstream');
    assert.equal(retried.vendorRuns.synoptic.status, 'ok');
    assert.equal(retried.vendorRuns.synoptic.sourceGeneratedAt, t3);
    assert.equal(readdirSync(baseOpts.cache).includes(RUN_STATE_FILE), false);
  }
});

test('unreadable or malformed windgrams and flyingsites files fail loud instead of silently returning 0 launches', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stations-launches-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const windgramsPath = join(directory, 'sites.json');
  const flyingDir = join(directory, 'flyingsites');
  mkdirSync(flyingDir, { recursive: true });

  writeFileSync(windgramsPath, '{ not valid json');
  assert.throws(
    () => loadKnownLaunches({ windgramsSitesPath: windgramsPath, flyingSitesDir: flyingDir, regions: ['US'] }),
    /Failed to parse windgrams launch sites/,
  );

  const options = setup(t, async () => [station('us-1', 'US')]);
  delete options.launches;
  options.launchSources = { windgramsSitesPath: windgramsPath, flyingSitesDir: flyingDir };
  await assert.rejects(() => crawlCatalogue(options), /Failed to parse windgrams launch sites/);

  writeFileSync(windgramsPath, JSON.stringify({ sites: [] }));
  writeFileSync(join(flyingDir, 'us.geojson.json'), '{ broken geojson');
  assert.throws(
    () => loadKnownLaunches({ windgramsSitesPath: windgramsPath, flyingSitesDir: flyingDir, regions: ['US'] }),
    /Failed to parse flying sites GeoJSON/,
  );
});

test('production stratified verification replaces the 40-row cliff and protects against transient feed outages', async t => {
  const stations50 = Array.from({ length: 50 }, (_, idx) =>
    station(`st-${String(idx).padStart(2, '0')}`, 'US', {
      region: idx < 25 ? 'WA' : 'CA',
    }),
  );

  // Bounded stratified sampling works smoothly across 40, 41, and 50 rows with seeds prioritized.
  const sample40 = selectVerificationSample(stations50.slice(0, 40), {
    seedIds: new Set(['windnerd:st-00']),
    maxSample: 12,
  });
  const sample41 = selectVerificationSample(stations50.slice(0, 41), {
    seedIds: new Set(['windnerd:st-00']),
    maxSample: 12,
  });
  assert.equal(sample40.length, 12);
  assert.equal(sample41.length, 12);
  assert.ok(sample41.some(s => s.region === 'WA') && sample41.some(s => s.region === 'CA'));

  // Healthy verification prunes only stale stations.
  const options = setup(t, async () => stations50);
  options.verify = true;
  options.verifySampleSize = 10;
  options.loadFeed = async ({ stations }) => ({
    stations: stations.map((cfg, idx) => ({
      id: cfg.id,
      status: 'ok',
      reading: {
        observedAt: idx === 0 ? '2020-01-01T00:00:00Z' : '2026-10-26T11:55:00Z',
        windAvgMps: 5,
      },
    })),
  });
  const healthy = await crawlCatalogue(options);
  assert.equal(healthy.vendorRuns.windnerd.status, 'ok');
  assert.equal(healthy.totalStations, 49);
  const checkpointFile = readdirSync(options.cache).find(f => f.startsWith('windnerd-') && f.endsWith('.json'));
  const savedGood = readFileSync(join(options.cache, checkpointFile), 'utf8');

  // Transient feed outage during verification does NOT wipe all stations and preserves prior checkpoint.
  const outage = await crawlCatalogue({
    ...options,
    loadFeed: async ({ stations }) => ({
      stations: stations.map(cfg => ({ id: cfg.id, status: 'unavailable', reading: null })),
    }),
  });
  assert.equal(outage.vendorRuns.windnerd.status, 'partial');
  assert.equal(outage.totalStations, 50);
  assert.equal(readFileSync(join(options.cache, checkpointFile), 'utf8'), savedGood);

  // Stations the upstream answers for with no usable wind (contract_break) are
  // dead, not an outage: a mostly-dead sample prunes them instead of going partial.
  const mostlyDead = await crawlCatalogue({
    ...options,
    loadFeed: async ({ stations }) => ({
      stations: stations.map((cfg, idx) => idx < 3
        ? { id: cfg.id, status: 'ok', reading: { observedAt: '2026-10-26T11:55:00Z', windAvgMps: 5 } }
        : { id: cfg.id, status: 'unavailable', reason: idx === 3 ? 'upstream_error' : 'contract_break', reading: null }),
    }),
  });
  assert.equal(mostlyDead.vendorRuns.windnerd.status, 'ok');
  assert.equal(mostlyDead.totalStations, 43);
  // A whole sample of contract breaks still reads as a format change, not 10 dead stations.
  const allBroken = await crawlCatalogue({
    ...options,
    loadFeed: async ({ stations }) => ({
      stations: stations.map(cfg => ({ id: cfg.id, status: 'unavailable', reason: 'contract_break', reading: null })),
    }),
  });
  assert.equal(allBroken.vendorRuns.windnerd.status, 'partial');
  assert.equal(allBroken.totalStations, 50);
  // Without one fresh reading, contract breaks still count toward an outage.
  const staleAndBroken = await crawlCatalogue({
    ...options,
    loadFeed: async ({ stations }) => ({
      stations: stations.map((cfg, idx) => idx === 0
        ? { id: cfg.id, status: 'ok', reading: { observedAt: '2020-01-01T00:00:00Z', windAvgMps: 5 } }
        : { id: cfg.id, status: 'unavailable', reason: 'contract_break', reading: null }),
    }),
  });
  assert.equal(staleAndBroken.vendorRuns.windnerd.status, 'partial');
  assert.equal(staleAndBroken.totalStations, 50);

  // Unconfigured stations (reason not_configured, as the feed reports them) do not trip inconclusive/partial and are not pruned.
  const unconfigured = await crawlCatalogue({
    ...options,
    loadFeed: async ({ stations }) => ({
      stations: stations.map(cfg => ({ id: cfg.id, status: 'unavailable', reason: 'not_configured', reading: null })),
    }),
  });
  assert.equal(unconfigured.vendorRuns.windnerd.status, 'ok');
  assert.equal(unconfigured.totalStations, 50);

  // Synoptic with only synopticCrawlToken (no synopticToken) passes crawl token to real loadStationFeed verification instead of reporting not_configured.
  const synDir = mkdtempSync(join(tmpdir(), 'stations-synoptic-verify-'));
  t.after(() => rmSync(synDir, { recursive: true, force: true }));
  const seenVerifyUrls = [];
  const synResult = await crawlCatalogue({
    output: join(synDir, 'public'),
    cache: join(synDir, 'private'),
    providers: {
      synoptic: {
        discover: async () => [
          station('KSEA', 'US', { uid: 'synoptic:KSEA', vendor: 'synoptic', nativeId: 'KSEA', locator: { stid: 'KSEA' } }),
        ],
      },
    },
    vendors: ['synoptic'],
    regions: ['US'],
    launches: [],
    seeds: [],
    credentials: { synopticCrawlToken: 'crawl-only-token' },
    verify: true,
    environment: {
      now: () => new Date('2026-10-26T12:00:00Z'),
      cache: memoryCache(),
      logger: () => {},
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async input => {
          seenVerifyUrls.push(String(input));
          return new Response(
            JSON.stringify({
              SUMMARY: { RESPONSE_CODE: 1, RESPONSE_MESSAGE: 'OK' },
              STATION: [
                {
                  STID: 'KSEA',
                  NAME: 'Seattle Tacoma',
                  LATITUDE: '47.45',
                  LONGITUDE: '-122.30',
                  OBSERVATIONS: {
                    wind_speed_value_1: { value: 4.5, date_time: '2026-10-26T11:55:00Z' },
                    wind_direction_value_1: { value: 180, date_time: '2026-10-26T11:55:00Z' },
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      }),
    },
    log: () => {},
  });
  assert.equal(synResult.vendorRuns.synoptic.status, 'ok');
  assert.equal(synResult.totalStations, 1);
  assert.equal(seenVerifyUrls.length, 1);
  assert.ok(seenVerifyUrls[0].includes('token=crawl-only-token'));
});

test('non-fatal per-entry parse skips in openwindmap keep status ok and do not mark failedVendors', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'stations-owm-skip-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = await crawlCatalogue({
    output: join(directory, 'public'),
    cache: join(directory, 'private'),
    providers: { openwindmap: openWindMapProvider },
    vendors: ['openwindmap'],
    regions: ['US'],
    launches: [],
    seeds: [],
    verify: false,
    environment: {
      now: () => new Date('2026-10-26T12:00:00Z'),
      cache: memoryCache(),
      logger: () => {},
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async () =>
          new Response(
            JSON.stringify({
              data: [
                {
                  id: 998,
                  meta: { name: 'Bad speed entry' },
                  location: { latitude: 47.5, longitude: -122.0, success: true },
                  measurements: { date: '2026-10-26T11:55:00Z', wind_speed_avg: 10000 },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      }),
    },
    log: () => {},
  });
  assert.equal(result.vendorRuns.openwindmap.status, 'ok');
  assert.ok(result.vendorRuns.openwindmap.diagnostics.some(d => d.kind === 'entry_skip'));
  assert.equal(readdirSync(join(directory, 'private')).includes(RUN_STATE_FILE), false);
});

test('annotateTerrain rejects Terrarium nodata, excludes marine buoys, and reuses unchanged entries incrementally', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stations-terrain-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outPath = join(dir, 'landforms.json');

  // Nodata pixel RGB(0, 0, 0) decodes to -32768 and must return null
  const nodataTile = { width: 256, channels: 3, pixels: Buffer.alloc(256 * 256 * 3, 0) };
  assert.equal(sampleElevation(nodataTile, 40.0, -105.0), null);

  // Constant 1000 m tile: 1000 + 32768 = 33768 = 131 * 256 + 232
  const flatTile = { width: 256, channels: 3, pixels: Buffer.alloc(256 * 256 * 3) };
  for (let i = 0; i < flatTile.pixels.length; i += 3) {
    flatTile.pixels[i] = 131;
    flatTile.pixels[i + 1] = 232;
    flatTile.pixels[i + 2] = 0;
  }

  let tileReads = 0;
  const readTile = async () => {
    tileReads += 1;
    return flatTile;
  };

  const landStation = station('land1', 'US', { latitude: 40.0, longitude: -105.0, elevationM: null });
  const marineBuoy = station('buoy1', 'US', {
    uid: 'ndbc:41048',
    vendor: 'ndbc',
    nativeId: '41048',
    category: 'marine',
    latitude: 31.878,
    longitude: -69.722,
    elevationM: null,
  });

  const first = await annotateTerrain({
    stations: [landStation, marineBuoy],
    outPath,
    incremental: false,
    readTile,
    log: () => {},
  });
  assert.equal(first.skippedMarine, 1);
  assert.ok(first.document.stations['windnerd:land1']);
  assert.equal(first.document.stations['ndbc:41048'], undefined);
  assert.equal(first.document.stations['windnerd:land1'].latitude, 40);
  assert.equal(first.document.stations['windnerd:land1'].longitude, -105);
  assert.equal(first.document.stations['windnerd:land1'].elevationM, 1000);
  assert.ok(tileReads > 0);

  // Incremental run with unchanged station fetches 0 tiles
  tileReads = 0;
  const second = await annotateTerrain({
    stations: [landStation, marineBuoy],
    outPath,
    incremental: true,
    readTile,
    log: () => {},
  });
  assert.equal(second.reusedCount, 1);
  assert.equal(second.computedCount, 0);
  assert.equal(tileReads, 0);

  // Moving the station > 250 m invalidates the cached sample and re-fetches
  const movedStation = { ...landStation, latitude: 40.05, longitude: -105.0 };
  const third = await annotateTerrain({
    stations: [movedStation],
    outPath,
    incremental: true,
    readTile,
    log: () => {},
  });
  assert.equal(third.reusedCount, 0);
  assert.equal(third.computedCount, 1);
  assert.equal(third.document.stations['windnerd:land1'].latitude, 40.05);
  assert.ok(tileReads > 0);
});

test('crawlCatalogue and publication gates flag >50 km station relocations', async t => {
  const baselineStation = station('C4629', 'US', { latitude: 41.4, longitude: -81.7 });
  const movedStation = station('C4629', 'US', { latitude: 40.76, longitude: -111.89 });

  const options = setup(t, async () => [movedStation]);
  options.previousStations = [baselineStation];
  const manifest = await crawlCatalogue(options);
  assert.equal(manifest.relocatedStations?.length, 1);
  assert.equal(manifest.relocatedStations[0].uid, 'windnerd:C4629');
  assert.ok(manifest.relocatedStations[0].distanceKm > 2500);

  const report = evaluatePublicationGates({
    candidate: { stations: [movedStation] },
    baseline: { stations: [baselineStation] },
    minStations: 1,
  });
  assert.equal(report.relocatedStations.length, 1);
  assert.equal(report.relocatedStations[0].uid, 'windnerd:C4629');
  assert.ok(report.warnings.some(w => w.includes('relocated > 50 km')));
});

test('crawlCatalogue sanitizes non-IANA upstream timeZones to null instead of dropping stations or marking partial', async t => {
  const options = setup(t, async () => [
    station('bad-tz', 'US', { timeZone: 'US/Fake_Non_IANA', longitude: 180, latitude: 52.0 }),
    station('good-tz', 'US', { timeZone: 'America/Los_Angeles' }),
  ]);
  const manifest = await crawlCatalogue(options);
  assert.equal(manifest.vendorRuns.windnerd.status, 'ok');
  assert.equal(manifest.totalStations, 2);
  const output = json(join(options.output, 'stations.json'));
  const badTz = output.stations.find(item => item.uid === 'windnerd:bad-tz');
  const goodTz = output.stations.find(item => item.uid === 'windnerd:good-tz');
  assert.ok(badTz, 'station with invalid upstream timeZone must not be dropped');
  assert.equal(badTz.timeZone, null);
  assert.equal(badTz.longitude, -180);
  assert.equal(goodTz.timeZone, 'America/Los_Angeles');
});

test('crawl manifest records discoveryMode, expectedQueries, completedQueries, and per-region ledger across resume', async t => {
  const options = setup(t, async discoverOpts => {
    discoverOpts.onDiscoveryLedger?.({
      discoveryMode: 'enumerated',
      expectedQueries: 66,
      completedQueries: 66,
      byRegion: {
        US: { discoveryMode: 'enumerated', expectedQueries: 35, completedQueries: 35 },
        CA: { discoveryMode: 'enumerated', expectedQueries: 20, completedQueries: 20 },
        MX: { discoveryMode: 'enumerated', expectedQueries: 4, completedQueries: 4 },
        AM: { discoveryMode: 'enumerated', expectedQueries: 1, completedQueries: 1 },
        NZ: { discoveryMode: 'enumerated', expectedQueries: 6, completedQueries: 6 },
      },
    });
    return [station('us-1', 'US')];
  });
  const first = await crawlCatalogue(options);
  assert.equal(first.vendorRuns.windnerd.discoveryMode, 'enumerated');
  assert.equal(first.vendorRuns.windnerd.expectedQueries, 66);
  assert.equal(first.vendorRuns.windnerd.completedQueries, 66);
  assert.equal(first.vendorRuns.windnerd.regions.NZ.completedQueries, 6);

  const resumed = await crawlCatalogue({ ...options, resume: true });
  assert.equal(resumed.vendorRuns.windnerd.status, 'resumed');
  assert.equal(resumed.vendorRuns.windnerd.discoveryMode, 'enumerated');
  assert.equal(resumed.vendorRuns.windnerd.expectedQueries, 66);
  assert.equal(resumed.vendorRuns.windnerd.completedQueries, 66);
  assert.equal(resumed.vendorRuns.windnerd.regions.NZ.expectedQueries, 6);
});
