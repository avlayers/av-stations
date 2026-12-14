import {
  LIVE_CATALOGUE_PROFILE,
  type MapSnapshotScope,
  type StationCatalogueDocument,
} from '@stations/contracts';
import {
  applyCorsHeaders,
  buildMapDirectoryForCatalogue,
  createStationsApiHandler,
  parseCorsPolicy,
  type CorsPolicy,
  type ProviderCredentials,
  type ServerEnvironment,
  type StationCachePolicy,
  type StationRequestContext,
} from '@stations/providers';
import type { PublicCatalogueKind, PublicCatalogueObject } from './catalogue.ts';
import { cachedResponse, cacheResponse, conditionalResponse, type EdgeResponseCache } from './cache.ts';
import { withDeadline } from './deadline.ts';
import { gzipBytes } from './snapshot.ts';

export const API_BASE_PATH = '/api/stations';

/** Matches Cloudflare Workers' `RateLimit` binding; tests inject fakes. */
export interface WorkerRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Runtime services the router needs; `index.ts` binds them to Cloudflare, tests inject fakes. */
export interface WorkerRouterDeps {
  readonly loadHydrated: (context?: StationRequestContext) => Promise<StationCatalogueDocument>;
  readonly getPublicObject: (
    kind: PublicCatalogueKind,
    ifNoneMatch: string | null,
    options?: { readonly forceRevalidate?: boolean },
  ) => Promise<PublicCatalogueObject | null>;
  readonly getMapSnapshot?: (
    scope: MapSnapshotScope,
    ifNoneMatch: string | null,
  ) => Promise<PublicCatalogueObject | null>;
  readonly assetsFetch: (request: Request) => Promise<Response>;
  readonly credentials: ProviderCredentials;
  readonly corsOrigin: string;
  readonly environment?: ServerEnvironment;
  readonly maxFeedStations?: number;
  readonly cachePolicy?: StationCachePolicy;
  readonly responseCache?: EdgeResponseCache;
  readonly rateLimiter?: WorkerRateLimiter;
  /** Deployment/catalogue identity, independent from credentials (which are hashed separately). */
  readonly cacheNamespace?: string;
  readonly responseCacheSeconds?: number;
  readonly catalogueCacheSeconds?: number;
  readonly cacheFillTimeoutMs?: number;
}

const CONTENT_TYPES: Record<PublicCatalogueKind, string> = {
  json: 'application/json; charset=utf-8',
  geojson: 'application/geo+json; charset=utf-8',
  live: 'application/json; charset=utf-8',
  liveGeojson: 'application/geo+json; charset=utf-8',
  mapDirectory: 'application/octet-stream',
  mapDirectoryAll: 'application/octet-stream',
};

const CATALOGUE_CACHE_CONTROL = 'public, max-age=300, s-maxage=86400, stale-while-revalidate=86400';
const MAP_DIRECTORY_CACHE_CONTROL = 'public, max-age=86400, stale-while-revalidate=604800';
const MAP_SNAPSHOT_CACHE_CONTROL = 'public, max-age=45, stale-while-revalidate=120';
const MAP_SNAPSHOT_EDGE_TTL_SECONDS = 45;
const RESPONSE_CACHE_VERSION = 'v2';
const MAX_HISTORY_CACHE_SECONDS = 86_400;
const SELECTION_PARAMS = new Set(['ids', 'station', 'bbox', 'near', 'limit', 'cursor', 'country', 'vendor', 'category', 'place', 'landform', 'launch']);
const ROUTE_QUERY_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  [`${API_BASE_PATH}/catalogue`]: new Set([...SELECTION_PARAMS, 'format', 'profile']),
  [`${API_BASE_PATH}/feed`]: new Set(['ids', 'station', 'bbox', 'near', 'limit', 'country', 'vendor', 'category', 'place', 'landform', 'launch', 'format', 'history', 'hours']),
  [`${API_BASE_PATH}/current`]: new Set(['station', 'ids', 'bbox', 'near', 'limit', 'country', 'vendor', 'category', 'place', 'landform', 'launch']),
  [`${API_BASE_PATH}/history`]: new Set(['station', 'from', 'to', 'period']),
  [`${API_BASE_PATH}/live`]: new Set(['station']),
  [`${API_BASE_PATH}/climatology`]: new Set(['station']),
  [`${API_BASE_PATH}/map-directory.bin`]: new Set(['scope', 'rev']),
  [`${API_BASE_PATH}/map-snapshot.bin`]: new Set(['scope']),
};

