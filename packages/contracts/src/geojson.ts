import {
  compassDirection,
  freshness,
  type FreshnessStatus,
  type FreshnessThresholds,
  type Station,
  type StationCapabilities,
  type StationFeed,
  type StationMeta,
  type UnavailableReason,
} from '@azohra/meteo.station';
import type { CountryCode } from '@stations/geography/regions';
import {
  defaultCategoryForVendor,
  defaultPlaceForStation,
  parseStationUid,
  type CatalogueStation,
  type StationCategory,
  type StationPlace,
  type StationVendor,
} from './catalogue.ts';
import type { Landform } from './terrain.ts';

/**
 * Pilot-calibrated freshness thresholds for tactical free-flight decisions on launch or in the air:
 * - `freeflight` launch windtalkers: thermal cycles last 3–10 min and gust fronts arrive in 10–15 min.
 *   Readings are `live` up to 4 min (2 min for 30s sonic anemometers), `aging` up to 15 min (7.5 min for 30s),
 *   and `stale` beyond 15 min.
 * - `synoptic`, `pws`, and `marine` valley/coastal stations: `live` up to 10 min, `aging` up to 30 min,
 *   and `stale` beyond 30 min as daytime valley breeze and sea-breeze convergence evolve.
 * - `mountain` telemetry (RAWS / SNOTEL / Avalanche): `live` up to 15 min, `aging` up to 45 min,
 *   and `stale` beyond 45 min regardless of slower satellite/radio transmission schedules.
 */
export function pilotFreshnessThresholds(
  meta: Pick<StationMeta, 'recommendedPollSeconds'>,
  category: StationCategory = 'freeflight',
): FreshnessThresholds {
  if (category === 'freeflight') {
    const currentForMs = Math.min(
      300_000,
      Math.max(60_000, meta.recommendedPollSeconds * 4 * 1_000),
    );
    const staleAfterMs = Math.min(
      900_000,
      Math.max(450_000, Math.round(currentForMs * 3.75)),
    );
    return { currentForMs, staleAfterMs };
  }
  if (category === 'mountain') {
    return {
      currentForMs: 15 * 60_000,
      staleAfterMs: 45 * 60_000,
    };
  }
  return {
    currentForMs: 10 * 60_000,
    staleAfterMs: 30 * 60_000,
  };
}

/** Observations more than 2 minutes ahead of `servedAt` are rejected as bogus future timestamps. */
export const MAX_FUTURE_SKEW_MS = 2 * 60_000;

export function pilotFreshness(
  input: {
    readonly observedAt: string;
    readonly servedAt: string;
    readonly receivedAtMs: number;
    readonly nowMs: number;
  },
  meta: Pick<StationMeta, 'recommendedPollSeconds'>,
  category: StationCategory = 'freeflight',
): FreshnessStatus {
  const servedMs = Date.parse(input.servedAt);
  const observedMs = Date.parse(input.observedAt);
  if (!Number.isFinite(servedMs) || !Number.isFinite(observedMs)) return 'stale';
  if (servedMs - observedMs < -MAX_FUTURE_SKEW_MS) return 'stale';
  return freshness(input, pilotFreshnessThresholds(meta, category));
}

export interface StationFeatureProperties {
  readonly uid: string;
  readonly vendor: StationVendor | 'unknown';
  readonly category: StationCategory;
  readonly place: StationPlace | null;
  readonly landform: Landform | null;
  readonly tpiM: number | null;
  readonly name: string;
  readonly shortName: string | null;
  readonly sourceLabel: string;
  readonly elevationM: number | null;
  readonly country: CountryCode | null;
  readonly region: string | null;
  readonly pageUrl: string | null;
  readonly nearestLaunchSlug: string | null;
  readonly nearestLaunchDistanceKm: number | null;
  readonly status: 'catalogue' | 'ok' | 'unavailable';
  readonly freshness: FreshnessStatus | null;
  readonly unavailableReason: UnavailableReason | null;
  readonly observedAt: string | null;
  readonly windAvgMps: number | null;
  readonly windGustMps: number | null;
  readonly windLullMps: number | null;
  readonly windDirectionDeg: number | null;
  readonly windCompass: string | null;
  readonly temperatureC: number | null;
  readonly relativeHumidityPercent: number | null;
  readonly seaLevelPressureHpa: number | null;
  readonly capabilities: StationCapabilities;
}

export interface StationFeature {
  readonly type: 'Feature';
  readonly id: string;
  readonly geometry: {
    readonly type: 'Point';
    readonly coordinates:
      | readonly [longitude: number, latitude: number]
      | readonly [longitude: number, latitude: number, elevationM: number];
  };
  readonly properties: StationFeatureProperties;
}

