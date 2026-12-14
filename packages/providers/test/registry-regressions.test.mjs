import assert from 'node:assert/strict';
import test from 'node:test';
import {
  discoverStations,
  INITIAL_SEED_STATIONS,
  mergeDiscoveredStations,
  unwrapAggregatorStation,
} from '../dist/index.js';

const direct = {
  ...INITIAL_SEED_STATIONS.find(station => station.vendor === 'holfuy'),
  name: 'Direct station metadata', recommendedPollSeconds: 60,
};
const aggregator = {
  ...direct, uid: 'windsmobi:copy', vendor: 'windsmobi', nativeId: 'copy',
  name: 'Aggregator metadata', latitude: direct.latitude + 0.01,
  recommendedPollSeconds: 600,
  aliases: [direct.uid, 'custom:historical'],
  locator: { pvCode: 'holfuy', pvId: direct.nativeId, windsMobiId: 'copy' },
};

test('discovery keeps direct-provider metadata regardless of vendor order or dedup mode', async () => {
  for (const vendors of [['holfuy', 'windsmobi'], ['windsmobi', 'holfuy']]) {
    for (const deduplicateCrossVendor of [false, true]) {
      const catalogue = await discoverStations({
        vendors, deduplicateCrossVendor, seeds: [direct, aggregator], includeRemoteDiscovery: false,
        environment: { now: () => new Date('2026-10-26T12:00:00Z'), logger: () => {}, fetch: async () => { throw new Error('unexpected network call'); } },
      });
      assert.equal(catalogue.stations.length, 1);
      const merged = catalogue.stations[0];
      assert.equal(merged.uid, direct.uid);
      assert.equal(merged.name, direct.name);
      assert.equal(merged.latitude, direct.latitude);
      assert.equal(merged.recommendedPollSeconds, 60);
      assert.deepEqual(merged.capabilities, direct.capabilities);
      assert.deepEqual(merged.locator, direct.locator);
      assert.deepEqual(merged.aliases, ['custom:historical', 'windsmobi:copy']);
    }
  }
});

test('shared discovery merger preserves aggregator-only canonical identities and aliases', () => {
  const [canonical] = mergeDiscoveredStations([aggregator], true);
  assert.equal(canonical.vendor, 'holfuy');
  assert.equal(canonical.uid, direct.uid);
  assert.equal(canonical.name, aggregator.name);
  assert.deepEqual([...canonical.aliases].sort(), ['custom:historical', 'windsmobi:copy']);
  assert.deepEqual(canonical.locator, { stationId: direct.nativeId });
  assert.deepEqual(mergeDiscoveredStations([direct, aggregator], true), mergeDiscoveredStations([aggregator, direct], true));
});

