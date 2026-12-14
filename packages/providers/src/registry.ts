import { unavailableStation } from '@azohra/meteo.station';
import {
  logUpstreamFailure,
  type ServerEnvironment,
  type StationConfigInput,
} from '@azohra/meteo.station/server';
import {
  resolveEnvironment,
} from './server.ts';
import {
  CATALOGUE_SCHEMA_VERSION,
  deduplicateCatalogueStations,
  defaultPlaceForStation,
  enrichStationsWithLaunches,
  formatStationUid,
  mergeCatalogueStations,
  normalizeBoundaryLongitude,
  parseCatalogueStation,
  validIanaTimeZone,
  type CatalogueStation,
  type LaunchSite,
  type StationCatalogueDocument,
  type StationVendor,
} from '@stations/contracts';
import {
  INITIAL_SCOPE_REGIONS,
  type Bounds,
  type RegionCode,
} from '@stations/geography';
import { avalancheProvider } from './avalanche.ts';
import { climatenetProvider, hydrometAmProvider } from './armenia.ts';
import { awcProvider } from './awc.ts';
import { ecanProvider } from './ecan.ts';
import { hilltopProvider } from './hilltop.ts';
import { wmoNzProvider } from './wmo-nz.ts';
import { ZEPHYR_DIRECT_TYPE_MAP, zephyrProvider } from './zephyr.ts';
import {
  campbellProvider,
  ecowittProvider,
  filterCatalogueStations,
  stationMetaFromCatalogue,
  tempestProvider,
  windnerdProvider,
} from './azohra-vendors.ts';
import { conaguaProvider } from './conagua.ts';
import {
  ambientProvider,
  cwopProvider,
  synopticProvider,
  windyProvider,
  wundergroundProvider,
} from './cwop.ts';
import { ecccProvider } from './eccc.ts';
import { holfuyProvider } from './holfuy.ts';
import { iemProvider } from './iem.ts';
import { ndbcProvider } from './ndbc.ts';
import { nwsProvider } from './nws.ts';
import { openWindMapProvider } from './openwindmap.ts';
import { rawsProvider } from './raws.ts';
import { INITIAL_SEED_STATIONS } from './seeds.ts';
import { snotelProvider } from './snotel.ts';
import type {
  DiscoverOptions,
  ProviderCredentials,
  StationNetworkProvider,
} from './types.ts';
import { windGuruProvider } from './windguru.ts';
import { windsMobiProvider } from './windsmobi.ts';
import { windSpionProvider } from './windspion.ts';
import { realtimeTxtProvider, weatherLinkProvider } from './windtalkers.ts';

export const PROVIDERS: Readonly<Record<Exclude<StationVendor, 'custom'>, StationNetworkProvider>> = {
  windnerd: windnerdProvider,
  tempest: tempestProvider,
  ecowitt: ecowittProvider,
  campbell: campbellProvider,
  openwindmap: openWindMapProvider,
  holfuy: holfuyProvider,
  awc: awcProvider,
  windsmobi: windsMobiProvider,
  windspion: windSpionProvider,
  windguru: windGuruProvider,
  windy: windyProvider,
  weatherlink: weatherLinkProvider,
  realtime_txt: realtimeTxtProvider,
  raws: rawsProvider,
  snotel: snotelProvider,
  avalanche: avalancheProvider,
  iem: iemProvider,
  nws: nwsProvider,
  eccc: ecccProvider,
  ndbc: ndbcProvider,
  conagua: conaguaProvider,
  cwop: cwopProvider,
  wunderground: wundergroundProvider,
  synoptic: synopticProvider,
  ambient: ambientProvider,
  climatenet: climatenetProvider,
  hydromet_am: hydrometAmProvider,
  wmo_nz: wmoNzProvider,
  hilltop: hilltopProvider,
  ecan: ecanProvider,
  zephyr: zephyrProvider,
};

export const DEFAULT_DISCOVERY_VENDORS: readonly Exclude<StationVendor, 'custom'>[] = [
  'windnerd',
  'tempest',
  'ecowitt',
  'campbell',
  'openwindmap',
  'holfuy',
  'awc',
  'windguru',
  'weatherlink',
  'realtime_txt',
  'raws',
  'snotel',
  'avalanche',
  'eccc',
  'ndbc',
  'conagua',
  'cwop',
  'windy',
  'wunderground',
  'synoptic',
  'ambient',
  'climatenet',
  'hydromet_am',
  'wmo_nz',
  // hilltop: registered in PROVIDERS but omitted while all councils are disabled
  // (GetData unreachable from crawl network; Zephyr covers those council ports).
  'ecan',
  'zephyr',
];

