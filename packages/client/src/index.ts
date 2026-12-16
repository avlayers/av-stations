import {
  createJsonPoller,
  createStationClimatologyStore,
  createStationCurrentStore,
  createStationFeedStore,
  createStationHistoryStore,
  createStationLiveStore,
  createStationStore,
  subscribeTicker,
  type JsonPoller,
  type JsonPollerOptions,
  type LiveStatus,
  type PollError,
  type PollSeed,
  type PollSnapshot,
  type StationClimatologySnapshot,
  type StationClimatologyStore,
  type StationHistoryQuery,
  type StationHistoryStore,
  type StationLiveSnapshot,
  type StationLiveStore,
  type StationSnapshot,
  type StationStore,
} from '@azohra/meteo.station/client';
import {
  catalogueToGeoJson,
  decodeMapDirectory,
  decodeMapSnapshot,
  defaultCategoryForVendor,
  defaultPlaceForStation,
  feedToGeoJson,
  mapSnapshotMatchesDirectory,
  parseStationCatalogueJson,
  parseStationCurrentJson,
  parseStationFeedJson,
  type CatalogueStation,
  type MapDirectory,
  type MapSnapshot,
  type MapSnapshotScope,
  type StationCatalogueDocument,
  type StationCategory,
  type StationCurrent,
  type StationFeatureCollection,
  type StationFeed,
  type Landform,
  type StationPlace,
  type StationVendor,
} from '@stations/contracts';
import {
  createSpatialIndex,
  distanceKm,
  normalizeLongitude,
  type Bounds,
  type CountryCode,
  type NearbyMatch,
  type Position,
} from '@stations/geography';

export {
  createJsonPoller,
  createStationClimatologyStore,
  createStationCurrentStore,
  createStationFeedStore,
  createStationHistoryStore,
  createStationLiveStore,
  createStationStore,
  subscribeTicker,
};

export type {
  JsonPoller,
  JsonPollerOptions,
  LiveStatus,
  PollError,
  PollSeed,
  PollSnapshot,
  StationClimatologySnapshot,
  StationClimatologyStore,
  StationHistoryQuery,
  StationHistoryStore,
  StationLiveSnapshot,
  StationLiveStore,
  StationSnapshot,
  StationStore,
};

export interface CatalogueQueryFilter {
  readonly countries?: readonly CountryCode[];
  readonly vendors?: readonly StationVendor[];
  readonly categories?: readonly StationCategory[];
  readonly places?: readonly StationPlace[];
  readonly landforms?: readonly Landform[];
  readonly launchSlug?: string;
  readonly maxLaunchDistanceKm?: number;
  readonly limit?: number;
}

export interface CatalogueIndex {
  readonly document: StationCatalogueDocument;
  readonly size: number;
  readonly byUidMap: ReadonlyMap<string, CatalogueStation>;
  all(filter?: CatalogueQueryFilter): CatalogueStation[];
  byUid(uid: string): CatalogueStation | undefined;
  inBounds(bounds: Bounds, filter?: CatalogueQueryFilter): CatalogueStation[];
  near(
    center: Position,
    radiusKm: number,
    filter?: CatalogueQueryFilter,
  ): NearbyMatch<CatalogueStation>[];
  toGeoJson(stations?: readonly CatalogueStation[]): StationFeatureCollection;
}

function hasActiveFilter(filter?: CatalogueQueryFilter): boolean {
  if (!filter) return false;
  return Boolean(
    filter.countries?.length ||
      filter.vendors?.length ||
      filter.categories?.length ||
      filter.places?.length ||
      filter.landforms?.length ||
      filter.launchSlug ||
      filter.maxLaunchDistanceKm !== undefined ||
      filter.limit !== undefined,
  );
}

