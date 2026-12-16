import { kmhToMps, plausibleWindMps } from '@azohra/meteo.core';
import { emptyConditions, isCalm, type Reading } from '@azohra/meteo.station';
import {
  fetchUpstreamText,
  type StationAdapterOptions,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  formatStationUid,
  mergeCatalogueStations,
  type CatalogueStation,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  REGIONS,
  coversPoint,
  inferRegionCode,
  validPosition,
  type Coverage,
  type Position,
  type RegionCode,
} from '@stations/geography';
import {
  customStationConfig,
  filterCatalogueStations,
  stationMetaFromCatalogue,
  unconfiguredCustomStation,
} from './azohra-vendors.ts';
import { credentialCacheScope } from './freeflight-observations.ts';
import { appendLaunchProbePoints } from './launch-probes.ts';
import {
  finiteNumber,
  isRecentObservation,
  isRecord,
  isWindSentinel,
  observationTimeMs,
  optionalWindMps,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import {
  coverageCountryHint,
  defaultTimeZoneForPoint,
  defaultTimeZoneForRegion,
} from './region-hints.ts';
import { defineStationAdapter, resolveEnvironment } from './server.ts';
import type {
  DiscoverOptions,
  ProviderCredentials,
  StationNetworkProvider,
} from './types.ts';

export const WU_PWS_CURRENT_URL = 'https://api.weather.com/v2/pws/observations/current';
export const WU_PWS_NEAR_URL = 'https://api.weather.com/v3/location/near';

const CACHE_TTL_SECONDS = 120;

export function parseWuPwsCurrent(text: string, expectedId?: string): Reading {
  const data: unknown = JSON.parse(text);
  const obs =
    isRecord(data) && Array.isArray(data.observations)
      ? data.observations
          .filter(
            (row): row is Record<string, unknown> =>
              isRecord(row) && (!expectedId || row.stationID === expectedId),
          )
          .sort((a, b) => observationTimeMs(b.obsTimeUtc) - observationTimeMs(a.obsTimeUtc))[0]
      : null;
  if (!obs) throw new Error('Weather Underground returned no observations');

  const obsTimeUtc = observationTimeMs(obs.obsTimeUtc);
  if (!Number.isFinite(obsTimeUtc)) throw new Error('WU observation is missing obsTimeUtc');

  const m = isRecord(obs.metric)
    ? obs.metric
    : isRecord(obs.metric_si)
      ? obs.metric_si
      : null;
  const isSi = !isRecord(obs.metric) && isRecord(obs.metric_si);
  if (!m) throw new Error('WU observation is missing metric block');

  const rawSpeed = finiteNumber(m.windSpeed);
  if (rawSpeed === null || rawSpeed < 0) throw new Error('WU observation is missing windSpeed');
  const windAvgMps = plausibleWindMps(isSi ? rawSpeed : kmhToMps(rawSpeed), 'WU PWS');

  const rawGust = finiteNumber(m.windGust);
  const windGustMps =
    rawGust === null || isWindSentinel(rawGust)
      ? null
      : optionalWindMps(isSi ? rawGust : kmhToMps(rawGust));
  const dirDeg = finiteNumber(obs.winddir);
  const temperatureC = finiteNumber(m.temp);
  const dewPointC = finiteNumber(m.dewpt);
  const rh = finiteNumber(obs.humidity);
  const pressure = finiteNumber(m.pressure);
  const solar = finiteNumber(obs.solarRadiation);
  const uv = finiteNumber(obs.uv);
  const precipRate = finiteNumber(m.precipRate);
  const precipTotal = finiteNumber(m.precipTotal);

  return {
    observedAt: new Date(obsTimeUtc).toISOString(),
    windAvgMps,
    windDirectionDeg: isCalm(windAvgMps) || dirDeg === null ? null : windDirection(dirDeg),
    windGustMps,
    windLullMps: null,
    temperatureC: validTemperatureC(temperatureC),
    windChillC: finiteNumber(m.windChill),
    conditions: {
      ...emptyConditions(),
      dewPointC: validTemperatureC(dewPointC),
      relativeHumidityPercent: rh !== null && rh >= 0 && rh <= 100 ? rh : null,
      seaLevelPressureHpa:
        pressure !== null && pressure >= 300 && pressure <= 1100 ? pressure : null,
      solarRadiationWm2: solar !== null && solar >= 0 ? solar : null,
      uvIndex: uv !== null && uv >= 0 ? uv : null,
      precipitationRateMmPerHour: precipRate !== null && precipRate >= 0 ? precipRate : null,
      precipitationTodayMm: precipTotal !== null && precipTotal >= 0 ? precipTotal : null,
    },
  };
}

export const loadWuPwsStation = defineStationAdapter<
  { readonly station: CatalogueStation; readonly apiKey: string },
  StationAdapterOptions & { readonly wuUrl?: string }
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'Weather Underground'),
  load: async ({ station, apiKey }, { environment, options }) => {
    const url = new URL(options.wuUrl ?? WU_PWS_CURRENT_URL);
    url.searchParams.set('stationId', station.nativeId);
    url.searchParams.set('format', 'json');
    url.searchParams.set('units', 'm');
    url.searchParams.set('numericPrecision', 'decimal');
    url.searchParams.set('apiKey', apiKey);

    const text = await fetchUpstreamText(environment, {
      url,
      cacheKey: `wunderground/current/${await credentialCacheScope(apiKey)}/${station.nativeId}`,
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `WU PWS ${station.nativeId}`,
    });
    return {
      reading: parseWuPwsCurrent(text, station.nativeId),
      history: null,
    };
  },
});

