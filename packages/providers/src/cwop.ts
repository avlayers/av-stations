import {
  FEET_TO_METERS,
  INHG_TO_HPA,
  MPH_TO_MPS,
  fahrenheitToCelsius,
  finiteNumber,
  isRecentObservation,
  isRecord,
  isWindSentinel,
  observationTimeMs,
  optionalWindMps,
  pressureHpa,
  utcPartsMs,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import { credentialCacheScope } from './freeflight-observations.ts';
import { kmhToMps, plausibleWindMps } from '@azohra/meteo.core';
import {
  emptyConditions,
  isCalm,
  unavailableStation,
  type AirConditions,
  type History,
  type HistoryPoint,
  type Reading,
} from '@azohra/meteo.station';
import {
  type ResolvedEnvironment,
  type StationAdapterOptions,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  defineStationAdapter,
  resolveEnvironment,
} from './server.ts';
import { fetchUpstreamText } from '@azohra/meteo.station/server';
import {
  MAX_FUTURE_SKEW_MS,
  formatStationUid,
  mergeCatalogueStations,
  plausibleElevationM,
  validIanaTimeZone,
  type CatalogueStation,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  REGIONS,
  coverageForRegions,
  coversPoint,
  distanceKm,
  inferRegionCode,
  validPosition,
  type Coverage,
  type Position,
  type RegionCode,
} from '@stations/geography';
import {
  coverageCountryHint,
  defaultTimeZoneForPoint,
  defaultTimeZoneForRegion,
} from './region-hints.ts';
import {
  createSeededProvider,
  customStationConfig,
  filterCatalogueStations,
  stationMetaFromCatalogue,
  unconfiguredCustomStation,
} from './azohra-vendors.ts';
import type {
  DiscoverOptions,
  ProviderCredentials,
  StationNetworkProvider,
} from './types.ts';

export const FINDU_RAW_WX_URL = 'http://www.findu.com/cgi-bin/rawwx.cgi';
export const FINDU_NEAR_WX_URL = 'http://www.findu.com/cgi-bin/wxnear.cgi';
export const WINDY_PWS_URL = 'https://node.windy.com/obs/measurement/v3/pws';
export const WU_PWS_CURRENT_URL = 'https://api.weather.com/v2/pws/observations/current';
export const WU_PWS_NEAR_URL = 'https://api.weather.com/v3/location/near';
export const SYNOPTIC_AUTH_URL = 'https://api.synopticdata.com/v2/auth';
export const SYNOPTIC_LATEST_URL = 'https://api.synopticdata.com/v2/stations/latest';
export const DEFAULT_SYNOPTIC_WITHIN_MINUTES = 180;
export const AMBIENT_DEVICES_URL = 'https://rt.ambientweather.net/v1/devices';

export function resolveSynopticWithinMinutes(withinMinutes?: number): number {
  if (withinMinutes === undefined) return DEFAULT_SYNOPTIC_WITHIN_MINUTES;
  if (!Number.isSafeInteger(withinMinutes) || withinMinutes <= 0) {
    throw new RangeError('synopticWithinMinutes must be a positive safe integer');
  }
  return withinMinutes;
}

export function synopticStationCacheKey(
  scope: string,
  withinMinutes: number,
  nativeId: string,
): string {
  return `synoptic/latest/${scope}/${withinMinutes}/${nativeId.trim().toUpperCase()}`;
}

const CACHE_TTL_SECONDS = 120;

const APRS_DAY_CLOCK_DRIFT_GUARD_MS = 24 * 3_600_000;
const APRS_HOUR_CLOCK_DRIFT_GUARD_MS = 6 * 3_600_000;

function parseAprsTimestampMs(line: string, nowMs: number): number {
  if (!Number.isFinite(nowMs)) return Number.NaN;
  const reference = new Date(nowMs);
  const dhmMatch = line.match(/[@/](\d{2})(\d{2})(\d{2})z/i);
  if (dhmMatch) {
    const day = Number(dhmMatch[1]);
    const hour = Number(dhmMatch[2]);
    const minute = Number(dhmMatch[3]);
    const allCandidates = [-1, 0, 1]
      .map(offset => {
        const month = new Date(
          Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() + offset, 1),
        );
        return utcPartsMs(month.getUTCFullYear(), month.getUTCMonth() + 1, day, hour, minute);
      })
      .filter(Number.isFinite);
    // Reject slight future clock drift (> MAX_FUTURE_SKEW_MS) rather than mis-anchoring to last month.
    if (
      allCandidates.some(
        ms => ms > nowMs + MAX_FUTURE_SKEW_MS && ms <= nowMs + APRS_DAY_CLOCK_DRIFT_GUARD_MS,
      )
    ) {
      return Number.NaN;
    }
    const valid = allCandidates.filter(ms => ms <= nowMs + MAX_FUTURE_SKEW_MS);
    return valid.length > 0 ? Math.max(...valid) : Number.NaN;
  }

  const hmsMatch = line.match(/[@/](\d{2})(\d{2})(\d{2})h/i);
  if (hmsMatch) {
    const hour = Number(hmsMatch[1]);
    const minute = Number(hmsMatch[2]);
    const second = Number(hmsMatch[3]);
    if (hour > 23 || minute > 59 || second > 59) return Number.NaN;
    const allCandidates = [-1, 0, 1]
      .map(offset =>
        Date.UTC(
          reference.getUTCFullYear(),
          reference.getUTCMonth(),
          reference.getUTCDate() + offset,
          hour,
          minute,
          second,
        ),
      )
      .filter(Number.isFinite);
    if (
      allCandidates.some(
        ms => ms > nowMs + MAX_FUTURE_SKEW_MS && ms <= nowMs + APRS_HOUR_CLOCK_DRIFT_GUARD_MS,
      )
    ) {
      return Number.NaN;
    }
    const valid = allCandidates.filter(ms => ms <= nowMs + MAX_FUTURE_SKEW_MS);
    return valid.length > 0 ? Math.max(...valid) : Number.NaN;
  }

  return Number.NaN;
}

