import type { Reading } from '@azohra/meteo.station';
import type { ResolvedEnvironment, ServerEnvironment } from '@azohra/meteo.station/server';
import {
  MAP_SCOPES,
  MAX_FUTURE_SKEW_MS,
  computeMapCatalogueRevision,
  defaultCategoryForVendor,
  encodeMapDirectory,
  encodeMapSnapshot,
  formatMapRevisionHex,
  formatStationUid,
  pilotFreshness,
  selectMapDirectoryStations,
  type CatalogueStation,
  type MapSnapshotRecordInput,
  type MapSnapshotScope,
  type StationCatalogueDocument,
} from '@stations/contracts';
import { AWC_METAR_URL, parseAwcMetarList } from './awc.ts';
import { ECCC_SWOB_REALTIME_URL, parseEcccSwobRealtime } from './eccc.ts';
import { credentialCacheScope } from './freeflight-observations.ts';
import { HOLFUY_LIVE_URL, parseHolfuyObservation } from './holfuy.ts';
import { liveCatalogueVendors } from './live-catalogue.ts';
import { NDBC_LATEST_OBS_URL, parseNdbcLatestObs } from './ndbc.ts';
import { isRecentObservation, isRecord } from './observation-values.ts';
import { OGIMET_GETSYNOP_URL, parseOgimetSynopLine } from './ogimet-synop.ts';
import { fetchUpstreamText, resolveEnvironment } from './server.ts';
import {
  SYNOPTIC_LATEST_URL,
  SYNOPTIC_US_STATE_BATCHES,
  classifySynopticError,
  classifySynopticResponse,
  resolveSynopticWithinMinutes,
  selectSynopticToken,
} from './synoptic.ts';
import type { ProviderCredentials } from './types.ts';

const AWC_BATCH_IDS_LIMIT = 350;
const DEFAULT_MAX_AWC_BATCHES = 10;
const BULK_SNAPSHOT_CACHE_TTL_SECONDS = 90;
const SNAPSHOT_MAX_AGE_MINUTES = 180;

export interface BuiltMapDirectory {
  readonly scope: MapSnapshotScope;
  readonly generatedAt: string;
  readonly catalogueRevision: Uint8Array;
  readonly catalogueRevisionHex: string;
  readonly stations: readonly CatalogueStation[];
  readonly bytes: Uint8Array;
}

/**
 * Builds the canonical `map-directory.bin` payload and its deterministic
 * `catalogueRevision` digest from a catalogue document (preserving
 * `launchContext` and `landform` before any lean projection strips them).
 */
export function buildMapDirectoryForCatalogue(
  catalogue: StationCatalogueDocument,
  scope: MapSnapshotScope = 'default',
): BuiltMapDirectory {
  const vendors = liveCatalogueVendors();
  const liveStations = catalogue.stations.filter(station => vendors.has(station.vendor));
  const stations = selectMapDirectoryStations(liveStations, scope);
  const uids = stations.map(station => station.uid);
  const catalogueRevision = computeMapCatalogueRevision(catalogue.generatedAt, scope, uids);
  const bytes = encodeMapDirectory({
    scope,
    generatedAt: catalogue.generatedAt,
    stations,
    catalogueRevision,
  });
  return {
    scope,
    generatedAt: catalogue.generatedAt,
    catalogueRevision,
    catalogueRevisionHex: formatMapRevisionHex(catalogueRevision),
    stations,
    bytes,
  };
}

export interface AssembleMapSnapshotOptions {
  readonly catalogue: StationCatalogueDocument;
  readonly credentials?: ProviderCredentials;
  readonly environment?: ServerEnvironment;
  /** Scopes to emit from one bulk collection pass. Defaults to `['default', 'all']`. */
  readonly scopes?: readonly MapSnapshotScope[];
  /** Synoptic recency window in minutes. Defaults to `DEFAULT_SYNOPTIC_WITHIN_MINUTES` (180). */
  readonly synopticWithinMinutes?: number;
  /** Max AWC bulk METAR requests per assembly. Defaults to 10. */
  readonly maxAwcBatches?: number;
  /** Optional pre-warmed readings keyed by station UID (`vendor:nativeId`). */
  readonly extraReadings?: ReadonlyMap<string, Reading>;
}

