import assert from 'node:assert/strict';
import test from 'node:test';
import {
  awcProvider, conaguaProvider, createProviderFetch, ecccProvider, nwsProvider, loadClimateNetStation, loadEcccStation, loadHydrometAmStation, loadIemStation,
  loadNdbcStation, loadRawsStation, loadSnotelStation, loadWuPwsStation, loadSynopticStation, loadAmbientStation, memoryCache,
  parseAmbientDeviceObservation, parseAprsWxPacket, parseAvalancheCanadaMeasurements, parseAvalancheCanadaStations,
  parseAwcMetarEntry, parseClimateNetDeviceList, parseClimateNetGraph, parseClimateNetLatest, parseConaguaEmaObservation, parseEcccSwobRealtime,
  parseEcccSwobStations, parseIemCurrentRow, parseIemNetworkGeoJson,
  parseNdbcLatestObs, parseNdbcRealtime2, parseNwsLatestObservation,
  parseNwsStationsCollection, parseOgimetSynopBatch, parseOgimetSynopLine, parseRawsFeature, parseSnowObsCurrentGeoJson, parseSnotelDataResponse,
  parseSnotelStationsList, parseSynopticLatest, parseSynopticStationEntry, parseWindGuruStationsList, parseWindsMobiEntry, parseWindyPwsResponse,
  parseWuNearLocations, parseWuPwsCurrent, resolveSynopticToken, selectSynopticToken,
  classifySynopticError, classifySynopticResponse, synopticProvider, wundergroundProvider, ambientProvider,
} from '../dist/index.js';

const time = '2026-10-26T18:00:00Z';
const now = Date.parse('2026-10-26T18:05:00Z');
const station = (vendor, nativeId = 'TEST', locator = {}) => ({
  uid: `${vendor}:${nativeId}`, vendor, nativeId, name: 'Synthetic fixture',
  latitude: 47, longitude: -122, elevationM: null, country: null, region: null,
  timeZone: null, pageUrl: null, capabilities: { gustLull: true, temperature: true, conditions: true, history: false },
  samplingWindowSeconds: 600, recommendedPollSeconds: 120, locator,
});
const environment = (payload, requests = [], logs = []) => ({
  now: () => new Date(now), cache: memoryCache(), logger: event => logs.push(event),
  fetch: createProviderFetch({
    minIntervalMs: 0,
    baseDelayMs: 0,
    fetch: async input => {
      requests.push(String(input));
      const body = typeof payload === 'function' ? payload(new URL(input)) : payload;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body));
    },
  }),
});
const collection = properties => ({ features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [-122, 47] }, properties }] });

test('NWS requires measured wind and interprets explicit measurement units', () => {
  const props = { timestamp: time, windSpeed: { value: 36, unitCode: 'wmoUnit:km_h-1' },
    temperature: { value: 50, unitCode: 'wmoUnit:degF' },
    seaLevelPressure: { value: 101325, unitCode: 'wmoUnit:Pa' } };
  const parsed = parseNwsLatestObservation(JSON.stringify({ properties: props }));
  assert.equal(parsed.windAvgMps, 10);
  assert.equal(parsed.temperatureC, 10);
  assert.equal(parsed.conditions.seaLevelPressureHpa, 1013.25);
  for (const windSpeed of [null, { value: null }, { value: -1, unitCode: 'wmoUnit:km_h-1' }, { value: 10, unitCode: 'unknown' }]) {
    assert.throws(() => parseNwsLatestObservation(JSON.stringify({ properties: { ...props, windSpeed } })), /wind/);
  }
  assert.equal(parseNwsLatestObservation(JSON.stringify({ properties: { ...props, windSpeed: { value: 0, unitCode: 'wmoUnit:m_s-1' } } })).windAvgMps, 0);
  const metadata = parseNwsStationsCollection(JSON.stringify(collection({ stationIdentifier: 'TEST' })))[0];
  assert.equal(metadata.timeZone, null);
});

test('ECCC parses documented minute fields, units and exact station identity', async () => {
  // Shape follows official SWOB GeoJSON: identity/date use -value; measurements use -uom.
  const properties = { 'msc_id-value': '4016699', 'tc_id-value': 'WDJ', 'date_tm-value': time,
    avg_wnd_spd_10m_pst1mt: 18, 'avg_wnd_spd_10m_pst1mt-uom': 'km/h',
    avg_wnd_dir_10m_pst1mt: 325, mslp: 101.3, 'mslp-uom': 'kPa' };
  const payload = collection(properties);
  payload.features.push({ properties: { ...properties, 'msc_id-value': 'OTHER', 'tc_id-value': 'XYZ', 'date_tm-value': '2026-10-26T18:04:00Z', avg_wnd_spd_10m_pst1mt: 90 } });
  const parsed = parseEcccSwobRealtime(JSON.stringify(payload), '4016699');
  assert.equal(parsed.windAvgMps, 5);
  assert.equal(parsed.windDirectionDeg, 325);
  assert.equal(parsed.conditions.seaLevelPressureHpa, 1013);
  assert.throws(() => parseEcccSwobRealtime(JSON.stringify(collection({ ...properties, avg_wnd_spd_10m_pst1mt: null }))), /valid/);
  assert.throws(() => parseEcccSwobRealtime(JSON.stringify(payload), 'MISSING'), /valid/);
  const requests = [];
  const loaded = await loadEcccStation({ station: station('eccc', 'CWDJ', { mscId: '4016699' }) }, { environment: environment(payload, requests) });
  assert.equal(loaded.status, 'ok');
  assert.equal(new URL(requests[0]).searchParams.get('msc_id-value'), '4016699');
  assert.equal(new URL(requests[0]).searchParams.has('bbox'), false);
  const metadata = parseEcccSwobStations(JSON.stringify(collection({ iata_id: 'CWDJ', msc_id: '4016699', province_territory: 'Saskatchewan' })))[0];
  assert.equal(metadata.timeZone, null);
  assert.equal(metadata.region, 'Saskatchewan');
});

