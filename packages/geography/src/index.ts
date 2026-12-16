/** Longitude is east-positive; bounds crossing the date line have west > east. */
export interface Position {
  readonly latitude: number;
  readonly longitude: number;
}

export type Bounds = readonly [west: number, south: number, east: number, north: number];

export type Coverage =
  | { readonly kind: 'global' }
  | { readonly kind: 'bounds'; readonly bounds: Bounds }
  | { readonly kind: 'union'; readonly areas: readonly Coverage[] };

/** GeoJSON ring vertices are longitude, latitude, then optional extra dimensions. */
export type PolygonRing = readonly (readonly number[])[];
export type PolygonCoordinates = readonly PolygonRing[];

export function validPosition(value: unknown): value is Position {
  if (!value || typeof value !== 'object') return false;
  const point = value as Position;
  return Number.isFinite(point.latitude) && point.latitude >= -90 && point.latitude <= 90
    && Number.isFinite(point.longitude) && point.longitude >= -180 && point.longitude <= 180;
}

export function normalizeLongitude(longitude: number): number {
  return ((longitude + 180) % 360 + 360) % 360 - 180;
}

export function validBounds(value: unknown): value is Bounds {
  if (!Array.isArray(value) || value.length !== 4) return false;
  const bounds = value as unknown as Bounds;
  const [west, south, east, north] = bounds;
  return [west, south, east, north].every(Number.isFinite)
    && west >= -180 && west <= 180 && east >= -180 && east <= 180
    && south >= -90 && north <= 90 && south <= north;
}