function parseSingleAprsWxLine(
  line: string,
  nowMs: number,
): { observedAtMs: number; reading: Reading } {
  const hasTimestampToken = /[@/]\d{6}[zh]/i.test(line);
  if (!hasTimestampToken || !Number.isFinite(nowMs)) {
    throw new Error('APRS/CWOP packet is missing a UTC observation timestamp');
  }
  const observedAtMs = parseAprsTimestampMs(line, nowMs);
  if (!Number.isFinite(observedAtMs)) {
    throw new Error('APRS/CWOP packet has an invalid observation timestamp');
  }
  const wxMatch = line.match(
    /_(\d{3}|\.{3})\/(\d{3}|\.{3})(?:g(\d{3}|\.{3}))?t(-?\d{2,3}|\.{3})([^\r\n]*)/,
  );
  if (!wxMatch) {
    throw new Error('APRS/CWOP packet did not contain a valid weather block');
  }

  const [, dirStr, spdStr, gustStr, tempStr, tail = ''] = wxMatch;
  if (!spdStr || spdStr === '...') {
    throw new Error('APRS/CWOP packet is missing sustained wind speed');
  }

  const spdMph = Number(spdStr);
  const windAvgMps = plausibleWindMps(spdMph * MPH_TO_MPS, 'CWOP/APRS');

  const gustMph = gustStr && gustStr !== '...' ? Number(gustStr) : null;
  const windGustMps =
    gustMph === null || !Number.isFinite(gustMph) || isWindSentinel(gustMph)
      ? null
      : optionalWindMps(gustMph * MPH_TO_MPS);

  const dirDeg = dirStr && dirStr !== '...' ? Number(dirStr) : null;
  const tempF = tempStr && tempStr !== '...' ? Number(tempStr) : null;

  const humMatch = tail.match(/h(\d{2})/);
  const baroMatch = tail.match(/b(\d{5})/);
  const rainTodayMatch = tail.match(/P(\d{3})/);

  const rh = humMatch ? (Number(humMatch[1]) === 0 ? 100 : Number(humMatch[1])) : null;
  const baroHpa = baroMatch ? Number(baroMatch[1]) / 10 : null;
  const rainTodayMm = rainTodayMatch ? Math.round(Number(rainTodayMatch[1]) * 0.254 * 10) / 10 : null;

  const conditions: AirConditions = {
    ...emptyConditions(),
    relativeHumidityPercent: rh !== null && rh >= 0 && rh <= 100 ? rh : null,
    seaLevelPressureHpa:
      baroHpa !== null && baroHpa >= 300 && baroHpa <= 1100 ? baroHpa : null,
    precipitationTodayMm: rainTodayMm,
  };

  return {
    observedAtMs,
    reading: {
      observedAt: new Date(observedAtMs).toISOString(),
      windAvgMps,
      // Per APRS spec, direction 000 denotes calm/missing/variable while 360 is true north (0 deg).
      windDirectionDeg:
        isCalm(windAvgMps) || dirDeg === null || !Number.isFinite(dirDeg) || dirDeg === 0
          ? null
          : windDirection(dirDeg),
      windGustMps,
      windLullMps: null,
      temperatureC:
        tempF === null || !Number.isFinite(tempF) ? null : fahrenheitToCelsius(tempF),
      windChillC: null,
      conditions,
    },
  };
}

/**
 * Parses raw APRS / CWOP weather packets and selects the newest valid observation
 * within `MAX_FUTURE_SKEW_MS`.
 * Example: `CW0001>APRS,TCPXX*:@261800z4729.97N/12200.54W_315/012g018t058r000p000P000h65b10142`
 */
export function parseAprsWxPacket(rawText: string, nowMs = Date.now(), expectedCallsign?: string): Reading {
  const lines = rawText.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ').trim().split(/\r?\n/);
  const expectedUpper = expectedCallsign?.toUpperCase();
  const matchingLines = lines.filter(
    line =>
      /_/.test(line) &&
      (!expectedUpper || line.match(/([A-Z0-9-]+)>[^:]*:/i)?.[1]?.toUpperCase() === expectedUpper),
  );
  if (matchingLines.length === 0) {
    throw new Error('APRS/CWOP packet is missing a UTC observation timestamp');
  }

  let newest: { observedAtMs: number; reading: Reading } | null = null;
  let lastError: unknown = null;
  for (const line of matchingLines) {
    try {
      const parsed = parseSingleAprsWxLine(line, nowMs);
      if (!newest || parsed.observedAtMs >= newest.observedAtMs) {
        newest = parsed;
      }
    } catch (error) {
      lastError = error;
    }
  }
  if (!newest) {
    throw lastError instanceof Error
      ? lastError
      : new Error('APRS/CWOP packet did not contain a valid weather block');
  }
  return newest.reading;
}

export const loadCwopStation = defineStationAdapter<
  { readonly station: CatalogueStation },
  StationAdapterOptions & { readonly finduUrl?: string }
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'CWOP / APRS'),
  load: async ({ station }, { environment, options }) => {
    const url = new URL(options.finduUrl ?? FINDU_RAW_WX_URL);
    url.searchParams.set('call', station.nativeId);
    url.searchParams.set('start', '1');
    url.searchParams.set('length', '1');

    const text = await fetchUpstreamText(environment, {
      url,
      accept: 'text/html,text/plain',
      cacheKey: `cwop/raw/${station.nativeId}`,
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `CWOP station ${station.nativeId}`,
    });

    return {
      reading: parseAprsWxPacket(text, environment.now().getTime(), station.nativeId),
      history: null,
    };
  },
});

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
    const windGustMps =
      optionalWindMps(gRaw);
    const dirRaw = finiteNumber(dirArr[i]);
    const windDirectionDeg =
      isCalm(windAvgMps) || dirRaw === null ? null : windDirection(dirRaw);

    const tRaw = finiteNumber(tempArr[i]);
    const temperatureC = tRaw !== null && tRaw >= 173.15 && tRaw <= 343.15
      ? Math.round((tRaw - 273.15) * 10) / 10 : null;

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
    history: points.length > 1 ? { periodMinutes: 10, points: points.sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt)) } : null,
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
      cacheTtlSeconds: 60,
      subject: `Windy station ${station.nativeId}`,
    });
    const { reading, history } = parseWindyPwsResponse(text);
    return { reading, history };
  },
});

