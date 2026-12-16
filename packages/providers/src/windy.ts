import { plausibleWindMps } from '@azohra/meteo.core';
import {
  emptyConditions,
  isCalm,
  type History,
  type HistoryPoint,
  type Reading,
} from '@azohra/meteo.station';
import {
  fetchUpstreamText,
  type StationAdapterOptions,
} from '@azohra/meteo.station/server';
import type { CatalogueStation } from '@stations/contracts';
import {
  createSeededProvider,
  customStationConfig,
  stationMetaFromCatalogue,
} from './azohra-vendors.ts';
import {
  finiteNumber,
  isRecord,
  observationTimeMs,
  optionalWindMps,
  pressureHpa,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import { defineStationAdapter } from './server.ts';
import type { StationNetworkProvider } from './types.ts';

export const WINDY_PWS_URL = 'https://node.windy.com/obs/measurement/v3/pws';

const CACHE_TTL_SECONDS = 60;

/**
 * Parses Windy's v3 PWS measurement endpoint:
 * `https://node.windy.com/obs/measurement/v3/pws/{id}/10/1`
 * Series `wind` and `gust` are in m/s; `temp` is in Kelvin!
 */
export function parseWindyPwsResponse(
  text: string,
): { reading: Reading; history: History | null } {
  const root: unknown = JSON.parse(text);
  const d = isRecord(root) && isRecord(root.data) ? root.data : isRecord(root) ? root : null;
  if (!d || !Array.isArray(d.ts) || !Array.isArray(d.wind) || d.ts.length === 0) {
    throw new Error('Windy PWS payload is missing ts/wind arrays');
  }

  const tsArr = d.ts;
  const windArr = d.wind;
  const gustArr = Array.isArray(d.gust) ? d.gust : [];
  const dirArr = Array.isArray(d.windDir) ? d.windDir : [];
  const tempArr = Array.isArray(d.temp) ? d.temp : [];
  const rhArr = Array.isArray(d.rh) ? d.rh : [];
  const pressArr = Array.isArray(d.pressure) ? d.pressure : [];

  const points: HistoryPoint[] = [];
  let latestReading: Reading | null = null;
  let latestMs = -Infinity;

  for (let i = 0; i < tsArr.length; i += 1) {
    const tsRaw = finiteNumber(tsArr[i]);
    const wRaw = finiteNumber(windArr[i]);
    if (tsRaw === null || wRaw === null || wRaw < 0) continue;
    const observedAtMs = observationTimeMs(tsRaw);
    if (!Number.isFinite(observedAtMs) || optionalWindMps(wRaw) === null) continue;
    const observedAt = new Date(observedAtMs).toISOString();
    const windAvgMps = plausibleWindMps(wRaw, 'Windy PWS');

    const gRaw = finiteNumber(gustArr[i]);
    const windGustMps = optionalWindMps(gRaw);
    const dirRaw = finiteNumber(dirArr[i]);
    const windDirectionDeg =
      isCalm(windAvgMps) || dirRaw === null ? null : windDirection(dirRaw);

    const tRaw = finiteNumber(tempArr[i]);
    const temperatureC =
      tRaw !== null && tRaw >= 173.15 && tRaw <= 343.15
        ? Math.round((tRaw - 273.15) * 10) / 10
        : null;

    const pRaw = finiteNumber(pressArr[i]);
    const rawPressureHpa =
      pRaw === null
        ? null
        : pRaw > 2000
          ? Math.round((pRaw / 100) * 10) / 10
          : pRaw >= 300 && pRaw <= 1100
            ? pRaw
            : null;
    const seaLevelPressureHpa = pressureHpa(rawPressureHpa);

    points.push({
      observedAt,
      windAvgMps,
      windGustMps,
      windLullMps: null,
      windDirectionDeg,
      temperatureC: validTemperatureC(temperatureC),
      seaLevelPressureHpa,
    });

    if (observedAtMs > latestMs) {
      latestMs = observedAtMs;
      const rhRaw = finiteNumber(rhArr[i]);
      latestReading = {
        observedAt,
        windAvgMps,
        windDirectionDeg,
        windGustMps,
        windLullMps: null,
        temperatureC: validTemperatureC(temperatureC),
        windChillC: null,
        conditions:
          rhRaw !== null || seaLevelPressureHpa !== null
            ? {
                ...emptyConditions(),
                relativeHumidityPercent:
                  rhRaw !== null && rhRaw >= 0 && rhRaw <= 100 ? rhRaw : null,
                seaLevelPressureHpa,
              }
            : null,
      };
    }
  }

  if (!latestReading) {
    throw new Error('Windy PWS contained no valid readings');
  }
  return {
    reading: latestReading,
    history:
      points.length > 1
        ? {
            periodMinutes: 10,
            points: points.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt)),
          }
        : null,
  };
}

export const loadWindyStation = defineStationAdapter<
  { readonly station: CatalogueStation },
  StationAdapterOptions & { readonly windyBaseUrl?: string }
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'Windy Station'),
  load: async ({ station }, { environment, options }) => {
    const base = (options.windyBaseUrl ?? WINDY_PWS_URL).replace(/\/$/, '');
    const text = await fetchUpstreamText(environment, {
      url: `${base}/${encodeURIComponent(station.nativeId)}/10/1`,
      cacheKey: `windy/pws/${station.nativeId}`,
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `Windy station ${station.nativeId}`,
    });
    const { reading, history } = parseWindyPwsResponse(text);
    return { reading, history };
  },
});

export const windyProvider: StationNetworkProvider = createSeededProvider(
  'windy',
  {
    secretEnvVars: [],
    requiredLocatorKeys: [],
    defaultCapabilities: {
      gustLull: true,
      temperature: true,
      conditions: true,
      history: true,
    },
    samplingWindowSeconds: 600,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
  },
  station =>
    customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadWindyStation({ station }, { environment, historyHours, mode }),
    ),
);