export interface CataloguePagination {
  readonly revision: string;
  readonly offset: number;
  readonly limit: number | null;
  readonly total: number;
  readonly nextCursor: string | null;
}

export interface StationFeatureCollection {
  readonly type: 'FeatureCollection';
  readonly generatedAt: string;
  readonly pagination?: CataloguePagination;
  readonly features: readonly StationFeature[];
}

export const DEFAULT_GEOJSON_STREAM_BATCH_SIZE = 250;

export interface CatalogueGeoJsonStreamOptions {
  /** Number of features serialized per stream pull. Defaults to 250. */
  readonly batchSize?: number;
  /** Optional per-station projection applied lazily as each batch is encoded. */
  readonly mapStation?: (station: CatalogueStation) => CatalogueStation;
  /** Optional pagination metadata included on paginated FeatureCollections. */
  readonly pagination?: CataloguePagination;
}

function pointCoordinates(
  longitude: number,
  latitude: number,
  elevationM: number | null,
): StationFeature['geometry']['coordinates'] {
  return elevationM !== null ? [longitude, latitude, elevationM] : [longitude, latitude];
}

export function catalogueStationToGeoJsonFeature(station: CatalogueStation): StationFeature {
  return {
    type: 'Feature',
    id: station.uid,
    geometry: {
      type: 'Point',
      coordinates: pointCoordinates(station.longitude, station.latitude, station.elevationM),
    },
    properties: {
      uid: station.uid,
      vendor: station.vendor,
      category: station.category ?? defaultCategoryForVendor(station.vendor),
      place: station.place ?? defaultPlaceForStation(station),
      name: station.name,
      shortName: station.shortName ?? null,
      sourceLabel: station.vendor,
      elevationM: station.elevationM,
      landform: station.landform ?? null,
      tpiM: station.tpiM ?? null,
      country: station.country,
      region: station.region,
      pageUrl: station.pageUrl,
      nearestLaunchSlug: station.launchContext?.nearestLaunchSlug ?? null,
      nearestLaunchDistanceKm: station.launchContext?.distanceKm ?? null,
      status: 'catalogue',
      freshness: null,
      unavailableReason: null,
      observedAt: null,
      windAvgMps: null,
      windGustMps: null,
      windLullMps: null,
      windDirectionDeg: null,
      windCompass: null,
      temperatureC: null,
      relativeHumidityPercent: null,
      seaLevelPressureHpa: null,
      capabilities: station.capabilities,
    },
  };
}

export function catalogueToGeoJson(
  stations: readonly CatalogueStation[],
  generatedAt = new Date().toISOString(),
): StationFeatureCollection {
  return {
    type: 'FeatureCollection',
    generatedAt,
    features: stations.map(catalogueStationToGeoJsonFeature),
  };
}

/**
 * Serializes a station catalogue to a GeoJSON `FeatureCollection` as a batched
 * `ReadableStream<Uint8Array>`, encoding `batchSize` features per pull so large
 * catalogues never allocate a full `features` array or monolithic JSON string.
 */
export function catalogueToGeoJsonStream(
  stations: Iterable<CatalogueStation>,
  generatedAt = new Date().toISOString(),
  options: CatalogueGeoJsonStreamOptions = {},
): ReadableStream<Uint8Array> {
  const batchSize = options.batchSize ?? DEFAULT_GEOJSON_STREAM_BATCH_SIZE;
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError('batchSize must be a positive safe integer');
  }
  const encoder = new TextEncoder();
  const mapStation = options.mapStation;
  const header = options.pagination
    ? `{"type":"FeatureCollection","generatedAt":${JSON.stringify(generatedAt)},"pagination":${JSON.stringify(options.pagination)},"features":[`
    : `{"type":"FeatureCollection","generatedAt":${JSON.stringify(generatedAt)},"features":[`;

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
        const featureJson = JSON.stringify(catalogueStationToGeoJsonFeature(station));
        if (emittedCount > 0) {
          parts.push(',', featureJson);
        } else {
          parts.push(featureJson);
        }
        emittedCount += 1;
        batchCount += 1;
      }
      if (done) {
        parts.push(']}');
        iterator = null;
      }
      controller.enqueue(encoder.encode(parts.join('')));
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

