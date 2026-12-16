import { CATALOGUE_SCHEMA_VERSION, type MapSnapshotScope, type StationCatalogueDocument } from '@stations/contracts';
import { withDeadline } from './deadline.ts';

/**
 * Catalogue objects published to the R2 bucket by `scripts/export-deploy-catalogue.mjs`.
 *
 * - `hydrated`: the full catalogue with private adapter locators. Loaded into
 *   memory for the API handler and never sent to clients.
 * - `json` / `geojson`: sanitized public documents, streamed verbatim for the
 *   unfiltered `/catalogue` route so the Worker never materialises them.
 * - `live` / `liveGeojson`: the lean wind-only catalogue (JSON and GeoJSON),
 *   streamed pre-gzipped with `Content-Encoding: gzip`.
 * - `mapDirectory` / `mapDirectoryAll`: compact columnar binary directories
 *   for all-zoom map rendering, streamed pre-gzipped with `Content-Encoding: gzip`.
 */
export function catalogueKeys(prefix: string) {
  return {
    hydrated: `${prefix}.hydrated.json`,
    json: `${prefix}.public.json`,
    geojson: `${prefix}.public.geojson`,
    live: `${prefix}.live.json.gz`,
    liveGeojson: `${prefix}.live.geojson.gz`,
    mapDirectory: `${prefix}.map-directory.bin.gz`,
    mapDirectoryAll: `${prefix}.map-directory-all.bin.gz`,
  } as const;
}

export function catalogueManifestKey(prefix: string): string {
  return `${prefix}.manifest.json`;
}

export function mapSnapshotKey(prefix: string, scope: MapSnapshotScope = 'default'): string {
  return `${prefix}/snapshots/map-snapshot${scope === 'all' ? '-all' : ''}.bin.gz`;
}

export function revisionCatalogueKeys(prefix: string, revisionId: string) {
  if (!/^[A-Za-z0-9._-]+$/.test(revisionId) || revisionId === '.' || revisionId === '..') {
    throw new RangeError(`Invalid catalogue revisionId: ${revisionId}`);
  }
  const base = `${prefix}/revisions/${revisionId}`;
  return {
    hydrated: `${base}/stations.hydrated.json`,
    json: `${base}/stations.public.json`,
    geojson: `${base}/stations.public.geojson`,
    live: `${base}/stations.live.json.gz`,
    liveGeojson: `${base}/stations.live.geojson.gz`,
    mapDirectory: `${base}/stations.map-directory.bin.gz`,
    mapDirectoryAll: `${base}/stations.map-directory-all.bin.gz`,
  } as const;
}

export interface CatalogueRevisionKeys {
  readonly hydrated: string;
  readonly json: string;
  readonly geojson: string;
  readonly live: string;
  readonly liveGeojson?: string;
  readonly mapDirectory?: string;
  readonly mapDirectoryAll?: string;
}

export interface CatalogueRevisionPointer {
  readonly revisionId: string;
  readonly generatedAt: string;
  readonly keys: CatalogueRevisionKeys;
  readonly mapDirectoryRevision?: string;
  readonly mapDirectoryAllRevision?: string;
}

export interface CatalogueManifest extends CatalogueRevisionPointer {
  readonly schemaVersion: 1;
  readonly publishedAt: string;
  readonly previous?: CatalogueRevisionPointer | null;
}

export type PublicCatalogueKind =
  | 'json'
  | 'geojson'
  | 'live'
  | 'liveGeojson'
  | 'mapDirectory'
  | 'mapDirectoryAll';

/** Content coding a stored object carries, so the Worker can echo it. */
function contentEncodingForKey(key: string): string | null {
  return key.endsWith('.gz') ? 'gzip' : null;
}

