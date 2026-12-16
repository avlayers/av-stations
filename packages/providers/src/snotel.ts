import {
  FEET_TO_METERS,
  MPH_TO_MPS,
  fahrenheitToCelsius,
  finiteNumber,
  isRecord,
  observationTimeMs,
  optionalWindMps,
  utcObservationTimeMs,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import { plausibleWindMps } from '@azohra/meteo.core';
import {
  isCalm,
  type Reading,
} from '@azohra/meteo.station';
import {
  logUpstreamFailure,
  type StationAdapterOptions,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  defineStationAdapter,
  resolveEnvironment,
} from './server.ts';
import { fetchUpstreamText } from '@azohra/meteo.station/server';
import {
  formatStationUid,
  mergeCatalogueStations,
  plausibleElevationM,
  type CatalogueStation,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  inferRegionCode,
  validPosition,
  type Coverage,
} from '@stations/geography';
import {
  customStationConfig,
  filterCatalogueStations,
  stationMetaFromCatalogue,
} from './azohra-vendors.ts';
import type { DiscoverOptions, StationNetworkProvider } from './types.ts';

export const AWDB_STATIONS_URL =
  'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations';
export const AWDB_DATA_URL =
  'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data';

const CACHE_TTL_SECONDS = 600;

export type SnotelStationConfig = {
  readonly station: CatalogueStation;
};

export type SnotelAdapterOptions = StationAdapterOptions & {
  readonly dataUrl?: string;
  readonly stationsUrl?: string;
};

export function parseSnotelStationsList(text: string): CatalogueStation[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) {
    throw new Error('USDA AWDB stations response must be an array');
  }
  const stations: CatalogueStation[] = [];
  for (const row of data) {
    if (!isRecord(row)) continue;
    if (typeof row.endDate === 'string' && !row.endDate.startsWith('2100')) continue;
    const triplet =
      typeof row.stationTriplet === 'string'
        ? row.stationTriplet.trim()
        : typeof row.stationId === 'string'
          ? row.stationId.trim()
          : null;
    if (!triplet) continue;

    const latitude = finiteNumber(row.latitude);
    const longitude = finiteNumber(row.longitude);
    if (latitude === null || longitude === null || !validPosition({ latitude, longitude })) {
      continue;
    }

    const country = inferRegionCode({ latitude, longitude });
    const state =
      typeof row.stateCode === 'string'
        ? row.stateCode.trim()
        : typeof row.state === 'string'
          ? row.state.trim()
          : null;
    const elevFt = finiteNumber(row.elevation);
    const elevationM =
      elevFt !== null && elevFt > -999 && Math.abs(elevFt) < 1e6
        ? plausibleElevationM(Math.round(elevFt * FEET_TO_METERS))
        : null;
    const name =
      typeof row.name === 'string' && row.name.trim() ? row.name.trim() : `SNOTEL ${triplet}`;

    stations.push({
      uid: formatStationUid('snotel', triplet),
      vendor: 'snotel',
      nativeId: triplet,
      name,
      latitude,
      longitude,
      elevationM,
      country,
      region: state,
      timeZone: null,
      pageUrl: `https://nwcc-apps.sc.egov.usda.gov/awdb/site-plots/POR/WTEQ/${encodeURIComponent(state ?? 'US')}/${encodeURIComponent(name)}.html`,
      category: 'mountain',
      capabilities: {
        gustLull: true,
        temperature: true,
        conditions: false,
        history: false,
      },
      samplingWindowSeconds: 3_600,
      recommendedPollSeconds: CACHE_TTL_SECONDS,
      locator: {
        stationTriplet: triplet,
        ...(finiteNumber(row.dataTimeZone) !== null ? { dataTimeZone: finiteNumber(row.dataTimeZone)! } : {}),
      },
    });
  }
  return stations;
}