function stationToFeature(
  station: Station,
  servedAt: string,
  referenceMs: number,
  catalogueEntry?: CatalogueStation,
): StationFeature | null {
  const latitude = station.latitude ?? catalogueEntry?.latitude ?? null;
  const longitude = station.longitude ?? catalogueEntry?.longitude ?? null;
  if (latitude === null || longitude === null) return null;
  const elevationM = station.elevationM ?? catalogueEntry?.elevationM ?? null;
  const parsedUid = parseStationUid(station.id);
  const vendor = catalogueEntry?.vendor ?? parsedUid?.vendor ?? 'unknown';
  const category: StationCategory =
    catalogueEntry?.category ??
    (vendor === 'unknown' ? 'pws' : defaultCategoryForVendor(vendor));
  const place: StationPlace | null = catalogueEntry
    ? (catalogueEntry.place ?? defaultPlaceForStation(catalogueEntry))
    : null;

  if (station.status === 'unavailable') {
    return {
      type: 'Feature',
      id: station.id,
      geometry: {
        type: 'Point',
        coordinates: pointCoordinates(longitude, latitude, elevationM),
      },
      properties: {
        uid: station.id,
        vendor,
        category,
        place,
        name: station.name,
        shortName: catalogueEntry?.shortName ?? null,
        sourceLabel: station.sourceLabel,
        elevationM,
        landform: catalogueEntry?.landform ?? null,
        tpiM: catalogueEntry?.tpiM ?? null,
        country: catalogueEntry?.country ?? null,
        region: catalogueEntry?.region ?? null,
        pageUrl: station.pageUrl ?? catalogueEntry?.pageUrl ?? null,
        nearestLaunchSlug: catalogueEntry?.launchContext?.nearestLaunchSlug ?? null,
        nearestLaunchDistanceKm: catalogueEntry?.launchContext?.distanceKm ?? null,
        status: 'unavailable',
        freshness: null,
        unavailableReason: station.reason,
        observedAt: null,
        windAvgMps: null,
        windGustMps: null,
        windLullMps: null,
        windDirectionDeg: null,
        windCompass: null,
        temperatureC: null,
        relativeHumidityPercent: null,
        seaLevelPressureHpa: null,
        capabilities: station.capabilities,
      },
    };
  }

  const { reading } = station;
  const dir = reading.windDirectionDeg;
  const statusFreshness = pilotFreshness(
    {
      observedAt: reading.observedAt,
      servedAt,
      receivedAtMs: referenceMs,
      nowMs: referenceMs,
    },
    station,
    category,
  );

  return {
    type: 'Feature',
    id: station.id,
    geometry: {
      type: 'Point',
      coordinates: pointCoordinates(longitude, latitude, elevationM),
    },
    properties: {
      uid: station.id,
      vendor,
      category,
      place,
      name: station.name,
      shortName: catalogueEntry?.shortName ?? null,
      sourceLabel: station.sourceLabel,
      elevationM,
      landform: catalogueEntry?.landform ?? null,
      tpiM: catalogueEntry?.tpiM ?? null,
      country: catalogueEntry?.country ?? null,
      region: catalogueEntry?.region ?? null,
      pageUrl: station.pageUrl ?? catalogueEntry?.pageUrl ?? null,
      nearestLaunchSlug: catalogueEntry?.launchContext?.nearestLaunchSlug ?? null,
      nearestLaunchDistanceKm: catalogueEntry?.launchContext?.distanceKm ?? null,
      status: 'ok',
      freshness: statusFreshness,
      unavailableReason: null,
      observedAt: reading.observedAt,
      windAvgMps: reading.windAvgMps,
      windGustMps: reading.windGustMps,
      windLullMps: reading.windLullMps,
      windDirectionDeg: dir,
      windCompass: dir === null ? null : compassDirection(dir),
      temperatureC: reading.temperatureC,
      relativeHumidityPercent: reading.conditions?.relativeHumidityPercent ?? null,
      seaLevelPressureHpa: reading.conditions?.seaLevelPressureHpa ?? null,
      capabilities: station.capabilities,
    },
  };
}

export function feedToGeoJson(
  feed: StationFeed,
  catalogueByUid?: ReadonlyMap<string, CatalogueStation>,
): StationFeatureCollection {
  const servedAtMs = Date.parse(feed.servedAt);
  const referenceMs = Number.isFinite(servedAtMs) ? servedAtMs : Date.now();
  const features: StationFeature[] = [];
  for (const station of feed.stations) {
    const feature = stationToFeature(
      station,
      feed.servedAt,
      referenceMs,
      catalogueByUid?.get(station.id),
    );
    if (feature) features.push(feature);
  }
  return {
    type: 'FeatureCollection',
    generatedAt: feed.servedAt,
    features,
  };
}
