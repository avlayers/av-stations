import { z } from 'zod';
import {
  capabilitiesSchema,
  directionArcSchema,
  type StationCapabilities,
} from '@azohra/meteo.station';
import { ianaTimeZone, type DirectionArc } from '@azohra/meteo.core';
import {
  bearingDeg,
  createSpatialIndex,
  distanceKm,
  validPosition,
  type Position,
} from '@stations/geography';
import { COUNTRY_CODE_RE, REGION_CODES, type CountryCode, type RegionCode } from '@stations/geography/regions';
import { MAX_ELEVATION_M, MIN_ELEVATION_M, plausibleElevationM } from './elevation.ts';
import type { Landform } from './terrain.ts';
import { LANDFORMS } from './terrain.ts';

/** Compact tile label for constrained UIs (XCTrack). At most 11 characters. */
export const SHORT_NAME_MAX_LENGTH = 11;

export { MAX_ELEVATION_M, MIN_ELEVATION_M, plausibleElevationM };

export const CATALOGUE_SCHEMA_VERSION = 1;

export const STATION_VENDORS = [
  'windnerd',
  'tempest',
  'ecowitt',
  'campbell',
  'openwindmap',
  'holfuy',
  'awc',
  'windsmobi',
  'windspion',
  'windguru',
  'windy',
  'weatherlink',
  'realtime_txt',
  'raws',
  'snotel',
  'avalanche',
  'iem',
  'nws',
  'eccc',
  'ndbc',
  'conagua',
  'cwop',
  'wunderground',
  'synoptic',
  'ambient',
  'climatenet',
  'hydromet_am',
  'wmo_nz',
  'hilltop',
  'ecan',
  'zephyr',
  'custom',
] as const;

export type StationVendor = (typeof STATION_VENDORS)[number];

export const STATION_CATEGORIES = [
  'freeflight',
  'mountain',
  'synoptic',
  'marine',
  'pws',
] as const;

export type StationCategory = (typeof STATION_CATEGORIES)[number];

/**
 * Physical siting of the sensor. Orthogonal to {@link StationCategory}
 * (network / application role). Omit or null when unknown.
 */
export const STATION_PLACES = ['airport', 'mountain'] as const;

export type StationPlace = (typeof STATION_PLACES)[number];

export type StationLocatorValue = string | number | boolean;
export type StationLocator = Readonly<Record<string, StationLocatorValue>>;

export interface AlternateStationSource {
  readonly uid: string;
  readonly vendor: StationVendor;
  readonly nativeId: string;
  readonly locator: StationLocator;
  readonly capabilities: StationCapabilities;
}

export interface StationLaunchContext {
  readonly nearestLaunchSlug: string;
  readonly nearestLaunchName: string;
  readonly distanceKm: number;
  readonly bearingDeg: number;
}

export interface LaunchSite extends Position {
  readonly slug: string;
  readonly name: string;
}

export interface CatalogueStation {
  readonly uid: string;
  readonly vendor: StationVendor;
  readonly nativeId: string;
  readonly name: string;
  /**
   * Optional curated label for constrained UIs. When present, live feeds use it
   * as `Station.name`. At most {@link SHORT_NAME_MAX_LENGTH} characters.
   */
  readonly shortName?: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly elevationM: number | null;
  readonly country: CountryCode | null;
  readonly region: string | null;
  readonly timeZone: string | null;
  readonly pageUrl: string | null;
  readonly capabilities: StationCapabilities;
  readonly samplingWindowSeconds: number | null;
  readonly recommendedPollSeconds: number;
  readonly declaredFavorableDirections?: readonly DirectionArc[] | null;
  readonly category?: StationCategory | null;
  /** Aerodrome when inferred. `mountain` is an override only. */
  readonly place?: StationPlace | null;
  /** DEM landform at 1 km. See `LANDFORMS`. Null until terrain is applied. */
  readonly landform?: Landform | null;
  /** Center elevation minus the mean of the 1 km ring, in metres. */
  readonly tpiM?: number | null;
  readonly aliases?: readonly string[] | null;
  /**
   * Verified alternate upstream routes for the same physical instrument.
   * Present only in hydrated server catalogues; stripped from all public outputs.
   */
  readonly alternateSources?: readonly AlternateStationSource[] | null;
  readonly launchContext?: StationLaunchContext | null;
  readonly locator: StationLocator;
}

/** Curated per-station fields applied after crawl merge. */
export interface StationOverride {
  readonly shortName?: string;
  readonly place?: StationPlace;
  readonly elevationM?: number;
  readonly region?: string;
  readonly latitude?: number;
  readonly longitude?: number;
}

export interface StationOverridesDocument {
  readonly schemaVersion: 1;
  readonly stations: Readonly<Record<string, StationOverride>>;
}

