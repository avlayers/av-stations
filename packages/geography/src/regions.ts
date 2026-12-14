import { coversPoint, validPosition, type Bounds, type Coverage, type Position } from './index.ts';

export const REGION_CODES = ['US', 'CA', 'MX', 'AM', 'NZ'] as const;
export type RegionCode = (typeof REGION_CODES)[number];

/** Uppercase ISO-3166-1 alpha-2 country code (e.g. "US", "CH", "FR", "NZ"). */
export type CountryCode = string;

export const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

export function isCountryCode(value: unknown): value is CountryCode {
  return typeof value === 'string' && COUNTRY_CODE_RE.test(value);
}

export const NORTH_AMERICA_REGIONS: readonly RegionCode[] = ['US', 'CA', 'MX'];
export const INITIAL_SCOPE_REGIONS: readonly RegionCode[] = ['US', 'CA', 'MX', 'AM', 'NZ'];

export interface RegionDescriptor {
  readonly code: RegionCode;
  readonly name: string;
  /** Representative display default; not the time zone of every station in the region. */
  readonly defaultTimeZone: string;
  readonly envelope: Bounds;
  /** Coarse discovery coverage; not a country boundary or proof of attribution. */
  readonly coverage: Coverage;
}

const US_CONUS_BOUNDS: Bounds = [-125.0, 24.39, -66.93, 49.38];
/** Alaska including western Aleutians across the antimeridian (e.g. Shemya/Attu). */
const US_ALASKA_BOUNDS: Bounds = [172.0, 51.21, -129.97, 71.39];
const US_HAWAII_BOUNDS: Bounds = [-160.25, 18.91, -154.80, 22.24];
const US_CARIBBEAN_BOUNDS: Bounds = [-67.95, 17.62, -64.56, 18.52];

/** Mainland North and South Islands (excludes Norfolk Island). */
const NZ_MAINLAND_BOUNDS: Bounds = [165.8, -47.5, 179.2, -33.9];
/** Campbell, Auckland, Antipodes and nearby subantarctic islands. */
const NZ_SUBANTARCTIC_BOUNDS: Bounds = [165.5, -53.0, 179.5, -47.5];
/** Chatham Islands (east of the antimeridian); Pacific/Chatham. */
export const NZ_CHATHAMS_BOUNDS: Bounds = [-177.2, -44.6, -175.8, -43.5];
/** Kermadec Islands (Raoul). */
const NZ_KERMADEC_BOUNDS: Bounds = [-178.6, -31.6, -177.5, -28.9];

export const REGIONS: Readonly<Record<RegionCode, RegionDescriptor>> = {
  US: {
    code: 'US',
    name: 'United States',
    defaultTimeZone: 'America/New_York',
    // west > east: envelope crosses the antimeridian to include western Aleutians.
    envelope: [172.0, 17.62, -64.56, 71.39],
    coverage: {
      kind: 'union',
      areas: [
        { kind: 'bounds', bounds: US_CONUS_BOUNDS },
        { kind: 'bounds', bounds: US_ALASKA_BOUNDS },
        { kind: 'bounds', bounds: US_HAWAII_BOUNDS },
        { kind: 'bounds', bounds: US_CARIBBEAN_BOUNDS },
      ],
    },
  },
  CA: {
    code: 'CA',
    name: 'Canada',
    defaultTimeZone: 'America/Toronto',
    envelope: [-141.0, 41.67, -52.62, 83.11],
    coverage: {
      kind: 'bounds',
      bounds: [-141.0, 41.67, -52.62, 83.11],
    },
  },
  MX: {
    code: 'MX',
    name: 'Mexico',
    defaultTimeZone: 'America/Mexico_City',
    envelope: [-118.45, 14.53, -86.70, 32.72],
    coverage: {
      kind: 'bounds',
      bounds: [-118.45, 14.53, -86.70, 32.72],
    },
  },
  AM: {
    code: 'AM',
    name: 'Armenia',
    defaultTimeZone: 'Asia/Yerevan',
    envelope: [43.44, 38.84, 46.63, 41.30],
    coverage: {
      kind: 'bounds',
      bounds: [43.44, 38.84, 46.63, 41.30],
    },
  },
  NZ: {
    code: 'NZ',
    name: 'New Zealand',
    defaultTimeZone: 'Pacific/Auckland',
    // west > east: envelope crosses the antimeridian (mainland + Chathams/Kermadec).
    envelope: [165.5, -53.0, -175.8, -28.9],
    coverage: {
      kind: 'union',
      areas: [
        { kind: 'bounds', bounds: NZ_MAINLAND_BOUNDS },
        { kind: 'bounds', bounds: NZ_SUBANTARCTIC_BOUNDS },
        { kind: 'bounds', bounds: NZ_CHATHAMS_BOUNDS },
        { kind: 'bounds', bounds: NZ_KERMADEC_BOUNDS },
      ],
    },
  },
};

export function isRegionCode(value: unknown): value is RegionCode {
  return typeof value === 'string' && (REGION_CODES as readonly string[]).includes(value);
}

export function regionDescriptor(code: RegionCode): RegionDescriptor {
  return REGIONS[code];
}

export function coverageForRegions(codes: readonly RegionCode[]): Coverage {
  if (codes.length === 1) return REGIONS[codes[0]!].coverage;
  return {
    kind: 'union',
    areas: codes.map(code => REGIONS[code].coverage),
  };
}

/**
 * Resolves a supported country from trusted upstream or curated metadata.
 * Coordinates alone cannot establish country membership: the regional coverage
 * rectangles are deliberately coarse and overlap neighboring countries.
 * Returns null without a supported explicit country hint or for invalid positions.
 */
export function inferRegionCode(point: Position, declaredCountry?: string | null): RegionCode | null {
  if (!validPosition(point) || (point.latitude === 0 && point.longitude === 0)) return null;
  const normalized = declaredCountry?.trim().toUpperCase();
  if (!isRegionCode(normalized)) return null;
  return coversPoint(REGIONS[normalized].coverage, point) ? normalized : null;
}

/**
 * Resolves a validated ISO-3166-1 alpha-2 country code from trusted upstream or
 * curated metadata. For crawl target regions (`REGION_CODES`), verifies that the
 * coordinates fall inside the region's coarse coverage; for other valid ISO-2
 * codes (e.g. global free-flight stations), preserves the code when the position
 * is valid and non-zero.
 */
export function inferCountryCode(point: Position, declaredCountry?: string | null): CountryCode | null {
  if (!validPosition(point) || (point.latitude === 0 && point.longitude === 0)) return null;
  const normalized = declaredCountry?.trim().toUpperCase();
  if (!isCountryCode(normalized)) return null;
  if (isRegionCode(normalized)) {
    return coversPoint(REGIONS[normalized].coverage, point) ? normalized : null;
  }
  return normalized;
}

export function inRegion(code: RegionCode, point: Position, declaredCountry?: string | null): boolean {
  return inferRegionCode(point, declaredCountry) === code;
}