export function parseBoundsParam(raw: string | null | undefined): Bounds | null {
  if (!raw) return null;
  const components = raw.split(',').map(part => part.trim());
  if (components.length !== 4 || components.some(part => part.length === 0)) return null;
  const parts = components.map(Number);
  if (parts.length !== 4 || !validBounds(parts)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

export function containsPoint(bounds: Bounds, point: Position): boolean {
  if (!validBounds(bounds) || !validPosition(point)) return false;
  const [west, south, east, north] = bounds;
  if (point.latitude < south || point.latitude > north) return false;
  if (west === -180 && east === 180) return true;
  const contains = (lon: number) => west <= east ? lon >= west && lon <= east : lon >= west || lon <= east;
  return contains(point.longitude) || (Math.abs(point.longitude) === 180 && contains(-point.longitude));
}

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  if (!validBounds(a) || !validBounds(b)) return false;
  if (a[1] > b[3] || b[1] > a[3]) return false;
  const lonSpans = (bounds: Bounds): readonly (readonly [number, number])[] =>
    bounds[0] <= bounds[2] ? [[bounds[0], bounds[2]]] : [[bounds[0], 180], [-180, bounds[2]]];
  for (const [aWest, aEast] of lonSpans(a)) {
    for (const [bWest, bEast] of lonSpans(b)) {
      if (aWest <= bEast && bWest <= aEast) return true;
    }
  }
  const dateLine = { longitude: 180, latitude: Math.max(a[1], b[1]) };
  return containsPoint(a, dateLine) && containsPoint(b, dateLine);
}

export function coversPoint(coverage: Coverage, point: Position): boolean {
  if (!validPosition(point)) return false;
  if (coverage.kind === 'global') return true;
  if (coverage.kind === 'bounds') return containsPoint(coverage.bounds, point);
  return coverage.areas.some(area => coversPoint(area, point));
}

/** Great-circle distance in kilometres on a mean-radius sphere. */
export function distanceKm(a: Position, b: Position): number {
  if (!validPosition(a) || !validPosition(b)) return NaN;
  const r = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * r;
  const dLon = normalizeLongitude(b.longitude - a.longitude) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/** Initial forward azimuth in degrees [0, 360) from `a` to `b` on a sphere. */
export function bearingDeg(a: Position, b: Position): number {
  if (!validPosition(a) || !validPosition(b)) return NaN;
  const r = Math.PI / 180;
  const lat1 = a.latitude * r;
  const lat2 = b.latitude * r;
  const dLon = normalizeLongitude(b.longitude - a.longitude) * r;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Splits a bounding box into uniform tiles of at most `latStepDeg` by `lonStepDeg`. */
export function tileBounds(bounds: Bounds, latStepDeg: number, lonStepDeg: number): Bounds[] {
  if (!validBounds(bounds) || !Number.isFinite(latStepDeg) || latStepDeg <= 0 || !Number.isFinite(lonStepDeg) || lonStepDeg <= 0) {
    return [];
  }
  const [west, south, east, north] = bounds;
  const spans: readonly (readonly [number, number])[] = west > east
    ? [[west, 180], [-180, east]]
    : [[west, east]];
  const rows = Math.ceil((north - south) / latStepDeg);
  const columns = spans.map(([start, end]) => Math.ceil((end - start) / lonStepDeg));
  const count = rows * columns.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(count) || count > 1_000_000) {
    throw new RangeError('tileBounds would create more than 1,000,000 tiles');
  }
  const tiles: Bounds[] = [];
  for (let span = 0; span < spans.length; span += 1) {
    const [start, end] = spans[span]!;
    for (let row = 0; row < rows; row += 1) {
      const tileSouth = south + row * latStepDeg;
      const tileNorth = Math.min(north, south + (row + 1) * latStepDeg);
      if (tileSouth >= tileNorth) continue;
      for (let column = 0; column < columns[span]!; column += 1) {
        const tileWest = start + column * lonStepDeg;
        const tileEast = Math.min(end, start + (column + 1) * lonStepDeg);
        if (tileWest < tileEast) tiles.push([tileWest, tileSouth, tileEast, tileNorth]);
      }
    }
  }
  return tiles;
}

/** Native-cell GeoJSON rings with short edges. Boundaries are covered; hole interiors are not. */
export function containsPolygon(rings: PolygonCoordinates, point: Position): boolean {
  if (!validPosition(point) || !rings.length || rings.some(ring => ring.length < 4
    || ring.some(vertex => vertex.length < 2 || !validPosition({ longitude: vertex[0]!, latitude: vertex[1]! })))) return false;
  const inRing = (ring: PolygonRing): 0 | 1 | 2 => {
    const first = ring[0]!;
    const vertices: [number, number][] = [[first[0]!, first[1]!]];
    for (let i = 1; i < ring.length; i += 1) {
      const prev = vertices[i - 1]!;
      const curr = ring[i]!;
      vertices.push([prev[0] + normalizeLongitude(curr[0]! - prev[0]), curr[1]!]);
    }
    const x = vertices[0]![0] + normalizeLongitude(point.longitude - vertices[0]![0]);
    const y = point.latitude;
    let inside = false;
    for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
      const [ax, ay] = vertices[j]!;
      const [bx, by] = vertices[i]!;
      const dx = bx - ax;
      const dy = by - ay;
      if (Math.abs((x - ax) * dy - (y - ay) * dx) <= 1e-10 * (1 + Math.abs(dx) + Math.abs(dy))
        && x >= Math.min(ax, bx) - 1e-10 && x <= Math.max(ax, bx) + 1e-10
        && y >= Math.min(ay, by) - 1e-10 && y <= Math.max(ay, by) + 1e-10) return 2;
      if ((ay > y) !== (by > y) && x < ax + (y - ay) * dx / dy) inside = !inside;
    }
    return inside ? 1 : 0;
  };
  const outer = inRing(rings[0]!);
  if (outer === 0) return false;
  if (outer === 2) return true;
  for (const hole of rings.slice(1)) {
    const result = inRing(hole);
    if (result === 2) return true;
    if (result === 1) return false;
  }
  return true;
}

export {
  COUNTRY_CODE_RE,
  INITIAL_SCOPE_REGIONS,
  NORTH_AMERICA_REGIONS,
  NZ_CHATHAMS_BOUNDS,
  REGION_CODES,
  REGIONS,
  coverageForRegions,
  inRegion,
  inferCountryCode,
  inferRegionCode,
  isCountryCode,
  isRegionCode,
  regionDescriptor,
} from './regions.ts';
export type { CountryCode, RegionCode, RegionDescriptor } from './regions.ts';

export { createSpatialIndex } from './spatial-index.ts';
export type { NearbyMatch, SpatialIndex } from './spatial-index.ts';