export function parseWuPwsCurrent(text: string, expectedId?: string): Reading {
  const data: unknown = JSON.parse(text);
  const obs =
    isRecord(data) && Array.isArray(data.observations)
      ? data.observations.filter((row): row is Record<string, unknown> => isRecord(row)
        && (!expectedId || row.stationID === expectedId))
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

interface SynopticCandidate {
  readonly suffix: string;
  readonly value: number;
  readonly ms: number;
}

function compareSynopticSuffix(a: string, b: string): number {
  const ma = /^_(\d+)([a-z]*)$/i.exec(a);
  const mb = /^_(\d+)([a-z]*)$/i.exec(b);
  if (ma && mb) {
    const derivedA = ma[2] ? 1 : 0;
    const derivedB = mb[2] ? 1 : 0;
    if (derivedA !== derivedB) return derivedA - derivedB;
    const numA = Number(ma[1]);
    const numB = Number(mb[1]);
    if (numA !== numB) return numA - numB;
  } else if (ma) {
    return -1;
  } else if (mb) {
    return 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseSynopticObservationsBlock(
  obs: Record<string, unknown>,
  sensorVariables?: Record<string, unknown>,
): Reading | null {
  const candidatesFor = (varName: string): SynopticCandidate[] => {
    const prefix = `${varName}_value`;
    const keySet = new Set<string>();
    const declared = sensorVariables && isRecord(sensorVariables[varName]) ? sensorVariables[varName] : null;
    if (declared) {
      for (const k of Object.keys(declared)) {
        if (Object.hasOwn(obs, k)) keySet.add(k);
      }
    }
    for (const k of Object.keys(obs)) {
      if (k.startsWith(`${prefix}_`)) keySet.add(k);
    }

    const candidates: SynopticCandidate[] = [];
    for (const k of keySet) {
      const v = obs[k];
      if (!isRecord(v)) continue;
      const num = finiteNumber(v.value);
      const ms = observationTimeMs(v.date_time);
      if (num === null || !Number.isFinite(ms)) continue;
      const suffixMatch = /_value(_[A-Za-z0-9]+)$/.exec(k);
      const suffix = suffixMatch ? suffixMatch[1]! : k;
      candidates.push({ suffix, value: num, ms });
    }
    candidates.sort((a, b) => compareSynopticSuffix(a.suffix, b.suffix));
    return candidates;
  };

  const speedCandidates = candidatesFor('wind_speed').filter(c => optionalWindMps(c.value) !== null);
  let wspd: SynopticCandidate | null = null;
  for (const candidate of speedCandidates) {
    // Prefer newest timestamp; on equal timestamps, keep lower-ranked suffix (_1 before _2).
    if (!wspd || candidate.ms > wspd.ms) {
      wspd = candidate;
    }
  }
  if (!wspd) return null;

  const windAvgMps = plausibleWindMps(wspd.value, 'Synoptic');
  const concurrent = (varName: string): SynopticCandidate | null => {
    const atTimestamp = candidatesFor(varName).filter(c => c.ms === wspd.ms);
    if (atTimestamp.length === 0) return null;
    return atTimestamp.find(c => c.suffix === wspd.suffix) ?? atTimestamp[0] ?? null;
  };

  const wgst = concurrent('wind_gust');
  const wdir = concurrent('wind_direction');
  const temp = concurrent('air_temp');
  const dewp = concurrent('dew_point_temperature');
  const rh = concurrent('relative_humidity');
  const slp = concurrent('sea_level_pressure');
  const observedAtMs = wspd.ms;

  return {
    observedAt: new Date(observedAtMs).toISOString(),
    windAvgMps,
    windDirectionDeg: isCalm(windAvgMps) || !wdir ? null : windDirection(wdir.value),
    windGustMps:
      !wgst || isWindSentinel(wgst.value) ? null : optionalWindMps(wgst.value),
    windLullMps: null,
    temperatureC: validTemperatureC(temp ? temp.value : null),
    windChillC: null,
    conditions: {
      ...emptyConditions(),
      dewPointC: validTemperatureC(dewp ? dewp.value : null),
      relativeHumidityPercent: rh && rh.value >= 0 && rh.value <= 100 ? rh.value : null,
      seaLevelPressureHpa: pressureHpa(slp ? slp.value / 100 : null),
    },
  };
}

export function parseSynopticLatest(text: string, expectedId?: string): Reading {
  const data: unknown = JSON.parse(text);
  const normalizedExpectedId = expectedId?.trim().toUpperCase();
  const stn =
    isRecord(data) && Array.isArray(data.STATION)
      ? data.STATION.find(
          (row): row is Record<string, unknown> =>
            isRecord(row) &&
            (!normalizedExpectedId ||
              (typeof row.STID === 'string' &&
                row.STID.trim().toUpperCase() === normalizedExpectedId)),
        )
      : null;
  const obs = stn && isRecord(stn.OBSERVATIONS) ? stn.OBSERVATIONS : null;
  if (!obs) throw new Error('Synoptic response is missing STATION[0].OBSERVATIONS');
  const sensorVariables =
    stn && isRecord(stn.SENSOR_VARIABLES) ? stn.SENSOR_VARIABLES : undefined;
  const reading = parseSynopticObservationsBlock(obs, sensorVariables);
  if (!reading) throw new Error('Synoptic station is missing wind_speed_value');
  return reading;
}

export interface SynopticParsedStation {
  readonly station: CatalogueStation;
  readonly reading: Reading | null;
}

export function parseSynopticStationEntry(
  raw: unknown,
  responseUnits?: Record<string, unknown> | null,
): SynopticParsedStation | null {
  if (!isRecord(raw)) return null;
  const stid = typeof raw.STID === 'string' ? raw.STID.trim().toUpperCase() : '';
  if (!stid) return null;

  const latitude = finiteNumber(raw.LATITUDE ?? raw.latitude);
  const longitude = finiteNumber(raw.LONGITUDE ?? raw.longitude);
  if (
    latitude === null ||
    longitude === null ||
    !validPosition({ latitude, longitude }) ||
    (latitude === 0 && longitude === 0)
  ) {
    return null;
  }

  const units = isRecord(raw.UNITS) ? raw.UNITS : responseUnits ?? null;
  const elevRaw = finiteNumber(raw.ELEVATION ?? raw.elevation);
  const elevUnit =
    typeof units?.elevation === 'string' ? units.elevation.trim().toLowerCase() : null;
  const elevationM =
    elevRaw === null || elevRaw <= -999 || Math.abs(elevRaw) >= 1e6
      ? null
      : plausibleElevationM(
          Math.round(
            elevUnit === 'm' || elevUnit === 'meter' || elevUnit === 'meters'
              ? elevRaw
              : elevRaw * FEET_TO_METERS,
          ),
        );

  const countryHint = typeof raw.COUNTRY === 'string' ? raw.COUNTRY.trim().toUpperCase() : null;
  const country = inferRegionCode({ latitude, longitude }, countryHint);
  const region = typeof raw.STATE === 'string' && raw.STATE.trim() ? raw.STATE.trim() : null;
  const timeZone = validIanaTimeZone(raw.TIMEZONE);
  const name =
    typeof raw.NAME === 'string' && raw.NAME.trim() ? raw.NAME.trim() : `Synoptic ${stid}`;
  const mnetId =
    typeof raw.MNET_ID === 'string' || typeof raw.MNET_ID === 'number'
      ? String(raw.MNET_ID).trim()
      : null;

  const isAsos = mnetId === '1' && /^[A-Z][A-Z0-9]{3}$/.test(stid);
  const isRaws = mnetId === '2';
  const isCwop = mnetId === '65';
  const aliases = isAsos
    ? [formatStationUid('awc', stid)]
    : isCwop
      ? [formatStationUid('cwop', stid)]
      : null;
  const category = isCwop
    ? 'pws'
    : isRaws || mnetId === '29' || mnetId === '99' || mnetId === '283' || (elevationM !== null && elevationM >= 600)
      ? 'mountain'
      : 'synoptic';

  const station: CatalogueStation = {
    uid: formatStationUid('synoptic', stid),
    vendor: 'synoptic',
    nativeId: stid,
    name,
    latitude,
    longitude,
    elevationM,
    country,
    region,
    timeZone,
    pageUrl: `https://explore.synopticdata.com/${encodeURIComponent(stid)}/24h`,
    category,
    ...(aliases ? { aliases } : {}),
    capabilities: {
      gustLull: true,
      temperature: true,
      conditions: true,
      history: false,
    },
    samplingWindowSeconds: 300,
    recommendedPollSeconds: CACHE_TTL_SECONDS,
    locator: {
      stid,
      ...(mnetId ? { mnetId } : {}),
      ...(isAsos ? { icaoId: stid } : {}),
      ...(isRaws && /^[A-Z0-9]{5}$/.test(stid) ? { nwsId: stid } : {}),
    },
  };

  const obs = isRecord(raw.OBSERVATIONS) ? raw.OBSERVATIONS : null;
  const sensorVariables = isRecord(raw.SENSOR_VARIABLES) ? raw.SENSOR_VARIABLES : undefined;
  const reading = obs ? parseSynopticObservationsBlock(obs, sensorVariables) : null;
  return { station, reading };
}

export type SynopticQueryOutcome =
  | 'ok'
  | 'empty_valid'
  | 'auth_denied'
  | 'rate_limited'
  | 'upstream_error'
  | 'malformed';

export interface SynopticQueryDiagnostic {
  readonly outcome: SynopticQueryOutcome;
  readonly httpStatus: number | null;
  readonly summaryCode: number | null;
  readonly endpoint: string;
  readonly regionBatch: string;
  readonly credentialLabel: string;
}

export interface SynopticClassifiedResponse {
  readonly outcome: SynopticQueryOutcome;
  readonly httpStatus: number;
  readonly summaryCode: number | null;
  readonly stations: SynopticParsedStation[];
}

export interface SynopticSelectedToken {
  readonly token: string;
  readonly label: 'SYNOPTIC_TOKEN' | 'SYNOPTIC_CRAWL_TOKEN';
}

const SYNOPTIC_LATEST_ENDPOINT = '/v2/stations/latest';
const SYNOPTIC_AUTH_MESSAGE_RE =
  /invalid.*token|expired.*token|unauthorized|forbidden|access denied|permission denied|authentication|not authorized|token.*not.*valid|bad.*token|api.*key/i;
const SYNOPTIC_RATE_LIMIT_MESSAGE_RE = /rate.?limit|too many requests|quota/i;

function parseAllowlistedSummaryCode(summary: Record<string, unknown>): number | null {
  const raw = summary.RESPONSE_CODE;
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  return Number.isInteger(num) ? num : null;
}

/**
 * Classifies a Synoptic `/v2/stations/latest` HTTP response body without
 * exposing raw URLs, tokens, or unvalidated upstream messages.
 */
export function classifySynopticResponse(
  text: string,
  httpStatus = 200,
): SynopticClassifiedResponse {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { outcome: 'malformed', httpStatus, summaryCode: null, stations: [] };
  }
  if (!isRecord(data)) {
    return { outcome: 'malformed', httpStatus, summaryCode: null, stations: [] };
  }

  const summary = isRecord(data.SUMMARY) ? data.SUMMARY : null;
  const summaryCode = summary ? parseAllowlistedSummaryCode(summary) : null;
  const summaryMessage =
    summary && typeof summary.RESPONSE_MESSAGE === 'string' ? summary.RESPONSE_MESSAGE : '';

  if (summaryCode !== null && summaryCode !== 1) {
    if (summaryCode === 2) {
      return { outcome: 'empty_valid', httpStatus, summaryCode, stations: [] };
    }
    if (
      summaryCode === 401 ||
      summaryCode === 403 ||
      SYNOPTIC_AUTH_MESSAGE_RE.test(summaryMessage)
    ) {
      return { outcome: 'auth_denied', httpStatus, summaryCode, stations: [] };
    }
    if (summaryCode === 429 || SYNOPTIC_RATE_LIMIT_MESSAGE_RE.test(summaryMessage)) {
      return { outcome: 'rate_limited', httpStatus, summaryCode, stations: [] };
    }
    return { outcome: 'upstream_error', httpStatus, summaryCode, stations: [] };
  }

  if (!Array.isArray(data.STATION)) {
    return { outcome: 'malformed', httpStatus, summaryCode, stations: [] };
  }

  const responseUnits = isRecord(data.UNITS) ? data.UNITS : null;
  const stations: SynopticParsedStation[] = [];
  for (const row of data.STATION) {
    const parsed = parseSynopticStationEntry(row, responseUnits);
    if (parsed) stations.push(parsed);
  }
  return {
    outcome: stations.length > 0 ? 'ok' : 'empty_valid',
    httpStatus,
    summaryCode,
    stations,
  };
}

/** Classifies a thrown fetch/upstream error from a Synoptic request. */
export function classifySynopticError(error: unknown): {
  readonly outcome: Exclude<SynopticQueryOutcome, 'ok' | 'empty_valid'>;
  readonly httpStatus: number | null;
} {
  const message = error instanceof Error ? error.message : String(error);
  const statusMatch = /\breturned (\d{3})\b/.exec(message);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
  if (httpStatus === 401 || httpStatus === 403) {
    return { outcome: 'auth_denied', httpStatus };
  }
  if (httpStatus === 429 || /rate limit/i.test(message)) {
    return { outcome: 'rate_limited', httpStatus: httpStatus ?? 429 };
  }
  return { outcome: 'upstream_error', httpStatus };
}

export function parseSynopticLatestStations(text: string): SynopticParsedStation[] {
  const classified = classifySynopticResponse(text, 200);
  if (classified.outcome === 'ok') return classified.stations;
  if (classified.outcome === 'empty_valid') return [];
  return [];
}

/**
 * Selects an explicit pre-provisioned Synoptic token for live reads or scheduled discovery.
 * Never falls back to deprecated `synopticApiKey` or guesses credential type by length.
 */
export function selectSynopticToken(
  credentials: ProviderCredentials | undefined,
  purpose: 'live' | 'discovery' = 'live',
): SynopticSelectedToken | null {
  if (purpose === 'discovery') {
    const crawlToken = credentials?.synopticCrawlToken?.trim();
    if (crawlToken) return { token: crawlToken, label: 'SYNOPTIC_CRAWL_TOKEN' };
  }
  const liveToken = credentials?.synopticToken?.trim();
  if (liveToken) return { token: liveToken, label: 'SYNOPTIC_TOKEN' };
  return null;
}

/**
 * Validates and returns a pre-provisioned Synoptic token without length guessing
 * or runtime `/v2/auth` token minting.
 */
export async function resolveSynopticToken(
  token: string,
  _environment?: ResolvedEnvironment,
  _authUrl = SYNOPTIC_AUTH_URL,
): Promise<string> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error('Synoptic token is empty');
  return trimmed;
}

export const loadSynopticStation = defineStationAdapter<
  { readonly station: CatalogueStation; readonly token: string },
  StationAdapterOptions & {
    readonly synopticUrl?: string;
    readonly synopticAuthUrl?: string;
    readonly withinMinutes?: number;
  }
>({
  meta: ({ station }) => stationMetaFromCatalogue(station, 'Synoptic / MesoWest'),
  load: async ({ station, token: rawToken }, { environment, options }) => {
    const token = rawToken.trim();
    if (!token) throw new Error('Synoptic token is empty');
    const normalizedId = station.nativeId.trim().toUpperCase();
    const withinMinutes = resolveSynopticWithinMinutes(options.withinMinutes);
    const scope = await credentialCacheScope(token);
    const url = new URL(options.synopticUrl ?? SYNOPTIC_LATEST_URL);
    url.searchParams.set('stid', normalizedId);
    url.searchParams.set('within', String(withinMinutes));
    url.searchParams.set('units', 'metric');
    url.searchParams.set('token', token);

    const text = await fetchUpstreamText(environment, {
      url,
      cacheKey: synopticStationCacheKey(scope, withinMinutes, normalizedId),
      cacheTtlSeconds: CACHE_TTL_SECONDS,
      subject: `Synoptic station ${normalizedId}`,
    });
    const reading = parseSynopticLatest(text, normalizedId);
    if (!isRecentObservation(reading.observedAt, environment.now().getTime(), withinMinutes * 60_000)) {
      throw new Error(`Synoptic observation for ${normalizedId} is older than ${withinMinutes} minutes`);
    }
    return {
      reading,
      history: null,
    };
  },
});

export function parseAmbientDeviceObservation(text: string): Reading {
  const data: unknown = JSON.parse(text);
  const first = Array.isArray(data) ? data[0] : data;
  if (!isRecord(first)) throw new Error('Ambient Weather returned empty payload');
  const row = isRecord(first.lastData) ? first.lastData : first;

  const dateutc = finiteNumber(row.dateutc);
  const observedAtMs =
    observationTimeMs(dateutc ?? row.date);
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
      seaLevelPressureHpa:
        pressureHpa(baroIn !== null ? Math.round(baroIn * INHG_TO_HPA * 10) / 10 : null),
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

const CWOP_NEAR_COUNT = '30';
const UNDERSERVED_LAUNCH_PROBE_REGIONS: readonly RegionCode[] = ['CA', 'MX', 'AM'];

function appendLaunchProbePoints(
  basePoints: readonly Position[],
  launches: readonly Position[] | undefined,
  regions: readonly RegionCode[],
  minSpacingKm = 35,
): Position[] {
  const points: Position[] = [...basePoints];
  if (!launches || launches.length === 0) return points;
  const probeRegions = UNDERSERVED_LAUNCH_PROBE_REGIONS.filter(code => regions.includes(code));
  if (probeRegions.length === 0) return points;
  const probeCoverage = coverageForRegions(probeRegions);

  for (const launch of launches) {
    if (!validPosition(launch) || !coversPoint(probeCoverage, launch)) continue;
    const tooClose = points.some(existing => distanceKm(existing, launch) < minSpacingKm);
    if (tooClose) continue;
    points.push({
      latitude: Math.round(launch.latitude * 1e4) / 1e4,
      longitude: Math.round(launch.longitude * 1e4) / 1e4,
    });
  }
  return points;
}

const CWOP_HUBS: readonly Position[] = [
  { latitude: 48.61, longitude: -122.43 },
  { latitude: 47.5, longitude: -122.01 },
  { latitude: 47.8, longitude: -120.04 },
  { latitude: 45.7, longitude: -121.88 },
  { latitude: 42.23, longitude: -123.0 },
  // Canada (BC, AB, ON, QC)
  { latitude: 49.2, longitude: -121.9 },
  { latitude: 50.3, longitude: -122.74 },
  { latitude: 51.27, longitude: -116.9 },
  { latitude: 50.06, longitude: -119.39 }, // Kelowna / Okanagan BC
  { latitude: 51.05, longitude: -114.07 }, // Calgary / Foothills AB
  { latitude: 45.5, longitude: -73.57 }, // Montreal / Mont Yamaska QC
  { latitude: 45.42, longitude: -75.7 }, // Ottawa / Gatineau ON/QC
  // Mexico
  { latitude: 19.16, longitude: -100.12 }, // Valle de Bravo MX
  { latitude: 19.43, longitude: -99.13 }, // Mexico City / Iztaccihuatl MX
  { latitude: 20.66, longitude: -103.35 }, // Guadalajara / Tapalpa MX
  { latitude: 25.69, longitude: -100.32 }, // Monterrey / Sierra Madre MX
  { latitude: 17.07, longitude: -96.72 }, // Oaxaca MX
  // Armenia
  { latitude: 40.27, longitude: 44.7 }, // Mount Hatis / Kotayk AM
  { latitude: 40.55, longitude: 44.95 }, // Lake Sevan AM
  { latitude: 40.75, longitude: 44.87 }, // Dilijan / Tavush AM
  { latitude: 43.8, longitude: -113.38 },
  { latitude: 43.59, longitude: -110.83 },
  { latitude: 40.45, longitude: -111.9 },
  { latitude: 38.54, longitude: -112.07 },
  { latitude: 40.06, longitude: -105.3 },
  { latitude: 39.74, longitude: -105.24 },
  { latitude: 35.21, longitude: -106.45 },
  { latitude: 39.31, longitude: -119.88 },
  { latitude: 37.8, longitude: -122.46 },
  { latitude: 37.38, longitude: -118.4 },
  { latitude: 34.45, longitude: -119.7 },
  { latitude: 34.22, longitude: -117.3 },
  { latitude: 32.89, longitude: -117.25 },
  { latitude: 38.87, longitude: -78.45 },
  { latitude: 36.3, longitude: -81.72 },
  { latitude: 35.35, longitude: -85.4 },
  { latitude: 34.89, longitude: -85.46 },
  { latitude: 43.37, longitude: -72.36 },
  { latitude: -36.85, longitude: 174.76 }, // Auckland
  { latitude: -37.69, longitude: 176.17 }, // Tauranga
  { latitude: -37.79, longitude: 175.28 }, // Hamilton
  { latitude: -38.68, longitude: 176.07 }, // Taupo
  { latitude: -39.06, longitude: 174.07 }, // New Plymouth
  { latitude: -39.49, longitude: 176.91 }, // Napier
  { latitude: -39.93, longitude: 175.05 }, // Whanganui
  { latitude: -40.35, longitude: 175.61 }, // Palmerston North
  { latitude: -41.29, longitude: 174.78 }, // Wellington
  { latitude: -41.27, longitude: 173.28 }, // Nelson
  { latitude: -41.51, longitude: 173.96 }, // Blenheim
  { latitude: -42.45, longitude: 171.21 }, // Greymouth
  { latitude: -43.53, longitude: 172.64 }, // Christchurch
  { latitude: -44.39, longitude: 171.25 }, // Timaru
  { latitude: -45.03, longitude: 168.66 }, // Queenstown
  { latitude: -45.87, longitude: 170.50 }, // Dunedin
  { latitude: -46.41, longitude: 168.35 }, // Invercargill
  { latitude: -35.72, longitude: 174.32 }, // Whangarei
  { latitude: -38.66, longitude: 178.02 }, // Gisborne
  { latitude: -43.95, longitude: -176.55 }, // Chatham Islands
];

function parseAprsPosition(rawText: string, expectedCallsign: string): Position | null {
  const lines = rawText
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .trim()
    .split(/\r?\n/);
  const clean =
    lines.find(
      line =>
        /_/.test(line) &&
        line.match(/([A-Z0-9-]+)>[^:]*:/i)?.[1]?.toUpperCase() ===
          expectedCallsign.toUpperCase(),
    ) ?? '';
  const match = clean.match(/(\d{2})(\d{2}\.\d{2})([NS])[/\\](\d{3})(\d{2}\.\d{2})([EW])/i);
  if (!match) return null;
  const latDeg = Number(match[1]);
  const latMin = Number(match[2]);
  const latSign = match[3]!.toUpperCase() === 'S' ? -1 : 1;
  const lonDeg = Number(match[4]);
  const lonMin = Number(match[5]);
  const lonSign = match[6]!.toUpperCase() === 'W' ? -1 : 1;
  const latitude = Math.round((latDeg + latMin / 60) * latSign * 1e5) / 1e5;
  const longitude = Math.round((lonDeg + lonMin / 60) * lonSign * 1e5) / 1e5;
  return validPosition({ latitude, longitude }) ? { latitude, longitude } : null;
}

function parseFinduNearCalls(html: string): string[] {
  const calls: string[] = [];
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => m[1]!);
  for (const row of rows) {
    const callMatch = row.match(/wxpage\.cgi\?call=([A-Z0-9-]+)/i);
    if (!callMatch) continue;
    const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m =>
      m[1]!.replace(/<[^>]+>/g, '').trim(),
    );
    // Column 5 is wind speed; skip stations with blank wind speed
    if (cells.length >= 6 && cells[5] !== '' && Number.isFinite(Number(cells[5]))) {
      calls.push(callMatch[1]!.toUpperCase());
    }
  }
  return calls;
}

