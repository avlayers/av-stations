import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import {
  CATALOGUE_SCHEMA_VERSION,
  applyLandforms,
  applyStationOverrides,
  catalogueToGeoJson,
  defaultCategoryForVendor,
  defaultPlaceForStation,
  detectStationRelocations,
  enrichStationsWithLaunches,
  parseCatalogueStation,
  parseStationOverrides,
  serializeCatalogueNdjson,
  toPublicCatalogueStation,
  toPublicStationCatalogue,
  validIanaTimeZone,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  coverageForRegions,
  coversPoint,
  isRegionCode,
  validPosition,
} from '@stations/geography';
import {
  INITIAL_SEED_STATIONS,
  PROVIDERS,
  createProviderFetch,
  filterCatalogueStations,
  isRecentObservation,
  loadStationFeed,
  mergeDiscoveredStations,
  resolveEnvironment,
  toLiveCatalogueDocument,
  toStationConfigs,
  unwrapAggregatorStation,
} from '@stations/providers';
import { annotateTerrain } from './annotate-terrain.mjs';
import { RUN_STATE_FILE } from './sync-crawl-checkpoints.mjs';
import { loadDotEnv } from './workspace.mjs';

loadDotEnv();
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_STATION_OVERRIDES_PATH = resolve(repositoryRoot, 'data/overrides/stations.json');
const DEFAULT_LANDFORMS_PATH = resolve(repositoryRoot, 'data/terrain/landforms.json');