function normalizePathname(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

/**
 * Returns a canonical URL with trailing slash normalized, unknown query
 * parameters stripped for known `/api/stations/*` routes, and parameters sorted.
 */
export function sanitizeApiUrl(url: URL): URL {
  const pathname = normalizePathname(url.pathname);
  const allowed = ROUTE_QUERY_PARAMS[pathname];
  const canonical = new URL(url.origin + pathname);
  if (!allowed) {
    canonical.search = url.search;
    return canonical;
  }
  const kept: Array<[string, string]> = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (allowed.has(key)) kept.push([key, value]);
  }
  kept.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
  for (const [key, value] of kept) {
    canonical.searchParams.append(key, value);
  }
  return canonical;
}

/**
 * Identifies `/api/stations/catalogue` requests with no filter parameters.
 * They are the only route whose body is served from the published public
 * objects; `format` selects geojson and `profile=live` selects the lean
 * wind-only object (JSON or GeoJSON). Unknown parameters are ignored, matching the handler.
 */
export function unfilteredCatalogueKind(url: URL): PublicCatalogueKind | null {
  const pathname = normalizePathname(url.pathname);
  if (pathname !== `${API_BASE_PATH}/catalogue`) return null;
  for (const key of url.searchParams.keys()) {
    if (SELECTION_PARAMS.has(key)) return null;
  }
  const profile = url.searchParams.get('profile');
  if (profile !== null) {
    if (profile !== LIVE_CATALOGUE_PROFILE) return null;
    return url.searchParams.get('format') === 'geojson' ? 'liveGeojson' : 'live';
  }
  return url.searchParams.get('format') === 'geojson' ? 'geojson' : 'json';
}

/**
 * Routes a request: static assets outside `/api/stations`, published public
 * objects for the unfiltered catalogue, and the stations API handler for
 * everything else (feeds, current readings, history, live SSE, filtered catalogue).
 */