const WU_ARMENIA_GEOCODES: readonly Position[] = [
  { latitude: 40.27, longitude: 44.7 }, // Mount Hatis / Kotayk
  { latitude: 40.59, longitude: 44.47 }, // Aparan / Mount Ara
  { latitude: 40.55, longitude: 44.95 }, // Lake Sevan / Tsovagyugh
  { latitude: 40.79, longitude: 43.85 }, // Gyumri / Shirak
  { latitude: 40.75, longitude: 44.87 }, // Dilijan / Ijevan / Tavush
  { latitude: 39.85, longitude: 45.0 }, // Vedi / Areni / Vayots Dzor
  { latitude: 39.45, longitude: 46.25 }, // Goris / Tatev / Syunik
  { latitude: 40.84, longitude: 44.48 }, // Vanadzor / Spitak / Lori
];

const WU_NZ_GEOCODES: readonly Position[] = [
  { latitude: -52.5506, longitude: 169.1497 },
  { latitude: -50.4931, longitude: 166.2956 },
  { latitude: -47.2767, longitude: 167.4628 },
  { latitude: -46.4472, longitude: 169.8117 },
  { latitude: -46.4106, longitude: 168.3178 },
  { latitude: -46.1558, longitude: 166.6128 },
  { latitude: -45.9267, longitude: 170.1967 },
  { latitude: -45.8131, longitude: 170.557 },
  { latitude: -45.7621, longitude: 167.4 },
  { latitude: -45.2206, longitude: 166.8844 },
  { latitude: -45.0383, longitude: 169.6842 },
  { latitude: -44.9806, longitude: 168.861 },
  { latitude: -44.9717, longitude: 171.0806 },
  { latitude: -44.9289, longitude: 168.735 },
  { latitude: -44.7427, longitude: 171.008 },
  { latitude: -44.7403, longitude: 168.026 },
  { latitude: -44.6378, longitude: 168.908 },
  { latitude: -44.6092, longitude: 169.283 },
  { latitude: -44.5258, longitude: 169.8892 },
  { latitude: -44.4554, longitude: 168.7 },
  { latitude: -44.2389, longitude: 169.259 },
  { latitude: -44.1534, longitude: 169.756 },
  { latitude: -44.1406, longitude: 169.066 },
  { latitude: -43.8167, longitude: -176.475 },
  { latitude: -43.8097, longitude: 172.82 },
  { latitude: -43.6436, longitude: 172.624 },
  { latitude: -43.586, longitude: 172.766 },
  { latitude: -43.5325, longitude: 171.554 },
  { latitude: -43.5009, longitude: 170.962 },
  { latitude: -43.4278, longitude: 170.151 },
  { latitude: -43.2339, longitude: 172.217 },
  { latitude: -43.1562, longitude: 171.672 },
  { latitude: -42.7128, longitude: 170.9842 },
  { latitude: -42.502, longitude: 172.417 },
  { latitude: -42.3115, longitude: 173.61 },
  { latitude: -41.834, longitude: 172.808 },
  { latitude: -41.7608, longitude: 172.737 },
  { latitude: -41.7406, longitude: 171.5794 },
  { latitude: -41.73, longitude: 172.5 },
  { latitude: -41.7264, longitude: 174.2758 },
  { latitude: -41.6472, longitude: 171.85 },
  { latitude: -41.5713, longitude: 172.936 },
  { latitude: -41.3727, longitude: 175.054 },
  { latitude: -41.3419, longitude: 173.253 },
  { latitude: -41.3292, longitude: 173.752 },
  { latitude: -41.0719, longitude: 175.7 },
  { latitude: -41.0256, longitude: 172.861 },
  { latitude: -41.0056, longitude: 174.935 },
  { latitude: -40.9042, longitude: 176.2117 },
  { latitude: -40.665, longitude: 173.9994 },
  { latitude: -40.5444, longitude: 173.0006 },
  { latitude: -40.3183, longitude: 175.6144 },
  { latitude: -39.9611, longitude: 175.0258 },
  { latitude: -39.7769, longitude: 176.171 },
  { latitude: -39.7679, longitude: 174.481 },
  { latitude: -39.7544, longitude: 176.682 },
  { latitude: -39.7018, longitude: 176.91 },
  { latitude: -39.6097, longitude: 174.2914 },
  { latitude: -39.5688, longitude: 174.064 },
  { latitude: -39.4458, longitude: 175.6578 },
  { latitude: -39.1169, longitude: 177.9617 },
  { latitude: -39.0651, longitude: 174.021 },
  { latitude: -38.9837, longitude: 174.313 },
  { latitude: -38.6918, longitude: 176.073 },
  { latitude: -38.6744, longitude: 174.627 },
  { latitude: -38.6583, longitude: 177.985 },
  { latitude: -38.3737, longitude: 176.264 },
  { latitude: -38.1711, longitude: 174.7039 },
  { latitude: -38.0226, longitude: 177.303 },
  { latitude: -37.9612, longitude: 177.023 },
  { latitude: -37.8606, longitude: 175.3317 },
  { latitude: -37.8204, longitude: 175.906 },
  { latitude: -37.8153, longitude: 174.834 },
  { latitude: -37.7531, longitude: 176.46 },
  { latitude: -37.748, longitude: 176.472 },
  { latitude: -37.6288, longitude: 176.172 },
  { latitude: -37.5608, longitude: 178.3142 },
  { latitude: -37.533, longitude: 175.224 },
  { latitude: -37.3258, longitude: 174.677 },
  { latitude: -36.8453, longitude: 174.868 },
  { latitude: -36.8336, longitude: 174.427 },
  { latitude: -36.8319, longitude: 175.6753 },
  { latitude: -36.6019, longitude: 174.808 },
  { latitude: -36.4572, longitude: 174.548 },
  { latitude: -36.0798, longitude: 174.598 },
  { latitude: -35.9028, longitude: 175.1153 },
  { latitude: -35.8703, longitude: 174.135 },
  { latitude: -35.2628, longitude: 173.9111 },
  { latitude: -35.1822, longitude: 173.134 },
  { latitude: -34.8607, longitude: 173.335 },
  { latitude: -34.4292, longitude: 172.6817 },
  { latitude: -29.2444, longitude: -177.9289 },
];

