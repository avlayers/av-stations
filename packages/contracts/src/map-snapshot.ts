import {
  CALM_THRESHOLD_MPS,
  normalizeDegrees,
  type FreshnessStatus,
} from '@azohra/meteo.station';
import { validPosition } from '@stations/geography';
import {
  STATION_CATEGORIES,
  STATION_PLACES,
  defaultCategoryForVendor,
  defaultPlaceForStation,
  normalizeBoundaryLongitude,
  plausibleElevationM,
  type CatalogueStation,
  type StationCategory,
  type StationPlace,
} from './catalogue.ts';
import { LANDFORMS, type Landform } from './terrain.ts';

export const MAP_BINARY_FORMAT_VERSION = 1;
export const MAP_REVISION_DIGEST_BYTES = 32;
export const MAP_DIRECTORY_HEADER_BYTES = 52;
export const MAP_SNAPSHOT_HEADER_BYTES = 52;
export const MAP_SNAPSHOT_RECORD_STRIDE = 12;

export const MAP_SCOPES = ['default', 'all'] as const;
export type MapSnapshotScope = (typeof MAP_SCOPES)[number];

/** Null sentinel for Int16 elevationM in `map-directory.bin`. */
export const MAP_ELEVATION_NULL = -32768;
/** Null sentinel for Uint8 0.25 m/s quantized wind speed in `map-snapshot.bin`. */
export const MAP_WIND_NULL = 255;
/** Null sentinel for Uint8 2-degree quantized wind direction in `map-snapshot.bin`. */
export const MAP_DIRECTION_NULL = 255;
/** Null sentinel for Int8 1 °C quantized temperature in `map-snapshot.bin`. */
export const MAP_TEMP_NULL = -128;
/** Null sentinel for Uint16 ageMinutes in `map-snapshot.bin`. */
export const MAP_AGE_MINUTES_NULL = 65535;

export const MAP_TEMP_MIN_C = -60;
export const MAP_TEMP_MAX_C = 60;
export const MAP_WIND_STEP_MPS = 0.25;
export const MAP_WIND_MAX_MPS = 254 * MAP_WIND_STEP_MPS; // 63.5 m/s

const DIRECTORY_MAGIC = new Uint8Array([0x41, 0x56, 0x4d, 0x44]); // 'AVMD'
const SNAPSHOT_MAGIC = new Uint8Array([0x41, 0x56, 0x4d, 0x53]); // 'AVMS'

const DIR_FLAG_IN_CORRIDOR = 1 << 8;
const DIR_FLAG_SONIC = 1 << 9;

const FRESHNESS_TO_CODE: Readonly<Record<FreshnessStatus, number>> = {
  live: 0,
  aging: 1,
  stale: 2,
};

const CODE_TO_FRESHNESS: readonly (FreshnessStatus | null)[] = ['live', 'aging', 'stale', null];

let cachedTextEncoder: TextEncoder | null = null;
let cachedTextDecoder: TextDecoder | null = null;

function getTextEncoder(): TextEncoder {
  cachedTextEncoder ??= new TextEncoder();
  return cachedTextEncoder;
}

function getTextDecoder(): TextDecoder {
  cachedTextDecoder ??= new TextDecoder();
  return cachedTextDecoder;
}

export function isMapSnapshotScope(value: unknown): value is MapSnapshotScope {
  return value === 'default' || value === 'all';
}

function scopeToCode(scope: MapSnapshotScope): number {
  return scope === 'all' ? 1 : 0;
}