/** The subset of an R2 bucket this Worker uses; `R2Bucket` satisfies it structurally. */
export interface StoredObject {
  readonly httpEtag: string;
  readonly size: number;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

export interface StoredObjectBody extends StoredObject {
  readonly body: ReadableStream<Uint8Array>;
  text(): Promise<string>;
}

export interface CatalogueObjectStore {
  head(key: string): Promise<StoredObject | null>;
  get(key: string, options?: { readonly onlyIf?: Headers }): Promise<StoredObject | StoredObjectBody | null>;
}

export interface WritableSnapshotStore extends CatalogueObjectStore {
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | string,
    options?: {
      readonly httpMetadata?: {
        readonly contentType?: string;
        readonly contentEncoding?: string;
      };
      readonly customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
}

export interface PublicCatalogueObject {
  /** Quoted HTTP entity tag of the stored object. */
  readonly etag: string;
  readonly size: number;
  /** `null` when the caller's `If-None-Match` matched the stored object. */
  readonly body: ReadableStream<Uint8Array> | null;
  /** Stored content coding, `gzip` for pre-compressed objects. */
  readonly contentEncoding: string | null;
  /** Optional R2 custom metadata (e.g. `catalogueRevision`, `generatedAt`). */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** Reads a public catalogue object, honouring `If-None-Match` inside the store. */
export async function getPublicCatalogueObject(
  store: CatalogueObjectStore,
  key: string,
  ifNoneMatch: string | null,
): Promise<PublicCatalogueObject | null> {
  const object = await store.get(
    key,
    ifNoneMatch ? { onlyIf: new Headers({ 'If-None-Match': ifNoneMatch }) } : undefined,
  );
  if (!object) return null;
  return {
    etag: object.httpEtag,
    size: object.size,
    body: 'body' in object ? object.body : null,
    contentEncoding: contentEncodingForKey(key),
    ...(object.customMetadata ? { customMetadata: object.customMetadata } : {}),
  };
}

export interface HydratedCatalogueLoaderOptions {
  readonly store: CatalogueObjectStore;
  readonly key: string | (() => Promise<string> | string);
  /** How long a loaded document is served before its etag is re-checked. Default: 5 minutes. */
  readonly revalidateMs?: number;
  /** Bound each store refresh, including the initial load. Default: 10 seconds. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/** The request owns background work; a cached loader never retains its context. */
export interface BackgroundTasks {
  readonly waitUntil?: (task: Promise<unknown>) => void;
  /** When true, bypasses the in-memory revalidation interval and checks R2 immediately. */
  readonly forceRevalidate?: boolean;
}

interface LoadedCatalogue {
  readonly key: string;
  readonly doc: StationCatalogueDocument;
  readonly etag: string;
  readonly checkedAt: number;
}

/**
 * Loads the hydrated catalogue once per isolate and re-checks its etag every
 * `revalidateMs`, downloading again only when the object changed. Concurrent
 * callers share one in-flight load. After a successful load, a failing refresh
 * keeps serving the previous document; the first load propagates its error.
 */
export function createHydratedCatalogueLoader(
  options: HydratedCatalogueLoaderOptions,
): (context?: BackgroundTasks) => Promise<StationCatalogueDocument> {
  const revalidateMs = options.revalidateMs ?? 300_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isFinite(revalidateMs) || revalidateMs < 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Invalid catalogue cache timings');
  }
  const now = options.now ?? Date.now;
  let loaded: LoadedCatalogue | null = null;
  let pending: Promise<StationCatalogueDocument> | null = null;
  let generation = 0;
  let appliedGeneration = 0;

  async function refresh(): Promise<LoadedCatalogue> {
    const previous = loaded;
    const targetKey = typeof options.key === 'function' ? await options.key() : options.key;
    if (previous && previous.key === targetKey) {
      const head = await options.store.head(targetKey);
      if (head && head.httpEtag === previous.etag) {
        return { ...previous, checkedAt: now() };
      }
    }
    const object = await options.store.get(targetKey);
    if (!object || !('body' in object)) {
      throw new Error(`Hydrated catalogue object is missing: ${targetKey}`);
    }
    const doc = parseHydratedCatalogue(await object.text());
    return { key: targetKey, doc, etag: object.httpEtag, checkedAt: now() };
  }