const WU_US_LAUNCH_GEOCODES: readonly Position[] = [
  // VA / MD / WV / PA Mid-Atlantic & Appalachian grid (no radius restriction)
  { latitude: 38.8706, longitude: -78.45 }, // Woodstock Tower VA
  { latitude: 38.7251, longitude: -78.5089 }, // Edith's Gap / Luray VA
  { latitude: 38.8537, longitude: -78.2066 }, // Dickey's Ridge / Front Royal VA
  { latitude: 38.405, longitude: -78.765 }, // Massanutten / Harrisonburg VA
  { latitude: 38.3105, longitude: -78.512 }, // Daniels / Charlottesville VA
  { latitude: 37.9336, longitude: -78.9528 }, // Raven's Roost / Wintergreen VA
  { latitude: 37.6314, longitude: -79.8317 }, // Eagle Rock / Botetourt VA
  { latitude: 37.27, longitude: -79.94 }, // Roanoke / Blue Ridge VA
  { latitude: 37.13, longitude: -80.41 }, // Blacksburg / New River Valley VA
  { latitude: 39.18, longitude: -78.16 }, // Winchester / Northern Shenandoah VA
  { latitude: 39.11, longitude: -77.56 }, // Leesburg / Loudoun VA
  { latitude: 38.67, longitude: -78.32 }, // Thornton Gap / Panorama VA
  { latitude: 38.03, longitude: -79.07 }, // Waynesboro / Afton Mtn VA
  { latitude: 37.5131, longitude: -80.4329 }, // Peter's Mountain WV/VA
  { latitude: 37.8, longitude: -80.45 }, // Lewisburg / Greenbrier WV
  { latitude: 37.78, longitude: -81.19 }, // Beckley / New River Gorge WV
  { latitude: 38.2043, longitude: -80.2273 }, // Cranberry Mountain / Marlinton WV
  { latitude: 38.4211, longitude: -79.9966 }, // Snowshoe Mountain WV
  { latitude: 38.7401, longitude: -79.62 }, // Pharis Knob / Seneca Rocks / Spruce Knob WV
  { latitude: 38.9989, longitude: -79.4352 }, // Canaan Valley / Davis WV
  { latitude: 39.002, longitude: -79.4679 }, // Pointy Knob / Dolly Sods WV
  { latitude: 38.89, longitude: -79.85 }, // Elkins / Bickle Knob WV
  { latitude: 39.65, longitude: -79.96 }, // Morgantown / Coopers Rock WV
  { latitude: 39.45, longitude: -77.96 }, // Martinsburg / Eastern Panhandle WV
  { latitude: 39.65, longitude: -78.76 }, // Cumberland / Dans Mountain MD
  { latitude: 39.55, longitude: -79.35 }, // Deep Creek / Wisp / Garrett County MD
  { latitude: 39.6961, longitude: -77.5161 }, // High Rock / Pen Mar / Quirauk MD
  { latitude: 39.41, longitude: -77.41 }, // Frederick / Catoctin Mountain MD
  { latitude: 39.9144, longitude: -77.9583 }, // Pulpit / Tuscarora PA/MD
  { latitude: 40.0972, longitude: -78.0909 }, // Bill's Hill PA/MD
  { latitude: 39.7947, longitude: -76.647 }, // Shoestring Airpark 0P2 PA/MD
  // Additional North American soaring hubs
  { latitude: 36.3, longitude: -81.72 }, // Tater Hill / Boone NC
  { latitude: 35.35, longitude: -85.4 }, // Henson Gap / Sequatchie TN
  { latitude: 34.89, longitude: -85.46 }, // Lookout Mountain GA
  { latitude: 43.37, longitude: -72.36 }, // Morningside NH / VT
  { latitude: 40.0631, longitude: -105.2989 }, // Boulder CO
  { latitude: 39.7449, longitude: -105.2411 }, // Lookout Mountain Golden CO
  { latitude: 40.4535, longitude: -111.9032 }, // Point of the Mountain UT
  { latitude: 38.5362, longitude: -112.073 }, // Monroe Peak / Cove UT
  { latitude: 37.6666, longitude: -122.4949 }, // Mussel Rock / Funston CA
  { latitude: 34.45, longitude: -119.7 }, // Santa Barbara CA
  { latitude: 34.22, longitude: -117.3 }, // Crestline / Marshall CA
  { latitude: 32.89, longitude: -117.25 }, // Torrey Pines CA
  { latitude: 42.2317, longitude: -123.004 }, // Woodrat Mountain OR
  { latitude: 45.7, longitude: -121.88 }, // Columbia River Gorge WA/OR
  { latitude: 47.4995, longitude: -122.009 }, // Tiger Mountain WA
  { latitude: 47.8042, longitude: -120.039 }, // Chelan Butte WA
  { latitude: 48.6097, longitude: -122.426 }, // Blanchard WA
  { latitude: 49.2, longitude: -121.9 }, // Fraser Valley / Woodside BC
  { latitude: 51.27, longitude: -116.9 }, // Golden / Mount 7 BC
  { latitude: 19.16, longitude: -100.12 }, // Valle de Bravo MX
];

