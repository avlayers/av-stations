import { plausibleWindMps } from '@azohra/meteo.core';
import {
  emptyConditions,
  isCalm,
  type AirConditions,
  type Reading,
} from '@azohra/meteo.station';
import {
  fetchUpstreamText,
  type StationAdapterOptions,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  MAX_FUTURE_SKEW_MS,
  formatStationUid,
  mergeCatalogueStations,
  type CatalogueStation,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  coverageForRegions,
  coversPoint,
  inferRegionCode,
  validPosition,
  type Coverage,
  type Position,
} from '@stations/geography';
import {
  customStationConfig,
  filterCatalogueStations,
  stationMetaFromCatalogue,
} from './azohra-vendors.ts';
import { appendLaunchProbePoints } from './launch-probes.ts';
import {
  MPH_TO_MPS,
  fahrenheitToCelsius,
  isRecentObservation,
  isWindSentinel,
  optionalWindMps,
  utcPartsMs,
  windDirection,
} from './observation-values.ts';
import {
  coverageCountryHint,
  defaultTimeZoneForPoint,
  defaultTimeZoneForRegion,
} from './region-hints.ts';
import { defineStationAdapter, resolveEnvironment } from './server.ts';
import type { DiscoverOptions, StationNetworkProvider } from './types.ts';

export const FINDU_RAW_WX_URL = 'http://www.findu.com/cgi-bin/rawwx.cgi';
export const FINDU_NEAR_WX_URL = 'http://www.findu.com/cgi-bin/wxnear.cgi';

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

const CWOP_NEAR_COUNT = '30';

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
  manifest: {
    discoveryMode: 'launch-probed',
    secretEnvVars: [],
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
                  timeZone:
                    defaultTimeZoneForPoint(pos) ??
                    defaultTimeZoneForRegion(coverageCountryHint(pos)),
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
