import type { StationCapabilities } from '@azohra/meteo.station';
import type { ServerEnvironment, StationConfigInput } from '@azohra/meteo.station/server';
import type { CatalogueStation, LaunchSite, StationVendor } from '@stations/contracts';
import type { Bounds, Coverage, RegionCode } from '@stations/geography';

export interface ProviderCredentials {
  readonly tempestToken?: string;
  readonly tempestTokens?: Readonly<Record<string, string>>;
  readonly ecowittApplicationKey?: string;
  readonly ecowittApiKey?: string;
  readonly holfuyApiKey?: string;
  readonly holfuyPasswords?: Readonly<Record<string, string>>;
  readonly wuApiKey?: string;
  /** Pre-provisioned Synoptic token used for live station reads (and discovery fallback). */
  readonly synopticToken?: string;
  /** Optional dedicated pre-provisioned Synoptic token for scheduled catalogue discovery. */
  readonly synopticCrawlToken?: string;
  /** @deprecated No longer used for runtime `/v2/auth` token minting. Provision `synopticToken` instead. */
  readonly synopticApiKey?: string;
  readonly ambientApiKey?: string;
  readonly ambientApplicationKey?: string;
}

export type DiscoveryMode = 'enumerated' | 'launch-probed' | 'seeded-only' | 'disabled';

export interface DiscoveryRegionLedger {
  readonly discoveryMode: DiscoveryMode;
  readonly expectedQueries: number;
  readonly completedQueries: number;
}

export interface DiscoveryLedgerReport {
  readonly discoveryMode: DiscoveryMode;
  readonly expectedQueries: number;
  readonly completedQueries: number;
  readonly byRegion?: Readonly<Partial<Record<RegionCode, DiscoveryRegionLedger>>>;
}

export interface DiscoverOptions {
  readonly regions?: readonly RegionCode[];
  readonly bounds?: Bounds;
  readonly seeds?: readonly CatalogueStation[];
  readonly launches?: readonly LaunchSite[];
  readonly credentials?: ProviderCredentials;
  readonly includeRemoteDiscovery?: boolean;
  readonly environment?: ServerEnvironment;
  readonly onDiscoveryLedger?: (ledger: DiscoveryLedgerReport) => void;
}

export interface ProviderStationDefaults {
  readonly capabilities: StationCapabilities;
  readonly samplingWindowSeconds: number | null;
  readonly recommendedPollSeconds: number;
}

export interface ProviderManifest {
  readonly discoveryMode: DiscoveryMode;
  readonly secretEnvVars: readonly string[];
  readonly crawlSecretEnvVars?: readonly string[];
  readonly requiredLocatorKeys: readonly string[];
  readonly defaultCapabilities: StationCapabilities;
  readonly samplingWindowSeconds: number | null;
  readonly recommendedPollSeconds: number;
}

export interface StationNetworkProvider {
  readonly vendor: StationVendor;
  readonly coverage: Coverage;
  readonly manifest: ProviderManifest;
  readonly defaults?: ProviderStationDefaults;
  readonly discoveryMode?: DiscoveryMode;
  discover(options?: DiscoverOptions): Promise<CatalogueStation[]>;
  toStationConfig(
    station: CatalogueStation,
    credentials?: ProviderCredentials,
  ): StationConfigInput;
}
