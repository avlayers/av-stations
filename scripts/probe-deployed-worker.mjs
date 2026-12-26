/**
 * Post-deploy and scheduled synthetic canary probe for the deployed Stations Worker.
 *
 * Verifies:
 *   1. Cold + warm `/catalogue?profile=live` reachability, CORS for `Origin`,
 *      single-encoded JSON (catching double-compressed gzip), and non-empty stations.
 *   2. Rotating canary stations per active vendor plus priority regions
 *      (US, CA, MX, AM, NZ), explicitly surfacing WindGuru Worker status and
 *      Armenia launch seeds (`holfuy:1652`, `openwindmap:904`,
 *      `windnerd:sevan-tsovagyugh`, `awc:UDYZ`).
 *
 * Zero workspace-package dependencies so it runs standalone in CI jobs without
 * building packages first.
 *
 * Usage:
 *   node scripts/probe-deployed-worker.mjs --base-url <url> [--origin https://www.windy.com] \
 *     [--catalogue-only] [--strict] [--summary-file <path>] [--report-file <path>]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** The Worker serves its API under this path; the site root is static assets. */
const API_PATH = '/api/stations';

export const DEFAULT_WINDY_ORIGIN = 'https://www.windy.com';
export const DEFAULT_MAX_AGE_SECONDS = 7_200;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_STATIONS_PER_VENDOR = 2;
export const DEFAULT_CONCURRENCY = 6;

export const PRIORITY_REGIONS = ['US', 'CA', 'MX', 'AM', 'NZ'];

export const ARMENIA_LAUNCH_SEEDS = [
  { uid: 'holfuy:1652', vendor: 'holfuy', country: 'AM', label: 'Hatis 300 Launch (AM seed)' },
  { uid: 'openwindmap:904', vendor: 'openwindmap', country: 'AM', label: 'Aparan / Lernaglukh Ridge (AM seed)' },
  { uid: 'windnerd:sevan-tsovagyugh', vendor: 'windnerd', country: 'AM', label: 'Sevan Upper / Tsovagyugh (AM seed)' },
  { uid: 'awc:UDYZ', vendor: 'awc', country: 'AM', label: 'Yerevan Zvartnots International (AM seed)' },
];

export const WINDGURU_PRIMARY_SAMPLES = [
  { uid: 'windguru:15518', vendor: 'windguru', country: 'US', label: 'WindGuru primary 15518' },
  { uid: 'windguru:16319', vendor: 'windguru', country: 'US', label: 'WindGuru primary 16319' },
  { uid: 'windguru:1366', vendor: 'windguru', country: 'US', label: 'WindGuru primary 1366' },
  { uid: 'windguru:16860', vendor: 'windguru', country: 'US', label: 'WindGuru primary 16860' },
];

export const PRIORITY_LAUNCH_CANARIES = [
  { uid: 'awc:KSEA', vendor: 'awc', country: 'US', label: 'Seattle-Tacoma / Tiger Mtn corridor (US)' },
  { uid: 'awc:CYVR', vendor: 'awc', country: 'CA', label: 'Vancouver / Fraser Valley corridor (CA)' },
  { uid: 'awc:MMTO', vendor: 'awc', country: 'MX', label: 'Toluca / Valle de Bravo corridor (MX)' },
  { uid: 'awc:NZQN', vendor: 'awc', country: 'NZ', label: 'Queenstown / Coronet Peak corridor (NZ)' },
  ...ARMENIA_LAUNCH_SEEDS,
  ...WINDGURU_PRIMARY_SAMPLES,
];

export function normalizeBaseUrl(raw) {
  if (!raw || typeof raw !== 'string') {
    throw new Error('Base URL is required (pass --base-url or set STATIONS_API_BASE_URL)');
  }
  const url = new URL(raw.trim());
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`Unsupported base URL protocol: ${url.protocol}`);
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  if (!base.endsWith(API_PATH)) {
    throw new Error(`Base URL must end with ${API_PATH} (e.g. ${url.origin}${API_PATH}), got ${base}`);
  }
  return base;
}

export function isCorsAllowed(allowOriginHeader, requestedOrigin) {
  if (!allowOriginHeader) return false;
  const trimmed = allowOriginHeader.trim();
  if (trimmed === '*') return true;
  return trimmed === requestedOrigin;
}

