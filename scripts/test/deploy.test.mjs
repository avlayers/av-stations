import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { INITIAL_SEED_STATIONS } from '@stations/providers';
import { deduplicateCatalogueStations, parseStationCatalogueJson } from '@stations/contracts';
import {
  buildDeployArtifacts,
  publishRevisionedArtifacts,
  putObjectArgs,
  verifyUploadedArtifact,
} from '../export-deploy-catalogue.mjs';
import { loadExplorerCatalogue } from '../serve-explorer.mjs';
import {
  catalogueManifestKey,
  createRevisionedCatalogue,
} from '../../deploy/worker/catalogue.ts';
import {
  DEFAULT_MIN_LAUNCHES_INDEXED,
  evaluatePublicationGates,
  formatPublicationSummaryMarkdown,
} from '../publication-gates.mjs';
import {
  CHECKPOINTS_KEY,
  RUN_STATE_FILE,
  isMissingObject,
  runCheckpointsKey,
  uploadCheckpoints,
} from '../sync-crawl-checkpoints.mjs';
import { planWorkerSecrets, validateWorkerSecretEnv } from '../sync-worker-secrets.mjs';
import { readWorkerConfig, root } from '../workspace.mjs';

const catalogue = {
  schemaVersion: 1,
  generatedAt: '2026-10-27T08:14:21.397Z',
  regions: ['US', 'CA'],
  stations: INITIAL_SEED_STATIONS,
};

test('deploy artifacts keep locators private and share one generatedAt', () => {
  const built = buildDeployArtifacts(catalogue);
  assert.equal(built.stations, INITIAL_SEED_STATIONS.length);
  assert.ok(built.hydratedStations > 0);
  assert.deepEqual(
    built.artifacts.map(artifact => artifact.kind),
    ['hydrated', 'json', 'geojson', 'live', 'liveGeojson', 'mapDirectory', 'mapDirectoryAll'],
  );

  const [hydrated, json, geojson] = built.artifacts.slice(0, 3).map(artifact => JSON.parse(artifact.text));
  assert.equal(hydrated.generatedAt, catalogue.generatedAt);
  assert.equal(json.generatedAt, catalogue.generatedAt);
  assert.equal(geojson.generatedAt, catalogue.generatedAt);
  assert.deepEqual(Object.keys(hydrated), ['schemaVersion', 'generatedAt', 'regions', 'stations']);
  assert.ok(hydrated.stations.some(station => Object.keys(station.locator).length > 0));
  assert.ok(json.stations.every(station => Object.keys(station.locator).length === 0));
  assert.equal(geojson.type, 'FeatureCollection');
  assert.equal(geojson.features.length, INITIAL_SEED_STATIONS.length);
  assert.ok(!built.artifacts[1].text.includes('"locator":{"') && !built.artifacts[2].text.includes('"locator"'));
  assert.equal(built.artifacts[2].contentType, 'application/geo+json; charset=utf-8');
});

test('the lean live artifact is gzipped, schema-valid and locator-free', () => {
  const built = buildDeployArtifacts(catalogue);
  const live = built.artifacts.find(artifact => artifact.kind === 'live');
  assert.ok(live, 'a live artifact is emitted');
  assert.equal(live.contentType, 'application/json; charset=utf-8');
  assert.equal(live.contentEncoding, 'gzip');
  assert.ok(Buffer.isBuffer(live.bytes));
  assert.equal(live.text, undefined);

  const raw = gunzipSync(live.bytes).toString('utf8');
  const document = parseStationCatalogueJson(raw);
  assert.ok(document, 'the lean document is schema-valid');
  assert.equal(document.generatedAt, catalogue.generatedAt);
  assert.ok(document.stations.every(station => Object.keys(station.locator).length === 0));
  assert.ok(document.stations.every(station => station.launchContext === undefined));
  assert.ok(document.stations.every(station => station.landform === undefined && station.tpiM === undefined));
  assert.ok(document.stations.every(station => typeof station.uid === 'string' && typeof station.latitude === 'number'));
  assert.equal(built.liveStations, document.stations.length);
  // The lean artifact never carries private adapter locators.
  assert.ok(!raw.includes('"locator":{"'));

  const liveGeojson = built.artifacts.find(artifact => artifact.kind === 'liveGeojson');
  assert.ok(liveGeojson, 'a liveGeojson artifact is emitted');
  assert.equal(liveGeojson.contentType, 'application/geo+json; charset=utf-8');
  assert.equal(liveGeojson.contentEncoding, 'gzip');
  assert.ok(Buffer.isBuffer(liveGeojson.bytes));
  const rawGeojson = gunzipSync(liveGeojson.bytes).toString('utf8');
  const parsedGeojson = JSON.parse(rawGeojson);
  assert.equal(parsedGeojson.type, 'FeatureCollection');
  assert.equal(parsedGeojson.generatedAt, catalogue.generatedAt);
  assert.equal(parsedGeojson.features.length, built.liveStations);
  assert.ok(!rawGeojson.includes('"locator"'));
});

