/**
 * Builds the catalogue objects the Cloudflare Worker reads from R2 and
 * optionally uploads them.
 *
 * Inputs: the public catalogue in `data/catalogue/`, private locator
 * checkpoints in `.cache/stations-crawl/` (via `loadExplorerCatalogue`) and the
 * Worker name, bucket and key prefix from `wrangler.json`.
 * Outputs: `.cache/stations-deploy/stations.{hydrated.json,public.json,public.geojson,live.json.gz}`
 * and, with `--upload` (remote R2) or `--local` (wrangler dev storage), the
 * same objects under the keys in `deploy/worker/catalogue.ts`. The `.live.json.gz`
 * object is the lean wind-only catalogue the browser plugin downloads.
 *
 * Usage: node scripts/export-deploy-catalogue.mjs [--upload | --local] [--out <dir>] [--min-stations <n>]
 */
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { catalogueToGeoJson, decodeMapDirectory, toPublicStationCatalogue } from '@stations/contracts';
import { buildMapDirectoryForCatalogue, toLiveCatalogueDocument } from '@stations/providers';
import {
  catalogueKeys,
  catalogueManifestKey,
  parseCatalogueManifest,
  revisionCatalogueKeys,
} from '../deploy/worker/catalogue.ts';
import {
  DEFAULT_MIN_LAUNCHES_INDEXED,
  evaluatePublicationGates,
  formatPublicationSummaryMarkdown,
} from './publication-gates.mjs';
import { loadExplorerCatalogue } from './serve-explorer.mjs';
import { isMissingObject } from './sync-crawl-checkpoints.mjs';
import { readWorkerConfig, root, wrangler } from './workspace.mjs';

/** Above this the isolate's memory headroom shrinks; shard by region instead of raising it. */
export const MAX_HYDRATED_BYTES = 40 * 1024 * 1024;

/** Real crawls hydrate ~97% of stations; seeds alone hydrate well under 1%. */
export const MIN_HYDRATED_SHARE = 0.5;

const CONTENT_TYPES = {
  hydrated: 'application/json; charset=utf-8',
  json: 'application/json; charset=utf-8',
  geojson: 'application/geo+json; charset=utf-8',
  live: 'application/json; charset=utf-8',
  liveGeojson: 'application/geo+json; charset=utf-8',
  mapDirectory: 'application/octet-stream',
  mapDirectoryAll: 'application/octet-stream',
};

const FILE_NAMES = {
  hydrated: 'stations.hydrated.json',
  json: 'stations.public.json',
  geojson: 'stations.public.geojson',
  live: 'stations.live.json.gz',
  liveGeojson: 'stations.live.geojson.gz',
  mapDirectory: 'stations.map-directory.bin.gz',
  mapDirectoryAll: 'stations.map-directory-all.bin.gz',
};

export const REQUIRED_VENDOR_LOCATORS = {
  windnerd: {
    fields: ['locationId'],
    valid: loc => Number.isSafeInteger(Number(loc.locationId)) && Number(loc.locationId) > 0,
  },
  campbell: {
    fields: ['baseUrl'],
    valid: loc => typeof loc.baseUrl === 'string' && loc.baseUrl.trim().length > 0,
  },
  conagua: {
    fields: ['endpointUrl'],
    valid: loc => typeof loc.endpointUrl === 'string' && loc.endpointUrl.trim().length > 0,
  },
  hilltop: {
    fields: ['baseUrl', 'siteName'],
    valid: loc =>
      typeof loc.baseUrl === 'string' && loc.baseUrl.trim().length > 0 &&
      typeof loc.siteName === 'string' && loc.siteName.trim().length > 0,
  },
};