test('SNOTEL converts the declared data timezone and does not combine different observation times', async () => {
  const triplet = '999:WA:SNTL';
  const payload = [{ stationTriplet: triplet, data: [
    { stationElement: { elementCode: 'WSPDV', storedUnitCode: 'mph' }, values: [{ date: '2026-10-26 10:00', value: 10 }, { date: 'invalid', value: 30 }] },
    { stationElement: { elementCode: 'TOBS', storedUnitCode: 'degF' }, values: [{ date: '2026-10-26 09:00', value: 50 }] },
  ] }];
  const parsed = parseSnotelDataResponse(JSON.stringify(payload), -8, triplet);
  assert.equal(parsed.observedAt, '2026-10-26T18:00:00.000Z');
  assert.ok(Math.abs(parsed.windAvgMps - 4.4704) < 1e-8);
  assert.equal(parsed.temperatureC, null);
  assert.throws(() => parseSnotelDataResponse(JSON.stringify(payload)), /timestamp/);
  const requests = [];
  const loaded = await loadSnotelStation({ station: station('snotel', triplet, { dataTimeZone: -8 }) }, { environment: environment(payload, requests) });
  assert.equal(loaded.status, 'ok');
  assert.equal(new URL(requests[0]).searchParams.get('beginDate'), '-24');
  const metadata = parseSnotelStationsList(JSON.stringify([{ stationTriplet: triplet, latitude: 47, longitude: -122, dataTimeZone: -8, elevation: 1000 }]))[0];
  assert.equal(metadata.locator.dataTimeZone, -8);
  assert.equal(metadata.timeZone, null);
});

test('IEM uses UTC timestamps, network-scoped identities, and never substitutes another station', async () => {
  const row = { station: 'TEST', utc_valid: '2026-10-26 18:00:00', sknt: 10, alti: 29.92 };
  assert.equal(parseIemCurrentRow(row).reading.observedAt, '2026-10-26T18:00:00.000Z');
  assert.equal(parseIemCurrentRow({ ...row, utc_valid: undefined, local_valid: '2026-10-26 18:00:00' }), null);
  assert.equal(parseIemCurrentRow(row).reading.conditions.seaLevelPressureHpa, null);
  const feature = { ...collection({ sname: 'Example', country: 'US' }).features[0], id: 'TEST' };
  const one = parseIemNetworkGeoJson(JSON.stringify({ features: [feature] }), 'WA_ASOS')[0];
  const two = parseIemNetworkGeoJson(JSON.stringify({ features: [feature] }), 'WA_DCP')[0];
  assert.notEqual(one.uid, two.uid);
  assert.equal(one.timeZone, null);
  const requests = [];
  const loaded = await loadIemStation({ station: one }, { environment: environment({ data: [{ ...row, station: 'OTHER' }] }, requests) });
  assert.equal(loaded.status, 'unavailable');
  assert.equal(new URL(requests[0]).searchParams.get('station'), 'TEST');
});

test('RAWS rejects neighboring station substitution and malformed timestamps', async () => {
  const raw = { attributes: { NWSID: 'OTHER', StationName: 'Other', ObservationTime: time, WindSpeed: 10 }, geometry: { x: -122, y: 47 } };
  assert.equal(parseRawsFeature({ ...raw, attributes: { ...raw.attributes, ObservationTime: 'yesterday' } }).reading, null);
  const loaded = await loadRawsStation({ station: station('raws') }, { environment: environment({ features: [raw] }) });
  assert.equal(loaded.status, 'unavailable');
  const realShape = parseRawsFeature({ attributes: {
    StationID: '18053677', NESSID: '32D3E21C', ObservedDate: 1793037600000,
    WindSpeedMPH: '5 mph', WindDirDegrees: '295 degrees ', WindSpeedPeak: '13 mph',
    AirTempStandPlace: '50 deg. F', RelativeHumidity: '21 % ', RainAccumulation: '0 inches',
    SolarRadiation: '694 w/m2', Latitude: 37.7, Longitude: -119.6,
  } });
  assert.equal(realShape.reading.temperatureC, 10);
  assert.equal(realShape.reading.windDirectionDeg, 295);
  assert.ok(Math.abs(realShape.reading.windAvgMps - 2.2352) < 1e-8);
});

test('NDBC preserves valid numeric values, validates dates, and requests lowercase realtime filenames', async () => {
  const line = 'TEST 10 99.0 2026 10 26 18 00 180 5 7 MM MM MM MM 999 MM 12 14 10 MM MM';
  const parsed = parseNdbcLatestObs(line)[0];
  assert.equal(parsed.station.longitude, 99);
  assert.equal(parsed.reading.conditions.seaLevelPressureHpa, 999);
  assert.deepEqual(parseNdbcLatestObs(line.replace('2026 10 26', '2026 02 30')), []);
  const realtime = '2026 10 26 18 00 180 5 7 MM MM MM MM 999 12 14 10';
  const requests = [];
  const loaded = await loadNdbcStation({ station: station('ndbc', 'ABCD1') }, { environment: environment(realtime, requests), mode: 'full' });
  assert.equal(loaded.status, 'ok');
  assert.ok(requests[0].endsWith('/abcd1.txt'));
  assert.throws(() => parseNdbcRealtime2(realtime.replace('2026 10 26', '2026 13 26')), /no valid/);
});