export function isGzipMagicBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function deterministicHash(seed) {
  const digest = createHash('sha256').update(seed).digest();
  return digest.readUInt32BE(0);
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function probeCatalogueOnce({
  baseUrl,
  origin = DEFAULT_WINDY_ORIGIN,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  phase = 'cold',
}) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const url = `${normalizedBase}/catalogue?profile=live`;
  const startedAt = Date.now();

  let response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Origin: origin,
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
        },
      },
      timeoutMs,
    );
  } catch (error) {
    const isTimeout = error?.name === 'AbortError' || /timed out/i.test(String(error?.message ?? ''));
    return {
      phase,
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      corsOrigin: null,
      contentEncoding: null,
      etag: null,
      stationCount: 0,
      generatedAt: null,
      errorClass: isTimeout ? 'timeout' : 'unreachable',
      message: error instanceof Error ? error.message : String(error),
      document: null,
    };
  }

  const latencyMs = Date.now() - startedAt;
  const corsOrigin = response.headers.get('access-control-allow-origin');
  const contentEncoding = response.headers.get('content-encoding');
  const etag = response.headers.get('etag');

  if (response.status !== 200) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: 0,
      generatedAt: null,
      errorClass: `http_${response.status}`,
      message: `Expected HTTP 200 from ${url}, got ${response.status}`,
      document: null,
    };
  }

  if (!isCorsAllowed(corsOrigin, origin)) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: 0,
      generatedAt: null,
      errorClass: 'cors_blocked',
      message: `Access-Control-Allow-Origin (${corsOrigin ?? 'missing'}) does not allow ${origin}`,
      document: null,
    };
  }

  let bytes;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: 0,
      generatedAt: null,
      errorClass: 'body_read_error',
      message: error instanceof Error ? error.message : String(error),
      document: null,
    };
  }

  if (isGzipMagicBytes(bytes)) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: 0,
      generatedAt: null,
      errorClass: 'double_compressed',
      message: 'Catalogue response body still starts with gzip magic bytes (0x1f 0x8b) after HTTP decoding',
      document: null,
    };
  }

  let document;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    document = JSON.parse(text);
  } catch (error) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: 0,
      generatedAt: null,
      errorClass: 'invalid_json',
      message: `Catalogue payload failed UTF-8/JSON parsing: ${error instanceof Error ? error.message : String(error)}`,
      document: null,
    };
  }

  if (!document || typeof document !== 'object' || !Array.isArray(document.stations) || document.stations.length === 0) {
    return {
      phase,
      ok: false,
      httpStatus: response.status,
      latencyMs,
      corsOrigin,
      contentEncoding,
      etag,
      stationCount: Array.isArray(document?.stations) ? document.stations.length : 0,
      generatedAt: typeof document?.generatedAt === 'string' ? document.generatedAt : null,
      errorClass: 'empty_catalogue',
      message: 'Catalogue JSON did not contain a non-empty stations array',
      document: null,
    };
  }

  return {
    phase,
    ok: true,
    httpStatus: response.status,
    latencyMs,
    corsOrigin,
    contentEncoding,
    etag,
    stationCount: document.stations.length,
    generatedAt: typeof document.generatedAt === 'string' ? document.generatedAt : null,
    errorClass: null,
    message: null,
    document,
  };
}