  function begin(): Promise<StationCatalogueDocument> {
    const myGeneration = ++generation;
    const raw = refresh().then(next => {
      if (myGeneration > appliedGeneration) {
        appliedGeneration = myGeneration;
        loaded = next;
      }
      return loaded ? loaded.doc : next.doc;
    });
    // Ensure a late rejection after timeout cannot surface as an unhandled rejection.
    raw.catch(() => {});
    const run = withDeadline(raw, timeoutMs, 'Catalogue refresh timed out').catch((error: unknown) => {
      if (!loaded) throw error;
      const isTimeout = error instanceof Error && error.message === 'Catalogue refresh timed out';
      if (!isTimeout && myGeneration > appliedGeneration) {
        loaded = { ...loaded, checkedAt: now() };
      }
      return loaded.doc;
    });
    const tracked = run.finally(() => {
      if (pending === tracked) pending = null;
    });
    pending = tracked;
    return tracked;
  }

  return (context = {}) => {
    if (loaded && now() - loaded.checkedAt < revalidateMs) return Promise.resolve(loaded.doc);
    const current = pending ?? begin();
    if (context.waitUntil) {
      context.waitUntil(current);
      if (loaded) return Promise.resolve(loaded.doc);
    }
    return current;
  };
}

export interface RevisionedCatalogueOptions {
  readonly store: CatalogueObjectStore;
  readonly prefix: string;
  /** How long a resolved manifest is cached before its etag is re-checked. Default: 5 minutes. */
  readonly revalidateMs?: number;
  /** Bound each store refresh, including the initial load. Default: 10 seconds. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

interface LoadedManifestKeys {
  readonly keys: CatalogueRevisionKeys;
  readonly mapDirectoryRevision?: string;
  readonly mapDirectoryAllRevision?: string;
  readonly etag: string | null;
  readonly checkedAt: number;
}

/**
 * Resolves the active revision from `${prefix}.manifest.json` (falling back to
 * legacy fixed keys if no manifest has been published yet) so hydrated and
 * public objects always come from one consistent revision.
 */
export function createRevisionedCatalogue(options: RevisionedCatalogueOptions) {
  const revalidateMs = options.revalidateMs ?? 300_000;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isFinite(revalidateMs) || revalidateMs < 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Invalid catalogue cache timings');
  }
  const now = options.now ?? Date.now;
  const manifestKey = catalogueManifestKey(options.prefix);
  const legacyKeys: CatalogueRevisionKeys = catalogueKeys(options.prefix);
  let loaded: LoadedManifestKeys | null = null;
  let pending: Promise<LoadedManifestKeys> | null = null;
  let generation = 0;
  let appliedGeneration = 0;

  async function refreshKeys(): Promise<LoadedManifestKeys> {
    const previous = loaded;
    if (previous) {
      const head = await options.store.head(manifestKey);
      if (!head) {
        return previous.etag === null
          ? { keys: legacyKeys, etag: null, checkedAt: now() }
          : { ...previous, checkedAt: now() };
      }
      if (head.httpEtag === previous.etag) {
        return { ...previous, checkedAt: now() };
      }
    }
    const object = await options.store.get(manifestKey);
    if (!object || !('body' in object)) {
      if (previous && previous.etag !== null) {
        return { ...previous, checkedAt: now() };
      }
      return { keys: legacyKeys, etag: null, checkedAt: now() };
    }
    const manifest = parseCatalogueManifest(await object.text());
    return {
      keys: manifest.keys,
      ...(manifest.mapDirectoryRevision ? { mapDirectoryRevision: manifest.mapDirectoryRevision } : {}),
      ...(manifest.mapDirectoryAllRevision ? { mapDirectoryAllRevision: manifest.mapDirectoryAllRevision } : {}),
      etag: object.httpEtag,
      checkedAt: now(),
    };
  }

  function beginKeys(): Promise<LoadedManifestKeys> {
    const myGeneration = ++generation;
    const raw = refreshKeys().then(next => {
      if (myGeneration > appliedGeneration) {
        appliedGeneration = myGeneration;
        loaded = next;
      }
      return loaded ?? next;
    });
    raw.catch(() => {});
    const run = withDeadline(raw, timeoutMs, 'Catalogue manifest refresh timed out').catch((error: unknown) => {
      if (!loaded) throw error;
      const isTimeout = error instanceof Error && error.message === 'Catalogue manifest refresh timed out';
      if (!isTimeout && myGeneration > appliedGeneration) {
        loaded = { ...loaded, checkedAt: now() };
      }
      return loaded;
    });
    const tracked = run.finally(() => {
      if (pending === tracked) pending = null;
    });
    pending = tracked;
    return tracked;
  }