export interface ApplyStationOverridesOptions {
  /** Called for each override key that matches no catalogue station (uid or alias). */
  readonly onUnmatched?: (uid: string) => void;
  /** Called when several alias keys match the same station with disagreeing values. */
  readonly onConflict?: (uid: string, matchedKeys: readonly string[]) => void;
}

export interface StationRelocation {
  readonly uid: string;
  readonly previousLatitude: number;
  readonly previousLongitude: number;
  readonly latitude: number;
  readonly longitude: number;
  readonly distanceKm: number;
}

export interface StationCatalogueDocument {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly regions: readonly RegionCode[];
  readonly stations: readonly CatalogueStation[];
}

export function isStationVendor(value: unknown): value is StationVendor {
  return typeof value === 'string' && (STATION_VENDORS as readonly string[]).includes(value);
}

export function isStationCategory(value: unknown): value is StationCategory {
  return typeof value === 'string' && (STATION_CATEGORIES as readonly string[]).includes(value);
}

export function isStationPlace(value: unknown): value is StationPlace {
  return typeof value === 'string' && (STATION_PLACES as readonly string[]).includes(value);
}

const AIRPORT_NAME_RE = /\b(?:airport|airfield|airstrip)\b/i;

/**
 * Infer an aerodrome when the network or the name says so. Does not assign
 * `mountain`. Terrain class is a DEM landform, not an elevation cutoff.
 */
export function defaultPlaceForStation(
  station: Pick<CatalogueStation, 'vendor' | 'name' | 'locator'>,
): StationPlace | null {
  const network =
    typeof station.locator.network === 'string' ? station.locator.network : '';
  const iemAsos =
    station.vendor === 'iem' &&
    network.length > 0 &&
    !network.endsWith('_DCP') &&
    !network.endsWith('_RWIS') &&
    network !== 'USCRN';
  if (
    station.vendor === 'awc' ||
    iemAsos ||
    AIRPORT_NAME_RE.test(station.name)
  ) {
    return 'airport';
  }
  return null;
}

export function defaultCategoryForVendor(vendor: StationVendor): StationCategory {
  switch (vendor) {
    case 'windnerd':
    case 'openwindmap':
    case 'holfuy':
    case 'windsmobi':
    case 'windspion':
    case 'windguru':
    case 'campbell':
    case 'realtime_txt':
      return 'freeflight';
    case 'raws':
    case 'snotel':
    case 'avalanche':
      return 'mountain';
    case 'ndbc':
      return 'marine';
    case 'awc':
    case 'iem':
    case 'nws':
    case 'eccc':
    case 'conagua':
    case 'hydromet_am':
    case 'wmo_nz':
    case 'hilltop':
    case 'ecan':
    case 'synoptic':
      return 'synoptic';
    case 'tempest':
    case 'ecowitt':
    case 'weatherlink':
    case 'windy':
    case 'cwop':
    case 'wunderground':
    case 'ambient':
    case 'climatenet':
    case 'zephyr':
    case 'custom':
      return 'pws';
  }
}

export function formatStationUid(vendor: StationVendor, nativeId: string | number): string {
  const cleaned = String(nativeId).trim();
  if (!cleaned) throw new Error(`nativeId for vendor "${vendor}" must not be empty`);
  return `${vendor}:${cleaned}`;
}

export function parseStationUid(uid: string): { vendor: StationVendor; nativeId: string } | null {
  const colon = uid.indexOf(':');
  if (colon <= 0 || colon === uid.length - 1) return null;
  const vendor = uid.slice(0, colon);
  const nativeId = uid.slice(colon + 1).trim();
  if (!isStationVendor(vendor) || !nativeId) return null;
  return { vendor, nativeId };
}

const IANA_TIMEZONE_CACHE_MAX = 1_024;
const ianaTimeZoneCache = new Map<string, boolean>();

function isValidIanaTimeZone(value: string): boolean {
  const cached = ianaTimeZoneCache.get(value);
  if (cached !== undefined) return cached;
  const valid = ianaTimeZone.safeParse(value).success;
  if (ianaTimeZoneCache.size >= IANA_TIMEZONE_CACHE_MAX) {
    const oldest = ianaTimeZoneCache.keys().next().value;
    if (oldest !== undefined) ianaTimeZoneCache.delete(oldest);
  }
  ianaTimeZoneCache.set(value, valid);
  return valid;
}

const cachedIanaTimeZoneSchema = z.string().refine(isValidIanaTimeZone, {
  message: 'not an IANA time zone',
});

/** Normalizes antimeridian `+180` to `-180` to match `@azohra/meteo.core` `[-180, 180)`. */
export function normalizeBoundaryLongitude(longitude: number): number {
  return longitude === 180 ? -180 : longitude;
}

