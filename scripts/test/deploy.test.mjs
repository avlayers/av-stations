import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { INITIAL_SEED_STATIONS } from '@stations/providers';
import { parseStationCatalogueJson } from '@stations/contracts';
import { buildDeployArtifacts, putObjectArgs } from '../export-deploy-catalogue.mjs';
import { CHECKPOINTS_KEY, isMissingObject } from '../sync-crawl-checkpoints.mjs';
import { planWorkerSecrets } from '../sync-worker-secrets.mjs';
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
