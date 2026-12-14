import { plausibleWindMps } from '@azohra/meteo.core';
import { emptyConditions, isCalm, type Reading } from '@azohra/meteo.station';
import {
  fetchUpstreamText,
  type StationAdapterOptions,
} from '@azohra/meteo.station/server';
import type { CatalogueStation } from '@stations/contracts';
import {
  createSeededProvider,
  customStationConfig,
  stationMetaFromCatalogue,
  unconfiguredCustomStation,
} from './azohra-vendors.ts';
import { credentialCacheScope } from './freeflight-observations.ts';
import {
  INHG_TO_HPA,
  MPH_TO_MPS,
  fahrenheitToCelsius,
  finiteNumber,
  isRecord,
  isWindSentinel,
  observationTimeMs,
  optionalWindMps,
  pressureHpa,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import { defineStationAdapter } from './server.ts';
import type { ProviderCredentials, StationNetworkProvider } from './types.ts';

export const AMBIENT_DEVICES_URL = 'https://rt.ambientweather.net/v1/devices';

const CACHE_TTL_SECONDS = 120;

export function parseAmbientDeviceObservation(text: string): Reading {
  const data: unknown = JSON.parse(text);
  const first = Array.isArray(data) ? data[0] : data;
  if (!isRecord(first)) throw new Error('Ambient Weather returned empty payload');
  const row = isRecord(first.lastData) ? first.lastData : first;

  const dateutc = finiteNumber(row.dateutc);
  const observedAtMs = observationTimeMs(dateutc ?? row.date);
  if (!Number.isFinite(observedAtMs)) {
    throw new Error('Ambient Weather payload is missing dateutc');
  }

  const spdMph = finiteNumber(row.windspeedmph);
  if (spdMph === null || spdMph < 0) {
    throw new Error('Ambient Weather payload is missing windspeedmph');
  }
  const windAvgMps = plausibleWindMps(spdMph * MPH_TO_MPS, 'Ambient Weather');
  const gustMph = finiteNumber(row.windgustmph);
  const dirDeg = finiteNumber(row.winddir);
  const tempF = finiteNumber(row.tempf);
  const dewF = finiteNumber(row.dewPoint);
  const hum = finiteNumber(row.humidity);
  const baroIn = finiteNumber(row.baromrelin);
  const solar = finiteNumber(row.solarradiation);
  const uv = finiteNumber(row.uv);

  return {
    observedAt: new Date(observedAtMs).toISOString(),
    windAvgMps,
    windDirectionDeg: isCalm(windAvgMps) || dirDeg === null ? null : windDirection(dirDeg),
    windGustMps:
      gustMph === null || isWindSentinel(gustMph)
        ? null
        : optionalWindMps(gustMph * MPH_TO_MPS),
    windLullMps: null,
    temperatureC: validTemperatureC(tempF === null ? null : fahrenheitToCelsius(tempF)),
    windChillC: null,
    conditions: {
      ...emptyConditions(),
      dewPointC: validTemperatureC(dewF === null ? null : fahrenheitToCelsius(dewF)),
      relativeHumidityPercent: hum !== null && hum >= 0 && hum <= 100 ? hum : null,
      seaLevelPressureHpa: pressureHpa(
        baroIn !== null ? Math.round(baroIn * INHG_TO_HPA * 10) / 10 : null,
      ),
      solarRadiationWm2: solar !== null && solar >= 0 ? solar : null,
      uvIndex: uv !== null && uv >= 0 ? uv : null,
    },
  };
}

export const loadAmbientStation = defineStationAdapter<
  {
    readonly station: CatalogueStation;
    readonly apiKey: string;
    readonly applicationKey: string;
  },
  StationAdapterOptions & { readonly ambientBaseUrl?: string }
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'Ambient Weather'),
  load: async ({ station, apiKey, applicationKey }, { environment, options }) => {
    const base = (options.ambientBaseUrl ?? AMBIENT_DEVICES_URL).replace(/\/$/, '');
    const url = new URL(`${base}/${encodeURIComponent(station.nativeId)}`);
    url.searchParams.set('apiKey', apiKey);
    url.searchParams.set('applicationKey', applicationKey);
    url.searchParams.set('limit', '1');

    const text = await fetchUpstreamText(environment, {
      url,
      cacheKey: `ambient/device/${await credentialCacheScope(JSON.stringify([apiKey, applicationKey]))}/${station.nativeId}`,
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `Ambient Weather ${station.nativeId}`,
    });
    return {
      reading: parseAmbientDeviceObservation(text),
      history: null,
    };
  },
});

export const ambientProvider: StationNetworkProvider = createSeededProvider(
  'ambient',
  {
    secretEnvVars: ['AMBIENT_API_KEY', 'AMBIENT_APP_KEY'],
    requiredLocatorKeys: [],
    defaultCapabilities: {
      gustLull: true,
      temperature: true,
      conditions: true,
      history: false,
    },
    samplingWindowSeconds: 300,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
  },
  (station: CatalogueStation, credentials?: ProviderCredentials) => {
    const apiKey = credentials?.ambientApiKey?.trim();
    const applicationKey = credentials?.ambientApplicationKey?.trim();
    if (!apiKey || !applicationKey) {
      return unconfiguredCustomStation(station, 'Ambient Weather');
    }
    return customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadAmbientStation(
        { station, apiKey, applicationKey },
        { environment, historyHours, mode },
      ),
    );
  },
);
