import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { checkSurfaceBoundaries } from '../check-boundaries.mjs';
import {
  ARMENIA_LAUNCH_SEEDS,
  WINDGURU_PRIMARY_SAMPLES,
  formatProbeSummaryMarkdown,
  isCorsAllowed,
  normalizeBaseUrl,
  probeCatalogueOnce,
  probeDeployedWorker,
  selectRotatingCanaries,
} from '../probe-deployed-worker.mjs';
import { syncWorkerSecrets } from '../sync-worker-secrets.mjs';
import { root } from '../workspace.mjs';

test('syncWorkerSecrets --dry-run queries live Worker secrets, previews additions/updates, and refuses unflagged deletions', () => {
  let listCalls = 0;
  let bulkCalls = 0;
  const logs = [];

  // 1. Dry run with additions + updates and no deletions succeeds without calling applyBulk.
  const plan = syncWorkerSecrets({
    dryRun: true,
    allowDelete: false,
    env: { HOLFUY_API_KEY: 'new-holfuy', WU_API_KEY: 'updated-wu' },
    listSecrets: () => {
      listCalls += 1;
      return ['WU_API_KEY'];
    },
    applyBulk: () => {
      bulkCalls += 1;
    },
    log: line => logs.push(line),
  });
  assert.equal(listCalls, 1, 'dry-run must query listWorkerSecrets()');
  assert.equal(bulkCalls, 0, 'dry-run must never apply bulk changes');
  assert.deepEqual(plan.added, ['HOLFUY_API_KEY']);
  assert.deepEqual(plan.updated, ['WU_API_KEY']);
  assert.ok(logs.some(line => line.includes('Add:     HOLFUY_API_KEY')));
  assert.ok(logs.some(line => line.includes('Update:  WU_API_KEY')));

  // 2. Dry run with omitted existing secret refuses unflagged deletion.
  const refusedLogs = [];
  assert.throws(
    () =>
      syncWorkerSecrets({
        dryRun: true,
        allowDelete: false,
        env: { HOLFUY_API_KEY: 'new-holfuy' },
        listSecrets: () => ['WU_API_KEY'],
        applyBulk: () => {
          bulkCalls += 1;
        },
        log: line => refusedLogs.push(line),
      }),
    /Refusing to delete existing Worker secret\(s\) without --allow-delete: WU_API_KEY/,
  );
  assert.equal(bulkCalls, 0);
  assert.ok(refusedLogs.some(line => line.includes('Blocked removals: WU_API_KEY')));

  // 3. Explicit --allow-delete allows deletion in dry-run (preview only) and live sync (applied).
  const allowedDry = syncWorkerSecrets({
    dryRun: true,
    allowDelete: true,
    env: { HOLFUY_API_KEY: 'new-holfuy' },
    listSecrets: () => ['WU_API_KEY'],
    applyBulk: () => {
      bulkCalls += 1;
    },
    log: () => {},
  });
  assert.equal(bulkCalls, 0);
  assert.deepEqual(allowedDry.removed, ['WU_API_KEY']);
  assert.equal(allowedDry.patch.WU_API_KEY, null);

  let appliedPatch = null;
  syncWorkerSecrets({
    dryRun: false,
    allowDelete: true,
    env: { HOLFUY_API_KEY: 'new-holfuy' },
    listSecrets: () => ['WU_API_KEY'],
    applyBulk: patch => {
      bulkCalls += 1;
      appliedPatch = patch;
    },
    log: () => {},
  });
  assert.equal(bulkCalls, 1);
  assert.deepEqual(appliedPatch, { HOLFUY_API_KEY: 'new-holfuy', WU_API_KEY: null });
});