test('unwrapAggregatorStation derives capabilities, samplingWindowSeconds, and recommendedPollSeconds from target providers', () => {
  const windsMobiBase = {
    uid: 'windsmobi:wm-1',
    vendor: 'windsmobi',
    nativeId: 'wm-1',
    name: 'Aggregator Sample',
    latitude: 47.45,
    longitude: -122.31,
    elevationM: 130,
    country: 'US',
    region: null,
    timeZone: 'America/Los_Angeles',
    pageUrl: 'https://winds.mobi/stations/view/wm-1',
    capabilities: { gustLull: true, temperature: true, conditions: true, history: true },
    samplingWindowSeconds: 600,
    recommendedPollSeconds: 300,
    locator: {},
  };

  const awcUnwrapped = unwrapAggregatorStation({
    ...windsMobiBase,
    locator: { pvCode: 'metar', pvId: 'ksea', windsMobiId: 'wm-1' },
  });
  assert.equal(awcUnwrapped.vendor, 'awc');
  assert.equal(awcUnwrapped.uid, 'awc:KSEA');
  assert.equal(awcUnwrapped.capabilities.history, false);
  assert.equal(awcUnwrapped.samplingWindowSeconds, 120);
  assert.equal(awcUnwrapped.recommendedPollSeconds, 120);

  const holfuyUnwrapped = unwrapAggregatorStation({
    ...windsMobiBase,
    locator: { pvCode: 'holfuy', pvId: '1652', windsMobiId: 'wm-1' },
  });
  assert.equal(holfuyUnwrapped.vendor, 'holfuy');
  assert.equal(holfuyUnwrapped.capabilities.history, false);
  assert.equal(holfuyUnwrapped.capabilities.battery, true);
  assert.equal(holfuyUnwrapped.samplingWindowSeconds, 60);
  assert.equal(holfuyUnwrapped.recommendedPollSeconds, 60);

  const owmUnwrapped = unwrapAggregatorStation({
    ...windsMobiBase,
    locator: { pvCode: 'pioupiou', pvId: '42', windsMobiId: 'wm-1' },
  });
  assert.equal(owmUnwrapped.vendor, 'openwindmap');
  assert.equal(owmUnwrapped.capabilities.history, false);
  assert.equal(owmUnwrapped.capabilities.temperature, false);
  assert.equal(owmUnwrapped.samplingWindowSeconds, 240);
  assert.equal(owmUnwrapped.recommendedPollSeconds, 60);

  const wgUnwrapped = unwrapAggregatorStation({
    ...windsMobiBase,
    locator: { pvCode: 'wg', pvId: '999', windsMobiId: 'wm-1' },
  });
  assert.equal(wgUnwrapped.vendor, 'windguru');
  assert.equal(wgUnwrapped.capabilities.history, false);
  assert.equal(wgUnwrapped.samplingWindowSeconds, 60);
  assert.equal(wgUnwrapped.recommendedPollSeconds, 60);

  const zephyrBase = {
    ...windsMobiBase,
    uid: 'zephyr:z-1',
    vendor: 'zephyr',
    nativeId: 'z-1',
    country: 'NZ',
    latitude: -43.5,
    longitude: 172.6,
    timeZone: 'Pacific/Auckland',
    capabilities: { gustLull: true, temperature: true, conditions: false, history: false },
    samplingWindowSeconds: 60,
    recommendedPollSeconds: 300,
  };

  const wuUnwrapped = unwrapAggregatorStation({
    ...zephyrBase,
    locator: { zephyrId: 'z-1', zephyrType: 'wu', externalId: 'ICHCH1' },
  });
  assert.equal(wuUnwrapped.vendor, 'wunderground');
  assert.equal(wuUnwrapped.capabilities.conditions, true);
  assert.equal(wuUnwrapped.capabilities.history, false);
  assert.equal(wuUnwrapped.recommendedPollSeconds, 120);

  const wlUnwrapped = unwrapAggregatorStation({
    ...zephyrBase,
    locator: { zephyrId: 'z-1', zephyrType: 'wl', externalId: '12345' },
  });
  assert.equal(wlUnwrapped.vendor, 'weatherlink');
  assert.equal(wlUnwrapped.capabilities.conditions, true);
  assert.equal(wlUnwrapped.capabilities.history, false);
  assert.equal(wlUnwrapped.recommendedPollSeconds, 60);
});

test('discoverStations normalizes longitude=180 to -180 and nulls invalid upstream timeZones', async () => {
  const seed = {
    ...INITIAL_SEED_STATIONS.find(station => station.vendor === 'holfuy'),
    uid: 'holfuy:99999',
    nativeId: '99999',
    latitude: 52.0,
    longitude: 180,
    country: 'US',
    timeZone: 'Invalid/Upstream_Zone',
  };
  const catalogue = await discoverStations({
    vendors: ['holfuy'],
    regions: ['US'],
    seeds: [seed],
    includeRemoteDiscovery: false,
    environment: {
      now: () => new Date('2026-10-26T12:00:00Z'),
      logger: () => {},
      fetch: async () => { throw new Error('unexpected network call'); },
    },
  });
  assert.equal(catalogue.stations.length, 1);
  assert.equal(catalogue.stations[0].longitude, -180);
  assert.equal(catalogue.stations[0].timeZone, null);
});