test('Avalanche history skips malformed points and selects the latest observation by timestamp', () => {
  const parsed = parseAvalancheCanadaMeasurements(JSON.stringify([
    { dateTime: time, wind_speed: 18 },
    { dateTime: '2026-10-26T17:00:00Z', wind_speed: 9 },
    { dateTime: time, wind_speed: 100_000 },
    { dateTime: 'bad', wind_speed: 0 },
  ]));
  assert.equal(parsed.reading.windAvgMps, 5);
  assert.equal(parsed.history.points.length, 2);
});

test('CONAGUA needs an actual observation endpoint and never invents freshness', async () => {
  const config = conaguaProvider.toStationConfig(station('conagua'));
  assert.equal((await config.load()).reason, 'not_configured');
  assert.throws(() => parseConaguaEmaObservation(JSON.stringify({ vel_viento: 18 }), now), /timestamp/);
  assert.equal(parseConaguaEmaObservation(JSON.stringify({ vel_viento: 18, fecha: time })).windAvgMps, 5);
  assert.throws(() => parseConaguaEmaObservation(JSON.stringify([{ id: 'OTHER', vel_viento: 18, fecha: time }]), undefined, 'TEST'), /empty/);
});

test('APRS preserves packet observation time, including UTC month rollover', () => {
  const packet = 'CW0001>APRS,TCPXX*:@261800z4729.97N/12200.54W_315/012g018t058r000p000P000h65b10142';
  assert.equal(parseAprsWxPacket(packet, now, 'CW0001').observedAt, '2026-10-26T18:00:00.000Z');
  assert.equal(parseAprsWxPacket(packet.replace('261800z', '312350z'), Date.parse('2026-11-01T00:05:00Z')).observedAt, '2026-10-31T23:50:00.000Z');
  assert.throws(() => parseAprsWxPacket(packet.replace('@261800z', '!'), now), /timestamp/);
  assert.throws(() => parseAprsWxPacket(packet, now, 'OTHER'), /timestamp/);
});

test('Windy ignores missing final samples, sorts observations, and converts Kelvin', () => {
  const parsed = parseWindyPwsResponse(JSON.stringify({ ts: [1793037600, 1793034000, 1e30, 1793038200], wind: [5, 3, 10, null], temp: [283.15, 278.15] }));
  assert.equal(parsed.reading.windAvgMps, 5);
  assert.equal(parsed.reading.temperatureC, 10);
  assert.equal(parsed.history.points[0].windAvgMps, 3);
});

test('Synoptic requires dated wind and does not mark old sensor values current', () => {
  const payload = { STATION: [{ STID: 'TEST', OBSERVATIONS: {
    wind_speed_value_1: { value: 5, date_time: time },
    wind_gust_value_1: { value: 20, date_time: '2025-01-01T00:00:00Z' },
    sea_level_pressure_value_1: { value: 101325, date_time: time },
  } }] };
  const parsed = parseSynopticLatest(JSON.stringify(payload), 'TEST');
  assert.equal(parsed.windGustMps, null);
  assert.equal(parsed.conditions.seaLevelPressureHpa, 1013.25);
  assert.throws(() => parseSynopticLatest(JSON.stringify(payload), 'OTHER'), /missing/);
  delete payload.STATION[0].OBSERVATIONS.wind_speed_value_1.date_time;
  assert.throws(() => parseSynopticLatest(JSON.stringify(payload)), /missing/);
});

test('credential-backed providers reject blank configuration; WU/Ambient retain source timestamps and units', async () => {
  for (const [provider, vendor, credentials] of [
    [wundergroundProvider, 'wunderground', { wuApiKey: ' ' }],
    [synopticProvider, 'synoptic', { synopticToken: ' ' }],
    [ambientProvider, 'ambient', { ambientApiKey: ' ', ambientApplicationKey: 'x' }],
  ]) assert.equal((await provider.toStationConfig(station(vendor), credentials).load()).reason, 'not_configured');
  const wu = { observations: [{ stationID: 'TEST', obsTimeUtc: time, metric: { windSpeed: 18 } }] };
  assert.equal(parseWuPwsCurrent(JSON.stringify(wu), 'TEST').windAvgMps, 5);
  assert.throws(() => parseWuPwsCurrent(JSON.stringify(wu), 'OTHER'), /no observations/);
  assert.throws(() => parseAmbientDeviceObservation(JSON.stringify({ dateutc: 1e30, windspeedmph: 10 })), /dateutc/);
});

test('AWC default remote discovery uses requested coverage and reports partial failures', async () => {
  const requests = [];
  const parsed = await awcProvider.discover({ regions: ['AM'], includeRemoteDiscovery: true, environment: environment([{ icaoId: 'TEST', lat: 40, lon: 44, obsTime: 1793037600, wspd: 0 }], requests) });
  assert.equal(parsed.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0]).searchParams.get('bbox'), '38.84,43.44,41.3,46.63');
  const logs = [];
  await awcProvider.discover({ regions: ['AM'], includeRemoteDiscovery: true, environment: { ...environment([], [], logs), fetch: async () => new Response('', { status: 503 }) } });
  assert.ok(logs.some(event => event.message.includes('failed')));
  const emptyLogs = [];
  const empty = await awcProvider.discover({ regions: ['AM'], includeRemoteDiscovery: true, environment: { ...environment([], [], emptyLogs), fetch: async () => new Response(null, { status: 204 }) } });
  assert.deepEqual(empty, []);
  assert.deepEqual(emptyLogs.filter(event => event.code === 'upstream_failure'), [], 'a box with no METARs is a valid empty answer');
  assert.equal(parseAwcMetarEntry({ icaoId: 'TEST', lat: 40, lon: 44, obsTime: 1e30, wspd: 5 }), null);
});