  function resolveState(context: BackgroundTasks = {}): Promise<LoadedManifestKeys> {
    if (!context.forceRevalidate && loaded && now() - loaded.checkedAt < revalidateMs) {
      return Promise.resolve(loaded);
    }
    const current = pending ?? beginKeys();
    if (!context.forceRevalidate && context.waitUntil) {
      context.waitUntil(current);
      if (loaded) return Promise.resolve(loaded);
    }
    return current;
  }

  function resolveKeys(context: BackgroundTasks = {}): Promise<CatalogueRevisionKeys> {
    return resolveState(context).then(state => state.keys);
  }

  const loadHydrated = createHydratedCatalogueLoader({
    store: options.store,
    key: () => resolveKeys().then(keys => keys.hydrated),
    revalidateMs,
    timeoutMs,
    now,
  });

  async function getPublicObject(
    kind: PublicCatalogueKind,
    ifNoneMatch: string | null,
    context?: BackgroundTasks,
  ): Promise<PublicCatalogueObject | null> {
    const state = await resolveState(context);
    const key = state.keys[kind];
    if (!key) return null;
    const object = await getPublicCatalogueObject(options.store, key, ifNoneMatch);
    if (!object) return null;
    const manifestRevision =
      kind === 'mapDirectory'
        ? state.mapDirectoryRevision
        : kind === 'mapDirectoryAll'
          ? state.mapDirectoryAllRevision
          : undefined;
    if (manifestRevision && !object.customMetadata?.catalogueRevision) {
      return {
        ...object,
        customMetadata: {
          ...object.customMetadata,
          catalogueRevision: manifestRevision,
        },
      };
    }
    return object;
  }

  return { resolveKeys, loadHydrated, getPublicObject };
}

export function parseCatalogueManifest(text: string): CatalogueManifest {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Catalogue manifest must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schemaVersion !== 1 ||
    typeof obj.revisionId !== 'string' || !obj.revisionId ||
    typeof obj.generatedAt !== 'string' || !obj.generatedAt ||
    typeof obj.publishedAt !== 'string' || !obj.publishedAt ||
    typeof obj.keys !== 'object' || obj.keys === null
  ) {
    throw new Error('Catalogue manifest has invalid top-level fields');
  }
  const keys = obj.keys as Record<string, unknown>;
  for (const field of ['hydrated', 'json', 'geojson', 'live'] as const) {
    if (typeof keys[field] !== 'string' || !keys[field]) {
      throw new Error(`Catalogue manifest is missing key "${field}"`);
    }
  }
  for (const optionalField of ['liveGeojson', 'mapDirectory', 'mapDirectoryAll'] as const) {
    if (
      keys[optionalField] !== undefined &&
      (typeof keys[optionalField] !== 'string' || !keys[optionalField])
    ) {
      throw new Error(`Catalogue manifest has invalid key "${optionalField}"`);
    }
  }
  for (const revisionField of ['mapDirectoryRevision', 'mapDirectoryAllRevision'] as const) {
    if (
      obj[revisionField] !== undefined &&
      (typeof obj[revisionField] !== 'string' || !/^[0-9a-f]{64}$/i.test(obj[revisionField]))
    ) {
      throw new Error(`Catalogue manifest has invalid "${revisionField}"`);
    }
  }
  return parsed as CatalogueManifest;
}

/**
 * The artifact is produced from already-validated stations by the export
 * script, so only the document envelope is checked here; a full schema parse
 * of ~40k stations would cost CPU on every cold start.
 */
function parseHydratedCatalogue(text: string): StationCatalogueDocument {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== 'object' || parsed === null ||
    (parsed as { schemaVersion?: unknown }).schemaVersion !== CATALOGUE_SCHEMA_VERSION ||
    typeof (parsed as { generatedAt?: unknown }).generatedAt !== 'string' ||
    !Array.isArray((parsed as { regions?: unknown }).regions) ||
    !Array.isArray((parsed as { stations?: unknown }).stations)
  ) {
    throw new Error('Hydrated catalogue object is not a station catalogue document');
  }
  return parsed as StationCatalogueDocument;
}
