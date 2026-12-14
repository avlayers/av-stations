import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { inflateSync } from 'node:zlib';
import {
  MAX_ELEVATION_M,
  TERRAIN_CONTEXT_RADIUS_M,
  TERRAIN_MAX_DRIFT_KM,
  TERRAIN_RADIUS_M,
  classifyLandform,
  defaultCategoryForVendor,
  terrainRing,
} from '@stations/contracts';
import { distanceKm, normalizeLongitude, validPosition } from '@stations/geography';

const root = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_CATALOGUE_PATH = resolve(root, 'data/catalogue/stations.json');
const DEFAULT_OUT_PATH = resolve(root, 'data/terrain/landforms.json');
const DEFAULT_TILE_ROOT = resolve(root, '.cache/terrarium');
const ZOOM = 9;
const DEFAULT_CONCURRENCY = 8;
/** Terrarium nodata value (`RGB(0, 0, 0)` decodes to `-32768` m). */
export const TERRARIUM_NODATA_M = -32768;
/** Ocean/seafloor bathymetry floor below which Terrarium samples are non-terrestrial. */
const BATHYMETRY_FLOOR_M = -100;

const pointKey = (latitude, longitude) =>
  `${latitude.toFixed(4)},${normalizeLongitude(longitude).toFixed(4)}`;

function tileIndex(latitude, longitude, zoom = ZOOM) {
  const n = 2 ** zoom;
  const lon = normalizeLongitude(longitude);
  const x = Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const latRad = (Math.max(-85, Math.min(85, latitude)) * Math.PI) / 180;
  const y = Math.min(
    n - 1,
    Math.max(
      0,
      Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n),
    ),
  );
  return { x, y };
}

function decodePng(bytes) {
  const png = Buffer.from(bytes);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (!channels || width === 0) throw new Error('unsupported terrain tile');
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[src];
    src += 1;
    const row = y * stride;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? pixels[row + i - channels] : 0;
      const up = y > 0 ? pixels[row - stride + i] : 0;
      const upLeft = y > 0 && i >= channels ? pixels[row - stride + i - channels] : 0;
      let value = raw[src];
      src += 1;
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += Math.floor((left + up) / 2);
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const pa = Math.abs(estimate - left);
        const pb = Math.abs(estimate - up);
        const pc = Math.abs(estimate - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      pixels[row + i] = value & 255;
    }
  }
  return { width, channels, pixels };
}

/**
 * Samples Terrarium RGB elevation in metres. Returns `null` for nodata pixels
 * (`<= -32768` m / `RGB(0, 0, 0)`).
 */
export function sampleElevation(tile, latitude, longitude, zoom = ZOOM) {
  const n = 2 ** zoom;
  const lon = normalizeLongitude(longitude);
  const xFloat = ((lon + 180) / 360) * n;
  const latRad = (Math.max(-85, Math.min(85, latitude)) * Math.PI) / 180;
  const yFloat = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const px = Math.min(255, Math.max(0, Math.floor((xFloat - Math.floor(xFloat)) * 256)));
  const py = Math.min(255, Math.max(0, Math.floor((yFloat - Math.floor(yFloat)) * 256)));
  const index = (py * tile.width + px) * tile.channels;
  const red = tile.pixels[index];
  const green = tile.pixels[index + 1];
  const blue = tile.pixels[index + 2];
  if (red === 0 && green === 0 && blue === 0) return null;
  const elevation = red * 256 + green + blue / 256 - 32768;
  return elevation <= TERRARIUM_NODATA_M ? null : elevation;
}