function codeToScope(code: number): MapSnapshotScope | null {
  if (code === 0) return 'default';
  if (code === 1) return 'all';
  return null;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Determines whether a live-capable station belongs in the requested map
 * snapshot scope:
 * - `'default'`: launch corridor stations plus all `freeflight`, `mountain`,
 *   `marine`, and `airport` stations globally.
 * - `'all'`: every live-capable station (including flatland PWS / synoptic).
 */
export function isInMapSnapshotScope(
  station: CatalogueStation,
  scope: MapSnapshotScope = 'default',
): boolean {
  if (scope === 'all') return true;
  if (station.launchContext != null) return true;
  const category = station.category ?? defaultCategoryForVendor(station.vendor);
  if (category === 'freeflight' || category === 'mountain' || category === 'marine') {
    return true;
  }
  const place = station.place ?? defaultPlaceForStation(station);
  return place === 'airport';
}

/**
 * Filters, sanitizes coordinates, deduplicates by UID, and sorts stations
 * deterministically by ASCII `uid` so `dirIndex` row indices are stable across
 * build-time directory export and runtime snapshot assembly.
 */
export function selectMapDirectoryStations(
  stations: readonly CatalogueStation[],
  scope: MapSnapshotScope = 'default',
): CatalogueStation[] {
  const byUid = new Map<string, CatalogueStation>();
  for (const station of stations) {
    if (!isInMapSnapshotScope(station, scope)) continue;
    if (!validPosition({ latitude: station.latitude, longitude: station.longitude })) continue;
    if (station.latitude === 0 && station.longitude === 0) continue;
    if (!byUid.has(station.uid)) {
      byUid.set(station.uid, station);
    }
  }
  return [...byUid.values()].sort((a, b) => compareAscii(a.uid, b.uid));
}

// ---------------------------------------------------------------------------
// Synchronous FIPS 180-4 SHA-256 (zero Node dependencies; browser & workerd safe)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(data: Uint8Array): Uint8Array {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const bitLen = data.byteLength * 8;
  const paddedLen = Math.ceil((data.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/**
 * Computes the deterministic 32-byte `catalogueRevision` SHA-256 digest binding
 * `map-directory.bin` and `map-snapshot.bin` to the exact same catalogue
 * revision, scope, and positional `dirIndex` UID ordering.
 */
export function computeMapCatalogueRevision(
  generatedAt: string,
  scope: MapSnapshotScope,
  uids: readonly string[],
): Uint8Array {
  const payload = `av-stations:map-directory:v1\0${scope}\0${generatedAt}\0${uids.join('\0')}`;
  return sha256Bytes(getTextEncoder().encode(payload));
}

export function formatMapRevisionHex(digest: Uint8Array): string {
  if (digest.byteLength !== MAP_REVISION_DIGEST_BYTES) {
    throw new RangeError(`catalogueRevision digest must be ${MAP_REVISION_DIGEST_BYTES} bytes`);
  }
  let hex = '';
  for (let i = 0; i < digest.byteLength; i += 1) {
    hex += digest[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function parseMapRevisionHex(hex: string): Uint8Array | null {
  const trimmed = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) return null;
  const out = new Uint8Array(MAP_REVISION_DIGEST_BYTES);
  for (let i = 0; i < MAP_REVISION_DIGEST_BYTES; i += 1) {
    out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Quantization helpers (preserve absence vs zero per docs/toolkit-contracts.md)
// ---------------------------------------------------------------------------

export function quantizeElevationM(elevationM: number | null): number {
  const clean = plausibleElevationM(elevationM);
  if (clean === null) return MAP_ELEVATION_NULL;
  const rounded = Math.round(clean);
  if (rounded < -32767 || rounded > 32767) return MAP_ELEVATION_NULL;
  return rounded;
}

export function dequantizeElevationM(value: number): number | null {
  if (!Number.isInteger(value) || value === MAP_ELEVATION_NULL || value < -32767 || value > 32767) {
    return null;
  }
  return value;
}

export function quantizeWindMps(mps: number | null): number {
  if (mps === null || !Number.isFinite(mps) || mps < 0) return MAP_WIND_NULL;
  return Math.min(254, Math.round(mps / MAP_WIND_STEP_MPS));
}

export function dequantizeWindMps(quantized: number): number | null {
  if (!Number.isInteger(quantized) || quantized < 0 || quantized >= MAP_WIND_NULL) return null;
  return quantized * MAP_WIND_STEP_MPS;
}

export function quantizeWindDirectionDeg(
  deg: number | null,
  windAvgMps: number | null,
): number {
  if (
    deg === null ||
    !Number.isFinite(deg) ||
    windAvgMps === null ||
    !Number.isFinite(windAvgMps) ||
    windAvgMps < CALM_THRESHOLD_MPS
  ) {
    return MAP_DIRECTION_NULL;
  }
  return Math.round(normalizeDegrees(deg) / 2) % 180;
}

export function dequantizeWindDirectionDeg(quantized: number): number | null {
  if (!Number.isInteger(quantized) || quantized < 0 || quantized >= 180) return null;
  return quantized * 2;
}

export function quantizeTemperatureC(tempC: number | null): number {
  if (tempC === null || !Number.isFinite(tempC)) return MAP_TEMP_NULL;
  const rounded = Math.round(tempC);
  if (rounded < MAP_TEMP_MIN_C || rounded > MAP_TEMP_MAX_C) return MAP_TEMP_NULL;
  return rounded;
}

export function dequantizeTemperatureC(quantized: number): number | null {
  if (
    !Number.isInteger(quantized) ||
    quantized === MAP_TEMP_NULL ||
    quantized < MAP_TEMP_MIN_C ||
    quantized > MAP_TEMP_MAX_C
  ) {
    return null;
  }
  return quantized;
}

export function quantizeAgeMinutes(ageMinutes: number | null): number {
  if (ageMinutes === null || !Number.isFinite(ageMinutes) || ageMinutes < 0) {
    return MAP_AGE_MINUTES_NULL;
  }
  return Math.min(MAP_AGE_MINUTES_NULL - 1, Math.round(ageMinutes));
}

export function dequantizeAgeMinutes(quantized: number): number | null {
  if (!Number.isInteger(quantized) || quantized < 0 || quantized >= MAP_AGE_MINUTES_NULL) {
    return null;
  }
  return quantized;
}

// ---------------------------------------------------------------------------
// Directory bitfield flags
// ---------------------------------------------------------------------------

export interface DecodedMapDirectoryFlags {
  readonly category: StationCategory;
  readonly place: StationPlace | null;
  readonly landform: Landform | null;
  readonly inLaunchCorridor: boolean;
  readonly sonic: boolean;
}

export function encodeMapDirectoryFlags(station: CatalogueStation): number {
  const category = station.category ?? defaultCategoryForVendor(station.vendor);
  const categoryCode = Math.max(0, STATION_CATEGORIES.indexOf(category));
  const place = station.place ?? defaultPlaceForStation(station);
  const placeCode = place === null ? 0 : STATION_PLACES.indexOf(place) + 1;
  const landform = station.landform ?? null;
  const landformCode = landform === null ? 0 : LANDFORMS.indexOf(landform) + 1;

  let bits =
    (categoryCode & 0x07) |
    ((placeCode & 0x03) << 3) |
    ((landformCode & 0x07) << 5);
  if (station.launchContext != null) bits |= DIR_FLAG_IN_CORRIDOR;
  if (station.recommendedPollSeconds <= 30) bits |= DIR_FLAG_SONIC;
  return bits;
}

export function decodeMapDirectoryFlags(bits: number): DecodedMapDirectoryFlags {
  const categoryCode = bits & 0x07;
  const placeCode = (bits >>> 3) & 0x03;
  const landformCode = (bits >>> 5) & 0x07;
  return {
    category: STATION_CATEGORIES[categoryCode] ?? 'pws',
    place: placeCode === 0 ? null : (STATION_PLACES[placeCode - 1] ?? null),
    landform: landformCode === 0 ? null : (LANDFORMS[landformCode - 1] ?? null),
    inLaunchCorridor: (bits & DIR_FLAG_IN_CORRIDOR) !== 0,
    sonic: (bits & DIR_FLAG_SONIC) !== 0,
  };
}

// ---------------------------------------------------------------------------
// Map Directory binary codec
// ---------------------------------------------------------------------------

export interface EncodeMapDirectoryInput {
  readonly scope: MapSnapshotScope;
  readonly generatedAt: string;
  readonly stations: readonly CatalogueStation[];
  /** Optional precomputed revision; computed automatically from `generatedAt`, `scope`, and ordered UIDs when omitted. */
  readonly catalogueRevision?: Uint8Array;
}

export interface MapDirectory {
  readonly version: 1;
  readonly scope: MapSnapshotScope;
  readonly catalogueRevision: Uint8Array;
  readonly catalogueRevisionHex: string;
  readonly generatedAt: string;
  readonly stationCount: number;
  readonly uids: readonly string[];
  readonly shortNames: readonly (string | null)[];
  readonly countries: readonly (string | null)[];
  /** Quantized latitudes (`Math.round(lat * 1e5)`). Divide by `1e5` for degrees. */
  readonly latE5: Int32Array;
  /** Quantized longitudes (`Math.round(lon * 1e5)`). Divide by `1e5` for degrees. */
  readonly lonE5: Int32Array;
  /** Rounded elevation in metres (`-32768` = null). */
  readonly elevationM: Int16Array;
  /** Packed bitfield; decode with `decodeMapDirectoryFlags`. */
  readonly flags: Uint16Array;
}

function encodeStringTable(values: readonly (string | null)[]): Uint8Array {
  const encoded: Uint8Array[] = new Array(values.length);
  let totalBytes = 0;
  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i];
    const bytes = raw ? getTextEncoder().encode(raw) : new Uint8Array(0);
    if (bytes.byteLength > 255) {
      throw new RangeError(`Map directory string exceeds 255 UTF-8 bytes: ${raw?.slice(0, 32)}`);
    }
    encoded[i] = bytes;
    totalBytes += 1 + bytes.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < encoded.length; i += 1) {
    const bytes = encoded[i]!;
    out[offset] = bytes.byteLength;
    offset += 1;
    out.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return out;
}

function decodeStringTable(
  bytes: Uint8Array,
  startOffset: number,
  tableByteLength: number,
  count: number,
  emptyAsNull: boolean,
): (string | null)[] {
  const endOffset = startOffset + tableByteLength;
  if (endOffset > bytes.byteLength) {
    throw new Error('Map directory string table is truncated');
  }
  const out: (string | null)[] = new Array(count);
  let offset = startOffset;
  for (let i = 0; i < count; i += 1) {
    if (offset >= endOffset) {
      throw new Error('Map directory string table ended early');
    }
    const len = bytes[offset]!;
    offset += 1;
    if (offset + len > endOffset) {
      throw new Error('Map directory string entry exceeds table bounds');
    }
    if (len === 0 && emptyAsNull) {
      out[i] = null;
    } else {
      out[i] = getTextDecoder().decode(bytes.subarray(offset, offset + len));
    }
    offset += len;
  }
  if (offset !== endOffset) {
    throw new Error('Map directory string table has unexpected trailing bytes');
  }
  return out;
}

export function encodeMapDirectory(input: EncodeMapDirectoryInput): Uint8Array {
  const generatedAtMs = Date.parse(input.generatedAt);
  if (!Number.isFinite(generatedAtMs)) {
    throw new RangeError(`Invalid generatedAt timestamp: ${input.generatedAt}`);
  }
  const count = input.stations.length;
  const uids = input.stations.map(s => s.uid);
  const shortNames = input.stations.map(s => (s.shortName && s.shortName.trim() ? s.shortName.trim() : null));
  const revision =
    input.catalogueRevision ?? computeMapCatalogueRevision(input.generatedAt, input.scope, uids);
  if (revision.byteLength !== MAP_REVISION_DIGEST_BYTES) {
    throw new RangeError(`catalogueRevision must be ${MAP_REVISION_DIGEST_BYTES} bytes`);
  }

  const uidTable = encodeStringTable(uids);
  const shortNameTable = encodeStringTable(shortNames);

  const fixedBodyBytes = count * (4 + 4 + 2 + 2 + 2);
  const totalBytes =
    MAP_DIRECTORY_HEADER_BYTES +
    fixedBodyBytes +
    4 +
    uidTable.byteLength +
    4 +
    shortNameTable.byteLength;

  const buffer = new ArrayBuffer(totalBytes);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);

  out.set(DIRECTORY_MAGIC, 0);
  view.setUint8(4, MAP_BINARY_FORMAT_VERSION);
  view.setUint8(5, scopeToCode(input.scope));
  view.setUint16(6, 0, true);
  out.set(revision, 8);
  view.setFloat64(40, generatedAtMs, true);
  view.setUint32(48, count, true);

  let offset = MAP_DIRECTORY_HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    view.setInt32(offset + i * 4, Math.round(input.stations[i]!.latitude * 1e5), true);
  }
  offset += count * 4;

  for (let i = 0; i < count; i += 1) {
    const lon = normalizeBoundaryLongitude(input.stations[i]!.longitude);
    view.setInt32(offset + i * 4, Math.round(lon * 1e5), true);
  }
  offset += count * 4;

  for (let i = 0; i < count; i += 1) {
    view.setInt16(offset + i * 2, quantizeElevationM(input.stations[i]!.elevationM), true);
  }
  offset += count * 2;

  for (let i = 0; i < count; i += 1) {
    view.setUint16(offset + i * 2, encodeMapDirectoryFlags(input.stations[i]!), true);
  }
  offset += count * 2;

  for (let i = 0; i < count; i += 1) {
    const country = input.stations[i]!.country;
    if (country && /^[A-Z]{2}$/.test(country)) {
      out[offset + i * 2] = country.charCodeAt(0);
      out[offset + i * 2 + 1] = country.charCodeAt(1);
    } else {
      out[offset + i * 2] = 0;
      out[offset + i * 2 + 1] = 0;
    }
  }
  offset += count * 2;

  view.setUint32(offset, uidTable.byteLength, true);
  offset += 4;
  out.set(uidTable, offset);
  offset += uidTable.byteLength;

  view.setUint32(offset, shortNameTable.byteLength, true);
  offset += 4;
  out.set(shortNameTable, offset);

  return out;
}

export function decodeMapDirectory(bytes: Uint8Array): MapDirectory {
  if (bytes.byteLength < MAP_DIRECTORY_HEADER_BYTES + 8) {
    throw new Error('Map directory payload is too short');
  }
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== DIRECTORY_MAGIC[i]) {
      throw new Error('Invalid map directory magic header');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(4);
  if (version !== MAP_BINARY_FORMAT_VERSION) {
    throw new Error(`Unsupported map directory format version: ${version}`);
  }
  const scope = codeToScope(view.getUint8(5));
  if (!scope) {
    throw new Error(`Unknown map directory scope code: ${view.getUint8(5)}`);
  }
  const catalogueRevision = bytes.slice(8, 8 + MAP_REVISION_DIGEST_BYTES);
  const generatedAtMs = view.getFloat64(40, true);
  if (!Number.isFinite(generatedAtMs)) {
    throw new Error('Map directory has invalid generatedAt timestamp');
  }
  const stationCount = view.getUint32(48, true);
  const fixedBodyBytes = stationCount * (4 + 4 + 2 + 2 + 2);
  if (MAP_DIRECTORY_HEADER_BYTES + fixedBodyBytes + 8 > bytes.byteLength) {
    throw new Error('Map directory payload is truncated');
  }

  let offset = MAP_DIRECTORY_HEADER_BYTES;
  const latE5 = new Int32Array(stationCount);
  for (let i = 0; i < stationCount; i += 1) {
    latE5[i] = view.getInt32(offset + i * 4, true);
  }
  offset += stationCount * 4;

  const lonE5 = new Int32Array(stationCount);
  for (let i = 0; i < stationCount; i += 1) {
    lonE5[i] = view.getInt32(offset + i * 4, true);
  }
  offset += stationCount * 4;

  const elevationM = new Int16Array(stationCount);
  for (let i = 0; i < stationCount; i += 1) {
    elevationM[i] = view.getInt16(offset + i * 2, true);
  }
  offset += stationCount * 2;

  const flags = new Uint16Array(stationCount);
  for (let i = 0; i < stationCount; i += 1) {
    flags[i] = view.getUint16(offset + i * 2, true);
  }
  offset += stationCount * 2;

  const countries: (string | null)[] = new Array(stationCount);
  for (let i = 0; i < stationCount; i += 1) {
    const c0 = bytes[offset + i * 2]!;
    const c1 = bytes[offset + i * 2 + 1]!;
    countries[i] = c0 === 0 && c1 === 0 ? null : String.fromCharCode(c0, c1);
  }
  offset += stationCount * 2;

  const uidTableLen = view.getUint32(offset, true);
  offset += 4;
  const uids = decodeStringTable(bytes, offset, uidTableLen, stationCount, false) as string[];
  offset += uidTableLen;

  if (offset + 4 > bytes.byteLength) {
    throw new Error('Map directory is missing shortName table header');
  }
  const shortNameTableLen = view.getUint32(offset, true);
  offset += 4;
  const shortNames = decodeStringTable(bytes, offset, shortNameTableLen, stationCount, true);
  offset += shortNameTableLen;

  if (offset !== bytes.byteLength) {
    throw new Error('Map directory payload has unexpected trailing bytes');
  }

  return {
    version: 1,
    scope,
    catalogueRevision,
    catalogueRevisionHex: formatMapRevisionHex(catalogueRevision),
    generatedAt: new Date(generatedAtMs).toISOString(),
    stationCount,
    uids,
    shortNames,
    countries,
    latE5,
    lonE5,
    elevationM,
    flags,
  };
}

// ---------------------------------------------------------------------------
// Map Snapshot binary codec
// ---------------------------------------------------------------------------

export interface MapSnapshotRecordInput {
  readonly dirIndex: number;
  readonly windAvgMps: number | null;
  readonly windGustMps: number | null;
  readonly windDirectionDeg: number | null;
  readonly temperatureC: number | null;
  readonly ageMinutes: number | null;
  readonly freshness: FreshnessStatus | null;
}

export interface MapSnapshotRecord {
  readonly dirIndex: number;
  readonly windAvgMps: number | null;
  readonly windGustMps: number | null;
  readonly windDirectionDeg: number | null;
  readonly temperatureC: number | null;
  readonly ageMinutes: number | null;
  readonly freshness: FreshnessStatus | null;
}

export interface EncodeMapSnapshotInput {
  readonly scope: MapSnapshotScope;
  readonly catalogueRevision: Uint8Array;
  readonly generatedAt: string;
  readonly records: readonly MapSnapshotRecordInput[];
}

export interface MapSnapshot {
  readonly version: 1;
  readonly scope: MapSnapshotScope;
  readonly catalogueRevision: Uint8Array;
  readonly catalogueRevisionHex: string;
  readonly generatedAt: string;
  readonly recordCount: number;
  readonly records: readonly MapSnapshotRecord[];
}

export function encodeMapSnapshot(input: EncodeMapSnapshotInput): Uint8Array {
  if (input.catalogueRevision.byteLength !== MAP_REVISION_DIGEST_BYTES) {
    throw new RangeError(`catalogueRevision must be ${MAP_REVISION_DIGEST_BYTES} bytes`);
  }
  const generatedAtMs = Date.parse(input.generatedAt);
  if (!Number.isFinite(generatedAtMs)) {
    throw new RangeError(`Invalid generatedAt timestamp: ${input.generatedAt}`);
  }
  const sorted = [...input.records].sort((a, b) => a.dirIndex - b.dirIndex);
  const count = sorted.length;
  const totalBytes = MAP_SNAPSHOT_HEADER_BYTES + count * MAP_SNAPSHOT_RECORD_STRIDE;

  const buffer = new ArrayBuffer(totalBytes);
  const out = new Uint8Array(buffer);
  const view = new DataView(buffer);

  out.set(SNAPSHOT_MAGIC, 0);
  view.setUint8(4, MAP_BINARY_FORMAT_VERSION);
  view.setUint8(5, scopeToCode(input.scope));
  view.setUint16(6, MAP_SNAPSHOT_RECORD_STRIDE, true);
  out.set(input.catalogueRevision, 8);
  view.setFloat64(40, generatedAtMs, true);
  view.setUint32(48, count, true);

  let offset = MAP_SNAPSHOT_HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    const rec = sorted[i]!;
    if (!Number.isSafeInteger(rec.dirIndex) || rec.dirIndex < 0 || rec.dirIndex > 0xffffffff) {
      throw new RangeError(`Invalid dirIndex: ${rec.dirIndex}`);
    }
    const windAvgQ = quantizeWindMps(rec.windAvgMps);
    const windGustQ = quantizeWindMps(rec.windGustMps);
    const windDirDeg2 = quantizeWindDirectionDeg(rec.windDirectionDeg, rec.windAvgMps);
    const tempCQ = quantizeTemperatureC(rec.temperatureC);
    const ageMin = quantizeAgeMinutes(rec.ageMinutes);
    const freshnessCode = rec.freshness === null ? 3 : (FRESHNESS_TO_CODE[rec.freshness] ?? 3);

    view.setUint32(offset, rec.dirIndex, true);
    view.setUint8(offset + 4, windAvgQ);
    view.setUint8(offset + 5, windGustQ);
    view.setUint8(offset + 6, windDirDeg2);
    view.setInt8(offset + 7, tempCQ);
    view.setUint16(offset + 8, ageMin, true);
    view.setUint8(offset + 10, freshnessCode & 0x03);
    view.setUint8(offset + 11, 0);
    offset += MAP_SNAPSHOT_RECORD_STRIDE;
  }

  return out;
}

export function decodeMapSnapshot(bytes: Uint8Array): MapSnapshot {
  if (bytes.byteLength < MAP_SNAPSHOT_HEADER_BYTES) {
    throw new Error('Map snapshot payload is too short');
  }
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== SNAPSHOT_MAGIC[i]) {
      throw new Error('Invalid map snapshot magic header');
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(4);
  if (version !== MAP_BINARY_FORMAT_VERSION) {
    throw new Error(`Unsupported map snapshot format version: ${version}`);
  }
  const scope = codeToScope(view.getUint8(5));
  if (!scope) {
    throw new Error(`Unknown map snapshot scope code: ${view.getUint8(5)}`);
  }
  const stride = view.getUint16(6, true);
  if (stride !== MAP_SNAPSHOT_RECORD_STRIDE) {
    throw new Error(`Unsupported map snapshot record stride: ${stride}`);
  }
  const catalogueRevision = bytes.slice(8, 8 + MAP_REVISION_DIGEST_BYTES);
  const generatedAtMs = view.getFloat64(40, true);
  if (!Number.isFinite(generatedAtMs)) {
    throw new Error('Map snapshot has invalid generatedAt timestamp');
  }
  const recordCount = view.getUint32(48, true);
  const expectedLength = MAP_SNAPSHOT_HEADER_BYTES + recordCount * stride;
  if (bytes.byteLength !== expectedLength) {
    throw new Error(
      `Map snapshot byte length mismatch (expected ${expectedLength}, got ${bytes.byteLength})`,
    );
  }

  const records: MapSnapshotRecord[] = new Array(recordCount);
  let offset = MAP_SNAPSHOT_HEADER_BYTES;
  for (let i = 0; i < recordCount; i += 1) {
    const dirIndex = view.getUint32(offset, true);
    const windAvgQ = view.getUint8(offset + 4);
    const windGustQ = view.getUint8(offset + 5);
    const windDirDeg2 = view.getUint8(offset + 6);
    const tempCQ = view.getInt8(offset + 7);
    const ageMin = view.getUint16(offset + 8, true);
    const flags = view.getUint8(offset + 10);
    const freshness = CODE_TO_FRESHNESS[flags & 0x03] ?? null;

    records[i] = {
      dirIndex,
      windAvgMps: dequantizeWindMps(windAvgQ),
      windGustMps: dequantizeWindMps(windGustQ),
      windDirectionDeg: dequantizeWindDirectionDeg(windDirDeg2),
      temperatureC: dequantizeTemperatureC(tempCQ),
      ageMinutes: dequantizeAgeMinutes(ageMin),
      freshness,
    };
    offset += stride;
  }

  return {
    version: 1,
    scope,
    catalogueRevision,
    catalogueRevisionHex: formatMapRevisionHex(catalogueRevision),
    generatedAt: new Date(generatedAtMs).toISOString(),
    recordCount,
    records,
  };
}

// ---------------------------------------------------------------------------
// Binary header revision integrity verification
// ---------------------------------------------------------------------------

export class MapRevisionMismatchError extends Error {
  readonly directoryRevision: string;
  readonly snapshotRevision: string;
  readonly directoryScope: MapSnapshotScope;
  readonly snapshotScope: MapSnapshotScope;

  constructor(
    directory: Pick<MapDirectory, 'catalogueRevisionHex' | 'scope'>,
    snapshot: Pick<MapSnapshot, 'catalogueRevisionHex' | 'scope'>,
  ) {
    super(
      `Map snapshot/directory mismatch (directory ${directory.scope}:${directory.catalogueRevisionHex.slice(0, 12)}, ` +
      `snapshot ${snapshot.scope}:${snapshot.catalogueRevisionHex.slice(0, 12)}); refresh map-directory.bin before rendering`,
    );
    this.name = 'MapRevisionMismatchError';
    this.directoryRevision = directory.catalogueRevisionHex;
    this.snapshotRevision = snapshot.catalogueRevisionHex;
    this.directoryScope = directory.scope;
    this.snapshotScope = snapshot.scope;
  }
}

export function mapSnapshotMatchesDirectory(
  directory: Pick<MapDirectory, 'catalogueRevisionHex' | 'scope'>,
  snapshot: Pick<MapSnapshot, 'catalogueRevisionHex' | 'scope'>,
): boolean {
  return (
    directory.scope === snapshot.scope &&
    directory.catalogueRevisionHex === snapshot.catalogueRevisionHex
  );
}

/**
 * Throws {@link MapRevisionMismatchError} when a snapshot does not match the
 * directory's exact `catalogueRevision` digest or `scope`. Clients MUST call
 * this before rendering positional `dirIndex` rows and refresh
 * `map-directory.bin` on mismatch.
 */
export function assertMapSnapshotMatchesDirectory(
  directory: Pick<MapDirectory, 'catalogueRevisionHex' | 'scope'>,
  snapshot: Pick<MapSnapshot, 'catalogueRevisionHex' | 'scope'>,
): void {
  if (!mapSnapshotMatchesDirectory(directory, snapshot)) {
    throw new MapRevisionMismatchError(directory, snapshot);
  }
}