function applyCatalogueFilter(
  stations: readonly CatalogueStation[],
  filter?: CatalogueQueryFilter,
): CatalogueStation[] {
  if (!hasActiveFilter(filter)) return [...stations];
  const activeFilter = filter!;
  const countrySet = activeFilter.countries?.length
    ? new Set(activeFilter.countries.map(code => code.trim().toUpperCase()))
    : null;
  const vendorSet = activeFilter.vendors?.length ? new Set(activeFilter.vendors) : null;
  const categorySet = activeFilter.categories?.length ? new Set(activeFilter.categories) : null;
  const placeSet = activeFilter.places?.length ? new Set(activeFilter.places) : null;
  const landformSet = activeFilter.landforms?.length ? new Set(activeFilter.landforms) : null;
  let filtered = stations.filter(station => {
    if (countrySet && (station.country === null || !countrySet.has(station.country))) return false;
    if (vendorSet && !vendorSet.has(station.vendor)) return false;
    if (
      categorySet &&
      !categorySet.has(station.category ?? defaultCategoryForVendor(station.vendor))
    ) {
      return false;
    }
    if (placeSet) {
      const place = station.place ?? defaultPlaceForStation(station);
      if (place === null || !placeSet.has(place)) return false;
    }
    if (landformSet && (station.landform === null || station.landform === undefined || !landformSet.has(station.landform))) {
      return false;
    }
    if (
      activeFilter.launchSlug &&
      station.launchContext?.nearestLaunchSlug !== activeFilter.launchSlug
    ) {
      return false;
    }
    if (
      activeFilter.maxLaunchDistanceKm !== undefined &&
      (!station.launchContext ||
        station.launchContext.distanceKm > activeFilter.maxLaunchDistanceKm)
    ) {
      return false;
    }
    return true;
  });
  if (activeFilter.limit !== undefined) {
    filtered =
      Number.isFinite(activeFilter.limit) && activeFilter.limit > 0
        ? filtered.slice(0, Math.floor(activeFilter.limit))
        : [];
  }
  return filtered;
}

export function createCatalogueIndex(document: StationCatalogueDocument): CatalogueIndex {
  const spatial = createSpatialIndex(document.stations, 1);
  const byUidMap = new Map<string, CatalogueStation>();
  for (const station of document.stations) {
    byUidMap.set(station.uid, station);
  }
  // Canonical UIDs win collisions; aliases resolve to the same retained station.
  for (const station of document.stations) {
    for (const alias of station.aliases ?? []) {
      if (!byUidMap.has(alias)) byUidMap.set(alias, station);
    }
  }
  let cachedFullGeoJson: StationFeatureCollection | null = null;

  return {
    document,
    size: document.stations.length,
    byUidMap,
    all(filter?: CatalogueQueryFilter): CatalogueStation[] {
      return applyCatalogueFilter(document.stations, filter);
    },
    byUid(uid: string): CatalogueStation | undefined {
      return byUidMap.get(uid);
    },
    inBounds(bounds: Bounds, filter?: CatalogueQueryFilter): CatalogueStation[] {
      const candidates = applyCatalogueFilter(
        spatial.queryBounds(bounds),
        filter ? { ...filter, limit: undefined } : undefined,
      );
      if (filter?.limit !== undefined) {
        if (!Number.isFinite(filter.limit) || filter.limit <= 0) return [];
        const [west, south, east, north] = bounds;
        const span = east >= west ? east - west : east + 360 - west;
        const center: Position = {
          latitude: (south + north) / 2,
          longitude: normalizeLongitude(west + span / 2),
        };
        return candidates
          .map(station => ({ station, distance: distanceKm(center, station) }))
          .sort(
            (a, b) =>
              a.distance - b.distance ||
              (a.station.uid < b.station.uid ? -1 : a.station.uid > b.station.uid ? 1 : 0),
          )
          .slice(0, Math.floor(filter.limit))
          .map(item => item.station);
      }
      return candidates;
    },
    near(
      center: Position,
      radiusKm: number,
      filter?: CatalogueQueryFilter,
    ): NearbyMatch<CatalogueStation>[] {
      const rawMatches = spatial.queryRadius(center, radiusKm);
      if (!hasActiveFilter(filter)) return rawMatches;
      const selected = new Set(applyCatalogueFilter(rawMatches.map(match => match.item), filter));
      return rawMatches.filter(match => selected.has(match.item));
    },
    toGeoJson(stations: readonly CatalogueStation[] = document.stations): StationFeatureCollection {
      if (stations === document.stations) {
        if (!cachedFullGeoJson) {
          cachedFullGeoJson = catalogueToGeoJson(document.stations, document.generatedAt);
        }
        return cachedFullGeoJson;
      }
      return catalogueToGeoJson(stations, document.generatedAt);
    },
  };
}