export function parseSnotelDataResponse(text: string, dataTimeZone?: number, expectedTriplet?: string): Reading {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data) || data.length === 0) throw new Error('USDA AWDB data response is empty');
  const stationObj = expectedTriplet
    ? data.find(row => isRecord(row) && row.stationTriplet === expectedTriplet)
    : data[0];
  if (!isRecord(stationObj)) throw new Error('USDA AWDB response does not contain the requested station');
  const dataset = Array.isArray(stationObj.data) ? stationObj.data : data;
  type ElementSample = { readonly value: number; readonly unit: string | null };
  const byTimestamp = new Map<number, Map<string, ElementSample>>();
  for (const item of dataset) {
    if (!isRecord(item)) continue;
    const elObj = isRecord(item.stationElement) ? item.stationElement : item;
    const code = typeof elObj.elementCode === 'string' ? elObj.elementCode : null;
    if (!code || !Array.isArray(item.values)) continue;
    const unit = typeof elObj.storedUnitCode === 'string' ? elObj.storedUnitCode.toLowerCase() : null;
    for (const entry of item.values) {
      if (!isRecord(entry) || typeof entry.date !== 'string') continue;
      const value = finiteNumber(entry.value);
      let ms = observationTimeMs(entry.date);
      if (!Number.isFinite(ms) && dataTimeZone !== undefined && Number.isFinite(dataTimeZone) && Math.abs(dataTimeZone) <= 14) {
        ms = utcObservationTimeMs(entry.date) - dataTimeZone * 3_600_000;
      }
      if (value === null || !Number.isFinite(ms)) continue;
      let row = byTimestamp.get(ms);
      if (!row) {
        row = new Map<string, ElementSample>();
        byTimestamp.set(ms, row);
      }
      row.set(code, { value, unit });
    }
  }
  const speed = (entry: ElementSample | undefined): number | null => {
    if (!entry) return null;
    const { value, unit } = entry;
    const mps = unit === null || unit === 'mph' ? value * MPH_TO_MPS
      : unit === 'm/s' || unit === 'mps' ? value
      : unit === 'km/h' || unit === 'kph' ? value / 3.6
      : unit === 'knots' || unit === 'kt' ? value * 0.5144444444444445 : NaN;
    return optionalWindMps(mps);
  };
  const tempC = (entry: ElementSample | undefined): number | null => {
    if (!entry) return null;
    const c = entry.unit === 'degc' || entry.unit === 'c' ? entry.value
      : entry.unit === null || entry.unit === 'degf' || entry.unit === 'f' ? fahrenheitToCelsius(entry.value) : null;
    return validTemperatureC(c);
  };
  const timestampsDesc = [...byTimestamp.keys()].sort((a, b) => b - a);
  let selectedMs: number | null = null;
  let selectedRow: Map<string, ElementSample> | null = null;
  let windAvgMps: number | null = null;
  for (const ms of timestampsDesc) {
    const row = byTimestamp.get(ms)!;
    const avg = speed(row.get('WSPDV')) ?? speed(row.get('WSPD'));
    if (avg !== null) {
      selectedMs = ms;
      selectedRow = row;
      windAvgMps = avg;
      break;
    }
  }
  if (selectedMs === null || !selectedRow || windAvgMps === null) {
    throw new Error('SNOTEL station returned no wind speed with a valid timestamp/timezone');
  }
  const dir = windDirection(selectedRow.get('WDIRV')?.value ?? null)
    ?? windDirection(selectedRow.get('WDIR')?.value ?? null);
  const temperatureC = tempC(selectedRow.get('TOBS')) ?? tempC(selectedRow.get('TAVG'));
  return {
    observedAt: new Date(selectedMs).toISOString(),
    windAvgMps,
    windDirectionDeg: isCalm(windAvgMps) ? null : dir,
    windGustMps: speed(selectedRow.get('WSPDX')),
    windLullMps: null,
    temperatureC,
    windChillC: null,
    conditions: null,
  };
}

export const loadSnotelStation = defineStationAdapter<
  SnotelStationConfig,
  SnotelAdapterOptions
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'USDA SNOTEL'),
  load: async ({ station }, { environment, options }) => {
    const url = new URL(options.dataUrl ?? AWDB_DATA_URL);
    url.searchParams.set('stationTriplets', station.nativeId);
    url.searchParams.set('elements', 'WSPDV,WSPD,WSPDX,WDIRV,WDIR,TOBS,TAVG');
    url.searchParams.set('duration', 'HOURLY');
    url.searchParams.set('beginDate', '-24');
    url.searchParams.set('endDate', '0');

    const text = await fetchUpstreamText(environment, {
      url,
      cacheKey: `snotel/data/${station.nativeId}`,
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `USDA SNOTEL ${station.nativeId}`,
    });

    let dataTimeZone = finiteNumber(station.locator.dataTimeZone);
    if (dataTimeZone === null) {
      const metadataUrl = new URL(options.stationsUrl ?? AWDB_STATIONS_URL);
      metadataUrl.searchParams.set('stationTriplets', station.nativeId);
      const metadata = await fetchUpstreamText(environment, {
        url: metadataUrl, cacheKey: `snotel/metadata/${station.nativeId}`, cacheTtlSeconds: 3_600,
        subject: `USDA SNOTEL timezone ${station.nativeId}`,
      });
      const rows: unknown = JSON.parse(metadata);
      const row = Array.isArray(rows) ? rows.find(item => isRecord(item) && item.stationTriplet === station.nativeId) : null;
      dataTimeZone = isRecord(row) ? finiteNumber(row.dataTimeZone) : null;
    }
    return {
      reading: parseSnotelDataResponse(text, dataTimeZone ?? undefined, station.nativeId),
      history: null,
    };
  },
});