test('authenticated PWS caches do not reuse another credential scope', async () => {
  for (const [load, vendor, configurations, response] of [
    [loadWuPwsStation, 'wunderground', [{ apiKey: 'first' }, { apiKey: 'second' }], { observations: [{ stationID: 'TEST', obsTimeUtc: time, metric: { windSpeed: 18 } }] }],
    [loadSynopticStation, 'synoptic', [{ token: 'first' }, { token: 'second' }], { STATION: [{ STID: 'TEST', OBSERVATIONS: { wind_speed_value_1: { value: 5, date_time: time } } }] }],
    [loadAmbientStation, 'ambient', [{ apiKey: 'same', applicationKey: 'first' }, { apiKey: 'same', applicationKey: 'second' }], [{ dateutc: now - 300000, windspeedmph: 10 }]],
  ]) {
    const requests = [];
    const env = environment(response, requests);
    for (const credentials of configurations) {
      const loaded = await load({ station: station(vendor), ...credentials }, { environment: env });
      assert.equal(loaded.status, 'ok', vendor);
    }
    assert.equal(requests.length, 2, vendor);
  }
});

test('national catalogue discovery follows pagination instead of silently dropping stations', async () => {
  const canadian = await ecccProvider.discover({ regions: ['CA'], includeRemoteDiscovery: true,
    environment: environment(url => {
      if (url.pathname.includes('swob-realtime')) return { features: [] };
      const second = url.searchParams.has('offset');
      return { ...collection({ iata_id: second ? 'CWBB' : 'CWAA' }),
        links: second ? [] : [{ rel: 'next', href: '?f=json&offset=1' }] };
    }),
  });
  assert.deepEqual(canadian.map(row => row.nativeId), ['CWAA', 'CWBB']);
  const american = await nwsProvider.discover({ regions: ['US'], includeRemoteDiscovery: true,
    environment: environment(url => {
      if (url.searchParams.get('state') !== 'AK') return { features: [] };
      const second = url.searchParams.has('cursor');
      return { ...collection({ stationIdentifier: second ? 'TWOT' : 'ONET' }),
        pagination: second ? {} : { next: '?state=AK&cursor=next' } };
    }),
  });
  assert.deepEqual(american.map(row => row.nativeId), ['ONET', 'TWOT']);
});

test('AWC subdivides capped responses without dropping the initial partial results', async () => {
  const requests = [];
  const row = { icaoId: 'TEST', lat: 40, lon: 44, obsTime: 1793037600, wspd: 5 };
  const result = await awcProvider.discover({ regions: ['AM'], includeRemoteDiscovery: true,
    environment: environment(() => requests.length === 1 ? Array.from({ length: 400 }, () => row) : [], requests),
  });
  assert.equal(requests.length, 3);
  assert.equal(result.length, 1);
});