function loadStationOverrides(path = DEFAULT_STATION_OVERRIDES_PATH) {
  if (!existsSync(path)) return null;
  try {
    return parseStationOverrides(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid station overrides at ${path}: ${detail}`);
  }
}

function positiveDistance(raw, name) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive finite number`);
  return value;
}

function uniqueSelection(raw, guard, name) {
  const values = raw.split(',').map(value => value.trim());
  if (!values.length || values.some(value => !value || !guard(value))) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return [...new Set(values)];
}

function writeAtomic(path, bytes, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { mode, flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function isWithin(parent, child) {
  const path = relative(parent, child);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('../'));
}

function slugify(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function loadKnownLaunches({
  windgramsSitesPath = resolve(repositoryRoot, '../windgrams/forecasts/sites.json'),
  flyingSitesDir = resolve(repositoryRoot, '../flyingsites/data'),
  regions = INITIAL_SCOPE_REGIONS,
  requireSources = false,
} = {}) {
  const launches = [];
  const seenSlugs = new Set();

  if (existsSync(windgramsSitesPath)) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(windgramsSitesPath, 'utf8'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse windgrams launch sites at ${windgramsSitesPath}: ${detail}`);
    }
    if (!parsed || !Array.isArray(parsed.sites)) {
      throw new Error(`Invalid windgrams launch sites at ${windgramsSitesPath}: expected a "sites" array`);
    }
    for (const site of parsed.sites) {
      if (
        typeof site?.slug === 'string' &&
        typeof site?.name === 'string' &&
        validPosition(site) &&
        !seenSlugs.has(site.slug)
      ) {
        seenSlugs.add(site.slug);
        launches.push({
          slug: site.slug,
          name: site.name,
          latitude: site.latitude,
          longitude: site.longitude,
        });
      }
    }
  } else if (requireSources) {
    throw new Error(`Required windgrams launch sites file not found at ${windgramsSitesPath}`);
  }

  for (const region of regions) {
    const code = String(region).toLowerCase();
    const geoPath = resolve(flyingSitesDir, `${code}.geojson.json`);
    if (!existsSync(geoPath)) {
      if (requireSources) {
        throw new Error(`Required flying sites GeoJSON not found at ${geoPath}`);
      }
      continue;
    }
    let geo;
    try {
      geo = JSON.parse(readFileSync(geoPath, 'utf8'));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to parse flying sites GeoJSON at ${geoPath}: ${detail}`);
    }
    if (!geo || !Array.isArray(geo.features)) {
      throw new Error(`Invalid flying sites GeoJSON at ${geoPath}: expected a "features" array`);
    }
    for (const feature of geo.features) {
      const coords = feature?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const longitude = Number(coords[0]);
      const latitude = Number(coords[1]);
      if (!validPosition({ latitude, longitude })) continue;
      const rawName = String(feature?.properties?.name ?? '').trim() || 'Launch';
      const idSuffix = feature?.id ?? feature?.properties?.pge_site_id ?? '';
      let slug = `${code}-${slugify(rawName) || 'launch'}`;
      if (seenSlugs.has(slug)) {
        slug = `${slug}-${idSuffix || Math.round(Math.abs(latitude * 100))}`;
      }
      seenSlugs.add(slug);
      launches.push({
        slug,
        name: rawName,
        latitude,
        longitude,
      });
    }
  }

  return launches;
}

export const DEFAULT_VERIFY_SAMPLE_SIZE = 24;
export { RUN_STATE_FILE };

const ALLOWED_DIAGNOSTIC_OUTCOMES = new Set([
  'ok',
  'empty_valid',
  'auth_denied',
  'rate_limited',
  'upstream_error',
  'malformed',
]);

function sanitizeDiagnostic(event) {
  const entry = {
    level: event?.level === 'error' ? 'error' : 'warn',
    code: String(event?.code ?? 'upstream_failure'),
  };
  const detail = event?.detail;
  if (detail && typeof detail === 'object') {
    if (detail.kind === 'entry_skip') {
      entry.kind = 'entry_skip';
    }
    if (typeof detail.outcome === 'string' && ALLOWED_DIAGNOSTIC_OUTCOMES.has(detail.outcome)) {
      entry.outcome = detail.outcome;
    }
    if (detail.httpStatus === null || Number.isInteger(detail.httpStatus)) {
      entry.httpStatus = detail.httpStatus;
    }
    if (detail.summaryCode === null || Number.isInteger(detail.summaryCode)) {
      entry.summaryCode = detail.summaryCode;
    }
    if (typeof detail.endpoint === 'string' && detail.endpoint.startsWith('/')) {
      entry.endpoint = detail.endpoint;
    }
    if (typeof detail.regionBatch === 'string' && detail.regionBatch.length > 0 && detail.regionBatch.length <= 80) {
      entry.regionBatch = detail.regionBatch;
    }
    if (
      typeof detail.credentialLabel === 'string' &&
      detail.credentialLabel.length > 0 &&
      detail.credentialLabel.length <= 64
    ) {
      entry.credentialLabel = detail.credentialLabel;
    }
  }
  return entry;
}

/**
 * Selects a bounded, deterministic, stratified sample of stations for live
 * verification: seeds first, then round-robin across `(country, region)` strata.
 */
export function selectVerificationSample(
  stations,
  { seedIds = new Set(), maxSample = DEFAULT_VERIFY_SAMPLE_SIZE } = {},
) {
  if (!Array.isArray(stations) || stations.length === 0 || maxSample <= 0) return [];
  const sorted = [...stations].sort((a, b) => a.uid.localeCompare(b.uid));
  if (sorted.length <= maxSample) return sorted;

  const selected = [];
  const selectedIds = new Set();
  for (const st of sorted) {
    if (seedIds.has(st.uid) && selected.length < maxSample) {
      selected.push(st);
      selectedIds.add(st.uid);
    }
  }
  if (selected.length >= maxSample) return selected;

  const strata = new Map();
  for (const st of sorted) {
    if (selectedIds.has(st.uid)) continue;
    const key = `${st.country ?? 'unknown'}:${st.region ?? ''}`;
    let bucket = strata.get(key);
    if (!bucket) {
      bucket = [];
      strata.set(key, bucket);
    }
    bucket.push(st);
  }

  const keys = [...strata.keys()].sort();
  const cursors = new Map(keys.map(key => [key, 0]));
  while (selected.length < maxSample) {
    let progressed = false;
    for (const key of keys) {
      if (selected.length >= maxSample) break;
      const bucket = strata.get(key);
      const cursor = cursors.get(key);
      if (cursor < bucket.length) {
        selected.push(bucket[cursor]);
        cursors.set(key, cursor + 1);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return selected;
}

/**
 * Verifies a stratified sample of discovered stations. Refuses to wipe a vendor
 * when the verification sample suffers a transient upstream outage.
 */
export async function verifyDiscoveredStations(
  discovered,
  {
    seedIds = new Set(),
    credentials,
    environment,
    loadFeed = loadStationFeed,
    maxSample = DEFAULT_VERIFY_SAMPLE_SIZE,
  },
) {
  const sample = selectVerificationSample(discovered, { seedIds, maxSample });
  if (sample.length === 0) {
    return { stations: discovered, verifiedCount: 0, prunedCount: 0, inconclusive: false };
  }
  const nowMs = environment.now().getTime();
  const feed = await loadFeed({
    stations: toStationConfigs(sample, credentials),
    environment,
  });
  const failedIds = new Set();
  // Failures that could be a vendor-wide outage. A contract_break is any other
  // failure: usually the upstream answered for that station with no usable
  // wind (offline sensor, empty records), but also an unparseable page or our
  // own parser bug. It counts as a per-station verdict only when another
  // sampled station returned a fresh reading.
  const outageIds = new Set();
  const staleIds = new Set();
  const notConfiguredIds = new Set();
  for (const st of feed.stations) {
    // A station without credentials is unavailable with reason not_configured.
    if (st.reason === 'not_configured') {
      notConfiguredIds.add(st.id);
    } else if (st.status !== 'ok' || !st.reading) {
      failedIds.add(st.id);
      if (st.reason !== 'contract_break') outageIds.add(st.id);
    } else if (!isRecentObservation(st.reading.observedAt, nowMs)) {
      staleIds.add(st.id);
    }
  }
  const verifiableCount = sample.length - notConfiguredIds.size;
  if (verifiableCount <= 0) {
    return {
      stations: discovered,
      verifiedCount: 0,
      skippedUnconfigured: notConfiguredIds.size,
      prunedCount: 0,
      inconclusive: false,
    };
  }
  const freshCount = verifiableCount - failedIds.size - staleIds.size;
  const countedFailures = freshCount > 0 ? outageIds.size : failedIds.size;
  const inconclusive =
    failedIds.size === verifiableCount ||
    (verifiableCount >= 4 && countedFailures / verifiableCount >= 0.5);
  if (inconclusive) {
    return {
      stations: discovered,
      verifiedCount: verifiableCount,
      skippedUnconfigured: notConfiguredIds.size,
      prunedCount: 0,
      inconclusive: true,
    };
  }
  const deadIds = new Set([...failedIds, ...staleIds]);
  if (deadIds.size === 0) {
    return {
      stations: discovered,
      verifiedCount: verifiableCount,
      skippedUnconfigured: notConfiguredIds.size,
      prunedCount: 0,
      inconclusive: false,
    };
  }
  return {
    stations: discovered.filter(station => !deadIds.has(station.uid)),
    verifiedCount: verifiableCount,
    skippedUnconfigured: notConfiguredIds.size,
    prunedCount: deadIds.size,
    inconclusive: false,
  };
}

function readRunState(cacheDir) {
  const path = resolve(cacheDir, RUN_STATE_FILE);
  if (!existsSync(path)) return { schemaVersion: 1, failedVendors: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.failedVendors && typeof parsed.failedVendors === 'object') {
      return { schemaVersion: 1, failedVendors: { ...parsed.failedVendors } };
    }
  } catch {
    // Ignore corrupt run-state; resume will rely on checkpoints.
  }
  return { schemaVersion: 1, failedVendors: {} };
}

function writeRunState(cacheDir, runState, generatedAt) {
  const path = resolve(cacheDir, RUN_STATE_FILE);
  if (Object.keys(runState.failedVendors).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  writeAtomic(
    path,
    `${JSON.stringify({ schemaVersion: 1, updatedAt: generatedAt, failedVendors: runState.failedVendors }, null, 2)}\n`,
    0o600,
  );
}

function readValidCheckpoint(checkpointFile, vendor, vendorScope) {
  if (!existsSync(checkpointFile)) return null;
  try {
    const cached = JSON.parse(readFileSync(checkpointFile, 'utf8'));
    if (
      cached.vendor === vendor &&
      JSON.stringify(cached.scope) === JSON.stringify(vendorScope) &&
      Number.isFinite(Date.parse(cached.generatedAt)) &&
      Array.isArray(cached.stations) &&
      cached.status !== 'auth_denied' &&
      cached.status !== 'partial' &&
      cached.status !== 'fallback'
    ) {
      const parsed = cached.stations.map(parseCatalogueStation);
      if (parsed.every(Boolean)) {
        return {
          stations: parsed,
          generatedAt: cached.generatedAt,
          status: cached.status ?? 'ok',
          ledger: cached.ledger ?? null,
        };
      }
    }
  } catch {
    // Invalid or interrupted checkpoints are never trusted.
  }
  return null;
}

/** Runs a crawl; injectable providers/launches keep regression tests entirely offline. */
export async function crawlCatalogue(options = {}) {
  const providers = options.providers ?? PROVIDERS;
  const regions = [...new Set(options.regions ?? INITIAL_SCOPE_REGIONS)];
  const vendors = [...new Set(options.vendors ?? Object.keys(providers))];
  if (!regions.length || regions.some(region => !isRegionCode(region))) throw new Error('Invalid crawl regions');
  if (!vendors.length || vendors.some(vendor => !Object.hasOwn(providers, vendor))) throw new Error('Invalid crawl vendors');
  const maxLaunchKm = positiveDistance(options.maxLaunchKm ?? 50, 'maxLaunchKm');
  const corridorKm = positiveDistance(options.corridorKm ?? 25, 'corridorKm');
  if (maxLaunchKm < corridorKm) throw new Error('maxLaunchKm must cover corridorKm');
  let outDir = resolve(options.output ?? 'data/catalogue');
  let cacheDir = resolve(options.cache ?? '.cache/stations-crawl');
  if (isWithin(outDir, cacheDir) || isWithin(cacheDir, outDir)) {
    throw new Error('Private crawl cache and public output must be separate directories');
  }
  mkdirSync(outDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  // Resolve ancestor symlinks as well as the roots themselves before writing any
  // checkpoint. Lexically separate paths can still name the same directory.
  outDir = realpathSync(outDir);
  cacheDir = realpathSync(cacheDir);
  if (isWithin(outDir, cacheDir) || isWithin(cacheDir, outDir)) {
    throw new Error('Private crawl cache and public output must be separate directories');
  }
  const seeds = options.seeds ?? INITIAL_SEED_STATIONS;
  const log = options.log ?? console.log;
  const credentials =
    options.credentials ??
    (!options.offline && !options.providers && !options.environment
      ? {
          tempestToken: process.env.TEMPEST_TOKEN,
          ecowittApplicationKey: process.env.ECOWITT_APP_KEY,
          ecowittApiKey: process.env.ECOWITT_API_KEY,
          holfuyApiKey: process.env.HOLFUY_API_KEY,
          wuApiKey: process.env.WU_API_KEY,
          synopticToken: process.env.SYNOPTIC_TOKEN,
          synopticCrawlToken: process.env.SYNOPTIC_CRAWL_TOKEN,
          synopticApiKey: process.env.SYNOPTIC_API_KEY,
          ambientApiKey: process.env.AMBIENT_API_KEY,
          ambientApplicationKey: process.env.AMBIENT_APP_KEY,
        }
      : undefined);
  const baseEnvironment = resolveEnvironment(
    options.environment ??
      (options.offline
        ? undefined
        : {
            fetch: createProviderFetch({
              maxConcurrent: 6,
              minIntervalMs: 100,
              maxQueueSize: 500,
              origins: {
                'https://holfuy.com': { maxConcurrent: 24, minIntervalMs: 10 },
                'https://www.weatherlink.com': { maxConcurrent: 40, minIntervalMs: 5 },
                'https://weather.prod.avalanche.ca': { maxConcurrent: 15, minIntervalMs: 20 },
                'http://www.findu.com': { maxConcurrent: 12, minIntervalMs: 25 },
                'https://climatenet.am': { maxConcurrent: 10, minIntervalMs: 30 },
                'https://sierragliding.us': { maxConcurrent: 8, minIntervalMs: 30 },
                'https://api.synopticdata.com': { maxConcurrent: 6, minIntervalMs: 50 },
                'https://api.weather.com': { maxConcurrent: 20, minIntervalMs: 15 },
                'https://api.zephyrapp.nz': { maxConcurrent: 12, minIntervalMs: 25 },
                'https://www.ogimet.com': { maxConcurrent: 4, minIntervalMs: 200 },
                'https://hydro.marlborough.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://envdata.tasman.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://hilltop.gw.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://extranet.trc.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'http://odp.es.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://hilltop.wcrc.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://gisdata.orc.govt.nz': { maxConcurrent: 2, minIntervalMs: 250 },
                'https://gis.ecan.govt.nz': { maxConcurrent: 4, minIntervalMs: 100 },
              },
            }),
          }),
  );
  const coverage = coverageForRegions(regions);
  const rawLaunches =
    options.launches ??
    loadKnownLaunches({
      ...(options.launchSources ?? {}),
      regions,
      requireSources: Boolean(options.requireLaunches),
    });
  const launches = rawLaunches.filter(launch =>
    typeof launch.slug === 'string' && launch.slug.length > 0 &&
    typeof launch.name === 'string' && launch.name.length > 0 &&
    validPosition(launch) && coversPoint(coverage, launch));
  log(`Loaded ${launches.length} launch locations in requested coverage.`);
  const generatedAt = baseEnvironment.now().toISOString();
  const vendorBatches = [];
  const vendorCounts = {};
  const vendorRuns = {};
  const artifacts = {};
  const runState = readRunState(cacheDir);
  const shouldVerify = !options.offline && options.verify !== false;
  const loadFeed = options.loadFeed ?? loadStationFeed;
  const verifySampleSize = options.verifySampleSize ?? DEFAULT_VERIFY_SAMPLE_SIZE;
  let previousArtifacts = [];
  let previousStations = Array.isArray(options.previousStations) ? options.previousStations : [];
  try {
    previousArtifacts = Object.keys(JSON.parse(readFileSync(resolve(outDir, 'manifest.json'), 'utf8')).artifacts ?? {});
  } catch {
    // A missing or invalid old manifest has no authority over existing files.
  }
  if (!options.previousStations && existsSync(resolve(outDir, 'stations.json'))) {
    try {
      const priorCatalogue = JSON.parse(readFileSync(resolve(outDir, 'stations.json'), 'utf8'));
      if (Array.isArray(priorCatalogue?.stations)) previousStations = priorCatalogue.stations;
    } catch {
      // Ignore unreadable prior catalogue.
    }
  }
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const publish = (path, bytes, detail = {}) => {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
    writeAtomic(resolve(outDir, path), buffer);
    artifacts[path] = { ...detail, bytes: buffer.byteLength, sha256: sha256(buffer) };
  };
  const publishJson = (path, value, detail) => publish(path, `${JSON.stringify(value, null, 2)}\n`, detail);
  const scope = { schemaVersion: 1, regions: [...regions].sort(), remote: !options.offline };

  for (const vendor of vendors) {
    const vendorScope = { ...scope, seedDigest: sha256(JSON.stringify(seeds.filter(station => station.vendor === vendor))) };
    const scopeKey = sha256(JSON.stringify(vendorScope)).slice(0, 20);
    // Checkpoints preserve server locators for deduplication and live adapters.
    // They never live in the directory intended for public hosting.
    const checkpointFile = resolve(cacheDir, `${vendor}-${scopeKey}.json`);
    const priorCheckpoint = readValidCheckpoint(checkpointFile, vendor, vendorScope);
    const hasPendingFailure = runState.failedVendors[vendor]?.scopeKey === scopeKey;
    let discovered = null;
    let sourceGeneratedAt = generatedAt;
    let status = options.offline ? 'offline' : 'ok';
    let carriedForward = false;
    let discoveryLedger = null;
    const diagnostics = [];
    if (options.resume && priorCheckpoint && !hasPendingFailure) {
      discovered = priorCheckpoint.stations;
      sourceGeneratedAt = priorCheckpoint.generatedAt;
      discoveryLedger = priorCheckpoint.ledger ?? null;
      status = 'resumed';
    }
    if (discovered === null) {
      const environment = {
        ...baseEnvironment,
        logger(event) {
          diagnostics.push(sanitizeDiagnostic(event));
          baseEnvironment.logger(event);
        },
      };
      try {
        discovered = await providers[vendor].discover({
          regions,
          seeds,
          launches,
          credentials,
          includeRemoteDiscovery: !options.offline,
          environment,
          onDiscoveryLedger(ledger) {
            discoveryLedger = ledger;
          },
        });
        if (!Array.isArray(discovered)) throw new Error('Provider returned a non-array catalogue');
      } catch (error) {
        status = 'fallback';
        log(`[warn] ${vendor} failed: ${error instanceof Error ? error.message : String(error)}`);
        discovered = seeds.filter(station => station.vendor === vendor);
      }
      const parsed = discovered.map(rawStation => {
        if (rawStation && typeof rawStation === 'object') {
          const sanitizedTimeZone = validIanaTimeZone(rawStation.timeZone);
          if (sanitizedTimeZone !== rawStation.timeZone) {
            return parseCatalogueStation({ ...rawStation, timeZone: sanitizedTimeZone });
          }
        }
        return parseCatalogueStation(rawStation);
      });
      const hasInvalidRows = parsed.some(station => station === null);
      const hasAuthDenied = diagnostics.some(entry => entry.outcome === 'auth_denied');
      const hasErrorDiagnostics = diagnostics.some(
        entry => entry.kind !== 'entry_skip' && entry.outcome !== 'empty_valid',
      );
      if (hasAuthDenied) {
        status = 'auth_denied';
      } else if (status !== 'fallback' && (hasInvalidRows || hasErrorDiagnostics)) {
        status = 'partial';
      }
      discovered = parsed.filter(Boolean);
      // Holfuy intentionally retains all global free-flight stations (outside the 5
      // crawl target regions) with validated ISO-3166-1 alpha-2 country codes.
      const isGlobalHolfuy = vendor === 'holfuy' && !options.offline && options.globalHolfuy !== false;
      if (!isGlobalHolfuy) {
        discovered = filterCatalogueStations(discovered, { regions });
      }
      if (shouldVerify && status === 'ok' && discovered.length > 0) {
        const seedIds = new Set(seeds.filter(station => station.vendor === vendor).map(station => station.uid));
        const verifyCredentials =
          vendor === 'synoptic' &&
          credentials?.synopticCrawlToken?.trim() &&
          !credentials?.synopticToken?.trim()
            ? { ...credentials, synopticToken: credentials.synopticCrawlToken.trim() }
            : credentials;
        const verification = await verifyDiscoveredStations(discovered, {
          seedIds,
          credentials: verifyCredentials,
          environment: baseEnvironment,
          loadFeed,
          maxSample: verifySampleSize,
        });
        if (verification.inconclusive) {
          diagnostics.push({ level: 'warn', code: 'upstream_failure', outcome: 'upstream_error' });
          status = 'partial';
        } else {
          discovered = verification.stations;
        }
      }
      const fallbackMode = options.offline
        ? 'seeded-only'
        : (providers[vendor].manifest?.discoveryMode ?? providers[vendor].discoveryMode ?? 'enumerated');
      const resolvedLedger = discoveryLedger ?? {
        discoveryMode: fallbackMode,
        expectedQueries: fallbackMode === 'seeded-only' || fallbackMode === 'disabled' ? 0 : 1,
        completedQueries:
          fallbackMode === 'seeded-only' || fallbackMode === 'disabled' || status === 'fallback'
            ? 0
            : 1,
      };
      discoveryLedger = resolvedLedger;
      if (status === 'ok' || status === 'offline') {
        writeAtomic(
          checkpointFile,
          `${JSON.stringify({ scope: vendorScope, vendor, status, generatedAt, ledger: resolvedLedger, stations: discovered })}\n`,
          0o600,
        );
        delete runState.failedVendors[vendor];
      } else {
        runState.failedVendors[vendor] = {
          scopeKey,
          status,
          failedAt: generatedAt,
          diagnostics,
        };
        if (priorCheckpoint && options.carryForward && priorCheckpoint.stations.length > 0) {
          discovered = priorCheckpoint.stations;
          sourceGeneratedAt = priorCheckpoint.generatedAt;
          discoveryLedger = priorCheckpoint.ledger ?? discoveryLedger;
          carriedForward = true;
        }
      }
    }
    // Re-apply scope even after resume; never infer political boundaries from rectangles.
    // Holfuy intentionally retains global free-flight stations with ISO-2 country codes.
    const isGlobalHolfuy = vendor === 'holfuy' && !options.offline && options.globalHolfuy !== false;
    const scoped = isGlobalHolfuy ? discovered : filterCatalogueStations(discovered, { regions });
    const stations = scoped.map(station => {
      const unwrapped = unwrapAggregatorStation(station);
      const category = unwrapped.category ?? defaultCategoryForVendor(unwrapped.vendor);
      const place = unwrapped.place ?? defaultPlaceForStation(unwrapped) ?? undefined;
      return {
        ...unwrapped,
        category,
        ...(place !== undefined ? { place } : {}),
      };
    });
    // Keep source identity until all providers are merged, so direct metadata
    // takes precedence over an aggregator regardless of crawl order.
    vendorBatches.push(scoped);
    vendorCounts[vendor] = stations.length;
    const defaultMode = options.offline
      ? 'seeded-only'
      : (providers[vendor].manifest?.discoveryMode ?? providers[vendor].discoveryMode ?? 'enumerated');
    const finalLedger = discoveryLedger ?? {
      discoveryMode: defaultMode,
      expectedQueries: defaultMode === 'seeded-only' || defaultMode === 'disabled' ? 0 : 1,
      completedQueries:
        defaultMode === 'seeded-only' || defaultMode === 'disabled' || status === 'fallback'
          ? 0
          : 1,
    };
    vendorRuns[vendor] = {
      status,
      sourceGeneratedAt,
      discoveryMode: finalLedger.discoveryMode,
      expectedQueries: finalLedger.expectedQueries,
      completedQueries: finalLedger.completedQueries,
      ...(finalLedger.byRegion ? { regions: finalLedger.byRegion } : {}),
      ...(carriedForward ? { carriedForward: true } : {}),
      diagnostics,
    };
    publishJson(`vendors/${vendor}.json`, {
      schemaVersion: CATALOGUE_SCHEMA_VERSION, generatedAt: sourceGeneratedAt, regions,
      vendor, count: stations.length, stations: stations.map(toPublicCatalogueStation),
    }, { stations: stations.length });
    log(`[${status}${carriedForward ? ` -> carried_forward from ${sourceGeneratedAt}` : ''}] ${vendor}: ${stations.length} stations`);
  }
  writeRunState(cacheDir, runState, generatedAt);

  let stations = mergeDiscoveredStations(vendorBatches.flat(), true).map(station => {
    const category = station.category ?? defaultCategoryForVendor(station.vendor);
    const place = station.place ?? defaultPlaceForStation(station) ?? undefined;
    return {
      ...station,
      category,
      ...(place !== undefined ? { place } : {}),
    };
  });
  if (!options.offline) {
    stations = stations.filter(station => station.vendor !== 'nws' || (station.aliases?.length ?? 0) > 0);
  }
  stations = enrichStationsWithLaunches(stations, launches, maxLaunchKm);
  const overridesPath =
    options.overrides === undefined
      ? DEFAULT_STATION_OVERRIDES_PATH
      : resolve(options.overrides);
  const overrides = loadStationOverrides(overridesPath);
  if (overrides) {
    stations = applyStationOverrides(stations, overrides, {
      onUnmatched: uid => log(`override unmatched: ${uid}`),
      onConflict: (uid, keys) => log(`override conflict for ${uid}: ${keys.join(', ')}`),
    });
  }
  const landformsPath =
    options.landforms === undefined
      ? DEFAULT_LANDFORMS_PATH
      : resolve(options.landforms);
  const relocations =
    previousStations.length > 0 ? detectStationRelocations(previousStations, stations, 50) : [];
  if (relocations.length > 0) {
    log(
      `[warn] ${relocations.length} station(s) relocated > 50 km since previous catalogue: ` +
        relocations
          .slice(0, 10)
          .map(item => `${item.uid} (${item.distanceKm} km)`)
          .join(', '),
    );
  }
  let landformSamples = null;
  if (options.annotateTerrain && !options.offline) {
    const annotated = await annotateTerrain({
      stations,
      outPath: landformsPath,
      incremental: true,
      log,
    });
    landformSamples = annotated.document.stations;
  } else if (existsSync(landformsPath)) {
    const saved = JSON.parse(readFileSync(landformsPath, 'utf8'));
    if (saved?.schemaVersion === 1 && saved.stations) {
      landformSamples = saved.stations;
    }
  }
  if (landformSamples) {
    stations = applyLandforms(stations, landformSamples);
  }
  const publicStations = stations.map(toPublicCatalogueStation);
  const document = toPublicStationCatalogue({ schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt, regions, stations: publicStations });
  publishJson('stations.json', document, { stations: publicStations.length });
  publishJson('stations.geojson', catalogueToGeoJson(publicStations, generatedAt));
  publish('stations.ndjson.gz', gzipSync(Buffer.from(serializeCatalogueNdjson(publicStations))));
  // Lean wind-only catalogue for the browser plugin; pre-gzipped so hosting it
  // next to the full catalogue costs a fraction of the bytes.
  const liveDocument = toLiveCatalogueDocument(document);
  publish('stations.live.json.gz', gzipSync(Buffer.from(JSON.stringify(liveDocument))), { stations: liveDocument.stations.length });

  const corridorStations = publicStations.filter(station =>
    station.country === 'AM' ||
    station.country === 'NZ' ||
    (station.category ?? defaultCategoryForVendor(station.vendor)) === 'freeflight' ||
    (station.launchContext && station.launchContext.distanceKm <= corridorKm));
  const corridorDoc = { ...document, stations: corridorStations };
  publishJson('launch-corridors.json', corridorDoc, { stations: corridorStations.length });
  publishJson('launch-corridors.geojson', catalogueToGeoJson(corridorStations, generatedAt));

  const regionCounts = {};
  for (const region of regions) {
    const regionalStations = publicStations.filter(station => station.country === region);
    regionCounts[region] = regionalStations.length;
    publishJson(`regions/${region.toLowerCase()}.json`, { ...document, regions: [region], stations: regionalStations });
    publish(`regions/${region.toLowerCase()}.ndjson.gz`, gzipSync(Buffer.from(serializeCatalogueNdjson(regionalStations))));
  }
  const categoryCounts = {};
  const placeCounts = {};
  const finalVendorCounts = {};
  for (const station of publicStations) {
    const category = station.category ?? defaultCategoryForVendor(station.vendor);
    categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
    const place = station.place ?? defaultPlaceForStation(station);
    if (place !== null) placeCounts[place] = (placeCounts[place] ?? 0) + 1;
    finalVendorCounts[station.vendor] = (finalVendorCounts[station.vendor] ?? 0) + 1;
  }
  const manifest = {
    schemaVersion: 1, generatedAt, regions, totalStations: publicStations.length,
    unknownCountryStations: publicStations.filter(station => station.country === null).length,
    launchCorridorStations: corridorStations.length, launchesIndexed: launches.length,
    countsByRegion: regionCounts, countsByCategory: categoryCounts, countsByPlace: placeCounts,
    countsByVendor: finalVendorCounts,
    ...(relocations.length > 0 ? { relocatedStations: relocations } : {}),
    rawCrawledByVendor: vendorCounts, vendorRuns, artifacts,
  };
  writeAtomic(resolve(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // Remove only crawler-owned shards listed by the previous manifest. Reject
  // arbitrary paths even if someone has edited that manifest.
  for (const path of previousArtifacts) {
    if (!Object.hasOwn(artifacts, path) &&
        /^(?:regions\/(?:us|ca|mx|am|nz)\.(?:json|ndjson\.gz)|vendors\/[a-z_]+\.json)$/.test(path)) {
      rmSync(resolve(outDir, path), { force: true });
    }
  }
  log(`Crawl complete: ${publicStations.length} unique stations.`);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: args } = parseArgs({ options: {
    output: { type: 'string', default: 'data/catalogue' },
    cache: { type: 'string', default: '.cache/stations-crawl' },
    regions: { type: 'string', default: INITIAL_SCOPE_REGIONS.join(',') },
    vendors: { type: 'string' }, offline: { type: 'boolean', default: false },
    resume: { type: 'boolean', default: false },
    'carry-forward': { type: 'boolean', default: false },
    'require-launches': { type: 'boolean', default: false },
    'annotate-terrain': { type: 'boolean', default: false },
    maxLaunchKm: { type: 'string', default: '50' }, corridorKm: { type: 'string', default: '25' },
  } });
  await crawlCatalogue({ ...args,
    carryForward: args['carry-forward'],
    requireLaunches: args['require-launches'],
    annotateTerrain: args['annotate-terrain'],
    regions: uniqueSelection(args.regions.toUpperCase(), isRegionCode, 'regions'),
    vendors: args.vendors === undefined ? undefined : uniqueSelection(args.vendors.toLowerCase(), vendor => Object.hasOwn(PROVIDERS, vendor), 'vendors'),
  });
}