test('deploy artifacts refuse empty, shrunken, unhydrated or oversized catalogues', () => {
  assert.throws(() => buildDeployArtifacts({ ...catalogue, stations: [] }), /no stations/);
  assert.throws(
    () => buildDeployArtifacts(catalogue, { minStations: INITIAL_SEED_STATIONS.length + 1 }),
    /below the required \d+; a degraded crawl is not published/,
  );
  assert.ok(buildDeployArtifacts(catalogue, { minStations: INITIAL_SEED_STATIONS.length }));
  assert.throws(
    () => buildDeployArtifacts({ ...catalogue, stations: catalogue.stations.map(station => ({ ...station, locator: {} })) }),
    /Only 0 of \d+ stations carry a locator/,
  );
  const mostlyUnhydrated = catalogue.stations.map((station, index) => (index === 0 ? station : { ...station, locator: {} }));
  assert.throws(
    () => buildDeployArtifacts({ ...catalogue, stations: mostlyUnhydrated }),
    /Only 1 of \d+ stations carry a locator.*sync-crawl-checkpoints/,
  );
  assert.ok(buildDeployArtifacts({ ...catalogue, stations: mostlyUnhydrated }, { minHydratedShare: 0 }));
  assert.throws(() => buildDeployArtifacts(catalogue, { maxHydratedBytes: 1024 }), /above the 0 MiB limit; shard/);
});

test('readWorkerConfig resolves the Worker name, bucket and key prefix from wrangler.json', () => {
  const config = readWorkerConfig();
  assert.equal(config.name, 'stations');
  assert.equal(config.bucket, 'stations-catalogue-private');
  assert.equal(config.prefix, 'catalogue/stations');
});

test('crawl checkpoints live under a private key and a first restore tolerates an absent object', () => {
  assert.match(CHECKPOINTS_KEY, /^checkpoints\/.+\.tar\.gz$/);
  assert.ok(isMissingObject('✘ [ERROR] The specified key does not exist.'));
  assert.ok(!isMissingObject('✘ [ERROR] Authentication error [code: 10000]'));
  assert.ok(!isMissingObject(undefined));
});

test('planWorkerSecrets distinguishes additions/updates and requires allowDelete for removals', () => {
  const names = ['A_KEY', 'B_KEY', 'C_KEY', 'D_KEY', 'E_KEY'];
  const blocked = planWorkerSecrets(
    names,
    { A_KEY: ' a-value ', B_KEY: '', D_KEY: undefined, E_KEY: 'new-value' },
    ['B_KEY', 'A_KEY'],
  );
  assert.deepEqual(blocked.patch, { A_KEY: 'a-value', E_KEY: 'new-value' });
  assert.deepEqual(blocked.added, ['E_KEY']);
  assert.deepEqual(blocked.updated, ['A_KEY']);
  assert.deepEqual(blocked.set, ['A_KEY', 'E_KEY']);
  assert.deepEqual(blocked.removed, []);
  assert.deepEqual(blocked.blockedRemovals, ['B_KEY']);
  assert.deepEqual(blocked.absent, ['C_KEY', 'D_KEY']);

  const allowed = planWorkerSecrets(
    names,
    { A_KEY: ' a-value ', B_KEY: '', D_KEY: undefined, E_KEY: 'new-value' },
    ['B_KEY', 'A_KEY'],
    { allowDelete: true },
  );
  assert.deepEqual(allowed.patch, { A_KEY: 'a-value', B_KEY: null, E_KEY: 'new-value' });
  assert.deepEqual(allowed.removed, ['B_KEY']);
  assert.deepEqual(allowed.blockedRemovals, []);

  const untouched = planWorkerSecrets(names, {}, []);
  assert.deepEqual(untouched.patch, {});
  assert.deepEqual(untouched.absent, names);
});

test('putObjectArgs passes --content-encoding only when the artifact declares one', () => {
  const gzipped = putObjectArgs({
    bucket: 'stations-catalogue-private',
    key: 'catalogue/stations.live.json.gz',
    file: '/tmp/stations.live.json.gz',
    contentType: 'application/json; charset=utf-8',
    contentEncoding: 'gzip',
    mode: 'remote',
  });
  assert.deepEqual(gzipped, [
    'r2', 'object', 'put', 'stations-catalogue-private/catalogue/stations.live.json.gz',
    '--file', '/tmp/stations.live.json.gz',
    '--content-type', 'application/json; charset=utf-8',
    '--content-encoding', 'gzip',
    '--remote',
  ]);

  const plain = putObjectArgs({
    bucket: 'stations-catalogue-private',
    key: 'catalogue/stations.public.json',
    file: '/tmp/stations.public.json',
    contentType: 'application/json; charset=utf-8',
    mode: 'local',
  });
  assert.equal(plain.includes('--content-encoding'), false);
  assert.equal(plain.at(-1), '--local');
});

test('worker secret sync rejects ambiguous or deprecated SYNOPTIC_API_KEY env and prunes it from the Worker without allowDelete', () => {
  assert.throws(
    () => validateWorkerSecretEnv({ SYNOPTIC_TOKEN: 'tok', SYNOPTIC_API_KEY: 'legacy-key' }),
    /Ambiguous Synoptic credentials/,
  );
  assert.throws(
    () => validateWorkerSecretEnv({ SYNOPTIC_API_KEY: 'legacy-key' }),
    /Deprecated SYNOPTIC_API_KEY/,
  );
  const pruned = planWorkerSecrets(
    ['SYNOPTIC_TOKEN'],
    { SYNOPTIC_TOKEN: 'pre-provisioned-token' },
    ['SYNOPTIC_TOKEN', 'SYNOPTIC_API_KEY'],
  );
  assert.deepEqual(pruned.patch, { SYNOPTIC_TOKEN: 'pre-provisioned-token', SYNOPTIC_API_KEY: null });
  assert.deepEqual(pruned.removed, ['SYNOPTIC_API_KEY']);
  assert.deepEqual(pruned.blockedRemovals, []);
});

