import { plausibleWindMps } from '@azohra/meteo.core';
import { emptyConditions, isCalm, type Reading } from '@azohra/meteo.station';
import {
  fetchUpstreamText,
  type ResolvedEnvironment,
  type StationAdapterOptions,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  formatStationUid,
  mergeCatalogueStations,
  plausibleElevationM,
  validIanaTimeZone,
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
  unconfiguredCustomStation,
} from './azohra-vendors.ts';
import { credentialCacheScope } from './freeflight-observations.ts';
import {
  FEET_TO_METERS,
  finiteNumber,
  isRecentObservation,
  isRecord,
  isWindSentinel,
  observationTimeMs,
  optionalWindMps,
  pressureHpa,
  validTemperatureC,
  windDirection,
} from './observation-values.ts';
import { defineStationAdapter, resolveEnvironment } from './server.ts';
import type {
  DiscoverOptions,
  ProviderCredentials,
  StationNetworkProvider,
} from './types.ts';

export const SYNOPTIC_AUTH_URL = 'https://api.synopticdata.com/v2/auth';
export const SYNOPTIC_LATEST_URL = 'https://api.synopticdata.com/v2/stations/latest';
export const DEFAULT_SYNOPTIC_WITHIN_MINUTES = 180;

const CACHE_TTL_SECONDS = 120;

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
    const declared =
      sensorVariables && isRecord(sensorVariables[varName]) ? sensorVariables[varName] : null;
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
    windGustMps: !wgst || isWindSentinel(wgst.value) ? null : optionalWindMps(wgst.value),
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
    : isRaws ||
        mnetId === '29' ||
        mnetId === '99' ||
        mnetId === '283' ||
        (elevationM !== null && elevationM >= 600)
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

export const SYNOPTIC_US_STATE_BATCHES: readonly string[] = [
  'AK,WA,OR,ID,MT,WY,HI',
  'CA,NV,UT,AZ,NM,CO',
  'ND,SD,NE,KS,OK,TX,MN,IA,MO',
  'AR,LA,WI,IL,MI,IN,OH,KY,TN',
  'MS,AL,GA,FL,SC,NC,VA,WV',
  'MD,DE,PA,NJ,NY,CT,RI,MA,VT,NH,ME,DC,PR',
];

const synopticCoverage: Coverage = { kind: 'global' };

export const synopticProvider: StationNetworkProvider = {
  vendor: 'synoptic',
  coverage: synopticCoverage,
  manifest: {
    discoveryMode: 'enumerated',
    secretEnvVars: ['SYNOPTIC_TOKEN'],
    crawlSecretEnvVars: ['SYNOPTIC_CRAWL_TOKEN'],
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
            message:
              'Synoptic discovery requires pre-provisioned SYNOPTIC_CRAWL_TOKEN or SYNOPTIC_TOKEN; deprecated SYNOPTIC_API_KEY is not used',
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