const coverage: Coverage = { kind: 'global' };

export const snotelProvider: StationNetworkProvider = {
  vendor: 'snotel',
  coverage,
  manifest: {
    discoveryMode: 'enumerated',
    secretEnvVars: [],
    requiredLocatorKeys: [],
    defaultCapabilities: {
      gustLull: true,
      temperature: true,
      conditions: false,
      history: false,
    },
    samplingWindowSeconds: 3_600,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
  },
  async discover(options: DiscoverOptions = {}): Promise<CatalogueStation[]> {
    const seeds = (options.seeds ?? []).filter(station => station.vendor === 'snotel');
    const batches: CatalogueStation[][] = [seeds];
    if (options.includeRemoteDiscovery !== false) {
      const environment = resolveEnvironment(options.environment);
      try {
        const url = new URL(AWDB_STATIONS_URL);
        url.searchParams.set('stationTriplets', '*:*:SNTL,*:*:SCAN');
        url.searchParams.set('elements', 'WSPDV,WSPD');
        url.searchParams.set('durations', 'HOURLY');
        url.searchParams.set('activeOnly', 'true');
        const text = await fetchUpstreamText(environment, {
          url,
          cacheKey: 'snotel/stations/all',
          cacheTtlSeconds: 3_600,
          subject: 'USDA AWDB SNOTEL/SCAN stations',
          timeoutMs: 12_000,
          limitBytes: 6 * 1024 * 1024,
        });
        const candidates = parseSnotelStationsList(text);
        try {
          const activeTriplets = new Set<string>();
          const chunkSize = 50;
          for (let index = 0; index < candidates.length; index += chunkSize) {
            const slice = candidates.slice(index, index + chunkSize);
            const dataUrl = new URL(AWDB_DATA_URL);
            dataUrl.searchParams.set('stationTriplets', slice.map(station => station.nativeId).join(','));
            dataUrl.searchParams.set('elements', 'WSPDV,WSPD');
            dataUrl.searchParams.set('duration', 'HOURLY');
            dataUrl.searchParams.set('beginDate', '-72');
            dataUrl.searchParams.set('endDate', '0');
            const dataText = await fetchUpstreamText(environment, {
              url: dataUrl,
              cacheKey: `snotel/active/${index}`,
              cacheTtlSeconds: 1_800,
              subject: `USDA AWDB SNOTEL active wind check ${index}`,
              timeoutMs: 12_000,
              limitBytes: 6 * 1024 * 1024,
            });
            const rows: unknown = JSON.parse(dataText);
            if (!Array.isArray(rows)) continue;
            for (const row of rows) {
              if (!isRecord(row) || typeof row.stationTriplet !== 'string' || !Array.isArray(row.data)) continue;
              const hasValue = row.data.some(
                el =>
                  isRecord(el) &&
                  Array.isArray(el.values) &&
                  el.values.some(val => isRecord(val) && finiteNumber(val.value) !== null && finiteNumber(val.value)! >= 0),
              );
              if (hasValue) activeTriplets.add(row.stationTriplet.trim());
            }
          }
          batches.push(activeTriplets.size > 0 ? candidates.filter(station => activeTriplets.has(station.nativeId)) : candidates);
        } catch {
          batches.push(candidates);
        }
      } catch (error) {
        logUpstreamFailure(environment, 'SNOTEL discovery failed', error);
        // Fallback to seeds
      }
    }
    return filterCatalogueStations(mergeCatalogueStations(batches), {
      ...options,
      regions: options.regions ?? INITIAL_SCOPE_REGIONS,
    });
  },
  toStationConfig(station: CatalogueStation): StationConfigInput {
    return customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadSnotelStation({ station }, { environment, historyHours, mode }),
    );
  },
};