test('GitHub Actions workflows harden checkout credentials, deploy ordering/paths-ignore, Windy publish gates, and scheduled probes', () => {
  const workflowsDir = resolve(root, '.github/workflows');
  const readWorkflow = name => readFileSync(resolve(workflowsDir, name), 'utf8');

  // Every action is pinned by commit SHA.
  for (const file of readdirSync(workflowsDir)) {
    for (const [, ref] of readWorkflow(file).matchAll(/uses:\s*[\w.-]+\/[\w./-]+@(\S+)/g)) assert.match(ref, /^[0-9a-f]{40}$/, `${file}: pin ${ref} by commit SHA`);
  }

  // Every actions/checkout across all workflows sets persist-credentials: false.
  for (const file of ['ci.yml', 'deploy.yml', 'catalogue.yml', 'windy-plugin.yml', 'probe-worker.yml']) {
    const content = readWorkflow(file);
    const checkoutMatches = [...content.matchAll(/uses:\s*actions\/checkout@[0-9a-f]{40}\b/g)];
    assert.ok(checkoutMatches.length > 0, `${file} should use actions/checkout`);
    const persistMatches = [...content.matchAll(/persist-credentials:\s*false/g)];
    assert.equal(
      persistMatches.length,
      checkoutMatches.length,
      `${file}: every actions/checkout must set persist-credentials: false`,
    );
  }

  // deploy.yml: paths-ignore, secret sync BEFORE wrangler deploy, post-deploy synthetic probe.
  const deployYml = readWorkflow('deploy.yml');
  for (const ignored of ['docs/**', '*.md', 'plugins/windy/**', '.github/workflows/catalogue.yml', '.github/workflows/windy-plugin.yml']) {
    assert.ok(deployYml.includes(ignored), `deploy.yml paths-ignore missing ${ignored}`);
  }
  const syncIdx = deployYml.indexOf('scripts/sync-worker-secrets.mjs');
  const wranglerIdx = deployYml.indexOf('cloudflare/wrangler-action@');
  const probeIdx = deployYml.indexOf('scripts/probe-deployed-worker.mjs');
  assert.ok(syncIdx > 0 && wranglerIdx > syncIdx, 'deploy.yml must sync secrets before deploying the Worker');
  assert.ok(probeIdx > wranglerIdx, 'deploy.yml must run post-deploy synthetic probe after deploying the Worker');

  // windy-plugin.yml: environment: production, jq -n --arg, exclude *.map, strip workspace:*, upload artifact, pre-publish probe.
  const windyYml = readWorkflow('windy-plugin.yml');
  assert.match(windyYml, /environment:\s*production/);
  assert.match(windyYml, /jq -n\b/);
  assert.doesNotMatch(windyYml, /echo\s+"\{\\"repositoryName/);
  assert.match(windyYml, /--exclude='\*\.map'/);
  assert.match(windyYml, /startswith\("workspace:"\)/);
  assert.match(windyYml, /actions\/upload-artifact@[0-9a-f]{40} # v4\./);
  assert.match(windyYml, /scripts\/probe-deployed-worker\.mjs[\s\S]*--origin https:\/\/www\.windy\.com[\s\S]*--catalogue-only/);

  // probe-worker.yml: scheduled + manual synthetic canary probe.
  const probeYml = readWorkflow('probe-worker.yml');
  assert.match(probeYml, /schedule:/);
  assert.match(probeYml, /scripts\/probe-deployed-worker\.mjs/);

  // No job-level `env:` secrets in catalogue.yml, windy-plugin.yml, or probe-worker.yml.
  for (const file of ['catalogue.yml', 'windy-plugin.yml', 'probe-worker.yml']) {
    const content = readWorkflow(file);
    assert.doesNotMatch(
      content,
      /^ {4}env:\n(?: {6}.*\n)*? {6}[^:\n]+:\s*\$\{\{\s*secrets\./m,
      `${file} must scope secrets to step-level env: instead of job-level env:`,
    );
  }

  // wrangler.json: multi-origin CORS allowlist, API_RATE_LIMITER binding, workers_dev kept true until cutover.
  const wranglerConfig = JSON.parse(readFileSync(resolve(root, 'wrangler.json'), 'utf8'));
  assert.equal(wranglerConfig.workers_dev, true);
  assert.ok(
    Array.isArray(wranglerConfig.ratelimits) &&
      wranglerConfig.ratelimits.some(r => r.name === 'API_RATE_LIMITER' && r.simple?.period === 60),
    'wrangler.json must configure API_RATE_LIMITER binding',
  );
  const corsOrigins = wranglerConfig.vars.CORS_ORIGIN.split(',').map(s => s.trim());
  for (const expected of [
    'https://www.windmark.app',
    'https://windy-av-preview.pages.dev',
    'https://www.windy.com',
    'https://app.windy.com',
    'http://localhost:*',
    'http://127.0.0.1:*',
  ]) {
    assert.ok(corsOrigins.includes(expected), `wrangler.json CORS_ORIGIN missing ${expected}`);
  }
});

test('normalizeBaseUrl requires the Worker API path, not the bare origin', () => {
  assert.equal(normalizeBaseUrl(' https://stations.example/api/stations/ '), 'https://stations.example/api/stations');
  for (const bad of ['https://stations.example', 'https://stations.example/', 'https://stations.example/api']) {
    assert.throws(() => normalizeBaseUrl(bad), /must end with \/api\/stations \(e\.g\. https:\/\/stations\.example\/api\/stations\)/);
  }
});

test('probeCatalogueOnce catches unreachable, non-200, blocked Windy CORS, double-compressed gzip, and invalid JSON', async () => {
  assert.equal(isCorsAllowed('*', 'https://www.windy.com'), true);
  assert.equal(isCorsAllowed('https://www.windy.com', 'https://www.windy.com'), true);
  assert.equal(isCorsAllowed('https://other.example', 'https://www.windy.com'), false);
  assert.equal(isCorsAllowed(null, 'https://www.windy.com'), false);

  // Unreachable
  const unreachable = await probeCatalogueOnce({
    baseUrl: 'https://stations.example/api/stations',
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.errorClass, 'unreachable');

  // HTTP 503
  const http503 = await probeCatalogueOnce({
    baseUrl: 'https://stations.example/api/stations',
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(http503.ok, false);
  assert.equal(http503.errorClass, 'http_503');

  // Blocked CORS
  const corsBlocked = await probeCatalogueOnce({
    baseUrl: 'https://stations.example/api/stations',
    origin: 'https://www.windy.com',
    fetchImpl: async () =>
      new Response(JSON.stringify({ stations: [{ uid: 'awc:KSEA' }] }), {
        status: 200,
        headers: { 'Access-Control-Allow-Origin': 'https://wrong.example' },
      }),
  });
  assert.equal(corsBlocked.ok, false);
  assert.equal(corsBlocked.errorClass, 'cors_blocked');

  // Double-compressed gzip (still gzip magic bytes after HTTP decoding)
  const doubleGzip = await probeCatalogueOnce({
    baseUrl: 'https://stations.example/api/stations',
    fetchImpl: async () =>
      new Response(gzipSync(Buffer.from(JSON.stringify({ stations: [{ uid: 'awc:KSEA' }] }))), {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': 'application/json; charset=utf-8',
        },
      }),
  });
  assert.equal(doubleGzip.ok, false);
  assert.equal(doubleGzip.errorClass, 'double_compressed');

  // Valid JSON + CORS
  const ok = await probeCatalogueOnce({
    baseUrl: 'https://stations.example/api/stations',
    origin: 'https://www.windy.com',
    fetchImpl: async () =>
      new Response(JSON.stringify({ generatedAt: '2026-12-14T00:00:00Z', stations: [{ uid: 'awc:KSEA', vendor: 'awc' }] }), {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          ETag: '"v1"',
        },
      }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.stationCount, 1);
  assert.equal(ok.etag, '"v1"');
});

test('probeDeployedWorker verifies live ages, classifies WindGuru upstream_error, and surfaces missing Armenia seeds', async () => {
  const nowIso = '2026-12-14T12:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const freshIso = '2026-12-14T11:50:00.000Z';
  const staleIso = '2026-12-14T06:00:00.000Z';

  // Catalogue includes US/CA/MX/NZ + WindGuru primaries + awc:UDYZ & openwindmap:904,
  // but is missing holfuy:1652 (Hatis 300) and windnerd:sevan-tsovagyugh (Sevan Upper).
  const liveCatalogue = {
    generatedAt: nowIso,
    stations: [
      { uid: 'awc:KSEA', vendor: 'awc', country: 'US', name: 'Seattle-Tacoma' },
      { uid: 'awc:CYVR', vendor: 'awc', country: 'CA', name: 'Vancouver' },
      { uid: 'awc:MMTO', vendor: 'awc', country: 'MX', name: 'Toluca' },
      { uid: 'awc:NZQN', vendor: 'awc', country: 'NZ', name: 'Queenstown' },
      { uid: 'awc:UDYZ', vendor: 'awc', country: 'AM', name: 'Yerevan Zvartnots' },
      { uid: 'openwindmap:904', vendor: 'openwindmap', country: 'AM', name: 'Aparan' },
      ...WINDGURU_PRIMARY_SAMPLES.map(s => ({ uid: s.uid, vendor: 'windguru', country: 'US', name: s.label })),
    ],
  };

  // Verify rotating selection includes missing Armenia seeds with inCatalogue=false.
  const canaries = selectRotatingCanaries(liveCatalogue.stations, { rotationKey: '2026-12-14', stationsPerVendor: 1 });
  const hatis = canaries.find(c => c.uid === 'holfuy:1652');
  const sevan = canaries.find(c => c.uid === 'windnerd:sevan-tsovagyugh');
  assert.equal(hatis?.inCatalogue, false);
  assert.equal(sevan?.inCatalogue, false);

  const mockFetch = async input => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname.endsWith('/catalogue')) {
      return new Response(JSON.stringify(liveCatalogue), {
        status: 200,
        headers: { 'Access-Control-Allow-Origin': '*', ETag: '"cat-1"' },
      });
    }
    const station = url.searchParams.get('station');
    if (station?.startsWith('windguru:')) {
      return new Response(JSON.stringify({ station: { id: station, status: 'unavailable', reason: 'upstream_error' } }), {
        status: 200,
        headers: { 'Access-Control-Allow-Origin': '*', 'X-Station-Cache': 'miss' },
      });
    }
    if (station === 'openwindmap:904') {
      return new Response(
        JSON.stringify({ station: { id: station, status: 'ok', reading: { observedAt: staleIso, windAvgMps: 4.2 } } }),
        { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'X-Station-Cache': 'hit' } },
      );
    }
    return new Response(
      JSON.stringify({ station: { id: station, status: 'ok', reading: { observedAt: freshIso, windAvgMps: 5.1 } } }),
      { status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'X-Station-Cache': 'hit' } },
    );
  };

  const report = await probeDeployedWorker({
    baseUrl: 'https://stations.example/api/stations',
    origin: 'https://www.windy.com',
    rotationKey: '2026-12-14',
    stationsPerVendor: 1,
    maxAgeSeconds: 3_600,
    fetchImpl: mockFetch,
    now: () => nowMs,
  });

  assert.equal(report.ok, true, 'non-strict probe passes when catalogue and primary live stations succeed');
  assert.equal(report.catalogue.ok, true);
  assert.equal(report.diagnostics.windguru.status, 'blocked_or_failing');
  assert.equal(report.diagnostics.windguru.errorClasses.upstream_error, 4);

  const bySeed = new Map(report.diagnostics.armeniaSeeds.map(s => [s.uid, s]));
  assert.equal(bySeed.size, ARMENIA_LAUNCH_SEEDS.length);
  assert.equal(bySeed.get('holfuy:1652').status, 'missing_from_catalogue');
  assert.equal(bySeed.get('windnerd:sevan-tsovagyugh').status, 'missing_from_catalogue');
  assert.equal(bySeed.get('openwindmap:904').status, 'stale');
  assert.equal(bySeed.get('awc:UDYZ').status, 'ok');
  assert.equal(bySeed.get('awc:UDYZ').ageSeconds, 600);

  const md = formatProbeSummaryMarkdown(report);
  assert.match(md, /### WindGuru Worker Diagnostics/);
  assert.match(md, /blocked_or_failing/);
  assert.match(md, /### Armenia Launch Seeds/);
  assert.match(md, /holfuy:1652/);
  assert.match(md, /missing_from_catalogue/);

  // Strict mode fails because WindGuru is blocked and Armenia seeds are degraded/missing.
  const strictReport = await probeDeployedWorker({
    baseUrl: 'https://stations.example/api/stations',
    origin: 'https://www.windy.com',
    rotationKey: '2026-12-14',
    stationsPerVendor: 1,
    maxAgeSeconds: 3_600,
    strict: true,
    fetchImpl: mockFetch,
    now: () => nowMs,
  });
  assert.equal(strictReport.ok, false);
});

test('checkSurfaceBoundaries enforces browser/worker boundaries across web/, plugins/windy/, and deploy/worker/', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stations-boundaries-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const webDir = join(dir, 'web');
  const windyDir = join(dir, 'plugins/windy/src');
  const workerDir = join(dir, 'deploy/worker');
  mkdirSync(webDir, { recursive: true });
  mkdirSync(windyDir, { recursive: true });
  mkdirSync(workerDir, { recursive: true });

  const badWeb = join(webDir, 'bad.ts');
  writeFileSync(badWeb, "import { loadSynopticStation } from '@stations/providers';\nimport fs from 'node:fs';\nexport const x: any = 1;\n");

  const badSvelte = join(windyDir, 'bad.svelte');
  writeFileSync(badSvelte, '<script lang="ts">\n// @ts-ignore\nimport { createStationsApiHandler } from "@stations/providers";\n</script>\n<p>bad</p>\n');

  const badWorker = join(workerDir, 'bad.ts');
  writeFileSync(badWorker, "import { createStationsClient } from '@stations/client';\nimport { readFileSync } from 'node:fs';\n");

  const webErrors = checkSurfaceBoundaries({
    name: 'web',
    directory: webDir,
    files: [badWeb],
    allowedStations: ['geography', 'contracts', 'client'],
    allowNodeBuiltins: false,
    rootDir: dir,
  });
  assert.ok(webErrors.some(e => e.includes('forbidden dependency @stations/providers')));
  assert.ok(webErrors.some(e => e.includes('server/Node dependency')));
  assert.ok(webErrors.some(e => e.includes('instead of any')));

  const windyErrors = checkSurfaceBoundaries({
    name: 'plugins/windy',
    directory: windyDir,
    files: [badSvelte],
    allowedStations: ['geography', 'contracts', 'client'],
    allowNodeBuiltins: false,
    allowedExternals: ['svelte', /^@windy\//],
    rootDir: dir,
  });
  assert.ok(windyErrors.some(e => e.includes('suppresses type checking')));
  assert.ok(windyErrors.some(e => e.includes('forbidden dependency @stations/providers')));

  const workerErrors = checkSurfaceBoundaries({
    name: 'deploy/worker',
    directory: workerDir,
    files: [badWorker],
    allowedStations: ['geography', 'contracts', 'providers'],
    allowNodeBuiltins: false,
    rootDir: dir,
  });
  assert.ok(workerErrors.some(e => e.includes('forbidden dependency @stations/client')));
  assert.ok(workerErrors.some(e => e.includes('server/Node dependency')));
});