export interface SpatialQueryParams {
  /** Single-station UID for `/current`, `/live`, and `/history` routes. */
  readonly station?: string;
  readonly ids?: readonly string[];
  readonly bounds?: Bounds;
  readonly near?: {
    readonly position: Position;
    readonly radiusKm: number;
  };
  readonly countries?: readonly CountryCode[];
  readonly vendors?: readonly StationVendor[];
  readonly categories?: readonly StationCategory[];
  readonly places?: readonly StationPlace[];
  readonly landforms?: readonly Landform[];
  readonly launch?: string;
  readonly limit?: number;
  readonly hours?: number;
  /** `false` sends `history=0`: current readings, no history fetch. */
  readonly history?: boolean;
  /** Catalogue profile, e.g. `live` for the lean wind-only document. */
  readonly profile?: string;
  /** Map directory/snapshot scope (`default` or `all`). */
  readonly scope?: MapSnapshotScope;
  /** Optional 64-hex catalogueRevision digest for cache-busted `/map-directory.bin` refresh. */
  readonly rev?: string;
}

export interface StationsRequestOptions {
  readonly signal?: AbortSignal;
  /** Milliseconds before cancelling the request. Set to 0 to disable the timeout. */
  readonly timeoutMs?: number;
}

export interface StationsClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  /** Default timeout for requests, including response bodies. Defaults to 15 seconds. */
  readonly timeoutMs?: number;
}

export interface StationsClientError {
  readonly kind: 'http' | 'network' | 'parse' | 'aborted' | 'timeout' | 'mismatch' | 'unknown';
  readonly message: string;
  readonly status?: number;
}

export type StationsClientResult<T> =
  | { readonly data: T; readonly error: null }
  | { readonly data: null; readonly error: StationsClientError };

export interface SyncedMapSnapshot {
  readonly directory: MapDirectory;
  readonly snapshot: MapSnapshot;
  readonly directoryRefreshed: boolean;
}

export type StationsApiRoute =
  | 'catalogue'
  | 'feed'
  | 'current'
  | 'live'
  | 'history'
  | 'map-directory.bin'
  | 'map-snapshot.bin';