export function providerForVendor(vendor: StationVendor): StationNetworkProvider | null {
  if (vendor === 'custom') return null;
  return PROVIDERS[vendor] ?? null;
}

export function toStationConfig(
  station: CatalogueStation,
  credentials?: ProviderCredentials,
): StationConfigInput {
  // Adapters copy `station.name` into the meteo config (including closures), so
  // the short label must be on the station passed in. The catalogue record is
  // not mutated.
  const feedStation =
    station.shortName && station.shortName !== station.name
      ? { ...station, name: station.shortName }
      : station;
  const provider = providerForVendor(feedStation.vendor);
  if (!provider) {
    const meta = stationMetaFromCatalogue(feedStation, feedStation.vendor);
    return {
      vendor: 'custom',
      id: feedStation.uid,
      name: feedStation.name,
      latitude: feedStation.latitude,
      longitude: normalizeBoundaryLongitude(feedStation.longitude),
      elevationM: feedStation.elevationM,
      timeZone: validIanaTimeZone(feedStation.timeZone),
      pageUrl: feedStation.pageUrl,
      async load() {
        return unavailableStation(meta, 'not_configured');
      },
    };
  }
  return provider.toStationConfig(feedStation, credentials);
}

export function toStationConfigs(
  stations: readonly CatalogueStation[],
  credentials?: ProviderCredentials,
): StationConfigInput[] {
  return stations.map(station => toStationConfig(station, credentials));
}

function targetProviderDefaults(
  station: CatalogueStation,
  targetVendor: StationVendor,
): Pick<CatalogueStation, 'capabilities' | 'samplingWindowSeconds' | 'recommendedPollSeconds'> {
  const defaults = providerForVendor(targetVendor)?.defaults;
  if (defaults) {
    return {
      capabilities: { ...defaults.capabilities },
      samplingWindowSeconds: defaults.samplingWindowSeconds,
      recommendedPollSeconds: defaults.recommendedPollSeconds,
    };
  }
  return {
    capabilities: { ...station.capabilities, history: false },
    samplingWindowSeconds: station.samplingWindowSeconds,
    recommendedPollSeconds: station.recommendedPollSeconds,
  };
}

export function unwrapAggregatorStation(station: CatalogueStation): CatalogueStation {
  if (station.vendor === 'zephyr') {
    const zephyrType =
      typeof station.locator.zephyrType === 'string'
        ? station.locator.zephyrType.trim().toLowerCase()
        : null;
    const externalId =
      typeof station.locator.externalId === 'string' ? station.locator.externalId.trim() : null;
    if (!zephyrType || !externalId) return station;
    const mapped = ZEPHYR_DIRECT_TYPE_MAP[zephyrType];
    if (!mapped) return station;
    const normalizedId = mapped.normalizeId ? mapped.normalizeId(externalId) : externalId;
    const uid = formatStationUid(mapped.vendor, normalizedId);
    return {
      ...station,
      uid,
      vendor: mapped.vendor,
      nativeId: normalizedId,
      ...targetProviderDefaults(station, mapped.vendor),
      aliases: [...new Set([station.uid, ...(station.aliases ?? [])])].filter(alias => alias !== uid),
      locator: { stationId: normalizedId },
    };
  }

  if (station.vendor !== 'windsmobi') return station;
  const pvCode =
    typeof station.locator.pvCode === 'string'
      ? station.locator.pvCode.trim().toLowerCase()
      : null;
  const pvId =
    typeof station.locator.pvId === 'string' ? station.locator.pvId.trim() : null;
  if (!pvCode || !pvId) return station;

  let targetVendor: StationVendor | null = null;
  let normalizedId = pvId;
  if (pvCode === 'holfuy') targetVendor = 'holfuy';
  else if (pvCode === 'pioupiou' || pvCode === 'openwindmap') targetVendor = 'openwindmap';
  else if (pvCode === 'windguru' || pvCode === 'wg') targetVendor = 'windguru';
  else if (pvCode === 'metar') {
    targetVendor = 'awc';
    normalizedId = pvId.toUpperCase();
  }
  if (!targetVendor) return station;

  const uid = formatStationUid(targetVendor, normalizedId);
  return {
    ...station,
    uid,
    vendor: targetVendor,
    nativeId: normalizedId,
    ...targetProviderDefaults(station, targetVendor),
    ...(targetVendor === 'awc'
      ? { category: 'synoptic' as const, place: 'airport' as const }
      : {}),
    aliases: [...new Set([station.uid, ...(station.aliases ?? [])])].filter(alias => alias !== uid),
    locator:
      targetVendor === 'awc'
        ? { icaoId: normalizedId }
        : { stationId: normalizedId },
  };
}