export function createWorkerRouter(deps: WorkerRouterDeps): (request: Request, context?: StationRequestContext) => Promise<Response> {
  const responseSeconds = cacheSeconds(deps.responseCacheSeconds ?? 5);
  const catalogueSeconds = cacheSeconds(deps.catalogueCacheSeconds ?? 300);
  const cacheTimeoutMs = deps.cachePolicy?.cacheTimeoutMs ?? 100;
  if (deps.cacheFillTimeoutMs !== undefined && (!Number.isFinite(deps.cacheFillTimeoutMs) || deps.cacheFillTimeoutMs <= 0)) {
    throw new RangeError('Cache fill timeout must be positive');
  }
  const corsPolicy = parseCorsPolicy(deps.corsOrigin);
  const now = () => deps.environment?.now?.().getTime() ?? Date.now();
  const scope = identity(JSON.stringify([
    deps.cacheNamespace, deps.credentials, deps.cachePolicy, deps.corsOrigin, deps.maxFeedStations,
    responseSeconds, catalogueSeconds,
  ]));
  let catalogueRevision: string | null = null;
  const loadHydrated = async (context?: StationRequestContext) => {
    const document = await deps.loadHydrated(context);
    catalogueRevision = document.generatedAt;
    return document;
  };
  const apiHandler = createStationsApiHandler({
    catalogue: loadHydrated,
    credentials: deps.credentials,
    environment: deps.environment,
    basePath: API_BASE_PATH,
    maxFeedStations: deps.maxFeedStations ?? 30,
    corsOrigin: deps.corsOrigin,
    cachePolicy: deps.cachePolicy,
  });

  return async (request, context = {}) => {
    const url = new URL(request.url);
    if (url.pathname !== API_BASE_PATH && !url.pathname.startsWith(`${API_BASE_PATH}/`)) {
      return deps.assetsFetch(request);
    }
    const requestOrigin = request.headers.get('Origin');
    const isHead = request.method === 'HEAD';
    if (deps.rateLimiter && request.method !== 'OPTIONS') {
      const allowed = await checkRateLimit(deps.rateLimiter, clientRateLimitKey(request), cacheTimeoutMs);
      if (!allowed) {
        return rateLimitedResponse(corsPolicy, requestOrigin, isHead);
      }
    }

    const sanitizedUrl = sanitizeApiUrl(url);
    const pathname = sanitizedUrl.pathname;

    if (pathname === `${API_BASE_PATH}/map-directory.bin` || pathname === `${API_BASE_PATH}/map-snapshot.bin`) {
      if (request.method === 'OPTIONS') {
        return corsPreflightResponse(corsPolicy, requestOrigin);
      }
      if (request.method !== 'GET' && !isHead) {
        return jsonErrorResponse(405, 'method not allowed', corsPolicy, requestOrigin, isHead);
      }
      const mapScope = parseMapScopeParam(sanitizedUrl);
      if (mapScope === 'invalid') {
        return jsonErrorResponse(400, 'invalid scope parameter (expected default or all)', corsPolicy, requestOrigin, isHead);
      }
      if (pathname === `${API_BASE_PATH}/map-directory.bin`) {
        const revParam = parseMapRevisionParam(sanitizedUrl);
        if (revParam === 'invalid') {
          return jsonErrorResponse(400, 'invalid rev parameter (expected 64 lowercase hex characters)', corsPolicy, requestOrigin, isHead);
        }
        const reloadRequested = isCacheReloadRequest(request);
        const cacheSuffix = revParam ? `${mapScope}/${revParam}` : mapScope;
        const key = new Request(
          new URL(`/__stations-cache/${RESPONSE_CACHE_VERSION}/${await scope}/map-directory/${cacheSuffix}`, sanitizedUrl),
        );
        const hit =
          catalogueSeconds > 0 && !reloadRequested
            ? await cachedResponse(deps.responseCache, key, now(), cacheTimeoutMs)
            : null;
        if (hit && (!revParam || hit.headers.get('X-Station-Catalogue-Revision') === revParam)) {
          return withCors(negotiateEncoding(conditionalResponse(hit, request), request), corsPolicy, requestOrigin);
        }
        if (hit) void hit.body?.cancel();
        const response = await mapDirectoryResponse(
          deps,
          loadHydrated,
          corsPolicy,
          requestOrigin,
          mapScope,
          reloadRequested ? null : request.headers.get('If-None-Match'),
          isHead,
          context,
          { forceRevalidate: reloadRequested, expectedRevision: revParam },
        );
        const returnedRevision = response.headers.get('X-Station-Catalogue-Revision');
        // Only cache under `?rev=<hex>` when the returned directory actually
        // matches `revParam`, preventing stale-directory poisoning during rollover
        // and arbitrary `?rev=` cache churn.
        const canCache =
          !isHead &&
          response.status === 200 &&
          (!revParam || returnedRevision === revParam);
        if (canCache) {
          await store(key, response, catalogueSeconds, context);
        }
        return negotiateEncoding(response, request);
      }

      const key = new Request(
        new URL(`/__stations-cache/${RESPONSE_CACHE_VERSION}/${await scope}/map-snapshot/${mapScope}`, sanitizedUrl),
      );
      const hit = await cachedResponse(deps.responseCache, key, now(), cacheTimeoutMs);
      if (hit) {
        return withCors(negotiateEncoding(conditionalResponse(hit, request), request), corsPolicy, requestOrigin);
      }
      const response = await mapSnapshotResponse(
        deps,
        corsPolicy,
        requestOrigin,
        mapScope,
        request.headers.get('If-None-Match'),
        isHead,
      );
      if (!isHead && response.status === 200) {
        await store(key, response, MAP_SNAPSHOT_EDGE_TTL_SECONDS, context);
      }
      return negotiateEncoding(response, request);
    }

    if (request.method === 'GET' || isHead) {
      const kind = unfilteredCatalogueKind(sanitizedUrl);
      if (kind) {
        const key = new Request(new URL(`/__stations-cache/${RESPONSE_CACHE_VERSION}/${await scope}/catalogue/${kind}`, sanitizedUrl));
        const hit = catalogueSeconds > 0 ? await cachedResponse(deps.responseCache, key, now(), cacheTimeoutMs) : null;
        if (hit) {
          return withCors(negotiateEncoding(conditionalResponse(hit, request), request), corsPolicy, requestOrigin);
        }
        const response = await publicCatalogueResponse(deps, corsPolicy, requestOrigin, kind, request.headers.get('If-None-Match'), isHead);
        if (response !== null) {
          if (!isHead) await store(key, response, catalogueSeconds, context);
          return negotiateEncoding(response, request);
        }
      }
    }

    const cacheableMethodAndHeaders = (request.method === 'GET' || isHead)
      && !request.headers.has('Authorization')
      && !request.headers.has('Cookie')
      && !request.headers.has('Range');
    const isLiveCacheEligible = responseSeconds > 0 && cacheableMethodAndHeaders
      && ((pathname === `${API_BASE_PATH}/current` && sanitizedUrl.searchParams.has('station'))
        || pathname === `${API_BASE_PATH}/feed`);
    const isHistoryCacheEligible = cacheableMethodAndHeaders
      && pathname === `${API_BASE_PATH}/history`
      && sanitizedUrl.searchParams.has('station')
      && sanitizedUrl.searchParams.has('from')
      && sanitizedUrl.searchParams.has('to')
      && sanitizedUrl.searchParams.has('period');

    let key: Request | null = null;
    if ((isLiveCacheEligible || isHistoryCacheEligible) && deps.responseCache) {
      const bucket = isHistoryCacheEligible ? 'history' : 'live';
      key = new Request(new URL(`/__stations-cache/${RESPONSE_CACHE_VERSION}/${await scope}/${bucket}/${await identity(sanitizedUrl.pathname + sanitizedUrl.search)}`, sanitizedUrl));
      const hit = await cachedResponse(deps.responseCache, key, now(), cacheTimeoutMs);
      if (hit && (isHistoryCacheEligible || !catalogueRevision || hit.headers.get('X-Station-Catalogue-Revision') === catalogueRevision)) {
        hit.headers.set('X-Response-Cache', 'hit');
        if (!isHistoryCacheEligible && context.waitUntil) {
          context.waitUntil(loadHydrated(context).catch(() => {}));
        }
        return withCors(conditionalResponse(hit, request), corsPolicy, requestOrigin);
      }
      if (hit) void hit.body?.cancel();
    }

    const sanitizedRequest = sanitizedUrl.href === request.url
      ? request
      : new Request(sanitizedUrl, { method: request.method, headers: request.headers, signal: request.signal });
    const response = await apiHandler(sanitizedRequest, context);
    if (key && !isHead) {
      if (isHistoryCacheEligible) {
        const ttl = publicMaxAgeSeconds(response.headers.get('Cache-Control'));
        if (ttl > 0) await store(key, response, ttl, context);
      } else {
        const ttl = Number(response.headers.get('X-Station-Cache-Ttl'));
        if (Number.isFinite(ttl)) await store(key, response, Math.min(responseSeconds, ttl), context);
      }
    }
    return response;
  };

  async function store(key: Request, response: Response, ttl: number, context: StationRequestContext): Promise<void> {
    if (!deps.responseCache || response.status !== 200 || ttl <= 0) return;
    const task = cacheResponse(deps.responseCache, key, response.clone(), ttl, now(), deps.cacheFillTimeoutMs);
    if (context.waitUntil) context.waitUntil(task);
    else await task;
  }
}