async function defaultReadTile(x, y, { tileRoot = DEFAULT_TILE_ROOT, zoom = ZOOM } = {}) {
  const path = resolve(tileRoot, String(zoom), String(x), `${y}.png`);
  if (!existsSync(path)) {
    const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${x}/${y}.png`;
    let response;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (response.ok || response.status === 404) break;
      } catch {
        // Retry transient network timeouts
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 400 * (attempt + 1)));
    }
    if (!response?.ok) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  return decodePng(readFileSync(path));
}

function isMarineStation(station) {
  const category = station.category ?? defaultCategoryForVendor(station.vendor);
  return category === 'marine';
}

function isReusableSample(station, sample) {
  if (!sample || typeof sample !== 'object') return false;
  if (typeof sample.landform !== 'string' || !Number.isFinite(sample.tpiM)) return false;
  if (!Number.isFinite(sample.latitude) || !Number.isFinite(sample.longitude)) return false;
  if (sample.elevationM !== undefined && (!Number.isFinite(sample.elevationM) || sample.elevationM < 0)) {
    return false;
  }
  const driftKm = distanceKm(station, { latitude: sample.latitude, longitude: sample.longitude });
  return Number.isFinite(driftKm) && driftKm <= TERRAIN_MAX_DRIFT_KM;
}

/**
 * Annotates terrestrial stations with coordinate-versioned DEM landforms and
 * elevations. Excludes `category === 'marine'` stations, rejects Terrarium
 * nodata (`<= -32768`), and refuses to store negative bathymetry elevations.
 *
 * When `incremental` is true, reuses existing entries whose stored coordinates
 * are within 250 m of the station and only fetches tiles for new/moved stations.
 */
export async function annotateTerrain({
  stations,
  cataloguePath = DEFAULT_CATALOGUE_PATH,
  outPath = DEFAULT_OUT_PATH,
  tileRoot = DEFAULT_TILE_ROOT,
  existingLandforms = null,
  incremental = false,
  writeOutput = true,
  concurrency = DEFAULT_CONCURRENCY,
  readTile = (x, y) => defaultReadTile(x, y, { tileRoot, zoom: ZOOM }),
  log = console.log,
} = {}) {
  const stationList =
    stations ?? JSON.parse(readFileSync(cataloguePath, 'utf8')).stations;

  let priorByUid = existingLandforms;
  if (incremental && priorByUid === null && outPath && existsSync(outPath)) {
    try {
      const parsed = JSON.parse(readFileSync(outPath, 'utf8'));
      if (parsed?.schemaVersion === 1 && parsed.stations && typeof parsed.stations === 'object') {
        priorByUid = parsed.stations;
      }
    } catch {
      priorByUid = {};
    }
  }
  priorByUid ??= {};

  const groups = new Map();
  function place(latitude, longitude) {
    const lon = normalizeLongitude(longitude);
    const { x, y } = tileIndex(latitude, lon);
    const id = `${x}/${y}`;
    let group = groups.get(id);
    if (!group) {
      group = { x, y, points: [] };
      groups.set(id, group);
    }
    const key = pointKey(latitude, lon);
    group.points.push({ key, latitude, longitude: lon });
    return key;
  }

  function ringKeys(latitude, longitude, radiusM) {
    return terrainRing(latitude, longitude, radiusM).map(point =>
      place(point.latitude, point.longitude),
    );
  }

  const classified = {};
  const rings = new Map();
  let reusedCount = 0;
  let skippedMarine = 0;

  for (const station of stationList) {
    if (!validPosition(station) || (station.latitude === 0 && station.longitude === 0)) {
      continue;
    }
    if (isMarineStation(station)) {
      skippedMarine += 1;
      continue;
    }
    if (incremental && isReusableSample(station, priorByUid[station.uid])) {
      classified[station.uid] = priorByUid[station.uid];
      reusedCount += 1;
      continue;
    }
    rings.set(station.uid, {
      latitude: station.latitude,
      longitude: station.longitude,
      near: ringKeys(station.latitude, station.longitude, TERRAIN_RADIUS_M),
      far: ringKeys(station.latitude, station.longitude, TERRAIN_CONTEXT_RADIUS_M),
    });
  }

  const elevations = new Map();
  const tiles = [...groups.values()];
  if (tiles.length > 0) {
    log(`terrain tiles ${tiles.length} (reused ${reusedCount}, skipped marine ${skippedMarine})`);
    let cursor = 0;
    async function worker() {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= tiles.length) return;
        const group = tiles[index];
        const tile = await readTile(group.x, group.y);
        if (!tile) continue;
        for (const point of group.points) {
          const elev = sampleElevation(tile, point.latitude, point.longitude);
          if (elev !== null) elevations.set(point.key, elev);
        }
        if (index > 0 && index % 200 === 0) log(`tiles ${index}/${tiles.length}`);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, tiles.length) }, () => worker()));
  }

  function classifyKeys(near, far, latitude, longitude) {
    const nearValues = near.map(key => elevations.get(key));
    const farValues = far.map(key => elevations.get(key));
    if ([...nearValues, ...farValues].some(value => value === null || !Number.isFinite(value))) {
      return null;
    }
    const centerM = nearValues[0];
    // Reject deep seafloor bathymetry and implausible elevations.
    if (centerM < BATHYMETRY_FLOOR_M || centerM > MAX_ELEVATION_M) return null;
    const sample = classifyLandform(centerM, nearValues.slice(1), farValues.slice(1));
    if (!sample) return null;
    const roundedElev = Math.round(centerM);
    return {
      ...sample,
      // Omit negative DEM elevation so coastal/water bathymetry is never backfilled.
      ...(roundedElev >= 0 && roundedElev <= MAX_ELEVATION_M ? { elevationM: roundedElev } : {}),
      latitude: Number(latitude.toFixed(5)),
      longitude: Number(longitude.toFixed(5)),
    };
  }

  let computedCount = 0;
  for (const [uid, ring] of rings.entries()) {
    const sample = classifyKeys(ring.near, ring.far, ring.latitude, ring.longitude);
    if (!sample) continue;
    classified[uid] = sample;
    computedCount += 1;
  }

  // Deterministic UID ordering in landforms.json
  const ordered = {};
  const counts = {};
  for (const uid of Object.keys(classified).sort()) {
    const sample = classified[uid];
    ordered[uid] = sample;
    counts[sample.landform] = (counts[sample.landform] ?? 0) + 1;
  }

  const document = {
    schemaVersion: 1,
    radiusM: TERRAIN_RADIUS_M,
    contextRadiusM: TERRAIN_CONTEXT_RADIUS_M,
    source: 'terrarium-z9',
    stations: ordered,
  };

  if (writeOutput && outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    const temporary = `${outPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(document)}\n`);
    renameSync(temporary, outPath);
  }

  log(
    `landforms: ${Object.keys(ordered).length} stations (${computedCount} computed, ${reusedCount} reused, ${skippedMarine} marine excluded)`,
    counts,
  );
  return {
    document,
    counts,
    computedCount,
    reusedCount,
    skippedMarine,
    tilesFetched: tiles.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      catalogue: { type: 'string', default: DEFAULT_CATALOGUE_PATH },
      output: { type: 'string', default: DEFAULT_OUT_PATH },
      incremental: { type: 'boolean', default: false },
      concurrency: { type: 'string', default: String(DEFAULT_CONCURRENCY) },
    },
  });
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('--concurrency must be a positive integer');
  }
  await annotateTerrain({
    cataloguePath: resolve(values.catalogue),
    outPath: resolve(values.output),
    incremental: values.incremental,
    concurrency,
  });
}