/**
 * Normalizes aggregator identities while preserving direct-provider metadata.
 * Same-source UID enrichment happens first; converted aggregator records are
 * merged before direct records so caller/provider order cannot invert priority.
 */
export function mergeDiscoveredStations(
  stations: readonly CatalogueStation[],
  deduplicateCrossVendor = false,
): CatalogueStation[] {
  const bySourceUid = mergeCatalogueStations([stations]);
  const aggregators = bySourceUid
    .filter(station => station.vendor === 'windsmobi' || station.vendor === 'zephyr')
    .map(unwrapAggregatorStation);
  const direct = bySourceUid.filter(
    station => station.vendor !== 'windsmobi' && station.vendor !== 'zephyr',
  );
  const normalized = mergeCatalogueStations([aggregators, direct]);
  return deduplicateCrossVendor ? deduplicateCatalogueStations(normalized) : normalized;
}

export interface AggregateCatalogueOptions {
  readonly regions?: readonly RegionCode[];
  readonly vendors?: readonly Exclude<StationVendor, 'custom'>[];
  readonly bounds?: Bounds;
  readonly seeds?: readonly CatalogueStation[];
  readonly launches?: readonly LaunchSite[];
  readonly credentials?: ProviderCredentials;
  readonly maxLaunchDistanceKm?: number;
  readonly deduplicateCrossVendor?: boolean;
  readonly includeRemoteDiscovery?: boolean;
  readonly environment?: ServerEnvironment;
}

export async function discoverStations(
  options: AggregateCatalogueOptions = {},
): Promise<StationCatalogueDocument> {
  const environment = resolveEnvironment(options.environment);
  const regions = options.regions ?? INITIAL_SCOPE_REGIONS;
  const vendors = [...new Set(options.vendors ?? DEFAULT_DISCOVERY_VENDORS)];
  const seeds = options.seeds ?? INITIAL_SEED_STATIONS;

  const discoverOptions: DiscoverOptions = {
    regions,
    bounds: options.bounds,
    seeds,
    launches: options.launches,
    credentials: options.credentials,
    includeRemoteDiscovery: options.includeRemoteDiscovery ?? false,
    environment,
  };

  const results = await Promise.all(
    vendors.map(async vendor => {
      const provider = PROVIDERS[vendor];
      try {
        return await provider.discover(discoverOptions);
      } catch (error) {
        logUpstreamFailure(environment, `${vendor} station discovery failed`, error, {
          vendor,
        });
        return discoverFallback(seeds, vendor, discoverOptions);
      }
    }),
  );

  const normalizedBatches = results.map(batch =>
    batch
      .map(rawStation => {
        const sanitizedTimeZone = validIanaTimeZone(rawStation.timeZone);
        const candidate =
          sanitizedTimeZone === rawStation.timeZone
            ? rawStation
            : { ...rawStation, timeZone: sanitizedTimeZone };
        const validated = parseCatalogueStation(candidate);
        if (!validated) {
          environment.logger({ level: 'warn', code: 'config_invalid', message: 'Skipping invalid discovered station' });
          return null;
        }
        return validated;
      })
      .filter((station): station is CatalogueStation => station !== null),
  );

  let stations = mergeDiscoveredStations(normalizedBatches.flat(), options.deduplicateCrossVendor);

  stations = filterCatalogueStations(stations, discoverOptions);

  if (options.launches && options.launches.length > 0) {
    stations = enrichStationsWithLaunches(
      stations,
      options.launches,
      options.maxLaunchDistanceKm ?? 50,
    );
  }

  stations = stations.map(station => {
    const place = station.place ?? defaultPlaceForStation(station) ?? undefined;
    return place !== undefined ? { ...station, place } : station;
  });

  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt: environment.now().toISOString(),
    regions: [...regions],
    stations,
  };
}

function discoverFallback(
  seeds: readonly CatalogueStation[],
  vendor: StationVendor,
  options: DiscoverOptions,
): CatalogueStation[] {
  const provider = providerForVendor(vendor);
  if (!provider) return [];
  return filterCatalogueStations(
    seeds.filter(station => station.vendor === vendor),
    options,
  );
}