/** Returns a trimmed IANA time zone identifier, or `null` when absent/invalid. */
export function validIanaTimeZone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return isValidIanaTimeZone(trimmed) ? trimmed : null;
}

const isoTimestampSchema = z.iso.datetime({ offset: true });

const locatorValueSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

export const alternateStationSourceSchema: z.ZodType<AlternateStationSource> = z
  .object({
    uid: z.string().min(3),
    vendor: z.enum(STATION_VENDORS),
    nativeId: z.string().trim().min(1),
    locator: z.record(z.string(), locatorValueSchema),
    capabilities: capabilitiesSchema,
  })
  .refine(source => source.uid === `${source.vendor}:${source.nativeId}`, {
    message: 'alternate source uid must match `${vendor}:${nativeId}`',
    path: ['uid'],
  });

export const stationLaunchContextSchema: z.ZodType<StationLaunchContext> = z.object({
  nearestLaunchSlug: z.string().min(1),
  nearestLaunchName: z.string().min(1),
  distanceKm: z.number().finite().min(0),
  bearingDeg: z.number().finite().min(0).lt(360),
});

const shortNameSchema = z.string().trim().min(1).max(SHORT_NAME_MAX_LENGTH);

export const catalogueStationSchema: z.ZodType<CatalogueStation> = z
  .object({
    uid: z.string().min(3),
    vendor: z.enum(STATION_VENDORS),
    nativeId: z.string().trim().min(1),
    name: z.string().min(1),
    shortName: shortNameSchema.nullish(),
    latitude: z.number().finite().min(-90).max(90),
    longitude: z.number().finite().min(-180).max(180).transform(normalizeBoundaryLongitude),
    elevationM: z.number().finite().min(MIN_ELEVATION_M).max(MAX_ELEVATION_M).nullable(),
    country: z.string().regex(COUNTRY_CODE_RE).nullable(),
    region: z.string().min(1).nullable(),
    timeZone: cachedIanaTimeZoneSchema.nullable(),
    pageUrl: z.string().min(1).nullable(),
    capabilities: capabilitiesSchema,
    samplingWindowSeconds: z.number().finite().positive().nullable(),
    recommendedPollSeconds: z.number().finite().positive(),
    declaredFavorableDirections: z.array(directionArcSchema).nullish(),
    category: z.enum(STATION_CATEGORIES).nullish(),
    place: z.enum(STATION_PLACES).nullish(),
    landform: z.enum(LANDFORMS).nullish(),
    tpiM: z.number().finite().nullable().optional(),
    aliases: z.array(z.string().refine(uid => {
      const parsed = parseStationUid(uid);
      return parsed !== null && uid === `${parsed.vendor}:${parsed.nativeId}`;
    }, { message: 'expected a canonical station UID' })).nullish(),
    alternateSources: z.array(alternateStationSourceSchema).nullish(),
    launchContext: stationLaunchContextSchema.nullish(),
    locator: z.record(z.string(), locatorValueSchema),
  })
  .refine(station => station.uid === `${station.vendor}:${station.nativeId}`, {
    message: 'uid must match `${vendor}:${nativeId}`',
    path: ['uid'],
  })
  .refine(station => !(station.latitude === 0 && station.longitude === 0), {
    message: 'coordinates must not be Null Island (0, 0)',
    path: ['latitude'],
  });

export const stationCatalogueSchema: z.ZodType<StationCatalogueDocument> = z.object({
  schemaVersion: z.literal(CATALOGUE_SCHEMA_VERSION),
  generatedAt: isoTimestampSchema,
  regions: z.array(z.enum(REGION_CODES)),
  stations: z.array(catalogueStationSchema),
});

const stationOverrideSchema: z.ZodType<StationOverride> = z
  .object({
    shortName: shortNameSchema.optional(),
    place: z.enum(STATION_PLACES).optional(),
    elevationM: z.number().finite().min(MIN_ELEVATION_M).max(MAX_ELEVATION_M).optional(),
    region: z.string().min(1).optional(),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).transform(normalizeBoundaryLongitude).optional(),
  })
  .refine(
    override => (override.latitude === undefined) === (override.longitude === undefined),
    { message: 'latitude and longitude must be supplied together' },
  )
  .refine(
    override =>
      override.latitude === undefined ||
      validPosition({ latitude: override.latitude, longitude: override.longitude! }),
    { message: 'latitude and longitude must form a valid position' },
  );

const stationUidKeySchema = z.string().refine(uid => {
  const parsed = parseStationUid(uid);
  return parsed !== null && uid === `${parsed.vendor}:${parsed.nativeId}`;
}, { message: 'expected a canonical station UID' });