function clientRateLimitKey(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return `ip:${cfIp}`;
  const forwarded = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  if (forwarded) return `ip:${forwarded}`;
  return 'ip:anonymous';
}

async function checkRateLimit(
  limiter: WorkerRateLimiter,
  key: string,
  timeoutMs: number,
): Promise<boolean> {
  try {
    const outcome = await withDeadline(limiter.limit({ key }), timeoutMs, 'Rate limiter timed out');
    return outcome.success;
  } catch {
    return true;
  }
}

function rateLimitedResponse(
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Retry-After': '60',
    'X-Content-Type-Options': 'nosniff',
  });
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  return new Response(isHead ? null : JSON.stringify({ error: 'rate limit exceeded' }), {
    status: 429,
    headers,
  });
}

function publicMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 0;
  const directives = cacheControl
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0);
  if (
    directives.includes('no-store') ||
    directives.includes('no-cache') ||
    directives.includes('private') ||
    !directives.includes('public')
  ) {
    return 0;
  }
  for (const directive of directives) {
    const match = /^max-age=(\d+)$/.exec(directive);
    if (match) {
      const seconds = Number(match[1]);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(seconds, MAX_HISTORY_CACHE_SECONDS);
      }
    }
  }
  return 0;
}

function withCors(response: Response, corsPolicy: CorsPolicy, requestOrigin: string | null): Response {
  const headers = new Headers(response.headers);
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  const init: ResponseInit = headers.has('Content-Encoding')
    ? { status: response.status, statusText: response.statusText, headers, encodeBody: 'manual' }
    : { status: response.status, statusText: response.statusText, headers };
  return new Response(response.body, init);
}

