import { AsyncLocalStorage } from 'node:async_hooks';
import { unavailableStation } from '@azohra/meteo.station';
import {
  loadStationCurrent,
  loadStationFeed,
  type ResolvedEnvironment,
  type ServerEnvironment,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import { createStationFeedHandler } from './server.ts';
import {
  DEFAULT_GEOJSON_STREAM_BATCH_SIZE,
  catalogueToGeoJson,
  catalogueToGeoJsonStream,
  defaultCategoryForVendor,
  defaultPlaceForStation,
  feedToGeoJson,
  isStationCategory,
  isLandform,
  isStationPlace,
  isStationVendor,
  LIVE_CATALOGUE_PROFILE,
  parseStationFeedJson,
  pilotFreshness,
  toPublicCatalogueStation,
  type AlternateStationSource,
  type CataloguePagination,
  type CatalogueStation,
  type Station,
  type StationCatalogueDocument,
  type StationCategory,
  type Landform,
  type StationPlace,
  type StationVendor,
} from '@stations/contracts';
import {
  createSpatialIndex,
  isCountryCode,
  parseBoundsParam,
  validPosition,
  type CountryCode,
  type SpatialIndex,
} from '@stations/geography';
import { awcStationCacheKey } from './awc.ts';
import { customStationConfig, stationMetaFromCatalogue } from './azohra-vendors.ts';
import { prewarmBatchFeedCache, type BatchPreloadResult } from './batch.ts';
import { applyCorsHeaders, parseCorsPolicy, type CorsPolicy } from './cors.ts';
import {
  loadSynopticStation,
  resolveSynopticWithinMinutes,
  selectSynopticToken,
  synopticStationCacheKey,
} from './synoptic.ts';
import { cacheIdentity, credentialCacheScope } from './freeflight-observations.ts';
import { createStationCache, type StationCachePolicy, type StationCacheResult, type StationRequestContext } from './station-cache.ts';
import {
  liveCatalogueVendors,
  toLiveCatalogueDocument,
  toLiveCatalogueStation,
} from './live-catalogue.ts';
import { providerForVendor, toStationConfig, toStationConfigs } from './registry.ts';
import type { ProviderCredentials } from './types.ts';

export type { StationCachePolicy, StationRequestContext } from './station-cache.ts';

export const DEFAULT_MAX_FEED_STATIONS = 25;
export const DEFAULT_MAX_MEMOIZED_CATALOGUE_STATIONS = 5_000;

export interface StationsApiHandlerOptions {
  readonly catalogue:
    | StationCatalogueDocument
    | ((context?: StationRequestContext) => Promise<StationCatalogueDocument> | StationCatalogueDocument);
  readonly credentials?: ProviderCredentials;
  readonly environment?: ServerEnvironment;
  readonly basePath?: string;
  readonly maxFeedStations?: number;
  readonly maxHistoryHours?: number;
  readonly corsOrigin?: string;
  readonly cachePolicy?: StationCachePolicy;
  readonly synopticWithinMinutes?: number;
  /**
   * Maximum station count for which unfiltered catalogue responses memoize
   * full serialized byte buffers in memory. Above this threshold, unfiltered
   * responses stream chunk-by-chunk without retaining whole-catalogue buffers
   * on the isolate heap. Set to `0` to disable byte memoization completely.
   */
  readonly maxMemoizedCatalogueStations?: number;
}

function withPreloadedCache(
  environment: ResolvedEnvironment,
  cacheKey: string,
  payload: string,
): ResolvedEnvironment {
  const underlying = environment.cache;
  return {
    ...environment,
    cache: {
      get: key => (key === cacheKey ? Promise.resolve(payload) : underlying.get(key)),
      put: (key, value, ttlSeconds) => underlying.put(key, value, ttlSeconds),
    },
  };
}

function parseNearParam(
  raw: string | null,
): { latitude: number; longitude: number; radiusKm: number } | null {
  if (!raw) return null;
  if (raw.split(',').some(part => part.trim() === '')) return null;
  const parts = raw.split(',').map(part => Number(part.trim()));
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null;
  const [latitude, longitude, radiusKm] = parts as [number, number, number];
  if (!validPosition({ latitude, longitude }) || radiusKm <= 0) return null;
  return { latitude, longitude, radiusKm };
}

/** Absent and `1` keep history. `0` asks adapters for the current reading only. */
function parseFeedHistory(raw: string | null): boolean | 'invalid' {
  if (raw === null || raw === '1') return true;
  if (raw === '0') return false;
  return 'invalid';
}

function parseLimitParam(raw: string | null, fallback?: number): number | undefined {
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return undefined;
  return n;
}

function parseStrictCsvFilter<T extends string>(
  raw: string | null,
  guard: (item: string) => item is T,
): Set<T> | 'invalid' | null {
  if (raw === null) return null;
  const parts = raw.split(',').map(part => part.trim());
  if (parts.length === 0 || parts.some(part => part.length === 0)) {
    return 'invalid';
  }
  const out = new Set<T>();
  for (const val of parts) {
    if (guard(val)) out.add(val);
    else if (guard(val.toUpperCase())) out.add(val.toUpperCase() as T);
    else if (guard(val.toLowerCase())) out.add(val.toLowerCase() as T);
    else return 'invalid';
  }
  return out.size > 0 ? out : 'invalid';
}

function stationForAlternateSource(
  primary: CatalogueStation,
  alt: AlternateStationSource,
): CatalogueStation {
  const manifest = providerForVendor(alt.vendor)?.manifest;
  return {
    ...primary,
    uid: alt.uid,
    vendor: alt.vendor,
    nativeId: alt.nativeId,
    locator: alt.locator,
    capabilities: alt.capabilities,
    samplingWindowSeconds: manifest?.samplingWindowSeconds ?? primary.samplingWindowSeconds,
    recommendedPollSeconds: manifest?.recommendedPollSeconds ?? primary.recommendedPollSeconds,
    alternateSources: undefined,
  };
}

function isStaleStationObservation(
  station: Station,
  meta: CatalogueStation,
  nowMs: number,
): boolean {
  if (station.status !== 'ok') return false;
  const servedAt = new Date(nowMs).toISOString();
  const category = meta.category ?? defaultCategoryForVendor(meta.vendor);
  return (
    pilotFreshness(
      {
        observedAt: station.reading.observedAt,
        servedAt,
        receivedAtMs: nowMs,
        nowMs,
      },
      meta,
      category,
    ) === 'stale'
  );
}

function stationObservedAtMs(station: Station): number | null {
  if (station.status !== 'ok') return null;
  const parsed = Date.parse(station.reading.observedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function base64UrlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(text)) return null;
  const padded =
    text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function encodeCatalogueCursor(revision: string, offset: number): string {
  if (!revision || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('Invalid catalogue cursor arguments');
  }
  return base64UrlEncode(utf8Encoder.encode(JSON.stringify({ v: 1, rev: revision, offset })));
}

export function decodeCatalogueCursor(
  raw: string,
): { readonly revision: string; readonly offset: number } | null {
  const bytes = base64UrlDecode(raw);
  if (!bytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.v !== 1 ||
    typeof record.rev !== 'string' ||
    record.rev.length === 0 ||
    typeof record.offset !== 'number' ||
    !Number.isSafeInteger(record.offset) ||
    record.offset < 0
  ) {
    return null;
  }
  return { revision: record.rev, offset: record.offset };
}

function* liveStationsIterable(
  stations: readonly CatalogueStation[],
  liveVendors: ReadonlySet<StationVendor>,
): Iterable<CatalogueStation> {
  for (const station of stations) {
    if (liveVendors.has(station.vendor)) {
      yield station;
    }
  }
}

function catalogueDocumentToJsonStream(
  doc: Pick<StationCatalogueDocument, 'schemaVersion' | 'generatedAt' | 'regions'>,
  stations: Iterable<CatalogueStation>,
  options: {
    readonly batchSize?: number;
    readonly mapStation?: (station: CatalogueStation) => CatalogueStation;
    readonly pagination?: CataloguePagination;
  } = {},
): ReadableStream<Uint8Array> {
  const batchSize = options.batchSize ?? DEFAULT_GEOJSON_STREAM_BATCH_SIZE;
  const mapStation = options.mapStation;
  const paginationPart = options.pagination
    ? `,"pagination":${JSON.stringify(options.pagination)}`
    : '';
  const header =
    `{"schemaVersion":${JSON.stringify(doc.schemaVersion)},"generatedAt":${JSON.stringify(doc.generatedAt)},"regions":${JSON.stringify(doc.regions)}${paginationPart},"stations":[`;
  let iterator: Iterator<CatalogueStation> | null = null;
  let headerSent = false;
  let emittedCount = 0;

  return new ReadableStream<Uint8Array>({
    start() {
      iterator = stations[Symbol.iterator]();
    },
    pull(controller) {
      if (!iterator) {
        controller.close();
        return;
      }
      const parts: string[] = [];
      if (!headerSent) {
        parts.push(header);
        headerSent = true;
      }
      let batchCount = 0;
      let done = false;
      while (batchCount < batchSize) {
        const next = iterator.next();
        if (next.done) {
          done = true;
          break;
        }
        const station = mapStation ? mapStation(next.value) : next.value;
        const stationJson = JSON.stringify(station);
        if (emittedCount > 0) {
          parts.push(',', stationJson);
        } else {
          parts.push(stationJson);
        }
        emittedCount += 1;
        batchCount += 1;
      }
      if (done) {
        parts.push(']}');
        iterator = null;
      }
      controller.enqueue(utf8Encoder.encode(parts.join('')));
      if (done) {
        controller.close();
      }
    },
    cancel() {
      if (iterator?.return) {
        iterator.return();
      }
      iterator = null;
    },
  });
}

function streamResponse(
  createStream: () => ReadableStream<Uint8Array>,
  status: number,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
  extraHeaders?: HeadersInit,
): Response {
  const headers = buildResponseHeaders(corsPolicy, requestOrigin, extraHeaders);
  return new Response(isHead ? null : createStream(), { status, headers });
}

function buildResponseHeaders(
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  extraHeaders?: HeadersInit,
): Headers {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=60',
    'X-Content-Type-Options': 'nosniff',
  });
  if (extraHeaders) {
    for (const [key, value] of new Headers(extraHeaders)) {
      headers.set(key, value);
    }
  }
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  return headers;
}