test('checkpoint sync isolates failed runs under checkpoints/runs/<runId>.tar.gz and refuses to overwrite last-good', t => {
  assert.equal(runCheckpointsKey('987654'), 'checkpoints/runs/987654.tar.gz');
  assert.throws(() => runCheckpointsKey('../escape'), /Invalid runId/);

  const dir = mkdtempSync(join(tmpdir(), 'stations-ckpt-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'synoptic-abc.json'), JSON.stringify({ stations: [] }));
  writeFileSync(
    join(dir, RUN_STATE_FILE),
    JSON.stringify({ schemaVersion: 1, failedVendors: { synoptic: { status: 'auth_denied' } } }),
  );
  assert.throws(
    () => uploadCheckpoints({ checkpointsDir: dir, log: () => {} }),
    /Refusing to overwrite last-good checkpoints\/stations-crawl\.tar\.gz/,
  );
});

test('publication gates block single-region US state-group loss, low launchesIndexed, vendor drops, and 10 km launch coverage loss', () => {
  const mkStations = (vendor, country, region, count, launchPrefix = null) =>
    Array.from({ length: count }, (_, idx) => ({
      uid: `${vendor}:${country}:${region}:${idx}`,
      vendor,
      nativeId: `${region}${idx}`,
      name: `${region} ${idx}`,
      latitude: 47.5,
      longitude: -122.0,
      country,
      region,
      launchContext: launchPrefix
        ? {
            nearestLaunchSlug: `${launchPrefix}-${idx}`,
            nearestLaunchName: `Launch ${idx}`,
            distanceKm: 4.2,
          }
        : undefined,
    }));

  const baselineStations = [
    ...mkStations('synoptic', 'US', 'WA', 30, 'nw-launch'),
    ...mkStations('synoptic', 'US', 'CA', 150),
    ...mkStations('synoptic', 'US', 'TX', 150),
    ...mkStations('iem', 'US', 'OH', 150),
    ...mkStations('awc', 'US', 'NY', 150),
    ...mkStations('holfuy', 'NZ', null, 40),
  ];
  const baseline = { stations: baselineStations };
  const healthyManifest = {
    launchesIndexed: DEFAULT_MIN_LAUNCHES_INDEXED + 200,
    vendorRuns: {
      synoptic: { status: 'ok', sourceGeneratedAt: '2026-12-14T06:00:00Z', diagnostics: [] },
      iem: { status: 'ok', sourceGeneratedAt: '2026-12-14T06:00:00Z', diagnostics: [] },
    },
  };

  // Healthy candidate passes all gates and formats Markdown summary.
  const okReport = evaluatePublicationGates({
    candidate: baseline,
    baseline,
    manifest: healthyManifest,
    minLaunchesIndexed: DEFAULT_MIN_LAUNCHES_INDEXED,
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.failures.length, 0);
  const md = formatPublicationSummaryMarkdown(okReport);
  assert.match(md, /### Per-Vendor Diff/);
  assert.match(md, /### US State-Group Diff/);

  // Losing only WA (us-batch-0: AK,WA,OR,ID,MT,WY,HI) leaves total > 95% of baseline,
  // yet blocks publication on both the US state-group gate and 10 km launch coverage gate.
  const lostNw = {
    stations: baselineStations.filter(s => s.region !== 'WA'),
  };
  assert.ok(lostNw.stations.length > baselineStations.length * 0.9);
  const nwReport = evaluatePublicationGates({
    candidate: lostNw,
    baseline,
    manifest: healthyManifest,
    minLaunchesIndexed: DEFAULT_MIN_LAUNCHES_INDEXED,
  });
  assert.equal(nwReport.ok, false);
  assert.ok(
    nwReport.failures.some(msg => msg.includes('us-batch-0') && msg.includes('AK,WA,OR,ID,MT,WY,HI')),
    `expected us-batch-0 failure, got: ${nwReport.failures.join(' | ')}`,
  );
  assert.ok(
    nwReport.failures.some(msg => msg.includes('Launch 10 km coverage dropped')),
    `expected 10 km launch coverage failure, got: ${nwReport.failures.join(' | ')}`,
  );

  // Low launchesIndexed blocks publication with specific error message.
  const lowLaunches = evaluatePublicationGates({
    candidate: baseline,
    baseline,
    manifest: { ...healthyManifest, launchesIndexed: 0 },
    minLaunchesIndexed: DEFAULT_MIN_LAUNCHES_INDEXED,
  });
  assert.equal(lowLaunches.ok, false);
  assert.ok(lowLaunches.failures.some(msg => msg.includes('launchesIndexed is 0, below required floor 1200')));
});

test('publication gates pass cleanly on the committed catalogue with non-zero 10 km launch coverage and degraded=false', () => {
  const stationsDoc = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../data/catalogue/stations.json'), 'utf8'),
  );
  const manifestDoc = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../data/catalogue/manifest.json'), 'utf8'),
  );
  const report = evaluatePublicationGates({
    candidate: stationsDoc,
    baseline: stationsDoc,
    manifest: manifestDoc,
    minLaunchesIndexed: DEFAULT_MIN_LAUNCHES_INDEXED,
  });
  assert.equal(report.ok, true, `unexpected failures: ${report.failures.join(' | ')}`);
  assert.equal(report.degraded, false, `unexpected degraded vendors: ${JSON.stringify(report.degradedVendors)}`);
  assert.ok(
    report.metrics.candidateLaunchesCovered10Km > 500,
    `expected >500 launches covered within 10 km, got ${report.metrics.candidateLaunchesCovered10Km}`,
  );
});

test('sync-crawl-checkpoints.mjs has no dependency on built workspace packages so it runs before pnpm build:packages', () => {
  const source = readFileSync(resolve(import.meta.dirname, '../sync-crawl-checkpoints.mjs'), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]@stations\//);
  assert.doesNotMatch(source, /from\s+['"]\.\/crawl-na\.mjs['"]/);
});

test('catalogue.yml enables --carry-forward on scheduled runs and never overwrites last-good checkpoints on failure', () => {
  const workflow = readFileSync(resolve(import.meta.dirname, '../../.github/workflows/catalogue.yml'), 'utf8');
  assert.match(workflow, /github\.event_name == 'schedule' \|\| inputs\.carry_forward == true/);
  assert.doesNotMatch(workflow, /inputs\.carry_forward != false/);
  assert.doesNotMatch(workflow, /if:\s*always\(\)\s*\n\s*run:\s*node scripts\/sync-crawl-checkpoints\.mjs --upload\b/);
});

function compileAssetsIgnore(text) {
  const rules = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(raw => {
      const negated = raw.startsWith('!');
      const pattern = negated ? raw.slice(1) : raw;
      const anchored = pattern.startsWith('/');
      const body = anchored ? pattern.slice(1) : pattern;
      const escaped = body
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '::GLOBSTAR::')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/::GLOBSTAR::/g, '.*');
      const regex = anchored
        ? new RegExp(`^${escaped}(?:$|/)`)
        : new RegExp(`(?:^|/)${escaped}(?:$|/)`);
      return { negated, regex };
    });
  return relPath => {
    const normalized = relPath.replaceAll('\\', '/').replace(/^\/+/, '');
    let ignored = false;
    for (const rule of rules) {
      if (rule.regex.test(normalized)) ignored = !rule.negated;
    }
    return ignored;
  };
}

function listFilesRecursively(dir, baseDir = dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(fullPath, baseDir));
    } else if (entry.isFile()) {
      results.push(relative(baseDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results.sort();
}

test('web/.assetsignore excludes TS sources, configs, maps and unbundled CSS from Worker static assets', () => {
  const webDir = resolve(root, 'web');
  const ignoreText = readFileSync(resolve(webDir, '.assetsignore'), 'utf8');
  const isIgnored = compileAssetsIgnore(ignoreText);

  const allowedPublished = new Set(['index.html', 'xct.html', 'xct-use.html']);
  const files = listFilesRecursively(webDir).filter(file => file !== '.assetsignore');
  assert.ok(files.length > 0, 'web/ contains static asset files');

  const unignored = [];
  for (const file of files) {
    if (isIgnored(file)) continue;
    unignored.push(file);
    assert.ok(
      !/\.(?:ts|mts|map)$/.test(file) && !/(?:^|\/)tsconfig[^/]*\.json$/.test(file),
      `Source/config/map file "${file}" in web/ is not excluded by web/.assetsignore`,
    );
    const isAllowed = allowedPublished.has(file) || /^dist\/[^/]+\.(?:js|css)$/.test(file);
    assert.ok(
      isAllowed,
      `Unexpected publishable file "${file}" in web/ — add to web/.assetsignore or allowlist`,
    );
  }

  for (const expectedPublic of allowedPublished) {
    assert.ok(unignored.includes(expectedPublic), `Expected ${expectedPublic} to remain publishable`);
  }

  for (const forbidden of [
    'app.ts',
    'xct.ts',
    'xct-feed.ts',
    'future-module.ts',
    'future-module.mts',
    'tsconfig.json',
    'tsconfig.xct.json',
    'app.js.map',
    'dist/app.js.map',
    'styles.css',
    'xct.css',
  ]) {
    assert.equal(isIgnored(forbidden), true, `Expected ${forbidden} to be ignored by web/.assetsignore`);
  }

  for (const expectedAllowed of ['index.html', 'xct.html', 'xct-use.html', 'dist/app.js', 'dist/styles.css']) {
    assert.equal(isIgnored(expectedAllowed), false, `Expected ${expectedAllowed} to remain publishable`);
  }
});

test('loadExplorerCatalogue preserves unwrapped aggregator locators, orders by scope/generatedAt, and isolates corrupt checkpoints', t => {
  const catalogueDir = mkdtempSync(join(tmpdir(), 'stations-cat-'));
  const checkpointsDir = mkdtempSync(join(tmpdir(), 'stations-ckpts-'));
  t.after(() => {
    rmSync(catalogueDir, { recursive: true, force: true });
    rmSync(checkpointsDir, { recursive: true, force: true });
  });

  const baseStation = (uid, vendor, nativeId, country = 'NZ') => ({
    uid,
    vendor,
    nativeId,
    name: uid,
    latitude: -41.3,
    longitude: 174.8,
    elevationM: 10,
    country,
    region: null,
    timeZone: 'Pacific/Auckland',
    pageUrl: null,
    capabilities: { gustLull: true, temperature: true, conditions: false, history: true },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 60,
    locator: {},
  });

  // Public stations.json has unwrapped UIDs (holfuy, windguru, awc, openwindmap) + direct ecan with empty locators.
  const publicDoc = {
    schemaVersion: 1,
    generatedAt: '2026-12-14T00:00:00.000Z',
    regions: ['NZ'],
    stations: [
      baseStation('holfuy:901', 'holfuy', '901'),
      baseStation('windguru:777', 'windguru', '777'),
      baseStation('awc:NZWN', 'awc', 'NZWN'),
      baseStation('openwindmap:4242', 'openwindmap', '4242'),
      baseStation('ecan:1234', 'ecan', '1234'),
    ],
  };
  writeFileSync(join(catalogueDir, 'stations.json'), JSON.stringify(publicDoc));

  // 1. Corrupt checkpoint file (must not abort scanning for other vendors in non-strict mode, must fail in strict mode).
  writeFileSync(join(checkpointsDir, 'aaa-corrupt.json'), '{not valid json');

  // 2. Older checkpoint with stale locator for ecan:1234 (must be overwritten by newer generatedAt).
  writeFileSync(
    join(checkpointsDir, 'zzz-old-ecan.json'),
    JSON.stringify({
      vendor: 'ecan',
      scope: { schemaVersion: 1, regions: ['NZ'], remote: true },
      generatedAt: '2026-12-10T00:00:00.000Z',
      stations: [
        { ...baseStation('ecan:1234', 'ecan', '1234'), locator: { stationId: 'OLD-1234' } },
      ],
    }),
  );

  // 3. Wrong-scope checkpoint (regions: ['US']) — must be ignored for NZ scope.
  writeFileSync(
    join(checkpointsDir, 'bbb-wrong-scope.json'),
    JSON.stringify({
      vendor: 'holfuy',
      scope: { schemaVersion: 1, regions: ['US'], remote: true },
      generatedAt: '2026-12-14T05:00:00.000Z',
      stations: [
        { ...baseStation('holfuy:901', 'holfuy', '901', 'US'), locator: { stationId: 'WRONG-SCOPE' } },
      ],
    }),
  );

  // 4. Current-scope aggregator checkpoints (zephyr + windsmobi) carrying pre-unwrap UIDs + newer ecan checkpoint.
  writeFileSync(
    join(checkpointsDir, 'zephyr-current.json'),
    JSON.stringify({
      vendor: 'zephyr',
      scope: { schemaVersion: 1, regions: ['NZ'], remote: true },
      generatedAt: '2026-12-14T01:00:00.000Z',
      stations: [
        { ...baseStation('zephyr:h901', 'zephyr', 'h901'), locator: { zephyrType: 'holfuy', externalId: '901' } },
        { ...baseStation('zephyr:wg777', 'zephyr', 'wg777'), locator: { zephyrType: 'windguru', externalId: '777' } },
      ],
    }),
  );
  writeFileSync(
    join(checkpointsDir, 'windsmobi-current.json'),
    JSON.stringify({
      vendor: 'windsmobi',
      scope: { schemaVersion: 1, regions: ['NZ'], remote: true },
      generatedAt: '2026-12-14T01:00:00.000Z',
      stations: [
        { ...baseStation('windsmobi:nzwn', 'windsmobi', 'nzwn'), locator: { pvCode: 'metar', pvId: 'nzwn' } },
        { ...baseStation('windsmobi:owm4242', 'windsmobi', 'owm4242'), locator: { pvCode: 'pioupiou', pvId: '4242' } },
      ],
    }),
  );
  writeFileSync(
    join(checkpointsDir, 'aaa-new-ecan.json'),
    JSON.stringify({
      vendor: 'ecan',
      scope: { schemaVersion: 1, regions: ['NZ'], remote: true },
      generatedAt: '2026-12-14T02:00:00.000Z',
      stations: [
        { ...baseStation('ecan:1234', 'ecan', '1234'), locator: { stationId: 'NEW-1234' } },
      ],
    }),
  );

  // Non-strict mode warns on corrupt file but still hydrates all unwrapped & newer stations!
  const warnings = [];
  const loaded = loadExplorerCatalogue({
    catalogueDir,
    cacheDir: checkpointsDir,
    strictCheckpoints: false,
    warn: msg => warnings.push(msg),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /aaa-corrupt\.json/);
  const byUid = new Map(loaded.stations.map(s => [s.uid, s]));
  assert.deepEqual(byUid.get('holfuy:901').locator, { stationId: '901' });
  assert.deepEqual(byUid.get('windguru:777').locator, { stationId: '777' });
  assert.deepEqual(byUid.get('awc:NZWN').locator, { icaoId: 'NZWN' });
  assert.deepEqual(byUid.get('openwindmap:4242').locator, { stationId: '4242' });
  assert.deepEqual(byUid.get('ecan:1234').locator, { stationId: 'NEW-1234' });

  // Strict mode (used by export-deploy-catalogue) fails on corrupt checkpoint.
  assert.throws(
    () => loadExplorerCatalogue({ catalogueDir, cacheDir: checkpointsDir, strictCheckpoints: true, warn: () => {} }),
    /Refusing to export with corrupt crawl checkpoints:[\s\S]*aaa-corrupt\.json/,
  );
});

test('buildDeployArtifacts enforces per-vendor required locator validation', () => {
  // 100% locator loss on a single vendor fails even when overall hydration is > 50%.
  const lostOneVendor = {
    ...catalogue,
    stations: catalogue.stations.map(s => (s.vendor === 'holfuy' ? { ...s, locator: {} } : s)),
  };
  assert.throws(
    () => buildDeployArtifacts(lostOneVendor),
    /Per-vendor locator validation failed:[\s\S]*vendor "holfuy" has 0 of \d+ stations carrying a locator/,
  );

  // Missing required field on a locator-dependent vendor (windnerd requires locationId).
  const firstWindnerdIdx = catalogue.stations.findIndex(s => s.vendor === 'windnerd');
  assert.ok(firstWindnerdIdx >= 0);
  const badWindnerd = {
    ...catalogue,
    stations: catalogue.stations.map((s, idx) =>
      idx === firstWindnerdIdx ? { ...s, locator: { stationKey: s.nativeId } } : s,
    ),
  };
  assert.throws(
    () => buildDeployArtifacts(badWindnerd),
    /vendor "windnerd" has 1 of \d+ stations missing required locator fields \(locationId\)/,
  );
});

test('simulated upload failure after 1, 2, or 3 R2 putObject calls leaves Worker serving one consistent revision', async t => {
  const outDir = mkdtempSync(join(tmpdir(), 'stations-atomic-r2-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const prefix = 'catalogue/stations';
  const bucket = 'stations-catalogue-private';
  const objects = new Map();
  let etagSeq = 0;

  const store = {
    async head(key) {
      const entry = objects.get(key);
      return entry ? { httpEtag: entry.etag, size: entry.bytes.byteLength } : null;
    },
    async get(key, options) {
      const entry = objects.get(key);
      if (!entry) return null;
      const base = { httpEtag: entry.etag, size: entry.bytes.byteLength };
      if (options?.onlyIf?.get('If-None-Match') === entry.etag) return base;
      return {
        ...base,
        body: new Blob([entry.bytes]).stream(),
        text: async () => entry.bytes.toString('utf8'),
      };
    },
  };

  const getObjectFn = ({ key }) => objects.get(key)?.bytes ?? null;
  const makePutObjectFn = (failOnCall = null) => {
    let calls = 0;
    return ({ key, file }) => {
      calls += 1;
      if (failOnCall !== null && calls === failOnCall) {
        throw new Error(`Simulated R2 failure on putObject #${calls} (${key})`);
      }
      objects.set(key, { etag: `"e${++etagSeq}"`, bytes: readFileSync(file) });
    };
  };

  const writeBuilt = built =>
    built.artifacts.map(artifact => {
      const file = join(outDir, `${artifact.kind}.bin`);
      writeFileSync(file, artifact.text ?? artifact.bytes);
      return { ...artifact, file };
    });

  // 1. Publish Revision 1 cleanly.
  const rev1Cat = { ...catalogue, generatedAt: '2026-10-27T08:00:00.000Z' };
  const built1 = buildDeployArtifacts(rev1Cat);
  const pub1 = publishRevisionedArtifacts({
    bucket,
    prefix,
    mode: 'remote',
    built: built1,
    written: writeBuilt(built1),
    outDir,
    putObjectFn: makePutObjectFn(),
    getObjectFn,
    now: () => new Date('2026-10-27T08:01:00.000Z'),
    log: () => {},
  });
  assert.equal(pub1.manifest.previous, null);
  assert.equal(pub1.manifest.mapDirectoryRevision, built1.mapDirectoryRevision);
  assert.equal(pub1.manifest.mapDirectoryAllRevision, built1.mapDirectoryAllRevision);

  let nowMs = 0;
  const workerCatalogue = createRevisionedCatalogue({
    store,
    prefix,
    revalidateMs: 1_000,
    now: () => nowMs,
  });
  assert.equal((await workerCatalogue.loadHydrated()).generatedAt, '2026-10-27T08:00:00.000Z');
  const mapDir1 = await workerCatalogue.getPublicObject('mapDirectory', null);
  assert.equal(mapDir1.customMetadata?.catalogueRevision, built1.mapDirectoryRevision);
  await mapDir1.body?.cancel();
  const live1 = await workerCatalogue.getPublicObject('live', null);
  assert.equal(
    JSON.parse(gunzipSync(Buffer.from(await new Response(live1.body).arrayBuffer())).toString('utf8')).generatedAt,
    '2026-10-27T08:00:00.000Z',
  );

  // 2. Simulate upload failure after 1, 2, and 3 putObject calls for Revision 2.
  const rev2Cat = { ...catalogue, generatedAt: '2026-10-28T08:00:00.000Z' };
  const built2 = buildDeployArtifacts(rev2Cat);
  const written2 = writeBuilt(built2);

  for (const completedPuts of [1, 2, 3]) {
    assert.throws(
      () =>
        publishRevisionedArtifacts({
          bucket,
          prefix,
          mode: 'remote',
          built: built2,
          written: written2,
          outDir,
          putObjectFn: makePutObjectFn(completedPuts + 1),
          getObjectFn,
          now: () => new Date('2026-10-28T08:01:00.000Z'),
          log: () => {},
        }),
      new RegExp(`Simulated R2 failure on putObject #${completedPuts + 1}`),
    );

    // Manifest still points to Revision 1 and Worker serves Revision 1 across all 4 objects!
    const activeManifest = JSON.parse(objects.get(catalogueManifestKey(prefix)).bytes.toString('utf8'));
    assert.equal(activeManifest.revisionId, pub1.revisionId);

    nowMs += 2_000;
    assert.equal((await workerCatalogue.loadHydrated()).generatedAt, '2026-10-27T08:00:00.000Z');
    const pubJson = await workerCatalogue.getPublicObject('json', null);
    assert.equal(JSON.parse(await new Response(pubJson.body).text()).generatedAt, '2026-10-27T08:00:00.000Z');
    const pubGeo = await workerCatalogue.getPublicObject('geojson', null);
    assert.equal(JSON.parse(await new Response(pubGeo.body).text()).generatedAt, '2026-10-27T08:00:00.000Z');
    const pubLive = await workerCatalogue.getPublicObject('live', null);
    assert.equal(
      JSON.parse(gunzipSync(Buffer.from(await new Response(pubLive.body).arrayBuffer())).toString('utf8')).generatedAt,
      '2026-10-27T08:00:00.000Z',
    );
  }

  // 3. Complete Revision 2 cleanly -> Worker switches atomically and previous revision is retained for rollback.
  const pub2 = publishRevisionedArtifacts({
    bucket,
    prefix,
    mode: 'remote',
    built: built2,
    written: written2,
    outDir,
    putObjectFn: makePutObjectFn(),
    getObjectFn,
    now: () => new Date('2026-10-28T08:02:00.000Z'),
    log: () => {},
  });
  assert.equal(pub2.manifest.previous.revisionId, pub1.revisionId);
  assert.deepEqual(pub2.manifest.previous.keys, pub1.keys);

  nowMs += 2_000;
  assert.equal((await workerCatalogue.loadHydrated()).generatedAt, '2026-10-28T08:00:00.000Z');
  const pubJson2 = await workerCatalogue.getPublicObject('json', null);
  assert.equal(JSON.parse(await new Response(pubJson2.body).text()).generatedAt, '2026-10-28T08:00:00.000Z');
  const pubLive2 = await workerCatalogue.getPublicObject('live', null);
  assert.equal(
    JSON.parse(gunzipSync(Buffer.from(await new Response(pubLive2.body).arrayBuffer())).toString('utf8')).generatedAt,
    '2026-10-28T08:00:00.000Z',
  );
});

test('gzip artifacts verify whether R2 hands them back compressed or decompressed', () => {
  // wrangler r2 object get can hand back a gzip object already decoded.
  const built = buildDeployArtifacts({ ...catalogue, generatedAt: '2026-10-27T08:00:00.000Z' });
  const gzipped = built.artifacts.filter(artifact => artifact.contentEncoding === 'gzip');
  assert.deepEqual(gzipped.map(artifact => artifact.kind), ['live', 'liveGeojson', 'mapDirectory', 'mapDirectoryAll']);
  for (const artifact of gzipped) {
    verifyUploadedArtifact(artifact, artifact.bytes, built.generatedAt, built.liveStations);
    verifyUploadedArtifact(artifact, gunzipSync(artifact.bytes), built.generatedAt, built.liveStations);
    const corrupt = Buffer.from(gunzipSync(artifact.bytes));
    corrupt[corrupt.length - 1] ^= 1;
    assert.throws(() => verifyUploadedArtifact(artifact, corrupt, built.generatedAt, built.liveStations), /SHA-256/);
    assert.throws(() => verifyUploadedArtifact(artifact, artifact.bytes.subarray(0, 20), built.generatedAt, built.liveStations), /SHA-256/);
  }
  const json = built.artifacts.find(artifact => artifact.kind === 'json');
  assert.throws(() => verifyUploadedArtifact(json, Buffer.from(`${json.text} `), built.generatedAt, built.liveStations), /SHA-256/);
});

test('loadExplorerCatalogue hydrates alternateSources from checkpoints, skips moved aliases, and buildDeployArtifacts strips them from public outputs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stations-alt-hydrate-'));
  try {
    const catalogueDir = join(dir, 'catalogue');
    const cacheDir = join(dir, 'cache');
    const caps = { gustLull: true, temperature: true, conditions: false, history: false, live: false };
    const base = {
      name: 'Angel Creek RAWS',
      latitude: 65.025,
      longitude: -146.23,
      elevationM: 335,
      country: 'US',
      region: 'AK',
      timeZone: 'America/Anchorage',
      pageUrl: null,
      capabilities: caps,
      samplingWindowSeconds: 600,
      recommendedPollSeconds: 600,
      category: 'mountain',
    };
    const publicDoc = {
      schemaVersion: 1,
      generatedAt: '2026-10-27T08:00:00.000Z',
      regions: ['US'],
      stations: [{
        ...base,
        uid: 'raws:500742',
        vendor: 'raws',
        nativeId: '500742',
        aliases: [
          'avalanche:mesowest-AGLA2',
          'cwop:AGLA2',
          'iem:AK_DCP:AGLA2',
          'ndbc:AGLA2',
          'synoptic:AGLA2',
          'synoptic:MOVED1',
        ],
        locator: {},
      }],
    };
    const rawsCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'raws',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [{
        ...base,
        uid: 'raws:500742',
        vendor: 'raws',
        nativeId: '500742',
        locator: { wrccId: 'aang', nwsId: 'AGLA2' },
      }],
    };
    const iemCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'iem',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [{
        ...base,
        uid: 'iem:AK_DCP:AGLA2',
        vendor: 'iem',
        nativeId: 'AK_DCP:AGLA2',
        locator: { network: 'AK_DCP', stationId: 'AGLA2' },
      }],
    };
    const ndbcCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'ndbc',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [{
        ...base,
        uid: 'ndbc:AGLA2',
        vendor: 'ndbc',
        nativeId: 'AGLA2',
        locator: { stationId: 'AGLA2' },
      }],
    };
    const cwopCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'cwop',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [{
        ...base,
        uid: 'cwop:AGLA2',
        vendor: 'cwop',
        nativeId: 'AGLA2',
        locator: { callsign: 'AGLA2' },
      }],
    };
    const avalancheCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'avalanche',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [{
        ...base,
        uid: 'avalanche:mesowest-AGLA2',
        vendor: 'avalanche',
        nativeId: 'mesowest-AGLA2',
        locator: { stid: 'AGLA2' },
      }],
    };
    const synopticCheckpoint = {
      scope: { regions: ['US'], remote: true },
      vendor: 'synoptic',
      status: 'ok',
      generatedAt: '2026-10-27T08:00:00.000Z',
      stations: [
        {
          ...base,
          uid: 'synoptic:AGLA2',
          vendor: 'synoptic',
          nativeId: 'AGLA2',
          locator: { stid: 'AGLA2' },
        },
        {
          ...base,
          uid: 'synoptic:MOVED1',
          vendor: 'synoptic',
          nativeId: 'MOVED1',
          latitude: 66.0, // >100 km away
          locator: { stid: 'MOVED1' },
        },
      ],
    };

    mkdirSync(catalogueDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(catalogueDir, 'stations.json'), JSON.stringify(publicDoc));
    writeFileSync(join(cacheDir, 'raws.json'), JSON.stringify(rawsCheckpoint));
    writeFileSync(join(cacheDir, 'iem.json'), JSON.stringify(iemCheckpoint));
    writeFileSync(join(cacheDir, 'ndbc.json'), JSON.stringify(ndbcCheckpoint));
    writeFileSync(join(cacheDir, 'cwop.json'), JSON.stringify(cwopCheckpoint));
    writeFileSync(join(cacheDir, 'avalanche.json'), JSON.stringify(avalancheCheckpoint));
    writeFileSync(join(cacheDir, 'synoptic.json'), JSON.stringify(synopticCheckpoint));

    const hydrated = loadExplorerCatalogue({ catalogueDir, cacheDir, full: true, strictCheckpoints: true });
    assert.equal(hydrated.stations.length, 1);
    assert.deepEqual(hydrated.stations[0].locator, { wrccId: 'aang', nwsId: 'AGLA2' });
    // Ordered by direct-vendor priority (ndbc 78 > iem 68 > cwop 64 > synoptic 58 > avalanche:mesowest 57), not ASCII.
    assert.deepEqual(
      hydrated.stations[0].alternateSources?.map(s => s.uid),
      ['ndbc:AGLA2', 'iem:AK_DCP:AGLA2', 'cwop:AGLA2', 'synoptic:AGLA2', 'avalanche:mesowest-AGLA2'],
    );

    const built = buildDeployArtifacts(hydrated);
    const hydratedOut = JSON.parse(built.artifacts.find(a => a.kind === 'hydrated').text);
    const publicOut = JSON.parse(built.artifacts.find(a => a.kind === 'json').text);
    const liveOut = JSON.parse(gunzipSync(built.artifacts.find(a => a.kind === 'live').bytes).toString('utf8'));
    assert.deepEqual(
      hydratedOut.stations[0].alternateSources.map(s => s.uid),
      ['ndbc:AGLA2', 'iem:AK_DCP:AGLA2', 'cwop:AGLA2', 'synoptic:AGLA2', 'avalanche:mesowest-AGLA2'],
    );
    assert.equal(publicOut.stations[0].alternateSources, undefined);
    assert.deepEqual(publicOut.stations[0].locator, {});
    assert.equal(liveOut.stations[0].alternateSources, undefined);
    assert.deepEqual(liveOut.stations[0].locator, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deduplicateCatalogueStations reduces co-located (<=11 m) duplicate clusters in data/catalogue/stations.json by >75%', () => {
  const doc = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../data/catalogue/stations.json'), 'utf8'),
  );
  const countCloseClusters = stations => {
    const cell = 0.0005;
    const grid = new Map();
    for (let i = 0; i < stations.length; i += 1) {
      const s = stations[i];
      const key = `${Math.floor(s.latitude / cell)},${Math.floor(s.longitude / cell)}`;
      let bucket = grid.get(key);
      if (!bucket) {
        bucket = [];
        grid.set(key, bucket);
      }
      bucket.push(i);
    }
    const distM = (a, b) => {
      const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
      const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
      const lat1 = (a.latitude * Math.PI) / 180;
      const lat2 = (b.latitude * Math.PI) / 180;
      const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
      return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
    };
    const parent = stations.map((_, i) => i);
    const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < stations.length; i += 1) {
      const s = stations[i];
      const gx = Math.floor(s.latitude / cell);
      const gy = Math.floor(s.longitude / cell);
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dy = -1; dy <= 1; dy += 1) {
          const bucket = grid.get(`${gx + dx},${gy + dy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j > i && distM(s, stations[j]) <= 11) parent[find(i)] = find(j);
          }
        }
      }
    }
    const sizes = new Map();
    for (let i = 0; i < stations.length; i += 1) {
      const r = find(i);
      sizes.set(r, (sizes.get(r) ?? 0) + 1);
    }
    let clusters = 0;
    for (const n of sizes.values()) if (n > 1) clusters += 1;
    return clusters;
  };

  // Pre-#33 baseline in data/catalogue/stations.json had 2,473 <=11 m clusters;
  // >75% reduction requires <=618 clusters. Checking an absolute upper bound keeps
  // this test valid even after future crawls regenerate stations.json cleanly.
  const PRE_ISSUE_33_CLUSTER_BASELINE = 2_473;
  const MAX_AFTER_CLUSTERS = Math.floor(PRE_ISSUE_33_CLUSTER_BASELINE * 0.25);

  const beforeClusters = countCloseClusters(doc.stations);
  const deduped = deduplicateCatalogueStations(doc.stations);
  const afterClusters = countCloseClusters(deduped);
  assert.ok(
    afterClusters <= MAX_AFTER_CLUSTERS,
    `Expected <=${MAX_AFTER_CLUSTERS} <=11 m clusters (>75% drop from ${PRE_ISSUE_33_CLUSTER_BASELINE}), got ${afterClusters}`,
  );
  if (beforeClusters > MAX_AFTER_CLUSTERS) {
    const dropRatio = 1 - afterClusters / beforeClusters;
    assert.ok(
      dropRatio > 0.75,
      `Expected >75% drop in <=11 m clusters, got ${(dropRatio * 100).toFixed(1)}% (${beforeClusters} -> ${afterClusters})`,
    );
  }
  assert.equal(countCloseClusters(deduplicateCatalogueStations(deduped)), afterClusters);
});