export const stationOverridesSchema: z.ZodType<StationOverridesDocument> = z.object({
  schemaVersion: z.literal(1),
  stations: z.record(stationUidKeySchema, stationOverrideSchema),
});

export function parseStationOverrides(value: unknown): StationOverridesDocument {
  return stationOverridesSchema.parse(value) as StationOverridesDocument;
}

function applyOneOverride(
  station: CatalogueStation,
  override: StationOverride,
): CatalogueStation {
  let next: CatalogueStation = station;
  if (override.shortName !== undefined) {
    next = { ...next, shortName: override.shortName };
  }
  if (override.place !== undefined) {
    next = { ...next, place: override.place };
  }
  if (override.elevationM !== undefined && next.elevationM === null) {
    next = { ...next, elevationM: override.elevationM };
  }
  if (override.region !== undefined && next.region === null) {
    next = { ...next, region: override.region };
  }
  // Catalogue stations always carry a position today; fill only if one is invalid.
  if (
    override.latitude !== undefined &&
    override.longitude !== undefined &&
    !validPosition({ latitude: next.latitude, longitude: next.longitude })
  ) {
    next = { ...next, latitude: override.latitude, longitude: override.longitude };
  }
  return next;
}

/**
 * Stamps curated short names, place, and fill-only elevation/region/position
 * onto merged catalogue stations. Direct UID wins over aliases. Unmatched keys
 * and disagreeing alias hits are reported through the optional callbacks.
 */
export function applyStationOverrides(
  stations: readonly CatalogueStation[],
  overrides: StationOverridesDocument,
  options: ApplyStationOverridesOptions = {},
): CatalogueStation[] {
  const usedKeys = new Set<string>();
  const result = stations.map(station => {
    const direct = overrides.stations[station.uid];
    if (direct !== undefined) {
      usedKeys.add(station.uid);
      return applyOneOverride(station, direct);
    }

    const matchedKeys: string[] = [];
    for (const alias of station.aliases ?? []) {
      if (Object.hasOwn(overrides.stations, alias)) matchedKeys.push(alias);
    }
    if (matchedKeys.length === 0) return station;

    const first = overrides.stations[matchedKeys[0]!]!;
    const firstJson = JSON.stringify(first);
    const conflict = matchedKeys.some(
      key => JSON.stringify(overrides.stations[key]) !== firstJson,
    );
    if (conflict) {
      options.onConflict?.(station.uid, matchedKeys);
      return station;
    }
    for (const key of matchedKeys) usedKeys.add(key);
    return applyOneOverride(station, first);
  });

  for (const key of Object.keys(overrides.stations)) {
    if (!usedKeys.has(key)) options.onUnmatched?.(key);
  }
  return result;
}

export function parseCatalogueStation(value: unknown): CatalogueStation | null {
  const parsed = catalogueStationSchema.safeParse(value);
  return parsed.success ? (parsed.data as CatalogueStation) : null;
}

export function parseStationCatalogue(value: unknown): StationCatalogueDocument | null {
  const parsed = stationCatalogueSchema.safeParse(value);
  return parsed.success ? (parsed.data as StationCatalogueDocument) : null;
}