export async function probeCatalogueColdAndWarm({
  baseUrl,
  origin = DEFAULT_WINDY_ORIGIN,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const cold = await probeCatalogueOnce({ baseUrl, origin, fetchImpl, timeoutMs, phase: 'cold' });
  const warm = await probeCatalogueOnce({ baseUrl, origin, fetchImpl, timeoutMs, phase: 'warm' });
  const consistent = cold.ok && warm.ok && cold.stationCount === warm.stationCount;
  return {
    ok: cold.ok && warm.ok && consistent,
    consistent,
    cold,
    warm,
    document: cold.document ?? warm.document,
  };
}

/**
 * Selects a deterministic rotating set of canary stations per active vendor,
 * plus priority launch/region canaries (US, CA, MX, AM, NZ, Armenia seeds,
 * and WindGuru primaries). Priority seeds missing from the live catalogue are
 * still included with `inCatalogue: false` so retired/missing seeds surface
 * explicitly instead of disappearing silently.
 */
export function selectRotatingCanaries(
  stations,
  {
    rotationKey = new Date().toISOString().slice(0, 10),
    stationsPerVendor = DEFAULT_STATIONS_PER_VENDOR,
    priorityCanaries = PRIORITY_LAUNCH_CANARIES,
  } = {},
) {
  const byUid = new Map();
  const byVendor = new Map();
  const byRegion = new Map();

  for (const station of stations) {
    if (!station || typeof station.uid !== 'string' || typeof station.vendor !== 'string') continue;
    byUid.set(station.uid, station);
    if (!byVendor.has(station.vendor)) byVendor.set(station.vendor, []);
    byVendor.get(station.vendor).push(station);
    if (typeof station.country === 'string' && PRIORITY_REGIONS.includes(station.country)) {
      if (!byRegion.has(station.country)) byRegion.set(station.country, []);
      byRegion.get(station.country).push(station);
    }
  }

  const selected = new Map();

  // 1. Priority launch canaries (including Armenia seeds and WindGuru primaries).
  for (const priority of priorityCanaries) {
    const found = byUid.get(priority.uid);
    selected.set(priority.uid, {
      uid: priority.uid,
      vendor: found?.vendor ?? priority.vendor,
      country: found?.country ?? priority.country ?? null,
      label: priority.label,
      priority: true,
      inCatalogue: Boolean(found),
    });
  }

  // 2. Rotating subset per active vendor in the live catalogue.
  for (const vendor of [...byVendor.keys()].sort()) {
    const vendorStations = [...byVendor.get(vendor)].sort((a, b) => a.uid.localeCompare(b.uid));
    const count = Math.min(stationsPerVendor, vendorStations.length);
    const start = deterministicHash(`${rotationKey}:vendor:${vendor}`) % vendorStations.length;
    for (let i = 0; i < count; i++) {
      const station = vendorStations[(start + i) % vendorStations.length];
      if (!selected.has(station.uid)) {
        selected.set(station.uid, {
          uid: station.uid,
          vendor: station.vendor,
          country: station.country ?? null,
          label: station.name ?? station.uid,
          priority: false,
          inCatalogue: true,
        });
      }
    }
  }

  // 3. Ensure every priority region (US, CA, MX, AM, NZ) has at least one in-catalogue station if available.
  for (const region of PRIORITY_REGIONS) {
    const hasRegion = [...selected.values()].some(item => item.country === region && item.inCatalogue);
    if (hasRegion) continue;
    const regionStations = byRegion.get(region);
    if (!regionStations?.length) continue;
    const sorted = [...regionStations].sort((a, b) => a.uid.localeCompare(b.uid));
    const idx = deterministicHash(`${rotationKey}:region:${region}`) % sorted.length;
    const station = sorted[idx];
    selected.set(station.uid, {
      uid: station.uid,
      vendor: station.vendor,
      country: station.country ?? region,
      label: `${station.name ?? station.uid} (${region})`,
      priority: true,
      inCatalogue: true,
    });
  }

  return [...selected.values()];
}

export async function probeStationCurrent({
  baseUrl,
  origin = DEFAULT_WINDY_ORIGIN,
  canary,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  nowMs = Date.now(),
  maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
}) {
  if (!canary.inCatalogue) {
    return {
      ...canary,
      httpStatus: null,
      status: 'missing_from_catalogue',
      errorClass: 'missing_from_catalogue',
      observedAt: null,
      ageSeconds: null,
      cacheStatus: null,
      latencyMs: 0,
      message: `${canary.uid} is absent from /catalogue?profile=live`,
    };
  }

  const normalizedBase = normalizeBaseUrl(baseUrl);
  const url = `${normalizedBase}/current?station=${encodeURIComponent(canary.uid)}`;
  const startedAt = Date.now();

  let response;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: 'GET',
        headers: {
          Origin: origin,
          Accept: 'application/json',
        },
      },
      timeoutMs,
    );
  } catch (error) {
    const isTimeout = error?.name === 'AbortError' || /timed out/i.test(String(error?.message ?? ''));
    return {
      ...canary,
      httpStatus: null,
      status: 'network_error',
      errorClass: isTimeout ? 'timeout' : 'network_error',
      observedAt: null,
      ageSeconds: null,
      cacheStatus: null,
      latencyMs: Date.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const latencyMs = Date.now() - startedAt;
  const cacheStatus = response.headers.get('x-station-cache');

  let body = null;
  try {
    body = await response.json();
  } catch {
    return {
      ...canary,
      httpStatus: response.status,
      status: 'http_error',
      errorClass: response.status === 200 ? 'invalid_json' : `http_${response.status}`,
      observedAt: null,
      ageSeconds: null,
      cacheStatus,
      latencyMs,
      message: `Non-JSON response (HTTP ${response.status})`,
    };
  }

  if (response.status !== 200) {
    const errorClass = typeof body?.reason === 'string'
      ? body.reason
      : typeof body?.error === 'string'
        ? `http_${response.status}:${body.error}`
        : `http_${response.status}`;
    return {
      ...canary,
      httpStatus: response.status,
      status: 'http_error',
      errorClass,
      observedAt: null,
      ageSeconds: null,
      cacheStatus,
      latencyMs,
      message: typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`,
    };
  }

  const station = body?.station && typeof body.station === 'object' ? body.station : body;
  if (station?.status === 'ok' && station?.reading && typeof station.reading.observedAt === 'string') {
    const observedMs = Date.parse(station.reading.observedAt);
    const ageSeconds = Number.isFinite(observedMs) ? Math.max(0, Math.round((nowMs - observedMs) / 1000)) : null;
    if (ageSeconds !== null && ageSeconds > maxAgeSeconds) {
      return {
        ...canary,
        httpStatus: response.status,
        status: 'stale',
        errorClass: 'stale_observation',
        observedAt: station.reading.observedAt,
        ageSeconds,
        cacheStatus,
        latencyMs,
        message: `Observation age ${ageSeconds}s exceeds ${maxAgeSeconds}s threshold`,
      };
    }
    return {
      ...canary,
      httpStatus: response.status,
      status: 'ok',
      errorClass: null,
      observedAt: station.reading.observedAt,
      ageSeconds,
      cacheStatus,
      latencyMs,
      message: null,
    };
  }

  const reason = typeof station?.reason === 'string'
    ? station.reason
    : typeof station?.error?.kind === 'string'
      ? station.error.kind
      : typeof body?.error === 'string'
        ? body.error
        : 'unavailable';

  return {
    ...canary,
    httpStatus: response.status,
    status: 'unavailable',
    errorClass: reason,
    observedAt: null,
    ageSeconds: null,
    cacheStatus,
    latencyMs,
    message: typeof station?.message === 'string' ? station.message : reason,
  };
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++;
        results[current] = await fn(items[current], current);
      }
    }),
  );
  return results;
}

export async function probeDeployedWorker({
  baseUrl,
  origin = DEFAULT_WINDY_ORIGIN,
  catalogueOnly = false,
  strict = false,
  rotationKey = new Date().toISOString().slice(0, 10),
  stationsPerVendor = DEFAULT_STATIONS_PER_VENDOR,
  maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  priorityCanaries = PRIORITY_LAUNCH_CANARIES,
} = {}) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const catalogue = await probeCatalogueColdAndWarm({
    baseUrl: normalizedBase,
    origin,
    fetchImpl,
    timeoutMs,
  });

  const stripDoc = entry => {
    const { document: _ignored, ...rest } = entry;
    return rest;
  };

  if (catalogueOnly || !catalogue.ok || !catalogue.document) {
    return {
      ok: catalogue.ok,
      strict,
      catalogueOnly,
      baseUrl: normalizedBase,
      origin,
      rotationKey,
      probedAt: new Date(now()).toISOString(),
      catalogue: {
        ok: catalogue.ok,
        consistent: catalogue.consistent,
        cold: stripDoc(catalogue.cold),
        warm: stripDoc(catalogue.warm),
      },
      probes: [],
      vendors: {},
      regions: {},
      diagnostics: {
        windguru: { status: 'not_probed', probed: 0, ok: 0, failed: 0, errorClasses: {} },
        armeniaSeeds: [],
      },
    };
  }

  const canaries = selectRotatingCanaries(catalogue.document.stations, {
    rotationKey,
    stationsPerVendor,
    priorityCanaries,
  });

  const probes = await runPool(canaries, concurrency, canary =>
    probeStationCurrent({
      baseUrl: normalizedBase,
      origin,
      canary,
      fetchImpl,
      timeoutMs,
      nowMs: now(),
      maxAgeSeconds,
    }),
  );

  const vendors = {};
  const regions = {};
  for (const probe of probes) {
    if (!vendors[probe.vendor]) {
      vendors[probe.vendor] = {
        probed: 0,
        ok: 0,
        stale: 0,
        failed: 0,
        missingFromCatalogue: 0,
        maxAgeSeconds: null,
        errorClasses: {},
      };
    }
    const v = vendors[probe.vendor];
    v.probed += 1;
    if (probe.status === 'ok') v.ok += 1;
    else if (probe.status === 'stale') v.stale += 1;
    else if (probe.status === 'missing_from_catalogue') v.missingFromCatalogue += 1;
    else v.failed += 1;
    if (probe.ageSeconds !== null) {
      v.maxAgeSeconds = v.maxAgeSeconds === null ? probe.ageSeconds : Math.max(v.maxAgeSeconds, probe.ageSeconds);
    }
    if (probe.errorClass) {
      v.errorClasses[probe.errorClass] = (v.errorClasses[probe.errorClass] ?? 0) + 1;
    }

    if (probe.country && PRIORITY_REGIONS.includes(probe.country)) {
      if (!regions[probe.country]) {
        regions[probe.country] = { probed: 0, ok: 0, stale: 0, failed: 0, missingFromCatalogue: 0 };
      }
      const r = regions[probe.country];
      r.probed += 1;
      if (probe.status === 'ok') r.ok += 1;
      else if (probe.status === 'stale') r.stale += 1;
      else if (probe.status === 'missing_from_catalogue') r.missingFromCatalogue += 1;
      else r.failed += 1;
    }
  }

  const windguruProbes = probes.filter(p => p.vendor === 'windguru');
  const windguruInCat = windguruProbes.filter(p => p.inCatalogue);
  const windguruOk = windguruInCat.filter(p => p.status === 'ok').length;
  const windguruErrors = {};
  for (const p of windguruProbes) {
    if (p.errorClass) windguruErrors[p.errorClass] = (windguruErrors[p.errorClass] ?? 0) + 1;
  }
  const windguruStatus =
    windguruInCat.length === 0
      ? 'not_in_catalogue'
      : windguruOk === windguruInCat.length
        ? 'ok'
        : windguruOk === 0
          ? 'blocked_or_failing'
          : 'degraded';

  const armeniaSeedSet = new Set(ARMENIA_LAUNCH_SEEDS.map(s => s.uid));
  const armeniaSeeds = probes
    .filter(p => armeniaSeedSet.has(p.uid))
    .map(p => ({
      uid: p.uid,
      label: p.label,
      inCatalogue: p.inCatalogue,
      status: p.status,
      errorClass: p.errorClass,
      httpStatus: p.httpStatus,
      ageSeconds: p.ageSeconds,
    }));

  const anyLiveSuccess = probes.length === 0 || probes.some(p => p.status === 'ok' || p.status === 'stale');
  const degradedVendors = Object.entries(vendors)
    .filter(([, stats]) => stats.probed > stats.missingFromCatalogue && stats.ok === 0)
    .map(([vendor]) => vendor);
  const failedArmeniaSeeds = armeniaSeeds.filter(seed => seed.status !== 'ok');

  const ok = strict
    ? catalogue.ok && anyLiveSuccess && degradedVendors.length === 0 && failedArmeniaSeeds.length === 0
    : catalogue.ok && anyLiveSuccess;

  return {
    ok,
    strict,
    catalogueOnly,
    baseUrl: normalizedBase,
    origin,
    rotationKey,
    probedAt: new Date(now()).toISOString(),
    catalogue: {
      ok: catalogue.ok,
      consistent: catalogue.consistent,
      cold: stripDoc(catalogue.cold),
      warm: stripDoc(catalogue.warm),
    },
    probes,
    vendors,
    regions,
    diagnostics: {
      windguru: {
        status: windguruStatus,
        probed: windguruInCat.length,
        ok: windguruOk,
        failed: windguruInCat.length - windguruOk,
        errorClasses: windguruErrors,
      },
      armeniaSeeds,
      degradedVendors,
    },
  };
}

export function formatProbeSummaryMarkdown(report) {
  const lines = [
    '## Synthetic Deployed Worker Probe',
    '',
    `- **Base URL:** \`${report.baseUrl}\``,
    `- **Origin:** \`${report.origin}\``,
    `- **Rotation Key:** \`${report.rotationKey}\``,
    `- **Status:** ${report.ok ? 'PASS' : 'FAIL'}${report.strict ? ' (strict)' : ''}`,
    '',
    '### Catalogue Probe (`/catalogue?profile=live`)',
    '',
    '| Phase | Status | HTTP | CORS | Encoding | Stations | Latency | Error |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const entry of [report.catalogue.cold, report.catalogue.warm]) {
    lines.push(
      `| ${entry.phase} | ${entry.ok ? 'ok' : 'FAIL'} | ${entry.httpStatus ?? '-'} | \`${entry.corsOrigin ?? 'missing'}\` | \`${entry.contentEncoding ?? 'identity'}\` | ${entry.stationCount} | ${entry.latencyMs}ms | ${entry.errorClass ?? '-'} |`,
    );
  }

  if (!report.catalogueOnly && Object.keys(report.vendors).length > 0) {
    lines.push(
      '',
      '### Active Vendors Live Probe',
      '',
      '| Vendor | Probed | OK | Stale | Failed | Missing | Max Age (s) | Error Classes |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const vendor of Object.keys(report.vendors).sort()) {
      const v = report.vendors[vendor];
      const errors = Object.entries(v.errorClasses)
        .map(([k, count]) => `${k} (${count})`)
        .join(', ');
      lines.push(
        `| ${vendor} | ${v.probed} | ${v.ok} | ${v.stale} | ${v.failed} | ${v.missingFromCatalogue} | ${v.maxAgeSeconds ?? '-'} | ${errors || '-'} |`,
      );
    }

    lines.push(
      '',
      '### WindGuru Worker Diagnostics',
      '',
      `- **Status:** \`${report.diagnostics.windguru.status}\` (${report.diagnostics.windguru.ok}/${report.diagnostics.windguru.probed} ok)`,
      `- **Error classes:** ${Object.entries(report.diagnostics.windguru.errorClasses).map(([k, n]) => `${k} (${n})`).join(', ') || 'none'}`,
    );

    if (report.diagnostics.armeniaSeeds.length > 0) {
      lines.push(
        '',
        '### Armenia Launch Seeds',
        '',
        '| UID | Launch | In Catalogue | Status | HTTP | Age (s) | Error Class |',
        '| --- | --- | --- | --- | --- | --- | --- |',
      );
      for (const seed of report.diagnostics.armeniaSeeds) {
        lines.push(
          `| \`${seed.uid}\` | ${seed.label} | ${seed.inCatalogue ? 'yes' : 'NO'} | ${seed.status} | ${seed.httpStatus ?? '-'} | ${seed.ageSeconds ?? '-'} | ${seed.errorClass ?? '-'} |`,
        );
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'base-url': { type: 'string' },
      origin: { type: 'string', default: DEFAULT_WINDY_ORIGIN },
      'catalogue-only': { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      'rotation-key': { type: 'string' },
      'stations-per-vendor': { type: 'string' },
      'max-age-seconds': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'summary-file': { type: 'string' },
      'report-file': { type: 'string' },
    },
  });

  const baseUrl = values['base-url'] || process.env.STATIONS_API_BASE_URL;
  try {
    normalizeBaseUrl(baseUrl);
  } catch (error) {
    // A misconfigured base is a setup error, not a Worker outage: say so in one line.
    console.error(error.message);
    if (values['summary-file']) {
      mkdirSync(dirname(resolve(values['summary-file'])), { recursive: true });
      writeFileSync(resolve(values['summary-file']), `## Synthetic Deployed Worker Probe\n\n- **Status:** FAIL (setup): ${error.message}\n`, 'utf8');
    }
    process.exit(1);
  }
  const report = await probeDeployedWorker({
    baseUrl,
    origin: values.origin,
    catalogueOnly: values['catalogue-only'],
    strict: values.strict,
    rotationKey: values['rotation-key'] || undefined,
    stationsPerVendor: values['stations-per-vendor'] ? Number(values['stations-per-vendor']) : undefined,
    maxAgeSeconds: values['max-age-seconds'] ? Number(values['max-age-seconds']) : undefined,
    timeoutMs: values['timeout-ms'] ? Number(values['timeout-ms']) : undefined,
  });

  const summary = formatProbeSummaryMarkdown(report);
  console.log(summary);

  if (values['summary-file']) {
    mkdirSync(dirname(resolve(values['summary-file'])), { recursive: true });
    writeFileSync(resolve(values['summary-file']), summary, 'utf8');
  }
  if (values['report-file']) {
    mkdirSync(dirname(resolve(values['report-file'])), { recursive: true });
    writeFileSync(resolve(values['report-file']), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (!report.ok) {
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
