import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import {
  CATALOGUE_SCHEMA_VERSION,
  compareAlternateStationSources,
  mergeCatalogueStations,
  parseStationCatalogueJson,
  parseStationUid,
} from '@stations/contracts';
import { INITIAL_SCOPE_REGIONS, distanceKm } from '@stations/geography';
import {
  INITIAL_SEED_STATIONS,
  createProviderFetch,
  createStationsApiHandler,
  unwrapAggregatorStation,
} from '@stations/providers';
import { root } from './workspace.mjs';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.geojson': 'application/geo+json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Loads the station catalogue for the local explorer, re-attaching private
 * adapter locators from `.cache/stations-crawl/` and `INITIAL_SEED_STATIONS`
 * so live upstream adapters work while `/catalogue` still strips locators.
 */
export function loadExplorerCatalogue(options = {}) {
  const catalogueDir = resolve(root, options.catalogueDir ?? 'data/catalogue');
  const cacheDir = resolve(root, options.cacheDir ?? '.cache/stations-crawl');
  const preferFull = options.full !== false;

  const primaryPath = resolve(
    catalogueDir,
    preferFull ? 'stations.json' : 'launch-corridors.json',
  );
  const fallbackPath = resolve(catalogueDir, 'stations.json');
  const chosenPath = existsSync(primaryPath)
    ? primaryPath
    : existsSync(fallbackPath)
      ? fallbackPath
      : null;

  let publicDoc = null;
  if (chosenPath) {
    try {
      publicDoc = parseStationCatalogueJson(readFileSync(chosenPath, 'utf8'));
    } catch {
      publicDoc = null;
    }
  }

  const strictCheckpoints = options.strictCheckpoints === true;
  const warn = options.warn ?? console.warn;
  const targetRegions = options.scopeRegions ?? publicDoc?.regions ?? INITIAL_SCOPE_REGIONS;
  const targetRegionsKey = JSON.stringify([...targetRegions].sort());

  const seedLocators = new Map();
  const seedSources = new Map();
  const toHydratedSource = raw => {
    if (
      !raw ||
      typeof raw.uid !== 'string' ||
      !raw.locator ||
      typeof raw.locator !== 'object' ||
      Object.keys(raw.locator).length === 0 ||
      !raw.capabilities ||
      typeof raw.capabilities !== 'object'
    ) {
      return null;
    }
    const parsed = parseStationUid(raw.uid);
    if (!parsed) return null;
    return {
      uid: raw.uid,
      vendor: parsed.vendor,
      nativeId: parsed.nativeId,
      locator: raw.locator,
      capabilities: raw.capabilities,
      latitude: typeof raw.latitude === 'number' ? raw.latitude : null,
      longitude: typeof raw.longitude === 'number' ? raw.longitude : null,
      elevationM: typeof raw.elevationM === 'number' ? raw.elevationM : null,
    };
  };
  for (const station of INITIAL_SEED_STATIONS) {
    if (station.locator && Object.keys(station.locator).length > 0) {
      seedLocators.set(station.uid, station.locator);
    }
    const source = toHydratedSource(station);
    if (source) seedSources.set(station.uid, source);
  }
  const unwrappedLocators = new Map();
  const directLocators = new Map();
  const unwrappedSources = new Map();
  const directSources = new Map();
  if (existsSync(cacheDir)) {
    let files = [];
    try {
      files = readdirSync(cacheDir)
        .filter(file => file.endsWith('.json') && !file.startsWith('._') && !file.startsWith('_'))
        .sort();
    } catch (error) {
      const message = `Failed to list crawl checkpoints in ${cacheDir}: ${error instanceof Error ? error.message : String(error)}`;
      if (strictCheckpoints) throw new Error(message);
      warn(message);
    }

    const checkpoints = [];
    const corruptFiles = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(resolve(cacheDir, file), 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.stations)) {
          throw new Error('missing stations array');
        }
        if (Array.isArray(parsed.scope?.regions)) {
          const fileRegionsKey = JSON.stringify([...parsed.scope.regions].sort());
          if (fileRegionsKey !== targetRegionsKey) continue;
        }
        const generatedAtMs =
          typeof parsed.generatedAt === 'string' && Number.isFinite(Date.parse(parsed.generatedAt))
            ? Date.parse(parsed.generatedAt)
            : 0;
        checkpoints.push({
          file,
          remoteRank: parsed.scope?.remote === false ? 0 : 1,
          generatedAtMs,
          stations: parsed.stations,
        });
      } catch (error) {
        const message = `Corrupt crawl checkpoint ${file}: ${error instanceof Error ? error.message : String(error)}`;
        corruptFiles.push(message);
        warn(message);
      }
    }

    if (strictCheckpoints && corruptFiles.length > 0) {
      throw new Error(`Refusing to export with corrupt crawl checkpoints:\n- ${corruptFiles.join('\n- ')}`);
    }

    checkpoints.sort(
      (a, b) =>
        a.remoteRank - b.remoteRank ||
        a.generatedAtMs - b.generatedAtMs ||
        a.file.localeCompare(b.file),
    );

    for (const checkpoint of checkpoints) {
      for (const raw of checkpoint.stations) {
        if (
          !raw ||
          typeof raw.uid !== 'string' ||
          !raw.locator ||
          typeof raw.locator !== 'object' ||
          Object.keys(raw.locator).length === 0
        ) {
          continue;
        }
        directLocators.set(raw.uid, raw.locator);
        const directSource = toHydratedSource(raw);
        if (directSource) directSources.set(raw.uid, directSource);
        if (raw.vendor === 'zephyr' || raw.vendor === 'windsmobi') {
          const unwrapped = unwrapAggregatorStation(raw);
          if (
            unwrapped.uid !== raw.uid &&
            unwrapped.locator &&
            typeof unwrapped.locator === 'object' &&
            Object.keys(unwrapped.locator).length > 0
          ) {
            unwrappedLocators.set(unwrapped.uid, unwrapped.locator);
            const unwrappedSource = toHydratedSource(unwrapped);
            if (unwrappedSource) unwrappedSources.set(unwrapped.uid, unwrappedSource);
          }
        }
      }
    }
  }

  const lookupLocator = uid => directLocators.get(uid) ?? unwrappedLocators.get(uid) ?? seedLocators.get(uid);
  const lookupSource = uid => directSources.get(uid) ?? unwrappedSources.get(uid) ?? seedSources.get(uid);
  const hydrateAlternateSources = station => {
    const byUid = new Map();
    for (const existing of station.alternateSources ?? []) {
      if (existing.uid !== station.uid) byUid.set(existing.uid, existing);
    }
    for (const alias of station.aliases ?? []) {
      if (alias === station.uid || byUid.has(alias)) continue;
      const source = lookupSource(alias);
      if (!source) continue;
      if (
        source.latitude !== null &&
        source.longitude !== null &&
        distanceKm(station, { latitude: source.latitude, longitude: source.longitude }) > 5
      ) {
        continue;
      }
      if (
        station.elevationM !== null &&
        source.elevationM !== null &&
        Math.abs(station.elevationM - source.elevationM) > 150
      ) {
        continue;
      }
      byUid.set(source.uid, {
        uid: source.uid,
        vendor: source.vendor,
        nativeId: source.nativeId,
        locator: source.locator,
        capabilities: source.capabilities,
      });
    }
    if (byUid.size === 0) return undefined;
    return [...byUid.values()].sort(compareAlternateStationSources);
  };
  const baseStations = publicDoc?.stations ?? INITIAL_SEED_STATIONS;
  const hydrated = publicDoc
    ? baseStations.map(station => {
        const loc = lookupLocator(station.uid);
        const alternateSources = hydrateAlternateSources(station);
        if (!loc && !alternateSources) return station;
        return {
          ...station,
          ...(loc ? { locator: loc } : {}),
          ...(alternateSources ? { alternateSources } : {}),
        };
      })
    : mergeCatalogueStations([
        INITIAL_SEED_STATIONS,
        baseStations.map(station => {
          const alternateSources = hydrateAlternateSources(station);
          return {
            ...station,
            locator: lookupLocator(station.uid) ?? station.locator,
            ...(alternateSources ? { alternateSources } : {}),
          };
        }),
      ]);

  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt: publicDoc?.generatedAt ?? new Date().toISOString(),
    regions: publicDoc?.regions ?? INITIAL_SCOPE_REGIONS,
    stations: hydrated,
  };
}