function cacheSeconds(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError('Cache seconds must be non-negative');
  return value;
}

async function identity(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function acceptsGzip(acceptEncoding: string | null): boolean {
  if (!acceptEncoding) return false;
  let wildcard: number | null = null;
  for (const part of acceptEncoding.split(',')) {
    const [rawCoding, ...params] = part.trim().split(';');
    const coding = rawCoding?.trim().toLowerCase();
    if (!coding) continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split('=');
      if (k?.trim().toLowerCase() === 'q') {
        const parsed = Number(v?.trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (coding === 'gzip' || coding === 'x-gzip') return q > 0;
    if (coding === '*') wildcard = q;
  }
  return wildcard !== null && wildcard > 0;
}

function negotiateEncoding(response: Response, request: Request): Response {
  if (response.headers.get('Content-Encoding') !== 'gzip' || acceptsGzip(request.headers.get('Accept-Encoding'))) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  if (!response.body) return new Response(null, { status: response.status, headers });
  return new Response(
    response.body.pipeThrough(new DecompressionStream('gzip')),
    { status: response.status, headers },
  );
}

async function publicCatalogueResponse(
  deps: WorkerRouterDeps,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  kind: PublicCatalogueKind,
  ifNoneMatch: string | null,
  isHead: boolean,
): Promise<Response | null> {
  const object = await deps.getPublicObject(kind, ifNoneMatch);
  if (!object) {
    // Rollout-safe fallback: older R2 manifests may not include `liveGeojson`,
    // so fall through to the streaming API handler instead of returning 503.
    if (kind === 'liveGeojson') return null;
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    applyCorsHeaders(headers, corsPolicy, requestOrigin);
    return new Response(isHead ? null : JSON.stringify({ error: 'catalogue not published' }), {
      status: 503,
      headers,
    });
  }
  const headers = new Headers({
    ETag: object.etag,
    'Cache-Control': CATALOGUE_CACHE_CONTROL,
    'Access-Control-Expose-Headers': 'Age, ETag',
    Vary: 'Accept-Encoding',
  });
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  if (object.contentEncoding) headers.set('Content-Encoding', object.contentEncoding);
  if (object.body === null) return new Response(null, { status: 304, headers });
  headers.set('Content-Type', CONTENT_TYPES[kind]);
  headers.set('Content-Length', String(object.size));
  headers.set('X-Content-Type-Options', 'nosniff');
  const init: ResponseInit = object.contentEncoding
    ? { status: 200, headers, encodeBody: 'manual' }
    : { status: 200, headers };
  if (isHead) {
    await object.body.cancel();
    return new Response(null, init);
  }
  return new Response(object.body, init);
}

function parseMapScopeParam(url: URL): MapSnapshotScope | 'invalid' {
  const raw = url.searchParams.get('scope');
  if (raw === null || raw === 'default') return 'default';
  if (raw === 'all') return 'all';
  return 'invalid';
}

function parseMapRevisionParam(url: URL): string | null | 'invalid' {
  const raw = url.searchParams.get('rev');
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : 'invalid';
}

function isCacheReloadRequest(request: Request): boolean {
  const cc = request.headers.get('Cache-Control')?.toLowerCase() ?? '';
  if (cc.includes('no-cache') || cc.includes('no-store') || /(?:^|[,\s])max-age=0(?:\s*,|\s*$)/.test(cc)) {
    return true;
  }
  const pragma = request.headers.get('Pragma')?.toLowerCase() ?? '';
  return pragma.includes('no-cache');
}

function corsPreflightResponse(corsPolicy: CorsPolicy, requestOrigin: string | null): Response {
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Cache-Control, Pragma, If-None-Match',
    'Access-Control-Max-Age': '86400',
  });
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  return new Response(null, { status: 204, headers });
}

function jsonErrorResponse(
  status: number,
  error: string,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  return new Response(isHead ? null : JSON.stringify({ error }), { status, headers });
}

async function binaryObjectResponse(
  object: PublicCatalogueObject,
  cacheControl: string,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  isHead: boolean,
): Promise<Response> {
  const headers = new Headers({
    ETag: object.etag,
    'Cache-Control': cacheControl,
    'Access-Control-Expose-Headers': 'Age, ETag, X-Station-Catalogue-Revision',
    Vary: 'Accept-Encoding',
  });
  if (object.customMetadata?.catalogueRevision) {
    headers.set('X-Station-Catalogue-Revision', object.customMetadata.catalogueRevision);
  }
  applyCorsHeaders(headers, corsPolicy, requestOrigin);
  if (object.contentEncoding) headers.set('Content-Encoding', object.contentEncoding);
  if (object.body === null) return new Response(null, { status: 304, headers });
  headers.set('Content-Type', 'application/octet-stream');
  headers.set('Content-Length', String(object.size));
  headers.set('X-Content-Type-Options', 'nosniff');
  const init: ResponseInit = object.contentEncoding
    ? { status: 200, headers, encodeBody: 'manual' }
    : { status: 200, headers };
  if (isHead) {
    await object.body.cancel();
    return new Response(null, init);
  }
  return new Response(object.body, init);
}

async function mapDirectoryResponse(
  deps: WorkerRouterDeps,
  loadHydrated: (context?: StationRequestContext) => Promise<StationCatalogueDocument>,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  mapScope: MapSnapshotScope,
  ifNoneMatch: string | null,
  isHead: boolean,
  context: StationRequestContext,
  options: { readonly forceRevalidate?: boolean; readonly expectedRevision?: string | null } = {},
): Promise<Response> {
  const kind: PublicCatalogueKind = mapScope === 'all' ? 'mapDirectoryAll' : 'mapDirectory';
  let object = await deps.getPublicObject(
    kind,
    ifNoneMatch,
    options.forceRevalidate ? { forceRevalidate: true } : undefined,
  );
  if (
    object &&
    options.expectedRevision &&
    !options.forceRevalidate &&
    object.customMetadata?.catalogueRevision !== options.expectedRevision
  ) {
    if (object.body) await object.body.cancel();
    object = await deps.getPublicObject(kind, null, { forceRevalidate: true });
  }
  if (object) {
    return binaryObjectResponse(object, MAP_DIRECTORY_CACHE_CONTROL, corsPolicy, requestOrigin, isHead);
  }
  // Rollout-safe fallback: if an older R2 manifest lacks prebuilt map-directory.bin.gz,
  // build it on the fly from the hydrated catalogue and gzip with encodeBody: 'manual'.
  let document: StationCatalogueDocument;
  try {
    document = await loadHydrated(context);
  } catch {
    return jsonErrorResponse(503, 'map directory not published', corsPolicy, requestOrigin, isHead);
  }
  const built = buildMapDirectoryForCatalogue(document, mapScope);
  const etag = `"dir-${built.catalogueRevisionHex.slice(0, 16)}"`;
  const compressed = await gzipBytes(built.bytes);
  const matches = Boolean(
    ifNoneMatch &&
    ifNoneMatch.split(',').some(value => value.trim() === '*' || value.trim().replace(/^W\//, '') === etag),
  );
  const fallbackObject: PublicCatalogueObject = {
    etag,
    size: compressed.byteLength,
    contentEncoding: 'gzip',
    body: matches
      ? null
      : new Blob([compressed.buffer.slice(compressed.byteOffset, compressed.byteOffset + compressed.byteLength) as ArrayBuffer]).stream(),
    customMetadata: { catalogueRevision: built.catalogueRevisionHex },
  };
  return binaryObjectResponse(fallbackObject, MAP_DIRECTORY_CACHE_CONTROL, corsPolicy, requestOrigin, isHead);
}

async function mapSnapshotResponse(
  deps: WorkerRouterDeps,
  corsPolicy: CorsPolicy,
  requestOrigin: string | null,
  mapScope: MapSnapshotScope,
  ifNoneMatch: string | null,
  isHead: boolean,
): Promise<Response> {
  const object = deps.getMapSnapshot ? await deps.getMapSnapshot(mapScope, ifNoneMatch) : null;
  if (!object) {
    return jsonErrorResponse(
      503,
      'map snapshot not published',
      corsPolicy,
      requestOrigin,
      isHead,
      { 'Retry-After': '30' },
    );
  }
  return binaryObjectResponse(object, MAP_SNAPSHOT_CACHE_CONTROL, corsPolicy, requestOrigin, isHead);
}