test('Armenia ClimateNet and Hydromet WMO SYNOP parsers and adapters normalize observations and history', async () => {
  const devices = parseClimateNetDeviceList(JSON.stringify([
    { generated_id: 9, location_en: 'Sevan', region_en: 'Gegharkunik', latitude: '40.5426', longitude: '44.9579', altitude: 1888, Status: 'online', Wind: 'valid' },
    { generated_id: 2, location_en: 'Panik', region_en: 'Shirak', latitude: '40.659', longitude: '43.972', altitude: 1674, Status: 'offline', Wind: 'nodata' },
  ]));
  assert.equal(devices.length, 1);
  assert.equal(devices[0].uid, 'climatenet:9');
  assert.equal(devices[0].country, 'AM');
  assert.equal(devices[0].category, 'mountain');

  const latest = parseClimateNetLatest(JSON.stringify([
    { time: '2026-10-26T22:00:00', speed: 3.4, direction: 'SW', temperature: 8.5, humidity: 72, pressure: 816, uv: 1, rain: 0.2 },
  ]), 'Asia/Yerevan');
  assert.equal(latest.observedAt, '2026-10-26T18:00:00.000Z');
  assert.equal(latest.windAvgMps, 3.4);
  assert.equal(latest.windDirectionDeg, 225);
  assert.equal(latest.temperatureC, 8.5);
  assert.equal(latest.conditions.seaLevelPressureHpa, null);

  const graph = parseClimateNetGraph(JSON.stringify([
    { time_interval: '2026-10-26T21:45:00', speed: 2.1, direction: 'W', temperature: 8.2, pressure: 815 },
    { time_interval: '2026-10-26T22:00:00', speed: 3.4, direction: 'SW', temperature: 8.5, pressure: 816 },
  ]), 'Asia/Yerevan');
  assert.equal(graph.points.length, 2);
  assert.equal(graph.points[0].seaLevelPressureHpa, null);
  assert.equal(graph.points[1].seaLevelPressureHpa, null);

  const loadedCn = await loadClimateNetStation({ station: devices[0] }, {
    mode: 'full',
    environment: environment(url => url.pathname.includes('/graph/')
      ? [{ time_interval: '2026-10-26T21:45:00', speed: 2.1 }, { time_interval: '2026-10-26T22:00:00', speed: 3.4 }]
      : [{ time: '2026-10-26T22:00:00', speed: 3.4, direction: 'SW', temperature: 8.5 }]),
  });
  assert.equal(loadedCn.status, 'ok');
  assert.equal(loadedCn.reading.windAvgMps, 3.4);
  assert.equal(loadedCn.history.points.length, 2);

  const synopLines = [
    '37699,2026,10,26,15,00,AAXX 26151 37699 326// 31804 10084 20060 38154 40182 54000 333 91109=',
    '37699,2026,10,26,18,00,AAXX 26181 37699 329// 22706 11015 21032 38157 40195 52003 333 91112=',
    '37789,2026,10,26,18,00,AAXX 26181 37789 329// 22706 11015 21032 38157 40195 52003 333 91112=',
  ].join('\n');
  const firstSynop = parseOgimetSynopLine(synopLines.split('\n')[0]);
  assert.equal(firstSynop.wmoId, '37699');
  assert.equal(firstSynop.reading.windAvgMps, 4);
  assert.equal(firstSynop.reading.windGustMps, 9);
  assert.equal(firstSynop.reading.windDirectionDeg, 180);
  assert.equal(firstSynop.reading.temperatureC, 8.4);
  assert.equal(firstSynop.reading.conditions.seaLevelPressureHpa, 1018.2);

  const batch = parseOgimetSynopBatch(synopLines, '37699');
  assert.equal(batch.reading.windAvgMps, 6);
  assert.equal(batch.reading.windGustMps, 12);
  assert.equal(batch.reading.temperatureC, -1.5);
  assert.equal(batch.history.points.length, 2);

  const synopRequests = [];
  const synopEnvironment = environment(synopLines, synopRequests);
  const loadedSynop = await loadHydrometAmStation(
    { station: { ...station('hydromet_am', '37699'), country: 'AM', timeZone: 'Asia/Yerevan' } },
    { environment: synopEnvironment },
  );
  assert.equal(loadedSynop.status, 'ok');
  assert.equal(loadedSynop.reading.windAvgMps, 6);
  // Every station in the country shares one cached state batch, not one request each.
  const otherSynop = await loadHydrometAmStation(
    { station: { ...station('hydromet_am', '37789'), country: 'AM', timeZone: 'Asia/Yerevan' } },
    { environment: synopEnvironment },
  );
  assert.equal(otherSynop.status, 'ok');
  assert.equal(synopRequests.length, 1);
  assert.equal(new URL(synopRequests[0]).searchParams.get('state'), 'Arme');
});