export interface StationsClient {
  endpointUrl(route: StationsApiRoute, query?: SpatialQueryParams): string;
  loadCatalogue(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationCatalogueDocument | null>;
  loadCatalogueIndex(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<CatalogueIndex | null>;
  loadFeed(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationFeed | null>;
  loadGeoJsonFeed(
    query?: SpatialQueryParams,
    catalogueByUid?: ReadonlyMap<string, CatalogueStation>,
    request?: StationsRequestOptions,
  ): Promise<StationFeatureCollection | null>;
  loadCurrent(uid: string, request?: StationsRequestOptions): Promise<StationCurrent | null>;
  /** Optional for compatibility with custom clients implementing the nullable API. */
  loadCatalogueResult?(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationsClientResult<StationCatalogueDocument>>;
  loadFeedResult?(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationsClientResult<StationFeed>>;
  loadCurrentResult?(uid: string, request?: StationsRequestOptions): Promise<StationsClientResult<StationCurrent>>;
  loadMapDirectory?(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<MapDirectory | null>;
  loadMapSnapshot?(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<MapSnapshot | null>;
  loadMapDirectoryResult?(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<StationsClientResult<MapDirectory>>;
  loadMapSnapshotResult?(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<StationsClientResult<MapSnapshot>>;
  loadSyncedMapSnapshot?(
    currentDirectory: MapDirectory | null,
    scope?: MapSnapshotScope,
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<SyncedMapSnapshot>>;
}

/** Clients created by createStationsClient always expose detailed request results. */
export interface StationsHttpClient extends StationsClient {
  loadCatalogueResult(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationsClientResult<StationCatalogueDocument>>;
  loadFeedResult(query?: SpatialQueryParams, request?: StationsRequestOptions): Promise<StationsClientResult<StationFeed>>;
  loadCurrentResult(uid: string, request?: StationsRequestOptions): Promise<StationsClientResult<StationCurrent>>;
  loadMapDirectory(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<MapDirectory | null>;
  loadMapSnapshot(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<MapSnapshot | null>;
  loadMapDirectoryResult(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<StationsClientResult<MapDirectory>>;
  loadMapSnapshotResult(scope?: MapSnapshotScope, request?: StationsRequestOptions): Promise<StationsClientResult<MapSnapshot>>;
  loadSyncedMapSnapshot(
    currentDirectory: MapDirectory | null,
    scope?: MapSnapshotScope,
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<SyncedMapSnapshot>>;
}

function buildQueryString(query?: SpatialQueryParams): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.station) params.set('station', query.station);
  if (query.ids?.length) params.set('ids', query.ids.join(','));
  if (query.bounds) params.set('bbox', query.bounds.join(','));
  if (query.near) {
    params.set(
      'near',
      `${query.near.position.latitude},${query.near.position.longitude},${query.near.radiusKm}`,
    );
  }
  if (query.countries?.length) params.set('country', query.countries.join(','));
  if (query.vendors?.length) params.set('vendor', query.vendors.join(','));
  if (query.categories?.length) params.set('category', query.categories.join(','));
  if (query.places?.length) params.set('place', query.places.join(','));
  if (query.landforms?.length) params.set('landform', query.landforms.join(','));
  if (query.launch) params.set('launch', query.launch);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.hours !== undefined) params.set('hours', String(query.hours));
  if (query.history === false) params.set('history', '0');
  if (query.profile) params.set('profile', query.profile);
  if (query.scope && query.scope !== 'default') params.set('scope', query.scope);
  if (query.rev) params.set('rev', query.rev);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** Keep the receipt-time freshness anchor honest when an HTTP cache replays a body. */
function accountForCacheAge<T>(data: T, response: Response): T {
  const age = response.headers.get('Age');
  if (!age || !/^\d+$/.test(age) || typeof data !== 'object' || data === null || !('servedAt' in data)) return data;
  if (typeof data.servedAt !== 'string') return data;
  const servedAtMs = Date.parse(data.servedAt) + Number(age) * 1000;
  if (!Number.isFinite(servedAtMs) || Math.abs(servedAtMs) > 8.64e15) return data;
  return { ...data, servedAt: new Date(servedAtMs).toISOString() };
}

export function createStationsClient(options: StationsClientOptions): StationsHttpClient {
  const base = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const defaultTimeoutMs = options.timeoutMs ?? 15_000;
  const validateTimeout = (timeoutMs: number): void => {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError('timeoutMs must be a finite, non-negative number');
    }
  };
  validateTimeout(defaultTimeoutMs);

  const endpointUrl = (
    route: StationsApiRoute,
    query?: SpatialQueryParams,
  ): string => `${base}/${route}${buildQueryString(query)}`;

  async function requestBinary<T>(
    url: string,
    decode: (bytes: Uint8Array) => T,
    request: StationsRequestOptions = {},
    cacheMode?: RequestCache,
  ): Promise<StationsClientResult<T>> {
    const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
    validateTimeout(timeoutMs);
    const controller = new AbortController();
    let cancellation: StationsClientError | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abort = (kind: 'aborted' | 'timeout'): void => {
      if (controller.signal.aborted) return;
      cancellation = {
        kind,
        message: kind === 'timeout' ? 'Station request timed out' : 'Station request was cancelled',
      };
      controller.abort();
    };
    const onExternalAbort = (): void => abort('aborted');
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Station request cancelled'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) onExternalAbort();
    if (timeoutMs > 0) timeout = setTimeout(() => abort('timeout'), timeoutMs);

    const performRequest = async (): Promise<StationsClientResult<T>> => {
      if (controller.signal.aborted) throw new Error('Station request cancelled');
      const headers: Record<string, string> = { Accept: 'application/octet-stream' };
      if (cacheMode === 'reload') {
        headers['Cache-Control'] = 'no-cache';
      }
      const response = await fetchImpl(url, {
        headers,
        signal: controller.signal,
        ...(cacheMode ? { cache: cacheMode } : {}),
      });
      if (!response.ok) {
        return {
          data: null,
          error: { kind: 'http', message: `Station request failed with HTTP ${response.status}`, status: response.status },
        };
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      try {
        return { data: decode(bytes), error: null };
      } catch (error) {
        return {
          data: null,
          error: {
            kind: 'parse',
            message: error instanceof Error ? error.message : 'Station binary response is invalid',
          },
        };
      }
    };

    try {
      return await Promise.race([performRequest(), cancelled]);
    } catch (error) {
      return {
        data: null,
        error: cancellation ?? {
          kind: 'network',
          message: error instanceof Error ? error.message : 'Station request failed',
        },
      };
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onExternalAbort);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }

  async function requestJson<T>(
    url: string,
    parse: (text: string) => T | null,
    request: StationsRequestOptions = {},
  ): Promise<StationsClientResult<T>> {
    const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
    validateTimeout(timeoutMs);
    const controller = new AbortController();
    let cancellation: StationsClientError | null = null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abort = (kind: 'aborted' | 'timeout'): void => {
      if (controller.signal.aborted) return;
      cancellation = {
        kind,
        message: kind === 'timeout' ? 'Station request timed out' : 'Station request was cancelled',
      };
      controller.abort();
    };
    const onExternalAbort = (): void => abort('aborted');
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error('Station request cancelled'));
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) onExternalAbort();
    if (timeoutMs > 0) timeout = setTimeout(() => abort('timeout'), timeoutMs);

    const performRequest = async (): Promise<StationsClientResult<T>> => {
      if (controller.signal.aborted) throw new Error('Station request cancelled');
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          data: null,
          error: { kind: 'http', message: `Station request failed with HTTP ${response.status}`, status: response.status },
        };
      }
      const text = await response.text();
      try {
        const data = parse(text);
        return data === null
          ? { data: null, error: { kind: 'parse', message: 'Station response is not a valid document' } }
          : { data: accountForCacheAge(data, response), error: null };
      } catch {
        return { data: null, error: { kind: 'parse', message: 'Station response is not a valid document' } };
      }
    };

    try {
      // Racing cancellation also bounds injected fetch implementations that ignore AbortSignal.
      return await Promise.race([performRequest(), cancelled]);
    } catch (error) {
      return {
        data: null,
        error: cancellation ?? {
          kind: 'network',
          message: error instanceof Error ? error.message : 'Station request failed',
        },
      };
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      request.signal?.removeEventListener('abort', onExternalAbort);
      controller.signal.removeEventListener('abort', onAbort);
    }
  }

  const loadCatalogueResult = (
    query?: SpatialQueryParams,
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<StationCatalogueDocument>> =>
    requestJson(endpointUrl('catalogue', query), parseStationCatalogueJson, request);
  const loadFeedResult = (
    query?: SpatialQueryParams,
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<StationFeed>> =>
    requestJson(endpointUrl('feed', query), parseStationFeedJson, request);
  const loadCurrentResult = (
    uid: string,
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<StationCurrent>> =>
    requestJson(endpointUrl('current', { station: uid }), parseStationCurrentJson, request);
  const loadMapDirectoryResult = (
    scope: MapSnapshotScope = 'default',
    request?: StationsRequestOptions,
    cacheMode?: RequestCache,
    rev?: string,
  ): Promise<StationsClientResult<MapDirectory>> => {
    const query: SpatialQueryParams | undefined =
      scope === 'default' && !rev
        ? undefined
        : {
            ...(scope !== 'default' ? { scope } : {}),
            ...(rev ? { rev } : {}),
          };
    return requestBinary(
      endpointUrl('map-directory.bin', query),
      decodeMapDirectory,
      request,
      cacheMode,
    );
  };
  const loadMapSnapshotResult = (
    scope: MapSnapshotScope = 'default',
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<MapSnapshot>> =>
    requestBinary(
      endpointUrl('map-snapshot.bin', scope === 'default' ? undefined : { scope }),
      decodeMapSnapshot,
      request,
    );

  async function loadSyncedMapSnapshot(
    currentDirectory: MapDirectory | null,
    scope: MapSnapshotScope = 'default',
    request?: StationsRequestOptions,
  ): Promise<StationsClientResult<SyncedMapSnapshot>> {
    let directory = currentDirectory && currentDirectory.scope === scope ? currentDirectory : null;
    let directoryRefreshed = false;
    if (!directory) {
      const dirResult = await loadMapDirectoryResult(scope, request);
      if (dirResult.error) return dirResult;
      directory = dirResult.data;
      directoryRefreshed = true;
    }
    const snapResult = await loadMapSnapshotResult(scope, request);
    if (snapResult.error) return snapResult;
    if (mapSnapshotMatchesDirectory(directory, snapResult.data)) {
      return { data: { directory, snapshot: snapResult.data, directoryRefreshed }, error: null };
    }
    // Snapshot revision differs from cached directory: refresh map-directory.bin
    // with the target revision + Cache-Control: no-cache / reload so stale edge
    // caches never pin the client to an older directory.
    const refreshedDirResult = await loadMapDirectoryResult(
      scope,
      request,
      'reload',
      snapResult.data.catalogueRevisionHex,
    );
    if (refreshedDirResult.error) return refreshedDirResult;
    if (!mapSnapshotMatchesDirectory(refreshedDirResult.data, snapResult.data)) {
      return {
        data: null,
        error: {
          kind: 'mismatch',
          message:
            `Map snapshot revision (${snapResult.data.catalogueRevisionHex.slice(0, 12)}) ` +
            `does not match refreshed directory revision (${refreshedDirResult.data.catalogueRevisionHex.slice(0, 12)})`,
        },
      };
    }
    return {
      data: {
        directory: refreshedDirResult.data,
        snapshot: snapResult.data,
        directoryRefreshed: true,
      },
      error: null,
    };
  }

  return {
    endpointUrl,
    loadCatalogueResult,
    loadFeedResult,
    loadCurrentResult,
    loadMapDirectoryResult: (scope, request) => loadMapDirectoryResult(scope, request),
    loadMapSnapshotResult,
    loadSyncedMapSnapshot,
    async loadCatalogue(query, request) {
      return (await loadCatalogueResult(query, request)).data;
    },
    async loadCatalogueIndex(query, request) {
      const { data } = await loadCatalogueResult(query, request);
      return data === null ? null : createCatalogueIndex(data);
    },
    async loadFeed(query, request) {
      return (await loadFeedResult(query, request)).data;
    },
    async loadGeoJsonFeed(query, catalogueByUid, request) {
      const { data } = await loadFeedResult(query, request);
      return data === null ? null : feedToGeoJson(data, catalogueByUid);
    },
    async loadCurrent(uid, request) {
      return (await loadCurrentResult(uid, request)).data;
    },
    async loadMapDirectory(scope, request) {
      return (await loadMapDirectoryResult(scope, request)).data;
    },
    async loadMapSnapshot(scope, request) {
      return (await loadMapSnapshotResult(scope, request)).data;
    },
  };
}

export interface ViewportStationSnapshot {
  /** Most recently requested viewport. */
  readonly bounds: Bounds | null;
  /** Viewport belonging to the retained feed and GeoJSON. */
  readonly dataBounds: Bounds | null;
  readonly stale: boolean;
  readonly error: StationsClientError | null;
  readonly feed: StationFeed | null;
  readonly geojson: StationFeatureCollection | null;
  readonly loading: boolean;
  /** Monotonic receipt timestamp from `options.now` (defaults to `performance.now()`). */
  readonly updatedAtMs: number | null;
}

export interface ViewportStationStoreOptions {
  readonly client: StationsClient;
  readonly initialBounds?: Bounds;
  readonly countries?: readonly CountryCode[];
  readonly vendors?: readonly StationVendor[];
  readonly categories?: readonly StationCategory[];
  readonly places?: readonly StationPlace[];
  readonly landforms?: readonly Landform[];
  readonly launch?: string;
  readonly limit?: number;
  /** `false` loads current readings without history. Defaults to the server's history policy. */
  readonly history?: boolean;
  readonly catalogueByUid?: ReadonlyMap<string, CatalogueStation>;
  readonly timeoutMs?: number;
  /** Monotonic clock for `updatedAtMs`. Defaults to `performance.now()`. */
  readonly now?: () => number;
}

export interface ViewportStationStore {
  getSnapshot(): ViewportStationSnapshot;
  setViewport(bounds: Bounds): Promise<ViewportStationSnapshot>;
  refresh(): Promise<ViewportStationSnapshot>;
  subscribe(listener: () => void): () => void;
}

export function createViewportStationStore(
  options: ViewportStationStoreOptions,
): ViewportStationStore {
  const now = options.now ?? (() => performance.now());
  const listeners = new Set<() => void>();
  let snapshot: ViewportStationSnapshot = {
    bounds: options.initialBounds ? [...options.initialBounds] : null,
    dataBounds: null,
    stale: false,
    error: null,
    feed: null,
    geojson: null,
    loading: false,
    updatedAtMs: null,
  };
  let generation = 0;
  let active: {
    bounds: Bounds;
    controller: AbortController;
    promise: Promise<ViewportStationSnapshot>;
  } | null = null;

  const emit = (next: ViewportStationSnapshot): ViewportStationSnapshot => {
    snapshot = next;
    for (const listener of listeners) listener();
    return snapshot;
  };

  function loadForBounds(requestedBounds: Bounds | null): Promise<ViewportStationSnapshot> {
    if (!requestedBounds) return Promise.resolve(snapshot);
    if (active && requestedBounds.every((coordinate, index) => coordinate === active?.bounds[index])) {
      return active.promise;
    }
    const bounds: Bounds = [...requestedBounds];
    const requestGeneration = ++generation;
    active?.controller.abort();
    const controller = new AbortController();
    const promise = Promise.resolve().then(async (): Promise<ViewportStationSnapshot> => {
      if (requestGeneration !== generation) return snapshot;
      const query = {
        bounds,
        countries: options.countries,
        vendors: options.vendors,
        categories: options.categories,
        places: options.places,
        landforms: options.landforms,
        launch: options.launch,
        limit: options.limit,
        history: options.history,
      };
      const request = { signal: controller.signal, timeoutMs: options.timeoutMs };
      let result: StationsClientResult<StationFeed>;
      try {
        if (options.client.loadFeedResult) {
          result = await options.client.loadFeedResult(query, request);
        } else {
          const data = await options.client.loadFeed(query, request);
          result = data === null
            ? { data: null, error: { kind: 'unknown', message: 'Station client returned no feed' } }
            : { data, error: null };
        }
      } catch (error) {
        result = {
          data: null,
          error: { kind: 'unknown', message: error instanceof Error ? error.message : 'Station client failed' },
        };
      }
      if (requestGeneration !== generation) return snapshot;
      active = null;
      if (result.error) {
        return emit({ ...snapshot, bounds, loading: false, stale: snapshot.feed !== null, error: result.error });
      }
      return emit({
        bounds,
        dataBounds: bounds,
        stale: false,
        error: null,
        feed: result.data,
        geojson: feedToGeoJson(result.data, options.catalogueByUid),
        loading: false,
        updatedAtMs: now(),
      });
    });
    active = { bounds, controller, promise };
    emit({ ...snapshot, bounds, loading: true, stale: snapshot.feed !== null, error: null });
    return promise;
  }

  return {
    getSnapshot: () => snapshot,
    setViewport(bounds: Bounds): Promise<ViewportStationSnapshot> {
      return loadForBounds(bounds);
    },
    refresh(): Promise<ViewportStationSnapshot> {
      return loadForBounds(snapshot.bounds);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