export function parseWuNearLocations(
  text: string,
  maxDistanceKm = Infinity,
  /** When true, stations inside AM/NZ coverage bypass the distance filter. */
  allowCoverageBypass = true,
): CatalogueStation[] {
  const data: unknown = JSON.parse(text);
  const loc = isRecord(data) && isRecord(data.location) ? data.location : null;
  if (!loc || !Array.isArray(loc.stationId)) return [];

  const ids = loc.stationId;
  const names = Array.isArray(loc.stationName) ? loc.stationName : [];
  const lats = Array.isArray(loc.latitude) ? loc.latitude : [];
  const lons = Array.isArray(loc.longitude) ? loc.longitude : [];
  const countries = Array.isArray(loc.country) ? loc.country : [];
  const states = Array.isArray(loc.adminDistrictCode) ? loc.adminDistrictCode : [];
  const distances = Array.isArray(loc.distanceKm) ? loc.distanceKm : [];

  const out: CatalogueStation[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    const rawId = ids[i];
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const nativeId = rawId.trim().toUpperCase();
    const latitude = finiteNumber(lats[i]);
    const longitude = finiteNumber(lons[i]);
    if (latitude === null || longitude === null || !validPosition({ latitude, longitude })) {
      continue;
    }

    const rawCountry = typeof countries[i] === 'string' ? countries[i].trim().toUpperCase() : null;
    const coverageHint = coverageCountryHint({ latitude, longitude });
    const hintedCountry =
      rawCountry === 'AM' || rawCountry === 'NZ' ? (rawCountry as RegionCode) : coverageHint;
    const distKm = finiteNumber(distances[i]);
    if (!allowCoverageBypass || (hintedCountry !== 'AM' && hintedCountry !== 'NZ')) {
      if (distKm !== null && distKm > maxDistanceKm) continue;
    }

    const country = inferRegionCode({ latitude, longitude }, hintedCountry ?? rawCountry);
    const region = typeof states[i] === 'string' && states[i].trim() ? states[i].trim() : null;
    const rawName =
      typeof names[i] === 'string' && names[i].trim() ? names[i].trim() : `WU ${nativeId}`;

    out.push({
      uid: formatStationUid('wunderground', nativeId),
      vendor: 'wunderground',
      nativeId,
      name: `${rawName} (${nativeId})`,
      latitude,
      longitude,
      elevationM: null,
      country,
      region,
      timeZone:
        defaultTimeZoneForPoint({ latitude, longitude }) ??
        defaultTimeZoneForRegion(hintedCountry),
      pageUrl: `https://www.wunderground.com/dashboard/pws/${encodeURIComponent(nativeId)}`,
      category: 'pws',
      capabilities: {
        gustLull: true,
        temperature: true,
        conditions: true,
        history: false,
      },
      samplingWindowSeconds: 60,
      recommendedPollSeconds: CACHE_TTL_SECONDS,
      locator: {
        stationId: nativeId,
      },
    });
  }
  return out;
}