export function parseStationCatalogueJson(json: string): StationCatalogueDocument | null {
  try {
    return parseStationCatalogue(JSON.parse(json));
  } catch {
    return null;
  }
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeAlternateSources(
  primary: CatalogueStation,
  secondary: CatalogueStation,
  sameSite: boolean,
): AlternateStationSource[] | undefined {
  const byUid = new Map<string, AlternateStationSource>();
  const add = (source: AlternateStationSource): void => {
    if (source.uid === primary.uid) return;
    const existing = byUid.get(source.uid);
    if (!existing) {
      byUid.set(source.uid, {
        uid: source.uid,
        vendor: source.vendor,
        nativeId: source.nativeId,
        locator: { ...source.locator },
        capabilities: { ...source.capabilities },
      });
      return;
    }
    byUid.set(source.uid, {
      ...existing,
      locator: { ...existing.locator, ...source.locator },
      capabilities: { ...existing.capabilities, ...source.capabilities },
    });
  };

  if (sameSite) {
    for (const source of secondary.alternateSources ?? []) add(source);
    if (secondary.uid !== primary.uid) {
      add({
        uid: secondary.uid,
        vendor: secondary.vendor,
        nativeId: secondary.nativeId,
        locator: secondary.locator,
        capabilities: secondary.capabilities,
      });
    }
  }
  for (const source of primary.alternateSources ?? []) add(source);

  if (byUid.size === 0) return undefined;
  return [...byUid.values()].sort(compareAlternateStationSources);
}

function mergeTwoStations(
  primary: CatalogueStation,
  secondary: CatalogueStation,
): CatalogueStation {
  const sameSite = distanceKm(primary, secondary) <= 50;
  const aliasSet = new Set<string>([
    ...(primary.aliases ?? []),
    ...(sameSite ? (secondary.aliases ?? []) : []),
  ]);
  if (secondary.uid !== primary.uid) aliasSet.add(secondary.uid);
  aliasSet.delete(primary.uid);
  const aliases = aliasSet.size > 0 ? [...aliasSet].sort(compareAscii) : primary.aliases ?? undefined;
  const alternateSources = mergeAlternateSources(primary, secondary, sameSite);
  const declaredFavorableDirections =
    primary.declaredFavorableDirections ??
    (sameSite ? secondary.declaredFavorableDirections : null) ??
    undefined;
  const launchContext =
    primary.launchContext ?? (sameSite ? secondary.launchContext : null) ?? undefined;
  const category = primary.category ?? secondary.category ?? undefined;
  const place = primary.place ?? secondary.place ?? undefined;
  const shortName = primary.shortName ?? secondary.shortName ?? undefined;

  return {
    ...secondary,
    ...primary,
    elevationM: primary.elevationM ?? (sameSite ? secondary.elevationM : null),
    country: primary.country ?? (sameSite ? secondary.country : null),
    region: primary.region ?? (sameSite ? secondary.region : null),
    timeZone: primary.timeZone ?? (sameSite ? secondary.timeZone : null),
    pageUrl: primary.pageUrl ?? secondary.pageUrl,
    ...(category !== undefined ? { category } : {}),
    ...(place !== undefined ? { place } : {}),
    ...(shortName !== undefined ? { shortName } : {}),
    ...(declaredFavorableDirections !== undefined ? { declaredFavorableDirections } : {}),
    ...(launchContext !== undefined ? { launchContext } : {}),
    ...(aliases !== undefined ? { aliases } : {}),
    ...(alternateSources !== undefined ? { alternateSources } : {}),
    locator: primary.uid === secondary.uid
      ? { ...secondary.locator, ...primary.locator }
      : { ...primary.locator },
  };
}

/**
 * Deduplicates and merges catalogue entries by `uid` (deterministic sort by `uid`),
 * preferring non-null metadata fields from later entries when enriching seeds.
 */
export function mergeCatalogueStations(
  batches: readonly (readonly CatalogueStation[])[],
): CatalogueStation[] {
  const byUid = new Map<string, CatalogueStation>();
  for (const batch of batches) {
    for (const candidate of batch) {
      const existing = byUid.get(candidate.uid);
      if (!existing) {
        byUid.set(candidate.uid, candidate);
        continue;
      }
      byUid.set(candidate.uid, mergeTwoStations(candidate, existing));
    }
  }
  return [...byUid.values()].sort((a, b) => compareAscii(a.uid, b.uid));
}

const VENDOR_PRIORITY: Readonly<Record<StationVendor, number>> = {
  windnerd: 100,
  holfuy: 98,
  openwindmap: 96,
  campbell: 95,
  realtime_txt: 94,
  tempest: 92,
  ecowitt: 90,
  weatherlink: 88,
  windguru: 86,
  raws: 84,
  snotel: 82,
  avalanche: 80,
  ndbc: 78,
  eccc: 76,
  conagua: 74,
  hydromet_am: 73,
  awc: 72,
  wmo_nz: 71,
  hilltop: 70,
  ecan: 69,
  iem: 68,
  nws: 67,
  climatenet: 66,
  cwop: 64,
  windy: 62,
  wunderground: 60,
  synoptic: 58,
  ambient: 56,
  zephyr: 45,
  windsmobi: 40,
  windspion: 35,
  custom: 20,
};

function alternateSourcePriority(
  source: Pick<AlternateStationSource, 'vendor' | 'nativeId'>,
): number {
  if (source.vendor === 'avalanche' && /^mesowest-/i.test(source.nativeId)) {
    return VENDOR_PRIORITY.synoptic - 1;
  }
  return VENDOR_PRIORITY[source.vendor];
}

/** Deterministic failover ordering for alternate sources: highest direct-vendor priority first, then ASCII UID. */
export function compareAlternateStationSources(
  a: Pick<AlternateStationSource, 'uid' | 'vendor' | 'nativeId'>,
  b: Pick<AlternateStationSource, 'uid' | 'vendor' | 'nativeId'>,
): number {
  return alternateSourcePriority(b) - alternateSourcePriority(a) || compareAscii(a.uid, b.uid);
}

function stationPriority(station: CatalogueStation): number {
  return alternateSourcePriority(station);
}

const MAX_DEDUP_ELEVATION_DIFF_M = 150;
const MAX_CO_LOCATED_IDENTITY_KM = 0.05;
const MAX_AIRPORT_IDENTITY_KM = 5;

function elevationsAgree(a: CatalogueStation, b: CatalogueStation): boolean {
  if (a.elevationM === null || b.elevationM === null) return true;
  return Math.abs(a.elevationM - b.elevationM) <= MAX_DEDUP_ELEVATION_DIFF_M;
}

function normalizeCwopCallsign(raw: string): string {
  const id = raw.trim().toUpperCase();
  const aprsShort = /^([CDEFG])(\d{4})$/.exec(id);
  if (aprsShort) return `${aprsShort[1]}W${aprsShort[2]}`;
  return id;
}

interface CanonicalCodeEntry {
  readonly code: string;
  readonly maxDistanceKm: number;
}

function canonicalStationCodes(station: CatalogueStation): CanonicalCodeEntry[] {
  const byCode = new Map<string, number>();
  const add = (code: string, maxDistanceKm: number): void => {
    const existing = byCode.get(code);
    if (existing === undefined || maxDistanceKm > existing) {
      byCode.set(code, maxDistanceKm);
    }
  };

  const nativeUpper = station.nativeId.trim().toUpperCase();
  const aliases = station.aliases ?? [];

  const icao =
    typeof station.locator.icaoId === 'string'
      ? station.locator.icaoId.trim().toUpperCase()
      : null;
  if (icao && /^[A-Z0-9]{4}$/.test(icao)) add(`icao:${icao}`, MAX_AIRPORT_IDENTITY_KM);

  if (
    (station.vendor === 'awc' || station.vendor === 'nws' || station.vendor === 'eccc') &&
    /^[A-Z][A-Z0-9]{3}$/.test(nativeUpper)
  ) {
    add(`icao:${nativeUpper}`, MAX_AIRPORT_IDENTITY_KM);
  }

  if (station.vendor === 'iem') {
    const colon = nativeUpper.indexOf(':');
    const locatorNetwork =
      typeof station.locator.network === 'string' ? station.locator.network.trim().toUpperCase() : '';
    const network = locatorNetwork || (colon > 0 ? nativeUpper.slice(0, colon) : '');
    const id = (
      typeof station.locator.stationId === 'string'
        ? station.locator.stationId
        : colon > 0
          ? nativeUpper.slice(colon + 1)
          : nativeUpper
    )
      .trim()
      .toUpperCase();

    const isAsos = network.length === 0 || /(?:^|_)ASOS$/i.test(network);
    if (isAsos) {
      if (/^[A-Z0-9]{3}$/.test(id) && station.country === 'US') {
        add(`icao:K${id}`, MAX_AIRPORT_IDENTITY_KM);
      } else if (/^[A-Z][A-Z0-9]{3}$/.test(id)) {
        add(`icao:${id}`, MAX_AIRPORT_IDENTITY_KM);
      }
    } else if (/^[A-Z0-9]{5}$/.test(id)) {
      add(`nwsli:${id}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
  }

  if (station.vendor === 'synoptic') {
    const isCwopLike =
      aliases.some(alias => alias.startsWith('cwop:')) ||
      /^(?:A[P-Z]\d{3}|[CDEFG]W?\d{4})$/.test(nativeUpper);

    if (/^[A-Z][A-Z0-9]{3}$/.test(nativeUpper)) {
      add(`icao:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
    if (/^[A-Z0-9]{5}$/.test(nativeUpper) && !isCwopLike) {
      add(`nwsli:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
    const ndbcPref = /^NDBC([A-Z0-9]{5})$/.exec(nativeUpper);
    if (ndbcPref) {
      add(`ndbc:${ndbcPref[1]!}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
    if (/^\d{5}$/.test(nativeUpper)) {
      add(`ndbc:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
    const aprs = /^([CDEFG])W?(\d{4})$/.exec(nativeUpper);
    if (aprs) {
      add(`cwop:${aprs[1]!}W${aprs[2]!}`, MAX_CO_LOCATED_IDENTITY_KM);
    }
    if (isCwopLike) {
      const lead = /^([A-Z0-9]{4,7})(?:\s|$)/.exec(station.name.trim().toUpperCase());
      if (lead) {
        const token = lead[1]!;
        if (/^[CDEFG]W\d{4}$/.test(token) || /^[A-Z]{1,2}\d[A-Z]{1,3}$/.test(token)) {
          add(`cwop:${normalizeCwopCallsign(token)}`, MAX_CO_LOCATED_IDENTITY_KM);
        }
      }
    }
  }

  if (station.vendor === 'cwop' && nativeUpper.length > 0) {
    add(`cwop:${normalizeCwopCallsign(nativeUpper)}`, MAX_CO_LOCATED_IDENTITY_KM);
  }

  if (station.vendor === 'ndbc' && /^[A-Z0-9]{5}$/.test(nativeUpper)) {
    add(`ndbc:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
    add(`nwsli:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
  }

  if (station.vendor === 'raws' && /^[A-Z0-9]{5}$/.test(nativeUpper) && !/^\d{5}$/.test(nativeUpper)) {
    add(`nwsli:${nativeUpper}`, MAX_CO_LOCATED_IDENTITY_KM);
  }

  const nwsId =
    typeof station.locator.nwsId === 'string'
      ? station.locator.nwsId.trim().toUpperCase()
      : null;
  if (nwsId && /^[A-Z0-9]{5}$/.test(nwsId)) add(`nwsli:${nwsId}`, MAX_AIRPORT_IDENTITY_KM);

  const mesoWestId =
    typeof station.locator.mesoWestId === 'string'
      ? station.locator.mesoWestId.trim().toUpperCase()
      : station.vendor === 'synoptic' && station.locator.mnetId === '2'
        ? nativeUpper
        : null;
  if (mesoWestId && /^[A-Z0-9]{4,8}$/.test(mesoWestId)) {
    add(`mesowest:${mesoWestId}`, MAX_AIRPORT_IDENTITY_KM);
  }

  for (const alias of aliases) {
    if (alias.startsWith('synoptic:')) {
      const sid = alias.slice('synoptic:'.length).trim().toUpperCase();
      if (/^[A-Z0-9]{5}$/.test(sid) && !/^(?:A[P-Z]\d{3}|[CDEFG]\d{4})$/.test(sid)) {
        add(`nwsli:${sid}`, MAX_CO_LOCATED_IDENTITY_KM);
      }
      const ndbcPref = /^NDBC([A-Z0-9]{5})$/.exec(sid);
      if (ndbcPref) add(`ndbc:${ndbcPref[1]!}`, MAX_CO_LOCATED_IDENTITY_KM);
    } else if (alias.startsWith('cwop:')) {
      const cid = alias.slice('cwop:'.length).trim().toUpperCase();
      if (cid.length > 0) {
        add(`cwop:${normalizeCwopCallsign(cid)}`, MAX_CO_LOCATED_IDENTITY_KM);
      }
    }
  }

  return [...byCode.entries()].map(([code, maxDistanceKm]) => ({ code, maxDistanceKm }));
}

function normalizeStationName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

/**
 * Cross-network deduplicator that merges identical stations across overlapping feeds
 * (e.g. `awc:KSEA` + `nws:KSEA` + `iem:WA_ASOS:SEA`, `ndbc:45190` + `synoptic:NDBC45190`,
 * `cwop:CW2399` + `synoptic:C2399`, or `holfuy:1652` + `windsmobi:holfuy-1652`),
 * retaining the highest-priority direct provider as primary, recording secondary UIDs in
 * `aliases`, and preserving verified secondary routes in `alternateSources`.
 */
export function deduplicateCatalogueStations(
  stations: readonly CatalogueStation[],
): CatalogueStation[] {
  const uniqueByUid = mergeCatalogueStations([stations]);
  const sorted = [...uniqueByUid].sort(
    (a, b) =>
      stationPriority(b) - stationPriority(a) ||
      compareAscii(a.uid, b.uid),
  );

  // Build identity components before merging so aliases can bridge stations
  // discovered in any order, including two feeds sharing a third-party alias.
  const parents = sorted.map((_station, index) => index);
  const root = (index: number): number => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]!]!;
      index = parents[index]!;
    }
    return index;
  };
  const union = (left: number, right: number): void => {
    const a = root(left);
    const b = root(right);
    parents[Math.max(a, b)] = Math.min(a, b);
  };
  const byIdentity = new Map<string, number[]>();
  const byCanonicalCode = new Map<string, { index: number; maxDistanceKm: number }[]>();
  const byName = new Map<string, number[]>();

  for (let index = 0; index < sorted.length; index += 1) {
    const candidate = sorted[index]!;
    for (const identity of [candidate.uid, ...(candidate.aliases ?? [])]) {
      const matches = byIdentity.get(identity) ?? [];
      for (const previous of matches) {
        const existing = sorted[previous]!;
        if (
          distanceKm(existing, candidate) <= MAX_AIRPORT_IDENTITY_KM &&
          elevationsAgree(existing, candidate)
        ) {
          union(index, previous);
        }
      }
      matches.push(index);
      byIdentity.set(identity, matches);
    }
    for (const entry of canonicalStationCodes(candidate)) {
      const matches = byCanonicalCode.get(entry.code) ?? [];
      for (const previous of matches) {
        const existing = sorted[previous.index]!;
        const limitKm = Math.min(entry.maxDistanceKm, previous.maxDistanceKm);
        if (
          distanceKm(existing, candidate) <= limitKm &&
          elevationsAgree(existing, candidate)
        ) {
          union(index, previous.index);
        }
      }
      matches.push({ index, maxDistanceKm: entry.maxDistanceKm });
      byCanonicalCode.set(entry.code, matches);
    }
    // Compare only equal full names, rather than scanning the entire catalogue.
    const name = normalizeStationName(candidate.name);
    if (name.length >= 4) {
      const matches = byName.get(name) ?? [];
      for (const previous of matches) {
        const existing = sorted[previous]!;
        if (
          existing.vendor !== candidate.vendor &&
          distanceKm(existing, candidate) <= 0.06 &&
          elevationsAgree(existing, candidate)
        ) {
          union(index, previous);
        }
      }
      matches.push(index);
      byName.set(name, matches);
    }
  }

  const merged = new Map<number, CatalogueStation>();
  for (let index = 0; index < sorted.length; index += 1) {
    const identity = root(index);
    const candidate = sorted[index]!;
    const primary = merged.get(identity);
    merged.set(identity, primary ? mergeTwoStations(primary, candidate) : candidate);
  }
  const survivingUids = new Set<string>();
  for (const station of merged.values()) survivingUids.add(station.uid);

  return [...merged.values()]
    .map(station => {
      const category = station.category ?? defaultCategoryForVendor(station.vendor);
      const place = station.place ?? defaultPlaceForStation(station) ?? undefined;
      const filteredAliases = station.aliases?.filter(
        alias => alias !== station.uid && !survivingUids.has(alias),
      );
      const filteredAlternates = station.alternateSources?.filter(
        source => source.uid !== station.uid && !survivingUids.has(source.uid),
      );
      const { aliases: _oldAliases, alternateSources: _oldAlternates, ...rest } = station;
      return {
        ...rest,
        category,
        ...(place !== undefined ? { place } : {}),
        ...(filteredAliases && filteredAliases.length > 0 ? { aliases: filteredAliases } : {}),
        ...(filteredAlternates && filteredAlternates.length > 0
          ? { alternateSources: filteredAlternates }
          : {}),
      };
    })
    .sort((a, b) => compareAscii(a.uid, b.uid));
}

/**
 * Detects stations whose coordinates moved by more than `maxDistanceKm`
 * between a previous catalogue snapshot and a candidate catalogue.
 */
export function detectStationRelocations(
  previous: readonly CatalogueStation[],
  current: readonly CatalogueStation[],
  maxDistanceKm = 50,
): StationRelocation[] {
  if (!Number.isFinite(maxDistanceKm) || maxDistanceKm < 0) {
    throw new RangeError('maxDistanceKm must be a finite, non-negative number');
  }
  const previousByUid = new Map<string, CatalogueStation>();
  for (const station of previous) {
    previousByUid.set(station.uid, station);
  }
  const relocations: StationRelocation[] = [];
  for (const station of current) {
    const prior = previousByUid.get(station.uid);
    if (!prior) continue;
    const movedKm = distanceKm(prior, station);
    if (Number.isFinite(movedKm) && movedKm > maxDistanceKm) {
      relocations.push({
        uid: station.uid,
        previousLatitude: prior.latitude,
        previousLongitude: prior.longitude,
        latitude: station.latitude,
        longitude: station.longitude,
        distanceKm: Math.round(movedKm * 10) / 10,
      });
    }
  }
  return relocations.sort((a, b) => b.distanceKm - a.distanceKm || compareAscii(a.uid, b.uid));
}

/**
 * Attaches `launchContext` (`nearestLaunchSlug`, `nearestLaunchName`, `distanceKm`, `bearingDeg`)
 * to every station within `maxDistanceKm` of a known free-flight launch.
 * Replaces prior contexts; bearing is from the launch to the station.
 */
export function enrichStationsWithLaunches(
  stations: readonly CatalogueStation[],
  launches: readonly LaunchSite[],
  maxDistanceKm = 50,
): CatalogueStation[] {
  if (!Number.isFinite(maxDistanceKm) || maxDistanceKm < 0) {
    throw new RangeError('maxDistanceKm must be a finite, non-negative number');
  }
  const launchIndex = createSpatialIndex(launches, 1);

  return stations.map(station => {
    const nearest = launchIndex.queryRadius(station, maxDistanceKm, 1)[0];
    if (!nearest) return { ...station, launchContext: null };
    const dist = Math.round(nearest.distanceKm * 100) / 100;
    const brg = Math.round(bearingDeg(nearest.item, station)) % 360;
    return {
      ...station,
      launchContext: {
        nearestLaunchSlug: nearest.item.slug,
        nearestLaunchName: nearest.item.name,
        distanceKm: dist,
        bearingDeg: brg,
      },
    };
  });
}