function rawBytesResponse(
  bytes: Uint8Array,
  status: number,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
  extraHeaders?: HeadersInit,
): Response {
  const headers = buildResponseHeaders(corsPolicy, requestOrigin, extraHeaders);
  return new Response(isHead ? null : (bytes as unknown as BodyInit), { status, headers });
}

function rawJsonResponse(
  jsonText: string,
  status: number,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
  extraHeaders?: HeadersInit,
): Response {
  const headers = buildResponseHeaders(corsPolicy, requestOrigin, extraHeaders);
  return new Response(isHead ? null : jsonText, { status, headers });
}

function jsonResponse(
  body: unknown,
  status: number,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
  extraHeaders?: HeadersInit,
): Response {
  return rawJsonResponse(JSON.stringify(body), status, corsPolicy, requestOrigin, isHead, extraHeaders);
}

interface CachedCatalogueIndex {
  readonly generatedAt: string;
  readonly stationsRef: readonly CatalogueStation[];
  readonly index: SpatialIndex<CatalogueStation>;
  readonly byUid: Map<string, CatalogueStation>;
  readonly publicByRef: WeakMap<CatalogueStation, CatalogueStation>;
  readonly liveByRef: WeakMap<CatalogueStation, CatalogueStation>;
  readonly etag: string;
  fullPublicStations?: readonly CatalogueStation[];
  fullCatalogueJsonBytes?: Uint8Array;
  fullCatalogueGeoJsonBytes?: Uint8Array;
  liveCatalogueBytes?: Uint8Array;
  /** Lean projection memoized for the same revision. */
  liveDocument?: StationCatalogueDocument;
}