const cwopCoverage: Coverage = { kind: 'global' };

export const cwopProvider: StationNetworkProvider = {
  vendor: 'cwop',
  coverage: cwopCoverage,
  discoveryMode: 'launch-probed',
  async discover(options: DiscoverOptions = {}): Promise<CatalogueStation[]> {
    const seeds = (options.seeds ?? []).filter(station => station.vendor === 'cwop');
    const batches: CatalogueStation[][] = [seeds];
    const regions = options.regions ?? INITIAL_SCOPE_REGIONS;

    if (options.includeRemoteDiscovery !== false) {
      const environment = resolveEnvironment(options.environment);
      const nowMs = environment.now().getTime();
      const regionCoverage = coverageForRegions(regions);
      const scopedHubs = CWOP_HUBS.filter(hub => coversPoint(regionCoverage, hub));
      const probeHubs = appendLaunchProbePoints(
        scopedHubs.length > 0 ? scopedHubs : CWOP_HUBS,
        options.launches,
        regions,
      );
      let completedQueries = 0;
      try {
        // Probe first hub via environment.fetch so offline unit tests fail closed without external calls
        const firstHub = probeHubs[0]!;
        const firstUrl = new URL(FINDU_NEAR_WX_URL);
        firstUrl.searchParams.set('lat', String(firstHub.latitude));
        firstUrl.searchParams.set('lon', String(firstHub.longitude));
        firstUrl.searchParams.set('cnt', CWOP_NEAR_COUNT);
        const firstHtml = await fetchUpstreamText(environment, {
          url: firstUrl,
          accept: 'text/html,text/plain',
          cacheKey: `cwop/near/${firstHub.latitude},${firstHub.longitude}`,
          cacheTtlSeconds: 1_800,
          subject: `CWOP near (${firstHub.latitude}, ${firstHub.longitude})`,
        });
        completedQueries += 1;

        const callsigns = new Set<string>(parseFinduNearCalls(firstHtml));
        const remainingHubs = probeHubs.slice(1);
        const concurrency = 6;
        for (let i = 0; i < remainingHubs.length; i += concurrency) {
          const slice = remainingHubs.slice(i, i + concurrency);
          const hubCalls = await Promise.all(
            slice.map(async hub => {
              try {
                const url = new URL(FINDU_NEAR_WX_URL);
                url.searchParams.set('lat', String(hub.latitude));
                url.searchParams.set('lon', String(hub.longitude));
                url.searchParams.set('cnt', CWOP_NEAR_COUNT);
                const html = await fetchUpstreamText(environment, {
                  url,
                  accept: 'text/html,text/plain',
                  cacheKey: `cwop/near/${hub.latitude},${hub.longitude}`,
                  cacheTtlSeconds: 1_800,
                  subject: `CWOP near (${hub.latitude}, ${hub.longitude})`,
                  timeoutMs: 5_000,
                });
                completedQueries += 1;
                return parseFinduNearCalls(html);
              } catch {
                return [];
              }
            }),
          );
          for (const list of hubCalls) {
            for (const c of list) callsigns.add(c);
          }
        }

        const allCalls = [...callsigns];
        const discovered: CatalogueStation[] = [];
        const probeConcurrency = 15;
        for (let i = 0; i < allCalls.length; i += probeConcurrency) {
          const slice = allCalls.slice(i, i + probeConcurrency);
          const probed = await Promise.all(
            slice.map(async call => {
              try {
                const rawText = await fetchUpstreamText(environment, {
                  url: `${FINDU_RAW_WX_URL}?call=${encodeURIComponent(call)}&start=1&length=1`,
                  accept: 'text/html,text/plain',
                  cacheKey: `cwop/raw/${call}`,
                  cacheTtlSeconds: CACHE_TTL_SECONDS,
                  subject: `CWOP station ${call}`,
                  timeoutMs: 5_000,
                });
                const pos = parseAprsPosition(rawText, call);
                if (!pos) return null;
                const reading = parseAprsWxPacket(rawText, nowMs, call);
                if (!isRecentObservation(reading.observedAt, nowMs)) return null;
                return {
                  uid: formatStationUid('cwop', call),
                  vendor: 'cwop' as const,
                  nativeId: call,
                  name: `CWOP ${call}`,
                  latitude: pos.latitude,
                  longitude: pos.longitude,
                  elevationM: null,
                  country: inferRegionCode(pos, coverageCountryHint(pos)),
                  region: null,
                  timeZone: defaultTimeZoneForPoint(pos) ?? defaultTimeZoneForRegion(coverageCountryHint(pos)),
                  pageUrl: `http://www.findu.com/cgi-bin/wxpage.cgi?call=${encodeURIComponent(call)}`,
                  category: 'pws' as const,
                  capabilities: {
                    gustLull: true,
                    temperature: true,
                    conditions: true,
                    history: false,
                  },
                  samplingWindowSeconds: 300,
                  recommendedPollSeconds: CACHE_TTL_SECONDS,
                  locator: {
                    callsign: call,
                  },
                } satisfies CatalogueStation;
              } catch {
                return null;
              }
            }),
          );
          for (const st of probed) {
            if (st) discovered.push(st);
          }
        }
        batches.push(discovered);
      } catch {
        // Offline or unmocked environment
      }
      options.onDiscoveryLedger?.({
        discoveryMode: 'launch-probed',
        expectedQueries: probeHubs.length,
        completedQueries,
      });
    } else {
      options.onDiscoveryLedger?.({
        discoveryMode: 'seeded-only',
        expectedQueries: 0,
        completedQueries: 0,
      });
    }

    return filterCatalogueStations(mergeCatalogueStations(batches), {
      ...options,
      regions,
    });
  },
  toStationConfig(station: CatalogueStation): StationConfigInput {
    return customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadCwopStation({ station }, { environment, historyHours, mode }),
    );
  },
};