function validateVendorLocators(stations) {
  const byVendor = new Map();
  for (const station of stations) {
    const list = byVendor.get(station.vendor) ?? [];
    list.push(station);
    byVendor.set(station.vendor, list);
  }
  const failures = [];
  for (const [vendor, list] of [...byVendor.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const hydrated = list.filter(station => Object.keys(station.locator ?? {}).length > 0).length;
    if (hydrated === 0) {
      failures.push(`vendor "${vendor}" has 0 of ${list.length} stations carrying a locator`);
      continue;
    }
    const rule = REQUIRED_VENDOR_LOCATORS[vendor];
    if (rule) {
      const missing = list.filter(station => !rule.valid(station.locator ?? {})).length;
      if (missing > 0) {
        failures.push(
          `vendor "${vendor}" has ${missing} of ${list.length} stations missing required locator fields (${rule.fields.join(', ')})`,
        );
      }
    }
  }
  if (failures.length > 0) {
    throw new Error(`Per-vendor locator validation failed:\n- ${failures.join('\n- ')}`);
  }
}

/**
 * Serializes one hydrated catalogue into the four deploy artifacts. The public
 * documents are produced by the same contract functions the crawler and the API
 * handler use, so the Worker streams bytes identical to a handler response.
 * `minStations` lets a caller refuse to publish a crawl that shrank. Live
 * adapters need locators, so a catalogue where fewer than `minHydratedShare`
 * of the stations carry one is refused as well: that is what a missing or
 * unreadable `.cache/stations-crawl/` looks like.
 */
export function buildDeployArtifacts(catalogue, {
  maxHydratedBytes = MAX_HYDRATED_BYTES, minStations = 1, minHydratedShare = MIN_HYDRATED_SHARE,
} = {}) {
  const count = Array.isArray(catalogue.stations) ? catalogue.stations.length : 0;
  if (count === 0) {
    throw new Error('Catalogue has no stations; run pnpm catalogue:crawl or catalogue:build first');
  }
  if (count < minStations) {
    throw new Error(`Catalogue has ${count} stations, below the required ${minStations}; a degraded crawl is not published`);
  }
  const hydratedCount = catalogue.stations.filter(station => Object.keys(station.locator ?? {}).length > 0).length;
  if (hydratedCount < count * minHydratedShare) {
    throw new Error(
      `Only ${hydratedCount} of ${count} stations carry a locator; live adapters need the ` +
      '.cache/stations-crawl/ checkpoints (node scripts/sync-crawl-checkpoints.mjs --restore)',
    );
  }
  if (minHydratedShare > 0) {
    validateVendorLocators(catalogue.stations);
  }
  const document = {
    schemaVersion: catalogue.schemaVersion,
    generatedAt: catalogue.generatedAt,
    regions: catalogue.regions,
    stations: catalogue.stations,
  };
  const publicDocument = toPublicStationCatalogue(document);
  if (publicDocument.stations.some(station => Object.keys(station.locator).length > 0)) {
    throw new Error('Public catalogue still contains locators');
  }
  if (publicDocument.stations.some(station => (station.alternateSources?.length ?? 0) > 0)) {
    throw new Error('Public catalogue still contains alternateSources');
  }
  const geojson = catalogueToGeoJson(publicDocument.stations, catalogue.generatedAt);
  if (publicDocument.generatedAt !== catalogue.generatedAt || geojson.generatedAt !== catalogue.generatedAt) {
    throw new Error('generatedAt differs between hydrated, public and GeoJSON documents');
  }
  // The lean wind-only catalogue is pre-gzipped so the Worker only echoes stored
  // bytes; the browser plugin downloads a fraction of the public catalogue.
  const liveDocument = toLiveCatalogueDocument(publicDocument);
  if (liveDocument.stations.some(station => Object.keys(station.locator).length > 0)) {
    throw new Error('Live catalogue still contains locators');
  }
  if (liveDocument.stations.some(station => (station.alternateSources?.length ?? 0) > 0)) {
    throw new Error('Live catalogue still contains alternateSources');
  }
  const liveBytes = gzipSync(Buffer.from(JSON.stringify(liveDocument)));
  const liveGeojson = catalogueToGeoJson(liveDocument.stations, catalogue.generatedAt);
  const liveGeojsonBytes = gzipSync(Buffer.from(JSON.stringify(liveGeojson)));
  // Build compact columnar binary directories from `publicDocument` (preserving
  // `launchContext` and `landform` before the lean live projection strips them).
  const mapDirectoryDefault = buildMapDirectoryForCatalogue(publicDocument, 'default');
  const mapDirectoryAll = buildMapDirectoryForCatalogue(publicDocument, 'all');
  const mapDirectoryBytes = gzipSync(Buffer.from(mapDirectoryDefault.bytes));
  const mapDirectoryAllBytes = gzipSync(Buffer.from(mapDirectoryAll.bytes));
  const hydratedText = JSON.stringify(document);
  const hydratedBytes = Buffer.byteLength(hydratedText);
  if (hydratedBytes > maxHydratedBytes) {
    throw new Error(
      `Hydrated catalogue is ${(hydratedBytes / 1_048_576).toFixed(1)} MiB, above the ` +
      `${(maxHydratedBytes / 1_048_576).toFixed(0)} MiB limit; shard the catalogue by region before deploying`,
    );
  }
  return {
    generatedAt: catalogue.generatedAt,
    stations: catalogue.stations.length,
    hydratedStations: hydratedCount,
    liveStations: liveDocument.stations.length,
    mapDirectoryStations: mapDirectoryDefault.stations.length,
    mapDirectoryAllStations: mapDirectoryAll.stations.length,
    mapDirectoryRevision: mapDirectoryDefault.catalogueRevisionHex,
    mapDirectoryAllRevision: mapDirectoryAll.catalogueRevisionHex,
    artifacts: [
      { kind: 'hydrated', text: hydratedText, contentType: CONTENT_TYPES.hydrated },
      { kind: 'json', text: JSON.stringify(publicDocument), contentType: CONTENT_TYPES.json },
      { kind: 'geojson', text: JSON.stringify(geojson), contentType: CONTENT_TYPES.geojson },
      { kind: 'live', bytes: liveBytes, contentType: CONTENT_TYPES.live, contentEncoding: 'gzip' },
      { kind: 'liveGeojson', bytes: liveGeojsonBytes, contentType: CONTENT_TYPES.liveGeojson, contentEncoding: 'gzip' },
      { kind: 'mapDirectory', bytes: mapDirectoryBytes, contentType: CONTENT_TYPES.mapDirectory, contentEncoding: 'gzip' },
      { kind: 'mapDirectoryAll', bytes: mapDirectoryAllBytes, contentType: CONTENT_TYPES.mapDirectoryAll, contentEncoding: 'gzip' },
    ],
  };
}

function writePrivate(path, content) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function putObjectArgs({ bucket, key, file, contentType, contentEncoding, mode }) {
  const args = [
    'r2', 'object', 'put', `${bucket}/${key}`,
    '--file', file, '--content-type', contentType,
  ];
  if (contentEncoding) args.push('--content-encoding', contentEncoding);
  args.push(mode === 'remote' ? '--remote' : '--local');
  return args;
}

function putObject(options) {
  const result = wrangler(putObjectArgs(options));
  if (result.status !== 0) throw new Error(`wrangler r2 object put failed for ${options.bucket}/${options.key}`);
}

function getObjectBytes({ bucket, key, mode }) {
  const dir = mkdtempSync(join(tmpdir(), 'stations-r2-get-'));
  const file = join(dir, 'object.bin');
  try {
    const result = wrangler(
      ['r2', 'object', 'get', `${bucket}/${key}`, '--file', file, mode === 'remote' ? '--remote' : '--local'],
      { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
    );
    if (result.status !== 0) {
      if (isMissingObject(`${result.stdout}\n${result.stderr}`)) return null;
      process.stderr.write(`${result.stdout ?? ''}${result.stderr ?? ''}`);
      throw new Error(`wrangler r2 object get failed for ${bucket}/${key}`);
    }
    return readFileSync(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function computeRevisionId(generatedAt, artifacts) {
  const hash = createHash('sha256');
  for (const artifact of artifacts) {
    hash.update(artifact.kind);
    hash.update('\0');
    hash.update(artifact.bytes ?? Buffer.from(artifact.text, 'utf8'));
    hash.update('\0');
  }
  const stamp =
    String(generatedAt)
      .replace(/\.\d+Z$/, 'Z')
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 20) || 'rev';
  return `${stamp}-${hash.digest('hex').slice(0, 12)}`;
}

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

/**
 * `wrangler r2 object get` reads through the Cloudflare API, whose fetch undoes
 * `Content-Encoding: gzip`, so a gzip object can come back decompressed. Compare
 * gzip artifacts by their decompressed bytes, whichever form arrives.
 */
function decodedBytes(artifact, bytes) {
  if (artifact.contentEncoding !== 'gzip') return bytes;
  return bytes.subarray(0, 2).equals(GZIP_MAGIC) ? gunzipSync(bytes) : bytes;
}

export function verifyUploadedArtifact(artifact, downloadedBytes, expectedGeneratedAt, expectedLiveStations) {
  if (!Buffer.isBuffer(downloadedBytes) || downloadedBytes.byteLength === 0) {
    throw new Error(`Uploaded artifact "${artifact.kind}" is missing or empty`);
  }
  const expectedBytes = artifact.bytes ?? Buffer.from(artifact.text, 'utf8');
  let decoded;
  try {
    decoded = decodedBytes(artifact, downloadedBytes);
  } catch {
    throw new Error(`Uploaded artifact "${artifact.kind}" failed SHA-256 verification`);
  }
  if (sha256Hex(decoded) !== sha256Hex(decodedBytes(artifact, expectedBytes))) {
    throw new Error(`Uploaded artifact "${artifact.kind}" failed SHA-256 verification`);
  }
  if (artifact.kind === 'live') {
    const parsed = JSON.parse(decoded.toString('utf8'));
    if (parsed.generatedAt !== expectedGeneratedAt || !Array.isArray(parsed.stations) || parsed.stations.length !== expectedLiveStations) {
      throw new Error('Uploaded artifact "live" failed decompressed content verification');
    }
    return;
  }
  if (artifact.kind === 'liveGeojson') {
    const parsed = JSON.parse(decoded.toString('utf8'));
    if (
      parsed.type !== 'FeatureCollection' ||
      parsed.generatedAt !== expectedGeneratedAt ||
      !Array.isArray(parsed.features) ||
      parsed.features.length !== expectedLiveStations
    ) {
      throw new Error('Uploaded artifact "liveGeojson" failed decompressed content verification');
    }
    return;
  }
  if (artifact.kind === 'mapDirectory' || artifact.kind === 'mapDirectoryAll') {
    const parsed = decodeMapDirectory(new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength));
    const expectedScope = artifact.kind === 'mapDirectoryAll' ? 'all' : 'default';
    if (parsed.scope !== expectedScope || parsed.generatedAt !== expectedGeneratedAt) {
      throw new Error(`Uploaded artifact "${artifact.kind}" failed binary directory verification`);
    }
    return;
  }
  const parsed = JSON.parse(decoded.toString('utf8'));
  if (parsed.generatedAt !== expectedGeneratedAt) {
    throw new Error(`Uploaded artifact "${artifact.kind}" generatedAt mismatch`);
  }
}

export function publishRevisionedArtifacts({
  bucket,
  prefix,
  mode,
  built,
  written,
  outDir,
  putObjectFn = putObject,
  getObjectFn = getObjectBytes,
  now = () => new Date(),
  log = console.log,
}) {
  const revisionId = computeRevisionId(built.generatedAt, built.artifacts);
  const revKeys = revisionCatalogueKeys(prefix, revisionId);
  const manifestKey = catalogueManifestKey(prefix);

  let previous = null;
  const existingManifestBytes = getObjectFn({ bucket, key: manifestKey, mode });
  if (existingManifestBytes) {
    try {
      const existing = parseCatalogueManifest(existingManifestBytes.toString('utf8'));
      previous =
        existing.revisionId !== revisionId
          ? {
              revisionId: existing.revisionId,
              generatedAt: existing.generatedAt,
              keys: existing.keys,
              ...(existing.mapDirectoryRevision ? { mapDirectoryRevision: existing.mapDirectoryRevision } : {}),
              ...(existing.mapDirectoryAllRevision ? { mapDirectoryAllRevision: existing.mapDirectoryAllRevision } : {}),
            }
          : (existing.previous ?? null);
    } catch {
      previous = null;
    }
  }

  const uploaded = [];
  for (const artifact of written) {
    const key = revKeys[artifact.kind];
    log(`Uploading ${bucket}/${key} (${mode})`);
    putObjectFn({
      bucket,
      key,
      file: artifact.file,
      contentType: artifact.contentType,
      contentEncoding: artifact.contentEncoding,
      mode,
    });
    uploaded.push({ ...artifact, key });
  }

  for (const artifact of uploaded) {
    log(`Verifying ${bucket}/${artifact.key} (${mode})`);
    const downloaded = getObjectFn({ bucket, key: artifact.key, mode });
    verifyUploadedArtifact(artifact, downloaded, built.generatedAt, built.liveStations);
  }

  const manifest = {
    schemaVersion: 1,
    revisionId,
    generatedAt: built.generatedAt,
    publishedAt: now().toISOString(),
    keys: revKeys,
    ...(built.mapDirectoryRevision ? { mapDirectoryRevision: built.mapDirectoryRevision } : {}),
    ...(built.mapDirectoryAllRevision ? { mapDirectoryAllRevision: built.mapDirectoryAllRevision } : {}),
    previous,
  };
  const manifestFile = resolve(outDir, 'stations.manifest.json');
  writePrivate(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  log(`Switching active manifest ${bucket}/${manifestKey} -> ${revisionId} (${mode})`);
  putObjectFn({
    bucket,
    key: manifestKey,
    file: manifestFile,
    contentType: 'application/json; charset=utf-8',
    mode,
  });

  return { revisionId, manifestKey, manifest, keys: revKeys, artifacts: uploaded };
}

function fetchDeployedPublicCatalogue({ bucket, prefix, log = console.log, getObjectFn = getObjectBytes }) {
  const manifestKey = catalogueManifestKey(prefix);
  const legacyKeys = catalogueKeys(prefix);
  let targetKey = legacyKeys.json;
  const manifestBytes = getObjectFn({ bucket, key: manifestKey, mode: 'remote' });
  if (manifestBytes) {
    try {
      targetKey = parseCatalogueManifest(manifestBytes.toString('utf8')).keys.json;
    } catch {
      targetKey = legacyKeys.json;
    }
  }
  const bytes = getObjectFn({ bucket, key: targetKey, mode: 'remote' });
  if (!bytes) {
    log(`No deployed catalogue at ${bucket}/${targetKey}; falling back to local baseline if provided`);
    return null;
  }
  return JSON.parse(bytes.toString('utf8'));
}

export function exportDeployCatalogue({
  outDir = resolve(root, '.cache/stations-deploy'),
  mode = null,
  minStations = 1,
  minLaunchesIndexed = null,
  manifestPath = resolve(root, 'data/catalogue/manifest.json'),
  baselinePath = null,
  compareDeployed = false,
  summaryFile = null,
  reportFile = null,
  githubOutput = process.env.GITHUB_OUTPUT ?? null,
  log = console.log,
  putObjectFn = putObject,
  getObjectFn = getObjectBytes,
  catalogue: providedCatalogue = null,
} = {}) {
  const target = readWorkerConfig();
  const keys = catalogueKeys(target.prefix);
  const catalogue = providedCatalogue ?? loadExplorerCatalogue({ full: true, strictCheckpoints: true });
  const manifest = manifestPath && existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8'))
    : null;

  let baseline = null;
  if (compareDeployed && mode === 'remote') {
    baseline = fetchDeployedPublicCatalogue({ bucket: target.bucket, prefix: target.prefix, log, getObjectFn });
  }
  if (!baseline && baselinePath && existsSync(baselinePath)) {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  }

  const gateReport = evaluatePublicationGates({
    candidate: catalogue,
    manifest,
    baseline,
    minStations,
    minLaunchesIndexed,
  });

  if (summaryFile) {
    mkdirSync(dirname(summaryFile), { recursive: true });
    writeFileSync(summaryFile, formatPublicationSummaryMarkdown(gateReport), 'utf8');
  }
  if (reportFile) {
    mkdirSync(dirname(reportFile), { recursive: true });
    writeFileSync(reportFile, `${JSON.stringify(gateReport, null, 2)}\n`, 'utf8');
  }
  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `degraded=${gateReport.degraded ? 'true' : 'false'}\nblocked=${gateReport.ok ? 'false' : 'true'}\n`,
      'utf8',
    );
  }

  if (!gateReport.ok) {
    throw new Error(`Publication gates blocked deploy:\n- ${gateReport.failures.join('\n- ')}`);
  }

  const built = buildDeployArtifacts(catalogue, { minStations });
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  log(`Catalogue ${built.generatedAt}: ${built.stations} stations, ${built.hydratedStations} with private locators, ${built.liveStations} in the lean catalogue`);
  const written = [];
  for (const artifact of built.artifacts) {
    const file = resolve(outDir, FILE_NAMES[artifact.kind]);
    const content = artifact.text ?? artifact.bytes;
    writePrivate(file, content);
    log(`  ${FILE_NAMES[artifact.kind]}  ${(Buffer.byteLength(content) / 1_048_576).toFixed(1)} MiB`);
    written.push({ ...artifact, file, key: keys[artifact.kind] });
  }
  let published = null;
  if (mode) {
    published = publishRevisionedArtifacts({
      bucket: target.bucket,
      prefix: target.prefix,
      mode,
      built,
      written,
      outDir,
      putObjectFn,
      getObjectFn,
      log,
    });
  }
  return {
    ...built,
    artifacts: published ? published.artifacts : written,
    target,
    gateReport,
    ...(published ? { revisionId: published.revisionId, manifestKey: published.manifestKey, manifest: published.manifest } : {}),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      upload: { type: 'boolean', default: false },
      local: { type: 'boolean', default: false },
      out: { type: 'string' },
      'min-stations': { type: 'string', default: '1' },
      'min-launches': { type: 'string' },
      'compare-deployed': { type: 'boolean', default: false },
      baseline: { type: 'string' },
      manifest: { type: 'string' },
      'summary-file': { type: 'string' },
      'report-file': { type: 'string' },
    },
  });
  if (values.upload && values.local) throw new Error('Choose one of --upload (remote R2) or --local (wrangler dev storage)');
  const minStations = Number(values['min-stations']);
  if (!Number.isInteger(minStations) || minStations < 1) throw new Error('--min-stations must be a positive integer');
  let minLaunchesIndexed = null;
  if (values['min-launches'] !== undefined) {
    minLaunchesIndexed = Number(values['min-launches']);
    if (!Number.isInteger(minLaunchesIndexed) || minLaunchesIndexed < 0) {
      throw new Error(`--min-launches must be a non-negative integer (e.g. ${DEFAULT_MIN_LAUNCHES_INDEXED})`);
    }
  }
  exportDeployCatalogue({
    outDir: values.out ? resolve(values.out) : undefined,
    mode: values.upload ? 'remote' : values.local ? 'local' : null,
    minStations,
    minLaunchesIndexed,
    compareDeployed: values['compare-deployed'],
    baselinePath: values.baseline ? resolve(values.baseline) : null,
    manifestPath: values.manifest ? resolve(values.manifest) : undefined,
    summaryFile: values['summary-file'] ? resolve(values['summary-file']) : null,
    reportFile: values['report-file'] ? resolve(values['report-file']) : null,
  });
}