export function createExplorerRequestHandler(options = {}) {
  const catalogue = options.catalogue ?? loadExplorerCatalogue(options);
  const environment = options.environment ?? {
    fetch: createProviderFetch({
      maxConcurrent: 6,
      minIntervalMs: 100,
    }),
  };
  const apiHandler = createStationsApiHandler({
    catalogue,
    basePath: '/api/stations',
    maxFeedStations: options.maxFeedStations ?? 30,
    environment,
    credentials: {
      tempestToken: process.env.TEMPEST_TOKEN,
      ecowittApplicationKey: process.env.ECOWITT_APP_KEY,
      ecowittApiKey: process.env.ECOWITT_API_KEY,
      holfuyApiKey: process.env.HOLFUY_API_KEY,
      wuApiKey: process.env.WU_API_KEY,
      synopticToken: process.env.SYNOPTIC_TOKEN,
      ambientApiKey: process.env.AMBIENT_API_KEY,
      ambientApplicationKey: process.env.AMBIENT_APP_KEY,
      ...options.credentials,
    },
  });

  const webRoot = resolve(root, 'web');
  const staticFiles = new Map([
    ['/', resolve(webRoot, 'index.html')],
    ['/index.html', resolve(webRoot, 'index.html')],
    ['/xct', resolve(webRoot, 'xct.html')],
    ['/xct.html', resolve(webRoot, 'xct.html')],
    ['/xct-use', resolve(webRoot, 'xct-use.html')],
    ['/xct-use.html', resolve(webRoot, 'xct-use.html')],
    ['/dist/app.js', resolve(webRoot, 'dist/app.js')],
    ['/dist/styles.css', resolve(webRoot, 'dist/styles.css')],
    ['/dist/xct.js', resolve(webRoot, 'dist/xct.js')],
    ['/dist/xct.css', resolve(webRoot, 'dist/xct.css')],
    ['/dist/maplibre-gl-worker.js', resolve(webRoot, 'dist/maplibre-gl-worker.js')],
    ['/data/catalogue/manifest.json', resolve(root, 'data/catalogue/manifest.json')],
  ]);

  return async function handleRequest(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/stations')) {
      return apiHandler(request);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 });
    }
    const target = staticFiles.get(url.pathname);
    if (!target || !existsSync(target)) {
      return new Response('Not found', { status: 404 });
    }
    const ext = extname(target);
    const bytes = readFileSync(target);
    return new Response(request.method === 'HEAD' ? null : bytes, {
      status: 200,
      headers: {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      },
    });
  };
}

