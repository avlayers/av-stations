import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { INITIAL_SEED_STATIONS } from '@stations/providers';
import { parseStationCatalogueJson } from '@stations/contracts';
import { buildDeployArtifacts, putObjectArgs } from '../export-deploy-catalogue.mjs';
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
  assert.deepEqual(built.artifacts.map(artifact => artifact.kind), ['hydrated', 'json', 'geojson', 'live']);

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

test('planWorkerSecrets sets present names, removes stale ones and skips the rest', () => {
  const names = ['A_KEY', 'B_KEY', 'C_KEY', 'D_KEY'];
  const plan = planWorkerSecrets(names, { A_KEY: ' a-value ', B_KEY: '', D_KEY: undefined }, ['B_KEY', 'A_KEY']);
  assert.deepEqual(plan.patch, { A_KEY: 'a-value', B_KEY: null });
  assert.deepEqual(plan.set, ['A_KEY']);
  assert.deepEqual(plan.removed, ['B_KEY']);
  assert.deepEqual(plan.absent, ['C_KEY', 'D_KEY']);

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

test('worker secret sync rejects ambiguous or deprecated SYNOPTIC_API_KEY and prunes stale ones', () => {
  assert.throws(
    () => validateWorkerSecretEnv({ SYNOPTIC_TOKEN: 'tok', SYNOPTIC_API_KEY: 'legacy-key' }),
    /Ambiguous Synoptic credentials/,
  );
  assert.throws(
    () => validateWorkerSecretEnv({ SYNOPTIC_API_KEY: 'legacy-key' }),
    /Deprecated SYNOPTIC_API_KEY/,
  );
  const plan = planWorkerSecrets(
    ['SYNOPTIC_TOKEN'],
    { SYNOPTIC_TOKEN: 'pre-provisioned-token' },
    ['SYNOPTIC_TOKEN', 'SYNOPTIC_API_KEY'],
  );
  assert.deepEqual(plan.patch, { SYNOPTIC_TOKEN: 'pre-provisioned-token', SYNOPTIC_API_KEY: null });
  assert.deepEqual(plan.removed, ['SYNOPTIC_API_KEY']);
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