export const windyProvider: StationNetworkProvider = createSeededProvider(
  'windy',
  station =>
    customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadWindyStation({ station }, { environment, historyHours, mode }),
    ),
);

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
      rawCountry === 'AM' || rawCountry === 'NZ'
        ? (rawCountry as RegionCode)
        : coverageHint;
    const distKm = finiteNumber(distances[i]);
    if (!allowCoverageBypass || (hintedCountry !== 'AM' && hintedCountry !== 'NZ')) {
      if (distKm !== null && distKm > maxDistanceKm) continue;
    }

    const country = inferRegionCode(
      { latitude, longitude },
      hintedCountry ?? rawCountry,
    );
    const region =
      typeof states[i] === 'string' && states[i].trim() ? states[i].trim() : null;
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

export const wundergroundProvider: StationNetworkProvider = {
  vendor: 'wunderground',
  coverage: cwopCoverage,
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

export const SYNOPTIC_US_STATE_BATCHES: readonly string[] = [
  'AK,WA,OR,ID,MT,WY,HI',
  'CA,NV,UT,AZ,NM,CO',
  'ND,SD,NE,KS,OK,TX,MN,IA,MO',
  'AR,LA,WI,IL,MI,IN,OH,KY,TN',
  'MS,AL,GA,FL,SC,NC,VA,WV',
  'MD,DE,PA,NJ,NY,CT,RI,MA,VT,NH,ME,DC,PR',
];

export const synopticProvider: StationNetworkProvider = {
  vendor: 'synoptic',
  coverage: cwopCoverage,
  async discover(options: DiscoverOptions = {}): Promise<CatalogueStation[]> {
    const seeds = (options.seeds ?? []).filter(station => station.vendor === 'synoptic');
    const batches: CatalogueStation[][] = [seeds];
    const selected = selectSynopticToken(options.credentials, 'discovery');

    if (options.includeRemoteDiscovery !== false) {
      const environment = resolveEnvironment(options.environment);
      if (!selected) {
        if (options.credentials?.synopticApiKey?.trim()) {
          const detail: SynopticQueryDiagnostic = {
            outcome: 'auth_denied',
            httpStatus: null,
            summaryCode: null,
            endpoint: SYNOPTIC_LATEST_ENDPOINT,
            regionBatch: 'all',
            credentialLabel: 'SYNOPTIC_API_KEY (deprecated)',
          };
          environment.logger({
            level: 'error',
            code: 'config_invalid',
            message: 'Synoptic discovery requires pre-provisioned SYNOPTIC_CRAWL_TOKEN or SYNOPTIC_TOKEN; deprecated SYNOPTIC_API_KEY is not used',
            detail,
          });
        }
      } else {
        const nowMs = environment.now().getTime();
        const regions = options.regions ?? INITIAL_SCOPE_REGIONS;
        const scopeKey = await credentialCacheScope(selected.token);
        const queries: { key: string; param: [string, string] }[] = [];
        if (options.bounds) {
          const bbox = options.bounds.join(',');
          queries.push({ key: `bbox:${bbox}`, param: ['bbox', bbox] });
        } else {
          if (regions.includes('US')) {
            for (const [idx, stateGroup] of SYNOPTIC_US_STATE_BATCHES.entries()) {
              queries.push({
                key: `us-batch-${idx}`,
                param: ['state', stateGroup],
              });
            }
          }
          for (const country of ['CA', 'MX', 'AM', 'NZ'] as const) {
            if (regions.includes(country)) {
              queries.push({
                key: `country:${country}`,
                param: ['country', country],
              });
            }
          }
        }

        for (const query of queries) {
          try {
            const url = new URL(SYNOPTIC_LATEST_URL);
            url.searchParams.set(query.param[0], query.param[1]);
            url.searchParams.set('vars', 'wind_speed');
            url.searchParams.set('within', '43200');
            url.searchParams.set('units', 'metric');
            url.searchParams.set('token', selected.token);

            const text = await fetchUpstreamText(environment, {
              url,
              cacheKey: `synoptic/discover/${scopeKey}/${query.key}`,
              cacheTtlSeconds: 900,
              subject: `Synoptic discovery ${query.key}`,
              timeoutMs: 18_000,
              limitBytes: 24 * 1024 * 1024,
            });
            const classified = classifySynopticResponse(text, 200);
            if (classified.outcome === 'ok') {
              const recent = classified.stations.filter(
                entry =>
                  entry.reading !== null &&
                  isRecentObservation(entry.reading.observedAt, nowMs),
              );
              batches.push(recent.map(entry => entry.station));
            } else if (classified.outcome !== 'empty_valid') {
              const detail: SynopticQueryDiagnostic = {
                outcome: classified.outcome,
                httpStatus: classified.httpStatus,
                summaryCode: classified.summaryCode,
                endpoint: SYNOPTIC_LATEST_ENDPOINT,
                regionBatch: query.key,
                credentialLabel: selected.label,
              };
              environment.logger({
                level: classified.outcome === 'auth_denied' ? 'error' : 'warn',
                code: 'upstream_failure',
                message: `Synoptic discovery ${query.key}: ${classified.outcome}`,
                detail,
              });
              if (classified.outcome === 'auth_denied') break;
            }
          } catch (error) {
            const classified = classifySynopticError(error);
            const detail: SynopticQueryDiagnostic = {
              outcome: classified.outcome,
              httpStatus: classified.httpStatus,
              summaryCode: null,
              endpoint: SYNOPTIC_LATEST_ENDPOINT,
              regionBatch: query.key,
              credentialLabel: selected.label,
            };
            environment.logger({
              level: classified.outcome === 'auth_denied' ? 'error' : 'warn',
              code: 'upstream_failure',
              message: `Synoptic discovery ${query.key}: ${classified.outcome}`,
              detail,
            });
            if (classified.outcome === 'auth_denied') break;
          }
        }
      }
    }

    return filterCatalogueStations(mergeCatalogueStations(batches), {
      ...options,
      regions: options.regions ?? INITIAL_SCOPE_REGIONS,
    });
  },
  toStationConfig(station: CatalogueStation, credentials?: ProviderCredentials): StationConfigInput {
    const selected = selectSynopticToken(credentials, 'live');
    if (!selected) return unconfiguredCustomStation(station, 'Synoptic / MesoWest');
    return customStationConfig(station, ({ environment, historyHours, mode }) =>
      loadSynopticStation({ station, token: selected.token }, { environment, historyHours, mode }),
    );
  },
};

export const ambientProvider: StationNetworkProvider = createSeededProvider(
  'ambient',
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