test('Synoptic API keys exchange via /v2/auth and Synoptic/WU discovery parsers preserve station metadata and aliases', async () => {
  const requests = [];
  const env = environment(url => {
    if (url.pathname.includes('/v2/auth')) return { TOKEN: 'exchanged-32-char-synoptic-token' };
    return {
      STATION: [
        {
          STID: 'MD012',
          NAME: 'I-68 at Sideling Hill',
          LATITUDE: '39.7102',
          LONGITUDE: '-78.27575',
          ELEVATION: '1580',
          STATE: 'MD',
          COUNTRY: 'US',
          TIMEZONE: 'America/New_York',
          MNET_ID: '99',
          UNITS: { elevation: 'ft' },
          OBSERVATIONS: {
            wind_speed_value_1: { value: 6.5, date_time: time },
            wind_gust_value_1: { value: 9.2, date_time: time },
            wind_direction_value_1: { value: 270, date_time: time },
          },
        },
      ],
    };
  }, requests);

  // Pre-provisioned tokens are returned directly regardless of length with zero /v2/auth calls.
  const longPreProvisionedToken = 'KuO1KE6W3255d1f4n3Bc5KiLCus57tSXa1DcKnggu4';
  const token = await resolveSynopticToken(` ${longPreProvisionedToken} `, env);
  assert.equal(token, longPreProvisionedToken);
  assert.equal(requests.length, 0);

  assert.deepEqual(
    selectSynopticToken({ synopticToken: 'live-tok', synopticCrawlToken: 'crawl-tok' }, 'discovery'),
    { token: 'crawl-tok', label: 'SYNOPTIC_CRAWL_TOKEN' },
  );
  assert.deepEqual(
    selectSynopticToken({ synopticToken: 'live-tok', synopticCrawlToken: 'crawl-tok' }, 'live'),
    { token: 'live-tok', label: 'SYNOPTIC_TOKEN' },
  );
  assert.deepEqual(
    selectSynopticToken({ synopticToken: 'live-tok' }, 'discovery'),
    { token: 'live-tok', label: 'SYNOPTIC_TOKEN' },
  );
  assert.equal(selectSynopticToken({ synopticApiKey: 'deprecated-key-only' }, 'live'), null);
  assert.equal(selectSynopticToken({ synopticApiKey: 'deprecated-key-only' }, 'discovery'), null);

  assert.equal(
    classifySynopticResponse(JSON.stringify({ SUMMARY: { RESPONSE_CODE: 2, RESPONSE_MESSAGE: 'Zero results' }, STATION: [] })).outcome,
    'empty_valid',
  );
  assert.equal(
    classifySynopticResponse(JSON.stringify({ SUMMARY: { RESPONSE_CODE: 403, RESPONSE_MESSAGE: 'Forbidden' } })).outcome,
    'auth_denied',
  );
  assert.equal(
    classifySynopticResponse(JSON.stringify({ SUMMARY: { RESPONSE_CODE: 200, RESPONSE_MESSAGE: 'Invalid token supplied' } })).outcome,
    'auth_denied',
  );
  assert.equal(
    classifySynopticResponse(JSON.stringify({ SUMMARY: { RESPONSE_CODE: 429, RESPONSE_MESSAGE: 'Rate limit exceeded' } })).outcome,
    'rate_limited',
  );
  assert.equal(
    classifySynopticResponse(JSON.stringify({ SUMMARY: { RESPONSE_CODE: 500, RESPONSE_MESSAGE: 'Internal error' } })).outcome,
    'upstream_error',
  );
  assert.equal(classifySynopticResponse('not-json').outcome, 'malformed');
  assert.deepEqual(classifySynopticError(new Error('Synoptic discovery us-batch-0 returned 403')), {
    outcome: 'auth_denied',
    httpStatus: 403,
  });
  assert.deepEqual(classifySynopticError(new Error('Synoptic discovery us-batch-0 is rate limiting requests')), {
    outcome: 'rate_limited',
    httpStatus: 429,
  });

  // HTTP 403 and HTTP 200 summary-denial emit safe auth_denied diagnostics without leaking tokens or URLs.
  const secretToken = 'SUPER_SECRET_SYNOPTIC_TOKEN_XYZ';
  for (const scenario of ['http_403', 'summary_denial']) {
    const logs = [];
    const seenUrls = [];
    const diagEnv = {
      now: () => new Date(now),
      cache: memoryCache(),
      logger: event => logs.push(event),
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async input => {
          seenUrls.push(String(input));
          if (scenario === 'http_403') {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response(
            JSON.stringify({
              SUMMARY: { RESPONSE_CODE: 401, RESPONSE_MESSAGE: 'Invalid token' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      }),
    };
    const found = await synopticProvider.discover({
      regions: ['US'],
      credentials: { synopticCrawlToken: secretToken },
      environment: diagEnv,
    });
    assert.deepEqual(found, []);
    // Short-circuits after first denied batch instead of hammering all 6 US batches.
    assert.equal(seenUrls.length, 1);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'error');
    assert.equal(logs[0].detail.outcome, 'auth_denied');
    assert.equal(logs[0].detail.httpStatus, scenario === 'http_403' ? 403 : 200);
    assert.equal(logs[0].detail.summaryCode, scenario === 'http_403' ? null : 401);
    assert.equal(logs[0].detail.endpoint, '/v2/stations/latest');
    assert.equal(logs[0].detail.regionBatch, 'us-batch-0');
    assert.equal(logs[0].detail.credentialLabel, 'SYNOPTIC_CRAWL_TOKEN');
    assert.equal(JSON.stringify(logs).includes(secretToken), false);
    assert.equal(JSON.stringify(logs).includes('api.synopticdata.com'), false);
  }

  const parsedSyn = parseSynopticStationEntry({
    STID: 'EW4821',
    NAME: 'CWOP EW4821',
    LATITUDE: '39.7215',
    LONGITUDE: '-76.5495',
    ELEVATION: '705',
    STATE: 'PA',
    COUNTRY: 'US',
    MNET_ID: '65',
    UNITS: { elevation: 'ft' },
    OBSERVATIONS: { wind_speed_value_1: { value: 4.0, date_time: time } },
  });
  assert.equal(parsedSyn.station.uid, 'synoptic:EW4821');
  assert.deepEqual(parsedSyn.station.aliases, ['cwop:EW4821']);
  assert.equal(parsedSyn.reading.windAvgMps, 4.0);

  const wuNear = parseWuNearLocations(
    JSON.stringify({
      location: {
        stationId: ['IHATIS1', 'KVAWOODS74'],
        stationName: ['Hatis', 'Woodstock'],
        latitude: [40.3347, 38.8705],
        longitude: [44.7324, -78.4495],
        country: ['AM', 'US'],
        adminDistrictCode: [null, 'VA'],
        distanceKm: [60.1, 0.07],
      },
    }),
    15,
    true,
  );
  assert.equal(wuNear.length, 2);
  assert.equal(wuNear[0].country, 'AM');
  assert.equal(wuNear[1].region, 'VA');
});

test('NDBC streams >600 KiB realtime2 fixtures with Range header and returns full 6h history', async () => {
  const header = [
    '#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE',
    '#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft',
  ];
  const baseMs = Date.parse('2026-10-26T18:00:00Z');
  const rows = [...header];
  // 7,500 rows (~650 KiB, exceeding the 512 KiB default fetchUpstreamText cap) newest-first, 10-minute spacing.
  for (let i = 0; i < 7500; i += 1) {
    const dt = new Date(baseMs - i * 10 * 60_000);
    const yyyy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mn = String(dt.getUTCMinutes()).padStart(2, '0');
    const wspd = (5 + (i % 7) * 0.5).toFixed(1).padStart(4, ' ');
    const gst = (7 + (i % 7) * 0.5).toFixed(1).padStart(4, ' ');
    rows.push(`${yyyy} ${mm} ${dd} ${hh} ${mn} 180 ${wspd} ${gst}  1.2   8   5.1 190 1015.2  14.5  16.0  11.0  MM  +0.1    MM`);
  }
  const bigBody = rows.join('\n') + '\n';
  assert.ok(Buffer.byteLength(bigBody, 'utf8') > 600_000, 'fixture must exceed 600 KiB');

  let rangeHeader = null;
  const loaded = await loadNdbcStation(
    { station: station('ndbc', '41009') },
    {
      mode: 'full',
      historyHours: 6,
      environment: {
        now: () => new Date(baseMs),
        cache: memoryCache(),
        logger: () => {},
        fetch: async (_input, init) => {
          rangeHeader = new Headers(init?.headers).get('Range');
          // Simulate an upstream that ignores Range and returns the full >600 KiB body.
          return new Response(bigBody, { status: 200, headers: { 'Content-Type': 'text/plain' } });
        },
      },
    },
  );

  assert.equal(rangeHeader, 'bytes=0-131071');
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.reading.observedAt, '2026-10-26T18:00:00.000Z');
  assert.ok(loaded.history, 'expected non-null 6h history');
  // 0h through 6h inclusive at 10-minute cadence = 37 points.
  assert.equal(loaded.history.points.length, 37);
  assert.equal(loaded.history.points[0].observedAt, '2026-10-26T12:00:00.000Z');
  assert.equal(loaded.history.points[36].observedAt, '2026-10-26T18:00:00.000Z');
});

test('NDBC logs explicit history fallback diagnostics when realtime2 fails and falls back to latest_obs.txt', async () => {
  const events = [];
  const latestObs = '41009 28.508 -80.185 2026 10 26 18 00 180 6.0 8.0 MM MM MM MM 1015.0 MM 22.0 24.0 18.0 MM MM';
  const loaded = await loadNdbcStation(
    { station: station('ndbc', '41009') },
    {
      mode: 'full',
      historyHours: 6,
      environment: {
        now: () => new Date('2026-10-26T18:00:00Z'),
        cache: memoryCache(),
        logger: event => { events.push(event); },
        fetch: async input => {
          const url = String(input instanceof Request ? input.url : input);
          if (url.includes('/realtime2/')) {
            return new Response('not found', { status: 404 });
          }
          return new Response(latestObs, { status: 200, headers: { 'Content-Type': 'text/plain' } });
        },
      },
    },
  );

  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.reading.windAvgMps, 6.0);
  assert.equal(loaded.history, null);
  const fallbackEvent = events.find(e => e.detail?.fallback === 'latest_obs');
  assert.ok(fallbackEvent, 'expected explicit history fallback diagnostic log');
  assert.equal(fallbackEvent.level, 'warn');
  assert.equal(fallbackEvent.code, 'upstream_failure');
  assert.equal(fallbackEvent.detail.stationId, '41009');
});

test('NDBC drops unterminated trailing line fragment on HTTP 206 Partial Content responses', async () => {
  const partialBody = [
    '#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE',
    '#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft',
    '2026 10 26 18 00 180  6.0  8.0  1.2   8   5.1 190 1015.2  14.5  16.0  11.0  MM  +0.1    MM',
    '2026 10 26 17 50 180  5.5  7.5  1.2   8   5.1 190 1015.0  14.2  16.0  11.0  MM  +0.1    MM',
    // Truncated mid-line right inside ATMP/WTMP/DEWP (>15 columns already present) with no trailing newline:
    '2026 10 26 17 40 180  5.0  7.0  1.2   8   5.1 190 1014.8  1',
  ].join('\n');

  const loaded = await loadNdbcStation(
    { station: station('ndbc', '41009') },
    {
      mode: 'full',
      historyHours: 6,
      environment: {
        now: () => new Date('2026-10-26T18:00:00Z'),
        cache: memoryCache(),
        logger: () => {},
        fetch: async () => new Response(partialBody, {
          status: 206,
          headers: { 'Content-Type': 'text/plain', 'Content-Range': 'bytes 0-400/650000' },
        }),
      },
    },
  );

  assert.equal(loaded.status, 'ok');
  assert.ok(loaded.history);
  assert.equal(loaded.history.points.length, 2, 'truncated 206 trailing row must be dropped');
  assert.deepEqual(
    loaded.history.points.map(p => p.observedAt),
    ['2026-10-26T17:50:00.000Z', '2026-10-26T18:00:00.000Z'],
  );
});

test('upstream discovery parsers null invalid non-IANA timeZones so stations survive contract validation', async () => {
  const { parseCatalogueStation } = await import('@stations/contracts');
  const badTz = 'Not/A_Real_Zone';

  const syn = parseSynopticStationEntry({
    STID: 'TEST1', NAME: 'Synoptic Bad TZ', LATITUDE: '47.45', LONGITUDE: '-122.31',
    TIMEZONE: badTz, OBSERVATIONS: { wind_speed_value_1: { value: 3, date_time: time } },
  });
  assert.equal(syn.station.timeZone, null);
  assert.ok(parseCatalogueStation(syn.station));

  const nws = parseNwsStationsCollection(JSON.stringify({
    features: [{
      geometry: { coordinates: [-122.31, 47.45] },
      properties: { stationIdentifier: 'KSEA', name: 'Seattle', timeZone: badTz, provider: 'ASOS' },
    }],
  }));
  assert.equal(nws.length, 1);
  assert.equal(nws[0].timeZone, null);
  assert.ok(parseCatalogueStation(nws[0]));

  const iem = parseIemNetworkGeoJson(JSON.stringify({
    features: [{
      geometry: { coordinates: [-122.31, 47.45] },
      properties: { sid: 'SEA', sname: 'Seattle', tzname: badTz, state: 'WA', archive_end: null },
    }],
  }), 'WA_ASOS');
  assert.equal(iem.length, 1);
  assert.equal(iem[0].timeZone, null);
  assert.ok(parseCatalogueStation(iem[0]));

  const wg = parseWindGuruStationsList(JSON.stringify([
    { id_station: '42', name: 'WG Bad TZ', lat: 47.45, lon: -122.31, timezone: badTz, seconds_alive: 120 },
  ]));
  assert.equal(wg.length, 1);
  assert.equal(wg[0].timeZone, null);
  assert.ok(parseCatalogueStation(wg[0]));

  const avCa = parseAvalancheCanadaStations(JSON.stringify([
    { id: '101', name: 'AvCa Bad TZ', latitude: 50.1, longitude: -122.9, timezone: badTz },
  ]));
  assert.equal(avCa.length, 1);
  assert.equal(avCa[0].timeZone, null);
  assert.ok(parseCatalogueStation(avCa[0]));

  const snowObs = parseSnowObsCurrentGeoJson(JSON.stringify({
    features: [{
      properties: {
        stid: 'NW1', source: 'nwac', name: 'NWAC Bad TZ', timezone: badTz,
        latitude: 47.4, longitude: -121.5,
        data: { date_time: time, wind_speed: 10 },
      },
    }],
  }), 'NWAC', 'token', now);
  assert.equal(snowObs.length, 1);
  assert.equal(snowObs[0].station.timeZone, null);
  assert.ok(parseCatalogueStation(snowObs[0].station));

  const wm = parseWindsMobiEntry({
    _id: 'wm-bad-tz', name: 'WM Bad TZ', loc: { coordinates: [-122.31, 47.45] },
    tz: badTz, last: { _id: Math.floor(now / 1000), 'w-avg': 12 },
  });
  assert.equal(wm.station.timeZone, null);
  assert.ok(parseCatalogueStation(wm.station));
});

test('CONAGUA discovery is disabled until live-verified and drops metadata-only seeds', async () => {
  let fetches = 0;
  let ledger = null;
  const verifiedSeed = {
    ...station('conagua'),
    uid: 'conagua:EMA1',
    nativeId: 'EMA1',
    latitude: 19.4,
    longitude: -99.1,
    country: 'MX',
    locator: { endpointUrl: 'https://smn.conagua.gob.mx/ema/EMA1.json' },
  };
  const unverifiedSeed = {
    ...station('conagua'),
    uid: 'conagua:EMA2',
    nativeId: 'EMA2',
    latitude: 19.4,
    longitude: -99.1,
    country: 'MX',
    locator: { idEstacion: 'EMA2' },
  };
  const discovered = await conaguaProvider.discover({
    regions: ['MX'],
    seeds: [verifiedSeed, unverifiedSeed],
    includeRemoteDiscovery: true,
    onDiscoveryLedger: report => {
      ledger = report;
    },
    environment: {
      fetch: async () => {
        fetches += 1;
        return new Response('[]', { status: 200 });
      },
      cache: memoryCache(),
      now: () => new Date(now),
      logger: () => {},
    },
  });
  assert.equal(conaguaProvider.discoveryMode, 'disabled');
  assert.equal(fetches, 0);
  assert.deepEqual(ledger, { discoveryMode: 'disabled', expectedQueries: 0, completedQueries: 0 });
  assert.deepEqual(discovered.map(s => s.uid), ['conagua:EMA1']);
});

test('CWOP discovery raises hub cnt to 30 and adds launch-centered probes for underserved CA/MX/AM launches', async () => {
  const { cwopProvider } = await import('../dist/index.js');
  const seenUrls = [];
  let ledger = null;
  await cwopProvider.discover({
    regions: ['MX'],
    launches: [
      { slug: 'mx-tapalpa', name: 'Tapalpa', latitude: 19.95, longitude: -103.76 },
      { slug: 'mx-monterrey-launch', name: 'Chipinque', latitude: 25.61, longitude: -100.36 },
      { slug: 'mx-chiapas', name: 'San Cristobal', latitude: 16.74, longitude: -92.64 },
    ],
    includeRemoteDiscovery: true,
    onDiscoveryLedger: report => {
      ledger = report;
    },
    environment: {
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async input => {
          seenUrls.push(String(input));
          return new Response('<html><table></table></html>', { status: 200 });
        },
      }),
      cache: memoryCache(),
      now: () => new Date(now),
      logger: () => {},
    },
  });
  assert.ok(seenUrls.length >= 6, 'MX baseline hubs plus distant MX launch probe must be queried');
  assert.ok(seenUrls.every(u => u.includes('cnt=30')), 'all CWOP near queries must use cnt=30');
  assert.ok(
    seenUrls.some(u => u.includes('lat=16.74') && u.includes('lon=-92.64')),
    'distant underserved MX launch must be probed',
  );
  assert.equal(ledger?.discoveryMode, 'launch-probed');
  assert.equal(ledger?.completedQueries, ledger?.expectedQueries);
});

test('Weather Underground discovery reports seeded-only 0/0 ledger when wuApiKey is missing', async () => {
  const { wundergroundProvider } = await import('../dist/index.js');
  let fetches = 0;
  let ledger = null;
  await wundergroundProvider.discover({
    regions: ['US', 'AM'],
    includeRemoteDiscovery: true,
    onDiscoveryLedger: report => {
      ledger = report;
    },
    environment: {
      fetch: createProviderFetch({
        minIntervalMs: 0,
        baseDelayMs: 0,
        fetch: async () => {
          fetches += 1;
          return new Response('{}', { status: 200 });
        },
      }),
      cache: memoryCache(),
      now: () => new Date(now),
      logger: () => {},
    },
  });
  assert.equal(fetches, 0);
  assert.deepEqual(ledger, {
    discoveryMode: 'seeded-only',
    expectedQueries: 0,
    completedQueries: 0,
  });
});