export interface AssembledScopeSnapshot {
  readonly scope: MapSnapshotScope;
  readonly catalogueRevision: Uint8Array;
  readonly catalogueRevisionHex: string;
  readonly generatedAt: string;
  readonly stationCount: number;
  readonly reportingCount: number;
  readonly bytes: Uint8Array;
}

export interface AssembledMapSnapshot {
  readonly generatedAt: string;
  readonly scopes: Readonly<Partial<Record<MapSnapshotScope, AssembledScopeSnapshot>>>;
  readonly stats: {
    readonly subrequests: number;
    readonly bulkReadingsByVendor: Readonly<Record<string, number>>;
    readonly failedVendors: readonly string[];
  };
}

function recordNewestReading(
  target: Map<string, Reading>,
  uid: string,
  reading: Reading,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  const obsMs = Date.parse(reading.observedAt);
  if (!Number.isFinite(obsMs)) return false;
  if (obsMs > nowMs + MAX_FUTURE_SKEW_MS) return false;
  if (!isRecentObservation(reading.observedAt, nowMs, maxAgeMs)) return false;
  const existing = target.get(uid);
  if (existing && Date.parse(existing.observedAt) >= obsMs) return false;
  target.set(uid, reading);
  return true;
}

function formatOgimetTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}`
  );
}

function parseHolfuyBulkEntries(text: string): Array<{ stationId: string; reading: Reading }> {
  const parsed: unknown = JSON.parse(text);
  if (isRecord(parsed) && typeof parsed.error === 'string') {
    throw new Error(`Holfuy bulk error: ${parsed.error}`);
  }
  const rows: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.measurements)
      ? parsed.measurements
      : isRecord(parsed) && parsed.stationId !== undefined
        ? [parsed]
        : [];
  const results: Array<{ stationId: string; reading: Reading }> = [];
  for (const row of rows) {
    if (!isRecord(row) || row.stationId === undefined) continue;
    const stationId = String(row.stationId).trim();
    if (!stationId) continue;
    try {
      const obs = parseHolfuyObservation(JSON.stringify(row), stationId);
      results.push({ stationId, reading: obs.reading });
    } catch {
      // Skip malformed individual entries in bulk payload
    }
  }
  return results;
}

function parseEcccBulkFeatures(text: string): Array<{ nativeIds: string[]; reading: Reading }> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed.features)) return [];
  const results: Array<{ nativeIds: string[]; reading: Reading }> = [];
  for (const feature of parsed.features) {
    if (!isRecord(feature) || !isRecord(feature.properties)) continue;
    const props = feature.properties;
    const ids = new Set<string>();
    for (const key of ['icao_stn_id-value', 'tc_id-value', 'msc_id-value'] as const) {
      const raw = props[key];
      if (typeof raw === 'string' || typeof raw === 'number') {
        const clean = String(raw).trim().toUpperCase();
        if (clean) {
          ids.add(clean);
          if (clean.length === 3 && key === 'tc_id-value') ids.add(`C${clean}`);
        }
      }
    }
    if (ids.size === 0) continue;
    try {
      const reading = parseEcccSwobRealtime(JSON.stringify({ features: [feature] }));
      results.push({ nativeIds: [...ids], reading });
    } catch {
      // Skip features missing wind observations
    }
  }
  return results;
}

function collectVendorIds(
  stations: readonly CatalogueStation[],
): {
  awcIds: string[];
  synopticCountries: Set<string>;
  hasSynoptic: boolean;
  hasNdbc: boolean;
  hasHolfuy: boolean;
  hasEccc: boolean;
  hasWmoNz: boolean;
} {
  const awcSet = new Set<string>();
  const synopticCountries = new Set<string>();
  let hasSynoptic = false;
  let hasNdbc = false;
  let hasHolfuy = false;
  let hasEccc = false;
  let hasWmoNz = false;

  const inspectRef = (vendor: string, nativeId: string, country: string | null): void => {
    switch (vendor) {
      case 'awc': {
        const id = nativeId.trim().toUpperCase();
        if (id) awcSet.add(id);
        break;
      }
      case 'synoptic':
        hasSynoptic = true;
        if (country) synopticCountries.add(country);
        break;
      case 'ndbc':
        hasNdbc = true;
        break;
      case 'holfuy':
        hasHolfuy = true;
        break;
      case 'eccc':
        hasEccc = true;
        break;
      case 'wmo_nz':
        hasWmoNz = true;
        break;
      default:
        break;
    }
  };

  for (const station of stations) {
    inspectRef(station.vendor, station.nativeId, station.country);
    for (const alt of station.alternateSources ?? []) {
      inspectRef(alt.vendor, alt.nativeId, station.country);
    }
  }

  return {
    awcIds: [...awcSet].sort(),
    synopticCountries,
    hasSynoptic,
    hasNdbc,
    hasHolfuy,
    hasEccc,
    hasWmoNz,
  };
}

function findBestReadingForStation(
  station: CatalogueStation,
  readings: ReadonlyMap<string, Reading>,
): Reading | null {
  let best = readings.get(station.uid) ?? null;
  let bestMs = best ? Date.parse(best.observedAt) : -Infinity;

  const consider = (uid: string): void => {
    const candidate = readings.get(uid);
    if (!candidate) return;
    const ms = Date.parse(candidate.observedAt);
    if (Number.isFinite(ms) && ms > bestMs) {
      best = candidate;
      bestMs = ms;
    }
  };

  for (const alias of station.aliases ?? []) consider(alias);
  for (const alt of station.alternateSources ?? []) consider(alt.uid);
  return best;
}

/**
 * Assembles one or more binary `map-snapshot.bin` payloads using only bounded
 * bulk upstream endpoints (never per-station fan-out) so a scheduled Worker
 * cron stays well inside Cloudflare's 50-subrequest budget.
 */
export async function assembleMapSnapshot(
  options: AssembleMapSnapshotOptions,
): Promise<AssembledMapSnapshot> {
  const scopes: readonly MapSnapshotScope[] =
    options.scopes && options.scopes.length > 0 ? options.scopes : MAP_SCOPES;
  const environment: ResolvedEnvironment = resolveEnvironment(options.environment);
  const nowDate = environment.now();
  const nowMs = nowDate.getTime();
  const generatedAt = nowDate.toISOString();
  const withinMinutes = resolveSynopticWithinMinutes(options.synopticWithinMinutes);
  const maxAgeMs = Math.max(withinMinutes, SNAPSHOT_MAX_AGE_MINUTES) * 60_000;
  const maxAwcBatches = options.maxAwcBatches ?? DEFAULT_MAX_AWC_BATCHES;

  const vendors = liveCatalogueVendors();
  const liveStations = options.catalogue.stations.filter(station => vendors.has(station.vendor));
  const scopeDirectories = new Map<
    MapSnapshotScope,
    { stations: CatalogueStation[]; revision: Uint8Array; revisionHex: string }
  >();
  const unionByUid = new Map<string, CatalogueStation>();

  for (const scope of scopes) {
    const stations = selectMapDirectoryStations(liveStations, scope);
    const uids = stations.map(s => s.uid);
    const revision = computeMapCatalogueRevision(options.catalogue.generatedAt, scope, uids);
    scopeDirectories.set(scope, {
      stations,
      revision,
      revisionHex: formatMapRevisionHex(revision),
    });
    for (const station of stations) {
      if (!unionByUid.has(station.uid)) unionByUid.set(station.uid, station);
    }
  }

  const unionStations = [...unionByUid.values()];
  const coverage = collectVendorIds(unionStations);
  const readings = new Map<string, Reading>();
  const bulkReadingsByVendor: Record<string, number> = {};
  const failedVendors: string[] = [];
  let subrequests = 0;

  if (options.extraReadings) {
    for (const [uid, reading] of options.extraReadings.entries()) {
      recordNewestReading(readings, uid, reading, nowMs, maxAgeMs);
    }
  }

  const tasks: Promise<void>[] = [];

  // 1. NDBC bulk latest_obs.txt (1 subrequest)
  if (coverage.hasNdbc) {
    tasks.push(
      (async () => {
        try {
          subrequests += 1;
          const text = await fetchUpstreamText(environment, {
            url: NDBC_LATEST_OBS_URL,
            accept: 'text/plain',
            cacheKey: 'snapshot/ndbc/latest_obs',
            cacheTtlSeconds: BULK_SNAPSHOT_CACHE_TTL_SECONDS,
            subject: 'NDBC bulk map snapshot',
            timeoutMs: 10_000,
            limitBytes: 3 * 1024 * 1024,
          });
          let count = 0;
          for (const row of parseNdbcLatestObs(text)) {
            if (recordNewestReading(readings, row.station.uid, row.reading, nowMs, maxAgeMs)) {
              count += 1;
            }
          }
          bulkReadingsByVendor.ndbc = count;
        } catch (error) {
          failedVendors.push('ndbc');
          environment.logger({
            level: 'warn',
            code: 'upstream_failure',
            message: 'Map snapshot NDBC bulk fetch failed',
            detail: { vendor: 'ndbc', error: error instanceof Error ? error.message : String(error) },
          });
        }
      })(),
    );
  }

  // 2. AWC bulk METAR by chunked ICAO IDs (bounded by maxAwcBatches)
  if (coverage.awcIds.length > 0 && maxAwcBatches > 0) {
    tasks.push(
      (async () => {
        let count = 0;
        let failed = false;
        const totalBatches = Math.min(
          maxAwcBatches,
          Math.ceil(coverage.awcIds.length / AWC_BATCH_IDS_LIMIT),
        );
        for (let b = 0; b < totalBatches; b += 1) {
          const slice = coverage.awcIds.slice(
            b * AWC_BATCH_IDS_LIMIT,
            (b + 1) * AWC_BATCH_IDS_LIMIT,
          );
          if (slice.length === 0) break;
          try {
            subrequests += 1;
            const url = new URL(AWC_METAR_URL);
            url.searchParams.set('ids', slice.join(','));
            url.searchParams.set('format', 'json');
            url.searchParams.set('hours', '2');
            const text = await fetchUpstreamText(environment, {
              url,
              cacheKey: `snapshot/awc/batch/${b}/${slice.length}`,
              cacheTtlSeconds: BULK_SNAPSHOT_CACHE_TTL_SECONDS,
              subject: `AWC bulk map snapshot batch ${b + 1}/${totalBatches}`,
              timeoutMs: 10_000,
              limitBytes: 3 * 1024 * 1024,
            });
            for (const entry of parseAwcMetarList(text)) {
              if (
                recordNewestReading(readings, entry.station.uid, entry.reading, nowMs, maxAgeMs)
              ) {
                count += 1;
              }
            }
          } catch (error) {
            failed = true;
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: `Map snapshot AWC batch ${b + 1} failed`,
              detail: {
                vendor: 'awc',
                batch: b,
                error: error instanceof Error ? error.message : String(error),
              },
            });
            break;
          }
        }
        bulkReadingsByVendor.awc = count;
        if (failed && count === 0) failedVendors.push('awc');
      })(),
    );
  }

  // 3. Synoptic bulk regional /v2/stations/latest with within=180 and 1-call auth containment
  const synopticToken = selectSynopticToken(options.credentials, 'live');
  if (coverage.hasSynoptic && synopticToken) {
    tasks.push(
      (async () => {
        const scopeKey = await credentialCacheScope(synopticToken.token);
        const queries: Array<{ key: string; param: [string, string] }> = [];
        if (coverage.synopticCountries.size === 0 || coverage.synopticCountries.has('US')) {
          for (const [idx, states] of SYNOPTIC_US_STATE_BATCHES.entries()) {
            queries.push({ key: `us-${idx}`, param: ['state', states] });
          }
        }
        for (const country of ['CA', 'MX', 'AM', 'NZ'] as const) {
          if (coverage.synopticCountries.has(country)) {
            queries.push({ key: `country-${country}`, param: ['country', country] });
          }
        }
        let count = 0;
        let failed = false;
        for (const query of queries) {
          try {
            subrequests += 1;
            const url = new URL(SYNOPTIC_LATEST_URL);
            url.searchParams.set(query.param[0], query.param[1]);
            url.searchParams.set('vars', 'wind_speed,wind_gust,wind_direction,air_temp');
            url.searchParams.set('within', String(withinMinutes));
            url.searchParams.set('units', 'metric');
            url.searchParams.set('token', synopticToken.token);
            const text = await fetchUpstreamText(environment, {
              url,
              cacheKey: `snapshot/synoptic/${scopeKey}/${withinMinutes}/${query.key}`,
              cacheTtlSeconds: BULK_SNAPSHOT_CACHE_TTL_SECONDS,
              subject: `Synoptic bulk map snapshot ${query.key}`,
              timeoutMs: 12_000,
              limitBytes: 16 * 1024 * 1024,
            });
            const classified = classifySynopticResponse(text, 200);
            if (classified.outcome === 'ok') {
              for (const entry of classified.stations) {
                if (!entry.reading) continue;
                if (
                  recordNewestReading(readings, entry.station.uid, entry.reading, nowMs, maxAgeMs)
                ) {
                  count += 1;
                }
              }
            } else if (
              classified.outcome === 'auth_denied' ||
              classified.outcome === 'rate_limited'
            ) {
              failed = true;
              environment.logger({
                level: 'warn',
                code: 'upstream_failure',
                message: `Map snapshot Synoptic ${query.key} ${classified.outcome}; stopping remaining Synoptic batches`,
                detail: { vendor: 'synoptic', outcome: classified.outcome },
              });
              break;
            }
          } catch (error) {
            const classified = classifySynopticError(error);
            failed = true;
            environment.logger({
              level: 'warn',
              code: 'upstream_failure',
              message: `Map snapshot Synoptic ${query.key} failed (${classified.outcome})`,
              detail: { vendor: 'synoptic', outcome: classified.outcome },
            });
            if (classified.outcome === 'auth_denied' || classified.outcome === 'rate_limited') {
              break;
            }
          }
        }
        bulkReadingsByVendor.synoptic = count;
        if (failed && count === 0) failedVendors.push('synoptic');
      })(),
    );
  }

  // 4. Holfuy bulk s=all (1 subrequest when HOLFUY_API_KEY is configured)
  const holfuyKey = options.credentials?.holfuyApiKey?.trim();
  if (coverage.hasHolfuy && holfuyKey) {
    tasks.push(
      (async () => {
        try {
          subrequests += 1;
          const scopeKey = await credentialCacheScope(holfuyKey);
          const url = new URL(HOLFUY_LIVE_URL);
          url.searchParams.set('s', 'all');
          url.searchParams.set('pw', holfuyKey);
          url.searchParams.set('m', 'JSON');
          url.searchParams.set('tu', 'C');
          url.searchParams.set('su', 'm/s');
          url.searchParams.set('utc', '');
          const text = await fetchUpstreamText(environment, {
            url,
            cacheKey: `snapshot/holfuy/${scopeKey}/all`,
            cacheTtlSeconds: BULK_SNAPSHOT_CACHE_TTL_SECONDS,
            subject: 'Holfuy bulk map snapshot',
            timeoutMs: 10_000,
            limitBytes: 4 * 1024 * 1024,
          });
          let count = 0;
          for (const entry of parseHolfuyBulkEntries(text)) {
            const uid = formatStationUid('holfuy', entry.stationId);
            if (recordNewestReading(readings, uid, entry.reading, nowMs, maxAgeMs)) {
              count += 1;
            }
          }
          bulkReadingsByVendor.holfuy = count;
        } catch (error) {
          failedVendors.push('holfuy');
          environment.logger({
            level: 'warn',
            code: 'upstream_failure',
            message: 'Map snapshot Holfuy bulk fetch failed',
            detail: { vendor: 'holfuy', error: error instanceof Error ? error.message : String(error) },
          });
        }
      })(),
    );
  }

  // 5. ECCC SWOB bulk realtime (1 subrequest)
  if (coverage.hasEccc) {
    tasks.push(
      (async () => {
        try {
          subrequests += 1;
          const url = new URL(ECCC_SWOB_REALTIME_URL);
          url.searchParams.set('f', 'json');
          url.searchParams.set('limit', '500');
          url.searchParams.set('sortby', '-date_tm-value');
          const text = await fetchUpstreamText(environment, {
            url,
            cacheKey: 'snapshot/eccc/swob-realtime',
            cacheTtlSeconds: BULK_SNAPSHOT_CACHE_TTL_SECONDS,
            subject: 'ECCC SWOB bulk map snapshot',
            timeoutMs: 10_000,
            limitBytes: 4 * 1024 * 1024,
          });
          let count = 0;
          for (const entry of parseEcccBulkFeatures(text)) {
            for (const nativeId of entry.nativeIds) {
              const uid = formatStationUid('eccc', nativeId);
              if (recordNewestReading(readings, uid, entry.reading, nowMs, maxAgeMs)) {
                count += 1;
              }
            }
          }
          bulkReadingsByVendor.eccc = count;
        } catch (error) {
          failedVendors.push('eccc');
          environment.logger({
            level: 'warn',
            code: 'upstream_failure',
            message: 'Map snapshot ECCC bulk fetch failed',
            detail: { vendor: 'eccc', error: error instanceof Error ? error.message : String(error) },
          });
        }
      })(),
    );
  }

  // 6. WMO-NZ bulk Ogimet SYNOP block 93 (1 subrequest)
  if (coverage.hasWmoNz) {
    tasks.push(
      (async () => {
        try {
          subrequests += 1;
          const begin = new Date(nowMs - 3 * 3_600_000);
          const url = new URL(OGIMET_GETSYNOP_URL);
          url.searchParams.set('block', '93');
          url.searchParams.set('begin', formatOgimetTimestamp(begin));
          const text = await fetchUpstreamText(environment, {
            url,
            accept: 'text/plain',
            cacheKey: 'snapshot/wmo_nz/ogimet-block-93',
            cacheTtlSeconds: 300,
            subject: 'WMO-NZ bulk map snapshot',
            timeoutMs: 10_000,
            limitBytes: 2 * 1024 * 1024,
          });
          let count = 0;
          for (const line of text.split(/\r?\n/)) {
            const parsedLine = parseOgimetSynopLine(line);
            if (!parsedLine) continue;
            const uid = formatStationUid('wmo_nz', parsedLine.wmoId);
            if (recordNewestReading(readings, uid, parsedLine.reading, nowMs, maxAgeMs)) {
              count += 1;
            }
          }
          bulkReadingsByVendor.wmo_nz = count;
        } catch (error) {
          failedVendors.push('wmo_nz');
          environment.logger({
            level: 'warn',
            code: 'upstream_failure',
            message: 'Map snapshot WMO-NZ bulk fetch failed',
            detail: { vendor: 'wmo_nz', error: error instanceof Error ? error.message : String(error) },
          });
        }
      })(),
    );
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }

  const assembledScopes: Partial<Record<MapSnapshotScope, AssembledScopeSnapshot>> = {};
  for (const [scope, dir] of scopeDirectories.entries()) {
    const records: MapSnapshotRecordInput[] = [];
    for (let dirIndex = 0; dirIndex < dir.stations.length; dirIndex += 1) {
      const station = dir.stations[dirIndex]!;
      const reading = findBestReadingForStation(station, readings);
      if (!reading) continue;
      const obsMs = Date.parse(reading.observedAt);
      if (!Number.isFinite(obsMs) || obsMs > nowMs + MAX_FUTURE_SKEW_MS) continue;
      const ageMinutes = Math.max(0, Math.round((nowMs - obsMs) / 60_000));
      const category = station.category ?? defaultCategoryForVendor(station.vendor);
      const freshness = pilotFreshness(
        {
          observedAt: reading.observedAt,
          servedAt: generatedAt,
          receivedAtMs: nowMs,
          nowMs,
        },
        station,
        category,
      );
      records.push({
        dirIndex,
        windAvgMps: reading.windAvgMps,
        windGustMps: reading.windGustMps,
        windDirectionDeg: reading.windDirectionDeg,
        temperatureC: reading.temperatureC,
        ageMinutes,
        freshness,
      });
    }
    const bytes = encodeMapSnapshot({
      scope,
      catalogueRevision: dir.revision,
      generatedAt,
      records,
    });
    assembledScopes[scope] = {
      scope,
      catalogueRevision: dir.revision,
      catalogueRevisionHex: dir.revisionHex,
      generatedAt,
      stationCount: dir.stations.length,
      reportingCount: records.length,
      bytes,
    };
  }

  return {
    generatedAt,
    scopes: assembledScopes,
    stats: {
      subrequests,
      bulkReadingsByVendor,
      failedVendors,
    },
  };
}