export function createStationsApiHandler(
  options: StationsApiHandlerOptions,
): (request: Request, context?: StationRequestContext) => Promise<Response> {
  const corsPolicy = parseCorsPolicy(options.corsOrigin);
  const maxFeedStations = options.maxFeedStations ?? DEFAULT_MAX_FEED_STATIONS;
  if (!Number.isSafeInteger(maxFeedStations) || maxFeedStations <= 0) {
    throw new Error('maxFeedStations must be a positive safe integer');
  }
  const maxMemoizedCatalogueStations =
    options.maxMemoizedCatalogueStations ?? DEFAULT_MAX_MEMOIZED_CATALOGUE_STATIONS;
  if (!Number.isSafeInteger(maxMemoizedCatalogueStations) || maxMemoizedCatalogueStations < 0) {
    throw new Error('maxMemoizedCatalogueStations must be a non-negative safe integer');
  }
  if (options.maxHistoryHours !== undefined &&
      (!Number.isFinite(options.maxHistoryHours) || options.maxHistoryHours <= 0)) {
    throw new Error('maxHistoryHours must be a positive finite number');
  }
  const synopticWithinMinutes = resolveSynopticWithinMinutes(options.synopticWithinMinutes);
  const selectedSynoptic = selectSynopticToken(options.credentials, 'live');
  const synopticScope = selectedSynoptic ? credentialCacheScope(selectedSynoptic.token) : null;
  const normalizedBase = options.basePath
    ? options.basePath.endsWith('/')
      ? options.basePath.slice(0, -1)
      : options.basePath
    : null;

  let cachedIndex: CachedCatalogueIndex | null = null;
  const liveVendors = liveCatalogueVendors();
  const stationCache = createStationCache(options.environment, options.cachePolicy);
  const cacheScope = cacheIdentity(
    JSON.stringify([options.credentials ?? {}, options.cachePolicy ?? {}, synopticWithinMinutes]),
  );
  const stationKeys = new WeakMap<CatalogueStation, Promise<string>>();
  const alternateViews = new WeakMap<AlternateStationSource, CatalogueStation>();
  const feedRequests = new AsyncLocalStorage<{ stations: StationConfigInput[]; primaryStationId?: string }>();
  const delegate = createStationFeedHandler({
    stations: () => feedRequests.getStore()?.stations ?? [],
    get primaryStationId() {
      return feedRequests.getStore()?.primaryStationId;
    },
    environment: options.environment,
    basePath: normalizedBase ?? undefined,
    maxHistoryHours: options.maxHistoryHours,
    cors: false,
    cacheControl: (route, maxAgeSeconds) => (
      route === 'feed' || route === 'current'
        ? 'no-store'
        : `public, max-age=${Math.round(maxAgeSeconds)}`
    ),
  }, stationCache.cacheTimeoutMs);

  /** Builds a spatial index and UID map without touching the request cache slot. */
  function buildIndexedCatalogue(doc: StationCatalogueDocument): CachedCatalogueIndex {
    const index = createSpatialIndex(doc.stations, 1);
    const byUid = new Map<string, CatalogueStation>();
    for (const station of doc.stations) {
      byUid.set(station.uid, station);
      for (const alias of station.aliases ?? []) {
        if (!byUid.has(alias)) byUid.set(alias, station);
      }
    }
    return {
      generatedAt: doc.generatedAt,
      stationsRef: doc.stations,
      index,
      byUid,
      publicByRef: new WeakMap(),
      liveByRef: new WeakMap(),
      etag: `W/"${doc.generatedAt}-${doc.stations.length}"`,
    };
  }

  function getIndexedCatalogue(doc: StationCatalogueDocument): CachedCatalogueIndex {
    if (
      cachedIndex &&
      cachedIndex.generatedAt === doc.generatedAt &&
      cachedIndex.stationsRef === doc.stations
    ) {
      return cachedIndex;
    }
    cachedIndex = buildIndexedCatalogue(doc);
    return cachedIndex;
  }

  function toCachedPublicStation(
    indexed: CachedCatalogueIndex,
    station: CatalogueStation,
    allowMemoize: boolean,
  ): CatalogueStation {
    if (!allowMemoize) return toPublicCatalogueStation(station);
    let pub = indexed.publicByRef.get(station);
    if (!pub) {
      pub = toPublicCatalogueStation(station);
      indexed.publicByRef.set(station, pub);
    }
    return pub;
  }

  function toCachedLiveStation(
    indexed: CachedCatalogueIndex,
    station: CatalogueStation,
    allowMemoize: boolean,
  ): CatalogueStation {
    if (!allowMemoize) return toLiveCatalogueStation(station);
    let live = indexed.liveByRef.get(station);
    if (!live) {
      live = toLiveCatalogueStation(station);
      indexed.liveByRef.set(station, live);
    }
    return live;
  }

  return async (request: Request, context: StationRequestContext = {}): Promise<Response> => {
    const requestOrigin = request.headers.get('Origin');
    if (request.method === 'OPTIONS') {
      const headers = new Headers({
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'If-None-Match, Content-Type',
        'Access-Control-Max-Age': '86400',
        'X-Content-Type-Options': 'nosniff',
      });
      applyCorsHeaders(headers, corsPolicy, requestOrigin);
      return new Response(null, { status: 204, headers });
    }
    const isHead = request.method === 'HEAD';
    if (request.method !== 'GET' && !isHead) {
      return jsonResponse({ error: 'method not allowed' }, 405, corsPolicy, requestOrigin, isHead, {
        Allow: 'GET, HEAD, OPTIONS',
      });
    }

    const url = new URL(request.url);
    const pathname =
      url.pathname.length > 1 && url.pathname.endsWith('/')
        ? url.pathname.slice(0, -1)
        : url.pathname;

    const isCatalogueRoute =
      normalizedBase !== null
        ? pathname === `${normalizedBase}/catalogue`
        : pathname.endsWith('/catalogue');

    const isFeedRoute = normalizedBase !== null
      ? pathname === `${normalizedBase}/feed`
      : pathname.endsWith('/feed');
    const isStationRoute = ['current', 'live', 'history', 'climatology'].some(route =>
      normalizedBase !== null ? pathname === `${normalizedBase}/${route}` : pathname.endsWith(`/${route}`),
    );
    if (!isCatalogueRoute && !isFeedRoute && !isStationRoute) {
      return jsonResponse({ error: 'not found' }, 404, corsPolicy, requestOrigin, isHead);
    }

    let catalogueDoc: StationCatalogueDocument;
    try {
      catalogueDoc =
        typeof options.catalogue === 'function' ? await options.catalogue(context) : options.catalogue;
    } catch {
      return jsonResponse(
        { error: 'catalogue unavailable' },
        503,
        corsPolicy,
        requestOrigin,
        isHead,
        { 'Cache-Control': 'no-store' },
      );
    }

    // `profile` is not a filter: an unknown value fails closed rather than
    // silently returning the full public catalogue.
    const profileParam = isCatalogueRoute ? url.searchParams.get('profile') : null;
    if (profileParam !== null && profileParam !== LIVE_CATALOGUE_PROFILE) {
      return jsonResponse(
        { error: 'invalid profile: expected live' },
        400,
        corsPolicy,
        requestOrigin,
        isHead,
      );
    }
    const liveOnly = isCatalogueRoute && profileParam === LIVE_CATALOGUE_PROFILE;
    // Always index and filter against the full catalogue so `profile=live`
    // queries can filter on `launch`, `landform`, and alias `ids` before
    // projecting matched records to the lean live shape.
    const indexed = getIndexedCatalogue(catalogueDoc);
    const { index, byUid } = indexed;

    // Filtering params travel separately so the lean profile can share the
    // predicate: filters with `profile=live` stay filtered, not unfiltered.
    const hasSelectionFilter =
      url.searchParams.has('ids') ||
      url.searchParams.has('station') ||
      url.searchParams.has('bbox') ||
      url.searchParams.has('near') ||
      url.searchParams.has('limit') ||
      url.searchParams.has('cursor') ||
      url.searchParams.has('country') ||
      url.searchParams.has('vendor') ||
      url.searchParams.has('category') ||
      url.searchParams.has('place') ||
      url.searchParams.has('landform') ||
      url.searchParams.has('launch');
    const isUnfilteredCatalogueQuery =
      isCatalogueRoute && !hasSelectionFilter && profileParam === null;
    const allowMemoize = catalogueDoc.stations.length <= maxMemoizedCatalogueStations;

    // `profile=live` serves the lean wind-only catalogue for hosts without R2
    // (local explorer, self-hosted Worker). Only the unfiltered, JSON variant
    // returns memoized bytes when below the memoization threshold; larger
    // catalogues stream chunk-by-chunk to keep isolate heap bounded.
    if (isCatalogueRoute && liveOnly && !hasSelectionFilter &&
        (url.searchParams.get('format') ?? 'json') === 'json') {
      if (allowMemoize) {
        const liveDocument = indexed.liveDocument ?? (indexed.liveDocument = toLiveCatalogueDocument(catalogueDoc));
        if (!indexed.liveCatalogueBytes) {
          indexed.liveCatalogueBytes = utf8Encoder.encode(JSON.stringify(liveDocument));
        }
        return rawBytesResponse(indexed.liveCatalogueBytes, 200, corsPolicy, requestOrigin, isHead, {
          'Cache-Control': 'public, max-age=300',
        });
      }
      return streamResponse(
        () =>
          catalogueDocumentToJsonStream(
            catalogueDoc,
            liveStationsIterable(catalogueDoc.stations, liveVendors),
            { mapStation: toLiveCatalogueStation },
          ),
        200,
        corsPolicy,
        requestOrigin,
        isHead,
        { 'Cache-Control': 'public, max-age=300' },
      );
    }

    if (isUnfilteredCatalogueQuery) {
      const format = url.searchParams.get('format') ?? 'json';
      const routeEtag = format === 'geojson' ? `${indexed.etag}-geojson` : indexed.etag;
      const ifNoneMatch = request.headers.get('If-None-Match');
      if (ifNoneMatch && ifNoneMatch === routeEtag) {
        const notModifiedHeaders = new Headers({
          ETag: routeEtag,
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Expose-Headers': 'Age, ETag',
          'X-Content-Type-Options': 'nosniff',
        });
        applyCorsHeaders(notModifiedHeaders, corsPolicy, requestOrigin);
        return new Response(null, { status: 304, headers: notModifiedHeaders });
      }
      if (format === 'geojson') {
        if (allowMemoize) {
          if (!indexed.fullPublicStations) {
            indexed.fullPublicStations = catalogueDoc.stations.map(s =>
              toCachedPublicStation(indexed, s, true),
            );
          }
          if (!indexed.fullCatalogueGeoJsonBytes) {
            indexed.fullCatalogueGeoJsonBytes = utf8Encoder.encode(
              JSON.stringify(
                catalogueToGeoJson(indexed.fullPublicStations, catalogueDoc.generatedAt),
              ),
            );
          }
          return rawBytesResponse(
            indexed.fullCatalogueGeoJsonBytes,
            200,
            corsPolicy,
            requestOrigin,
            isHead,
            {
              'Content-Type': 'application/geo+json; charset=utf-8',
              'Cache-Control': 'public, max-age=300',
              'Access-Control-Expose-Headers': 'Age, ETag',
              ETag: routeEtag,
            },
          );
        }
        return streamResponse(
          () => catalogueToGeoJsonStream(catalogueDoc.stations, catalogueDoc.generatedAt),
          200,
          corsPolicy,
          requestOrigin,
          isHead,
          {
            'Content-Type': 'application/geo+json; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Expose-Headers': 'Age, ETag',
            ETag: routeEtag,
          },
        );
      }
      if (allowMemoize) {
        if (!indexed.fullPublicStations) {
          indexed.fullPublicStations = catalogueDoc.stations.map(s =>
            toCachedPublicStation(indexed, s, true),
          );
        }
        if (!indexed.fullCatalogueJsonBytes) {
          indexed.fullCatalogueJsonBytes = utf8Encoder.encode(
            JSON.stringify({
              schemaVersion: catalogueDoc.schemaVersion,
              generatedAt: catalogueDoc.generatedAt,
              regions: catalogueDoc.regions,
              stations: indexed.fullPublicStations,
            }),
          );
        }
        return rawBytesResponse(
          indexed.fullCatalogueJsonBytes,
          200,
          corsPolicy,
          requestOrigin,
          isHead,
          {
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Expose-Headers': 'Age, ETag',
            ETag: routeEtag,
          },
        );
      }
      return streamResponse(
        () =>
          catalogueDocumentToJsonStream(catalogueDoc, catalogueDoc.stations, {
            mapStation: toPublicCatalogueStation,
          }),
        200,
        corsPolicy,
        requestOrigin,
        isHead,
        {
          'Cache-Control': 'public, max-age=300',
          'Access-Control-Expose-Headers': 'Age, ETag',
          ETag: routeEtag,
        },
      );
    }

    const selectStations = (
      defaultLimit?: number,
      selectOptions: { readonly applyLimit?: boolean } = {},
    ):
      | {
          readonly stations: readonly CatalogueStation[];
          readonly limit: number | undefined;
          readonly unknownCount: number;
        }
      | { error: string } => {
      const idsParam = url.searchParams.get('ids');
      const stationParam = url.searchParams.get('station');
      const bboxParam = url.searchParams.get('bbox');
      const nearParam = url.searchParams.get('near');
      const limit = parseLimitParam(url.searchParams.get('limit'), defaultLimit);
      if (url.searchParams.has('limit') && limit === undefined) {
        return { error: 'invalid limit: expected positive integer' };
      }

      const countries = parseStrictCsvFilter<CountryCode>(
        url.searchParams.get('country'),
        isCountryCode,
      );
      if (countries === 'invalid') {
        return { error: 'invalid country filter' };
      }

      const vendors = parseStrictCsvFilter<StationVendor>(
        url.searchParams.get('vendor'),
        isStationVendor,
      );
      if (vendors === 'invalid') {
        return { error: 'invalid vendor filter' };
      }

      const categories = parseStrictCsvFilter<StationCategory>(
        url.searchParams.get('category'),
        isStationCategory,
      );
      if (categories === 'invalid') {
        return { error: 'invalid category filter' };
      }

      const places = parseStrictCsvFilter<StationPlace>(
        url.searchParams.get('place'),
        isStationPlace,
      );
      if (places === 'invalid') {
        return { error: 'invalid place filter' };
      }

      const landforms = parseStrictCsvFilter<Landform>(
        url.searchParams.get('landform'),
        isLandform,
      );
      if (landforms === 'invalid') {
        return { error: 'invalid landform filter' };
      }

      let candidates: readonly CatalogueStation[];
      let unknownCount = 0;
      if (stationParam) {
        const trimmed = stationParam.trim();
        const hit = byUid.get(trimmed);
        if (hit) {
          candidates = [hit];
        } else {
          candidates = [];
          if (trimmed.length > 0) unknownCount = 1;
        }
      } else if (idsParam !== null) {
        const seen = new Set<string>();
        const unknownIds = new Set<string>();
        const list: CatalogueStation[] = [];
        for (const rawId of idsParam.split(',')) {
          const trimmed = rawId.trim();
          if (!trimmed) continue;
          const hit = byUid.get(trimmed);
          if (hit) {
            if (!seen.has(hit.uid)) {
              seen.add(hit.uid);
              list.push(hit);
            }
          } else {
            unknownIds.add(trimmed);
          }
        }
        candidates = list;
        unknownCount = unknownIds.size;
      } else if (bboxParam !== null) {
        const bounds = parseBoundsParam(bboxParam);
        if (!bounds) return { error: 'invalid bbox: expected west,south,east,north' };
        candidates = index.queryBounds(bounds);
      } else if (nearParam !== null) {
        const near = parseNearParam(nearParam);
        if (!near) return { error: 'invalid near: expected lat,lon,radiusKm' };
        candidates = index
          .queryRadius({ latitude: near.latitude, longitude: near.longitude }, near.radiusKm)
          .map(m => m.item);
      } else {
        candidates = indexed.stationsRef;
      }

      if (countries) {
        candidates = candidates.filter(s => s.country !== null && countries.has(s.country));
      }

      if (vendors) {
        candidates = candidates.filter(s => vendors.has(s.vendor));
      }

      if (categories) {
        candidates = candidates.filter(s =>
          categories.has(s.category ?? defaultCategoryForVendor(s.vendor)),
        );
      }

      if (places) {
        candidates = candidates.filter(s => {
          const place = s.place ?? defaultPlaceForStation(s);
          return place !== null && places.has(place);
        });
      }

      if (landforms) {
        candidates = candidates.filter(s => s.landform !== null && s.landform !== undefined && landforms.has(s.landform));
      }

      const launchSlug = url.searchParams.get('launch');
      if (launchSlug) {
        candidates = candidates.filter(
          s => s.launchContext?.nearestLaunchSlug === launchSlug.trim(),
        );
      }

      if (liveOnly) {
        candidates = candidates.filter(s => liveVendors.has(s.vendor));
      }

      return {
        stations:
          selectOptions.applyLimit === false || limit === undefined
            ? candidates
            : candidates.slice(0, limit),
        limit,
        unknownCount,
      };
    };

    if (isCatalogueRoute) {
      const cursorParam = url.searchParams.get('cursor');
      let decodedCursor: { readonly revision: string; readonly offset: number } | null = null;
      if (cursorParam !== null) {
        decodedCursor = decodeCatalogueCursor(cursorParam);
        if (!decodedCursor) {
          return jsonResponse({ error: 'invalid cursor' }, 400, corsPolicy, requestOrigin, isHead);
        }
        if (decodedCursor.revision !== catalogueDoc.generatedAt) {
          return jsonResponse(
            {
              error: 'catalogue revision mismatch',
              code: 'CATALOGUE_REVISION_MISMATCH',
              cursorRevision: decodedCursor.revision,
              currentRevision: catalogueDoc.generatedAt,
              action:
                'Restart pagination without the cursor parameter to traverse the current catalogue revision.',
            },
            409,
            corsPolicy,
            requestOrigin,
            isHead,
            {
              'Cache-Control': 'no-store',
              'X-Station-Catalogue-Revision': catalogueDoc.generatedAt,
              'Access-Control-Expose-Headers': 'X-Station-Catalogue-Revision',
            },
          );
        }
      }
      const selected = selectStations(undefined, { applyLimit: false });
      if ('error' in selected) {
        return jsonResponse({ error: selected.error }, 400, corsPolicy, requestOrigin, isHead);
      }
      const offset = decodedCursor?.offset ?? 0;
      const total = selected.stations.length;
      const isPaginated = cursorParam !== null || selected.limit !== undefined;
      const pageStations =
        selected.limit !== undefined
          ? selected.stations.slice(offset, offset + selected.limit)
          : offset > 0
            ? selected.stations.slice(offset)
            : selected.stations;
      const nextOffset = offset + pageStations.length;
      const nextCursor =
        isPaginated && nextOffset < total
          ? encodeCatalogueCursor(catalogueDoc.generatedAt, nextOffset)
          : null;
      const pagination: CataloguePagination | undefined = isPaginated
        ? {
            revision: catalogueDoc.generatedAt,
            offset,
            limit: selected.limit ?? null,
            total,
            nextCursor,
          }
        : undefined;
      const extraHeaders: Record<string, string> = {
        'Cache-Control': 'public, max-age=300',
      };
      if (pagination) {
        extraHeaders['X-Station-Catalogue-Revision'] = catalogueDoc.generatedAt;
        extraHeaders['X-Catalogue-Total'] = String(total);
        if (nextCursor !== null) {
          extraHeaders['X-Catalogue-Next-Cursor'] = nextCursor;
          extraHeaders['Access-Control-Expose-Headers'] =
            'X-Station-Catalogue-Revision, X-Catalogue-Total, X-Catalogue-Next-Cursor';
        } else {
          extraHeaders['Access-Control-Expose-Headers'] =
            'X-Station-Catalogue-Revision, X-Catalogue-Total';
        }
      }
      const format = url.searchParams.get('format') ?? 'json';
      if (format === 'geojson') {
        extraHeaders['Content-Type'] = 'application/geo+json; charset=utf-8';
        return streamResponse(
          () =>
            catalogueToGeoJsonStream(pageStations, catalogueDoc.generatedAt, {
              mapStation: liveOnly
                ? (s: CatalogueStation) => toCachedLiveStation(indexed, s, allowMemoize)
                : undefined,
              pagination,
            }),
          200,
          corsPolicy,
          requestOrigin,
          isHead,
          extraHeaders,
        );
      }
      const mapStation = liveOnly
        ? (s: CatalogueStation) => toCachedLiveStation(indexed, s, allowMemoize)
        : (s: CatalogueStation) => toCachedPublicStation(indexed, s, allowMemoize);
      return streamResponse(
        () =>
          catalogueDocumentToJsonStream(catalogueDoc, pageStations, {
            mapStation,
            pagination,
          }),
        200,
        corsPolicy,
        requestOrigin,
        isHead,
        extraHeaders,
      );
    }

    const selected = selectStations(isFeedRoute ? undefined : 1);
    if ('error' in selected) {
      return jsonResponse({ error: selected.error }, 400, corsPolicy, requestOrigin, isHead);
    }
    const capped = isFeedRoute
      ? selected.stations.slice(0, maxFeedStations)
      : selected.stations.slice(0, 1);
    const feedUnknown = selected.unknownCount;
    const feedTruncated = isFeedRoute
      ? Math.max(0, selected.stations.length - capped.length)
      : 0;
    const feedRequested = isFeedRoute
      ? selected.stations.length + feedUnknown
      : capped.length;
    const includeHistory = isFeedRoute ? parseFeedHistory(url.searchParams.get('history')) : true;
    if (includeHistory === 'invalid') {
      return jsonResponse({ error: 'invalid history: expected 0 or 1' }, 400, corsPolicy, requestOrigin, isHead);
    }
    if (includeHistory === false) url.searchParams.delete('history');
    const geojsonFeed = isFeedRoute && url.searchParams.get('format') === 'geojson';
    const currentRoute = pathname.endsWith('/current');
    const tracked = isFeedRoute || currentRoute;
    const results: StationCacheResult[] = [];
    const batches = new Map<string, Promise<BatchPreloadResult>>();
    const batchFailedVendors = new Set<StationVendor>();
    const configs = toStationConfigs(capped, options.credentials);
    const buildRouteConfig = (
      routeStation: CatalogueStation,
      rawConfig?: StationConfigInput,
    ): StationConfigInput =>
      routeStation.vendor === 'synoptic' &&
      options.synopticWithinMinutes !== undefined &&
      selectedSynoptic
        ? customStationConfig(routeStation, ({ environment, historyHours, mode }) =>
            loadSynopticStation(
              { station: routeStation, token: selectedSynoptic.token },
              { environment, historyHours, mode, withinMinutes: synopticWithinMinutes },
            ),
          )
        : (rawConfig ?? toStationConfig(routeStation, options.credentials));
    const routeIdentity = (routeStation: CatalogueStation): Promise<string> => {
      let identity = stationKeys.get(routeStation);
      if (!identity) {
        identity = cacheIdentity(JSON.stringify(routeStation));
        stationKeys.set(routeStation, identity);
      }
      return identity;
    };
    const stationConfigs: StationConfigInput[] = tracked ? configs.map((rawConfig, i) => {
      const station = capped[i]!;
      const config = buildRouteConfig(station, rawConfig);
      return {
      vendor: 'custom' as const,
      id: config.id,
      name: config.name,
      latitude: config.latitude,
      longitude: config.longitude,
      elevationM: config.elevationM,
      timeZone: config.timeZone,
      pageUrl: config.pageUrl,
      load: async loadContext => {
        const mode = includeHistory === false ? 'current' : loadContext.mode;
        const loadRoute = async (
          routeStation: CatalogueStation,
          routeConfig: StationConfigInput,
          allowBatchPreload: boolean,
        ): Promise<StationCacheResult> => {
          const identity = await routeIdentity(routeStation);
          const key = `station/v1/${await cacheScope}/${catalogueDoc.generatedAt}/${identity}/${mode}/${mode === 'full' ? loadContext.historyHours : ''}`;
          return stationCache.read(key, routeStation, async () => {
            let environment = loadContext.environment;
            // Only cache misses enter this vendor barrier; other vendors start immediately.
            if (allowBatchPreload && (routeStation.vendor === 'awc' || routeStation.vendor === 'synoptic')) {
              let batch = batches.get(routeStation.vendor);
              if (!batch) {
                batch = prewarmBatchFeedCache(
                  capped.filter(s => s.vendor === routeStation.vendor),
                  options.credentials,
                  environment,
                  { context, synopticWithinMinutes },
                );
                batches.set(routeStation.vendor, batch);
              }
              const preloaded = await batch;
              const normalizedId = routeStation.nativeId.trim().toUpperCase();
              const preloadedText = preloaded.rowsByNativeId.get(normalizedId);
              if (preloadedText !== undefined) {
                const cacheKey =
                  routeStation.vendor === 'awc'
                    ? awcStationCacheKey(normalizedId)
                    : synopticScope
                      ? synopticStationCacheKey(await synopticScope, synopticWithinMinutes, normalizedId)
                      : null;
                if (cacheKey) {
                  environment = withPreloadedCache(environment, cacheKey, preloadedText);
                }
              } else if (preloaded.sharedFailure) {
                batchFailedVendors.add(routeStation.vendor);
                const sourceLabel =
                  routeStation.vendor === 'awc' ? 'NOAA AWC METAR' : 'Synoptic / MesoWest';
                return unavailableStation(
                  stationMetaFromCatalogue(routeStation, sourceLabel),
                  preloaded.sharedFailure.reason,
                );
              } else if (preloaded.absentIds.has(normalizedId)) {
                const sourceLabel =
                  routeStation.vendor === 'awc' ? 'NOAA AWC METAR' : 'Synoptic / MesoWest';
                return unavailableStation(
                  stationMetaFromCatalogue(routeStation, sourceLabel),
                  'contract_break',
                );
              }
            }
            const loadOptions = { stations: [routeConfig], environment, historyHours: loadContext.historyHours };
            const loaded = mode === 'current'
              ? (await loadStationCurrent({ ...loadOptions, stationId: routeConfig.id })).station
              : (await loadStationFeed(loadOptions)).stations[0]!;
            return mode === 'current' && loaded.status === 'ok' ? { ...loaded, history: null } : loaded;
          }, context);
        };

        const primaryResult = await loadRoute(station, config, true);
        const nowMs = loadContext.environment.now().getTime();
        let chosen = primaryResult;
        const alternates = station.alternateSources ?? [];
        const primaryNeedsFailover =
          alternates.length > 0 &&
          (primaryResult.station.status !== 'ok' ||
            isStaleStationObservation(primaryResult.station, station, nowMs));

        if (primaryNeedsFailover) {
          for (const alt of alternates) {
            if (alt.uid === station.uid) continue;
            if (alt.vendor === station.vendor && batchFailedVendors.has(alt.vendor)) continue;
            let altStation = alternateViews.get(alt);
            if (!altStation) {
              altStation = stationForAlternateSource(station, alt);
              alternateViews.set(alt, altStation);
            }
            const altConfig = buildRouteConfig(altStation);
            const altResult = await loadRoute(altStation, altConfig, false);
            if (altResult.station.status !== 'ok') continue;
            const normalized: StationCacheResult = {
              ...altResult,
              station: { ...altResult.station, id: station.uid },
            };
            if (!isStaleStationObservation(normalized.station, altStation, nowMs)) {
              chosen = normalized;
              break;
            }
            const chosenObserved = stationObservedAtMs(chosen.station);
            const altObserved = stationObservedAtMs(normalized.station);
            if (
              chosen.station.status !== 'ok' ||
              (altObserved !== null && (chosenObserved === null || altObserved > chosenObserved))
            ) {
              chosen = normalized;
            }
          }
        }

        results.push(chosen);
        return chosen.station;
      },
    };
    }) : configs;
    // Selection resolves aliases; the delegate must receive the canonical ID too.
    const stationParam = url.searchParams.get('station');
    if (stationParam && byUid.has(stationParam.trim())) {
      url.searchParams.set('station', byUid.get(stationParam.trim())!.uid);
    }
    const headers = new Headers(request.headers);
    // The delegate's ETag covers its JSON representation, not our GeoJSON metadata.
    if (geojsonFeed) headers.delete('If-None-Match');
    const response = await feedRequests.run(
      { stations: stationConfigs, primaryStationId: capped[0]?.uid },
      () => delegate(new Request(url, { method: request.method, headers, signal: request.signal })),
    );
    response.headers.set('X-Content-Type-Options', 'nosniff');
    applyCorsHeaders(response.headers, corsPolicy, requestOrigin);
    if (tracked) {
      const complete = results.length === capped.length && results.length > 0;
      const state = !complete ? 'miss'
        : results.some(result => result.state === 'stale') ? 'stale'
        : results.every(result => result.state === 'hit') ? 'hit'
        : results.every(result => result.state === 'hit' || result.state === 'fill') ? 'fill'
        : 'miss';
      const freshUntil = complete ? Math.min(...results.map(result => result.freshUntil)) : 0;
      const clock = options.environment?.now?.().getTime() ?? Date.now();
      const ttl = complete ? Math.max(0, Math.floor((freshUntil - clock) / 1000)) : 0;
      response.headers.set('X-Station-Cache', state);
      if (isFeedRoute) {
        response.headers.set('X-Feed-Cache', state);
        response.headers.set('X-Feed-Requested', String(feedRequested));
        response.headers.set('X-Feed-Truncated', String(feedTruncated));
        response.headers.set('X-Feed-Unknown', String(feedUnknown));
      }
      response.headers.set('X-Station-Cache-Ttl', String(ttl));
      response.headers.set('X-Station-Catalogue-Revision', catalogueDoc.generatedAt);
      response.headers.set(
        'Access-Control-Expose-Headers',
        isFeedRoute
          ? 'Age, ETag, X-Station-Cache, X-Feed-Cache, X-Feed-Requested, X-Feed-Truncated, X-Feed-Unknown'
          : 'Age, ETag, X-Station-Cache',
      );
    }
    if (!geojsonFeed || !response.ok) return response;
    if (isHead) {
      const responseHeaders = new Headers(response.headers);
      responseHeaders.delete('ETag');
      return new Response(null, { status: response.status, headers: responseHeaders });
    }
    const feed = parseStationFeedJson(await response.text());
    if (!feed) return jsonResponse({ error: 'invalid upstream feed' }, 502, corsPolicy, requestOrigin, false);
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete('ETag');
    responseHeaders.delete('Content-Length');
    return jsonResponse(feedToGeoJson(feed, byUid), 200, corsPolicy, requestOrigin, false, responseHeaders);
  };
}