const wuCoverage: Coverage = { kind: 'global' };

export const wundergroundProvider: StationNetworkProvider = {
  vendor: 'wunderground',
  coverage: wuCoverage,
  manifest: {
    discoveryMode: 'launch-probed',
    secretEnvVars: ['WU_API_KEY'],
    requiredLocatorKeys: [],
    defaultCapabilities: {
      gustLull: true,
      temperature: true,
      conditions: true,
      history: false,
    },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
  },
  defaults: {
    capabilities: {
      gustLull: true,
      temperature: true,
      conditions: true,
      history: false,
    },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
  },
  discoveryMode: 'launch-probed',
  async discover(options: DiscoverOptions = {}): Promise<CatalogueStation[]> {
    const seeds = (options.seeds ?? []).filter(station => station.vendor === 'wunderground');
    const batches: CatalogueStation[][] = [seeds];
    const apiKey = options.credentials?.wuApiKey?.trim();

    if (options.includeRemoteDiscovery !== false && apiKey) {
      const environment = resolveEnvironment(options.environment);
      const nowMs = environment.now().getTime();
      const regions = options.regions ?? INITIAL_SCOPE_REGIONS;
      const scopeKey = await credentialCacheScope(apiKey);
      const candidatesByUid = new Map<string, CatalogueStation>();

      const probeList: { pos: Position; maxKm: number; coverageBypass: boolean }[] = [];
      if (regions.includes('AM')) {
        for (const pos of WU_ARMENIA_GEOCODES) {
          probeList.push({ pos, maxKm: Infinity, coverageBypass: true });
        }
      }
      if (regions.includes('NZ')) {
        for (const pos of WU_NZ_GEOCODES) {
          probeList.push({ pos, maxKm: Infinity, coverageBypass: true });
        }
      }
      if (regions.includes('US') || regions.includes('CA') || regions.includes('MX')) {
        for (const pos of WU_US_LAUNCH_GEOCODES) {
          probeList.push({ pos, maxKm: Infinity, coverageBypass: false });
        }
      }
      const existingPoints = probeList.map(item => item.pos);
      const expandedPoints = appendLaunchProbePoints(existingPoints, options.launches, regions);
      for (const pos of expandedPoints.slice(existingPoints.length)) {
        const inAm = coversPoint(REGIONS.AM.coverage, pos);
        probeList.push({ pos, maxKm: Infinity, coverageBypass: inAm });
      }

      let completedQueries = 0;
      const concurrency = 6;
      for (let i = 0; i < probeList.length; i += concurrency) {
        const slice = probeList.slice(i, i + concurrency);
        const foundBatches = await Promise.all(
          slice.map(async ({ pos, maxKm, coverageBypass }) => {
            try {
              const url = new URL(WU_PWS_NEAR_URL);
              url.searchParams.set('geocode', `${pos.latitude},${pos.longitude}`);
              url.searchParams.set('product', 'pws');
              url.searchParams.set('format', 'json');
              url.searchParams.set('apiKey', apiKey);
              const text = await fetchUpstreamText(environment, {
                url,
                cacheKey: `wunderground/near/${scopeKey}/${pos.latitude},${pos.longitude}`,
                cacheTtlSeconds: 3_600,
                subject: `WU PWS near (${pos.latitude}, ${pos.longitude})`,
                timeoutMs: 6_000,
              });
              completedQueries += 1;
              return parseWuNearLocations(text, maxKm, coverageBypass);
            } catch {
              return [];
            }
          }),
        );
        for (const batch of foundBatches) {
          for (const st of batch) candidatesByUid.set(st.uid, st);
        }
      }
      options.onDiscoveryLedger?.({
        discoveryMode: 'launch-probed',
        expectedQueries: probeList.length,
        completedQueries,
      });

      const candidates = [...candidatesByUid.values()];
      const active: CatalogueStation[] = [];
      const verifyConcurrency = 10;
      for (let i = 0; i < candidates.length; i += verifyConcurrency) {
        const slice = candidates.slice(i, i + verifyConcurrency);
        const checked = await Promise.all(
          slice.map(async candidate => {
            try {
              const url = new URL(WU_PWS_CURRENT_URL);
              url.searchParams.set('stationId', candidate.nativeId);
              url.searchParams.set('format', 'json');
              url.searchParams.set('units', 'm');
              url.searchParams.set('numericPrecision', 'decimal');
              url.searchParams.set('apiKey', apiKey);
              const text = await fetchUpstreamText(environment, {
                url,
                cacheKey: `wunderground/current/${scopeKey}/${candidate.nativeId}`,
                cacheTtlSeconds: CACHE_TTL_SECONDS,
                subject: `WU PWS ${candidate.nativeId}`,
                timeoutMs: 5_000,
              });
              const reading = parseWuPwsCurrent(text, candidate.nativeId);
              return isRecentObservation(reading.observedAt, nowMs) ? candidate : null;
            } catch {
              return null;
            }
          }),
        );
        for (const st of checked) {
          if (st) active.push(st);
        }
      }
      batches.push(active);
    } else {
      options.onDiscoveryLedger?.({
        discoveryMode: 'seeded-only',
        expectedQueries: 0,
        completedQueries: 0,
      });
    }

    return filterCatalogueStations(mergeCatalogueStations(batches), {
      ...options,
      regions: options.regions ?? INITIAL_SCOPE_REGIONS,
    });
  },
  toStationConfig(station: CatalogueStation, credentials?: ProviderCredentials): StationConfigInput {
    const apiKey = credentials?.wuApiKey?.trim();
    if (!apiKey) return unconfiguredCustomStation(station, 'Weather Underground');
    return customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadWuPwsStation({ station, apiKey }, { environment, historyHours, mode }),
    );
  },
};