export async function startExplorerServer(options = {}) {
  const port = options.port ?? 4331;
  const host = options.host ?? '127.0.0.1';
  const handler = createExplorerRequestHandler(options);

  const gzipCache = new Map();
  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${port}`}`;
      const request = new Request(new URL(req.url ?? '/', origin), {
        method: req.method ?? 'GET',
        headers: req.headers,
      });
      const response = await handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, key) => res.setHeader(key, value));
      let buffer = Buffer.from(await response.arrayBuffer());
      const acceptEncoding = String(req.headers['accept-encoding'] ?? '');
      if (
        req.method !== 'HEAD' &&
        buffer.byteLength > 1024 &&
        acceptEncoding.includes('gzip') &&
        !response.headers.has('Content-Encoding')
      ) {
        const etag = response.headers.get('ETag');
        if (etag && gzipCache.has(etag)) {
          buffer = gzipCache.get(etag);
        } else {
          buffer = gzipSync(buffer, { level: 6 });
          if (etag) gzipCache.set(etag, buffer);
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
      }
      res.end(buffer);
    } catch (error) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Internal error' }));
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.closeAllConnections?.();
        server.close(err => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: args } = parseArgs({
    options: {
      port: { type: 'string', default: '4331' },
      host: { type: 'string', default: '127.0.0.1' },
      full: { type: 'boolean', default: true },
      corridors: { type: 'boolean', default: false },
    },
  });
  const started = await startExplorerServer({
    port: Number(args.port),
    host: args.host,
    // `--corridors` selects the launch-corridor shard; `--full` remains the default.
    full: args.corridors ? false : args.full,
  });
  console.log(`Stations explorer running at ${started.url}`);
}
