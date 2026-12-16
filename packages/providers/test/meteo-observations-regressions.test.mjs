import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_SEED_STATIONS,
  holfuyProvider,
  loadAwcStation,
  loadSnotelStation,
  memoryCache,
  parseAprsWxPacket,
  parseClimateNetGraph,
  parseClimateNetLatest,
  parseEcanObservation,
  parseEcccSwobRealtime,
  parseHolfuyObservation,
  parseHolfuyWidgetJson,
  parseOgimetSynopLine,
  parseOpenWindMapEntry,
  parseSnotelDataResponse,
  parseSynopticLatest,
  parseWeatherLinkBulletin,
  parseWindGuruCurrent,
  parseZephyrObservation,
} from '../dist/index.js';

const MPH_TO_MPS = 0.44704;
const KNOTS_TO_MPS = 0.5144444444444445;

test('CWOP selects newest packet from chronological findU responses (FW0696, EW5449, GW5424)', () => {
  // Real-format chronological findU rawwx.cgi response (oldest first, newest last)
  const fw0696Now = Date.parse('2026-10-26T18:50:00Z');
  const fw0696Raw = [
    'FW0696>APRS,TCPXX*,qAX,CWOP-2:@261805z4735.12N/12219.45W_245/007g021t056r000p000P000h68b10148',
    'FW0696>APRS,TCPXX*,qAX,CWOP-2:@261825z4735.12N/12219.45W_250/004g015t057r000p000P000h67b10149',
    'FW0696>APRS,TCPXX*,qAX,CWOP-2:@261848z4735.12N/12219.45W_260/001g011t058r000p000P000h66b10150',
  ].join('<br>\n');
  const fw0696 = parseAprsWxPacket(fw0696Raw, fw0696Now, 'FW0696');
  assert.equal(fw0696.observedAt, '2026-10-26T18:48:00.000Z');
  assert.ok(Math.abs(fw0696.windAvgMps - 1 * MPH_TO_MPS) < 1e-9);
  assert.ok(Math.abs(fw0696.windGustMps - 11 * MPH_TO_MPS) < 1e-9);
  // 1 mph (0.447 m/s) is below the calm threshold, so direction is nulled
  assert.equal(fw0696.windDirectionDeg, null);

  // HHMMSSh timestamps (e.g. EW5449 / GW5424) select newest and ignore future-skewed packets
  const ew5449Now = Date.parse('2026-10-26T18:50:00Z');
  const ew5449Raw = [
    'EW5449>APRS,TCPXX*,qAX,CWOP-1:@181000h3944.08N/10514.53W_180/009g014t050h45b10152',
    'EW5449>APRS,TCPXX*,qAX,CWOP-1:@184930h3944.08N/10514.53W_195/005g008t051h44b10153',
    // 5 minutes in the future (> MAX_FUTURE_SKEW_MS): must be ignored, not selected or mis-anchored
    'EW5449>APRS,TCPXX*,qAX,CWOP-1:@185500h3944.08N/10514.53W_090/020g030t052h44b10153',
  ].join('\n');
  const ew5449 = parseAprsWxPacket(ew5449Raw, ew5449Now, 'EW5449');
  assert.equal(ew5449.observedAt, '2026-10-26T18:49:30.000Z');
  assert.ok(Math.abs(ew5449.windAvgMps - 5 * MPH_TO_MPS) < 1e-9);
  assert.equal(ew5449.windDirectionDeg, 195);

  // GW5424 with APRS 000 direction (calm/missing/variable) vs 360 (true north = 0 deg)
  const gw5424ZeroDir = parseAprsWxPacket(
    'GW5424>APRS,TCPXX*,qAX,CWOP-3:@261845z5130.00N/00007.00W_000/010g014t055h70b10120',
    fw0696Now,
    'GW5424',
  );
  assert.ok(Math.abs(gw5424ZeroDir.windAvgMps - 10 * MPH_TO_MPS) < 1e-9);
  assert.equal(gw5424ZeroDir.windDirectionDeg, null);

  const gw5424North = parseAprsWxPacket(
    'GW5424>APRS,TCPXX*,qAX,CWOP-3:@261845z5130.00N/00007.00W_360/010g014t055h70b10120',
    fw0696Now,
    'GW5424',
  );
  assert.equal(gw5424North.windDirectionDeg, 0);
});

test('CWOP handles UTC month rollovers and rejects clock drift beyond MAX_FUTURE_SKEW_MS', () => {
  // Just past midnight on Nov 1 receiving Oct 31 23:59z
  const nov1 = Date.parse('2026-11-01T00:00:30Z');
  const oct31Packet = parseAprsWxPacket(
    'EW5449>APRS,TCPXX*:@312359z3944.08N/10514.53W_270/006g010t050h50b10150',
    nov1,
    'EW5449',
  );
  assert.equal(oct31Packet.observedAt, '2026-10-31T23:59:00.000Z');

  // Just before midnight on Oct 31 receiving Nov 1 00:00z within MAX_FUTURE_SKEW_MS (+30s)
  const oct31Late = Date.parse('2026-10-31T23:59:30Z');
  const nov1SkewOk = parseAprsWxPacket(
    'EW5449>APRS,TCPXX*:@010000z3944.08N/10514.53W_270/006g010t050h50b10150',
    oct31Late,
    'EW5449',
  );
  assert.equal(nov1SkewOk.observedAt, '2026-11-01T00:00:00.000Z');

  // HHMMSSh rollover across midnight/month boundary
  const hmsRollover = parseAprsWxPacket(
    'EW5449>APRS,TCPXX*:@235945h3944.08N/10514.53W_270/006g010t050h50b10150',
    nov1,
    'EW5449',
  );
  assert.equal(hmsRollover.observedAt, '2026-10-31T23:59:45.000Z');

  // Clock 4 minutes fast on Nov 1 must NOT silently mis-anchor to Oct 1
  const nov1Fast = Date.parse('2026-11-01T00:01:00Z');
  assert.throws(
    () =>
      parseAprsWxPacket(
        'EW5449>APRS,TCPXX*:@010005z3944.08N/10514.53W_270/006g010t050h50b10150',
        nov1Fast,
        'EW5449',
      ),
    /invalid observation timestamp/,
  );
});

test('AWC selects newest valid METAR row regardless of array order and rejects future skew', async () => {
  const seattle = INITIAL_SEED_STATIONS.find(station => station.uid === 'awc:KSEA');
  assert.ok(seattle);
  const nowMs = Date.parse('2026-10-26T18:55:00Z');
  const rows = [
    {
      icaoId: 'KSEA',
      lat: seattle.latitude,
      lon: seattle.longitude,
      obsTime: Math.floor(Date.parse('2026-10-26T18:00:00Z') / 1000),
      wspd: 14,
      wgst: 22,
      wdir: 200,
    },
    {
      icaoId: 'KSEA',
      lat: seattle.latitude,
      lon: seattle.longitude,
      obsTime: Math.floor(Date.parse('2026-10-26T18:53:00Z') / 1000),
      wspd: 6,
      wgst: 10,
      wdir: 240,
    },
    {
      // 10 minutes in the future (> MAX_FUTURE_SKEW_MS): must be ignored
      icaoId: 'KSEA',
      lat: seattle.latitude,
      lon: seattle.longitude,
      obsTime: Math.floor(Date.parse('2026-10-26T19:05:00Z') / 1000),
      wspd: 30,
      wdir: 10,
    },
  ];
  const loaded = await loadAwcStation(
    { station: seattle },
    {
      environment: {
        now: () => new Date(nowMs),
        cache: memoryCache(),
        logger: () => {},
        fetch: async () => new Response(JSON.stringify(rows)),
      },
    },
  );
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.reading.observedAt, '2026-10-26T18:53:00.000Z');
  assert.ok(Math.abs(loaded.reading.windAvgMps - 6 * KNOTS_TO_MPS) < 1e-9);
  assert.equal(loaded.reading.windDirectionDeg, 240);
});

test('WMO SYNOP keeps 910xx/911xx peak gusts distinct from 912xx mean wind', () => {
  const with910And912 = parseOgimetSynopLine(
    '93439,2026,10,27,12,00,AAXX 27121 93439 329// 21408 10112 20085 40182 333 91018 91208=',
  );
  assert.equal(with910And912.reading.windAvgMps, 8);
  assert.equal(with910And912.reading.windGustMps, 18);

  const only912 = parseOgimetSynopLine(
    '93439,2026,10,27,12,00,AAXX 27121 93439 329// 21408 10112 20085 40182 333 91214=',
  );
  assert.equal(only912.reading.windGustMps, null);

  const with910And911 = parseOgimetSynopLine(
    '93439,2026,10,27,12,00,AAXX 27121 93439 329// 21408 10112 20085 40182 333 91122 91015 91209=',
  );
  assert.equal(with910And911.reading.windGustMps, 15);
});

test('Synoptic selects coherent sensor suffix independent of JSON key order', () => {
  const ts = '2026-10-26T18:00:00Z';
  const forward = parseSynopticLatest(
    JSON.stringify({
      STATION: [
        {
          STID: 'TEST1',
          SENSOR_VARIABLES: {
            wind_speed: { wind_speed_value_1: {}, wind_speed_value_2: {} },
            wind_direction: { wind_direction_value_1: {}, wind_direction_value_2: {} },
            wind_gust: { wind_gust_value_1: {}, wind_gust_value_2: {} },
          },
          OBSERVATIONS: {
            wind_speed_value_1: { value: 7.5, date_time: ts },
            wind_speed_value_2: { value: 3.0, date_time: ts },
            wind_direction_value_1: { value: 270, date_time: ts },
            wind_direction_value_2: { value: 20, date_time: ts },
            wind_gust_value_1: { value: 11.2, date_time: ts },
            wind_gust_value_2: { value: 5.0, date_time: ts },
          },
        },
      ],
    }),
    'TEST1',
  );
  const reversed = parseSynopticLatest(
    JSON.stringify({
      STATION: [
        {
          STID: 'TEST1',
          SENSOR_VARIABLES: {
            wind_speed: { wind_speed_value_2: {}, wind_speed_value_1: {} },
            wind_direction: { wind_direction_value_2: {}, wind_direction_value_1: {} },
            wind_gust: { wind_gust_value_2: {}, wind_gust_value_1: {} },
          },
          OBSERVATIONS: {
            wind_direction_value_2: { value: 20, date_time: ts },
            wind_speed_value_2: { value: 3.0, date_time: ts },
            wind_gust_value_2: { value: 5.0, date_time: ts },
            wind_speed_value_1: { value: 7.5, date_time: ts },
            wind_direction_value_1: { value: 270, date_time: ts },
            wind_gust_value_1: { value: 11.2, date_time: ts },
          },
        },
      ],
    }),
    'TEST1',
  );
  assert.deepEqual(reversed, forward);
  assert.equal(reversed.windAvgMps, 7.5);
  assert.equal(reversed.windDirectionDeg, 270);
  assert.equal(reversed.windGustMps, 11.2);
});

test('ECCC pairs speed, direction, and gust from the same averaging window', () => {
  // Only 1-minute mean speed is present, alongside 10-min direction and 1-hour peak gust.
  const oneMinOnly = parseEcccSwobRealtime(
    JSON.stringify({
      features: [
        {
          properties: {
            'date_tm-value': '2026-10-26T18:00:00Z',
            avg_wnd_spd_10m_pst1mt: 18.0,
            avg_wnd_dir_10m_pst1mt: 215,
            avg_wnd_dir_10m_pst10mts: 45,
            max_wnd_spd_10m_pst1hr: 54.0,
          },
        },
      ],
    }),
  );
  assert.equal(oneMinOnly.windAvgMps, 5);
  assert.equal(oneMinOnly.windDirectionDeg, 215);
  assert.equal(oneMinOnly.windGustMps, null);

  // When 10-minute speed is present, 10-minute window is preferred over 1-minute.
  const tenMinPreferred = parseEcccSwobRealtime(
    JSON.stringify({
      features: [
        {
          properties: {
            'date_tm-value': '2026-10-26T18:00:00Z',
            avg_wnd_spd_10m_pst10mts: 14.4,
            avg_wnd_dir_10m_pst10mts: 190,
            max_wnd_spd_10m_pst10mts: 21.6,
            avg_wnd_spd_10m_pst1mt: 28.8,
            avg_wnd_dir_10m_pst1mt: 310,
            max_wnd_spd_10m_pst1hr: 54.0,
          },
        },
      ],
    }),
  );
  assert.ok(Math.abs(tenMinPreferred.windAvgMps - 4.0) < 1e-9);
  assert.equal(tenMinPreferred.windDirectionDeg, 190);
  assert.ok(Math.abs(tenMinPreferred.windGustMps - 6.0) < 1e-9);
});

test('ECan Geraldine uses m/s for windmax, suppresses gust < avg, and nulls calm direction', () => {
  const now = Date.parse('2026-10-27T12:00:00Z');
  const geraldine = parseEcanObservation(
    JSON.stringify({
      features: [
        {
          attributes: {
            station: 'Geraldine',
            date_time: now,
            windspeed: 2.78,
            windspeed_kph: 10.0,
            winddirection: 165,
            windmax: 5.7,
          },
        },
      ],
    }),
    'Geraldine',
  );
  assert.ok(Math.abs(geraldine.windAvgMps - 10 / 3.6) < 1e-9);
  assert.equal(geraldine.windGustMps, 5.7);
  assert.equal(geraldine.windDirectionDeg, 165);

  const gustBelowAvg = parseEcanObservation(
    JSON.stringify({
      features: [
        {
          attributes: {
            station: 'Geraldine',
            date_time: now,
            windspeed_kph: 10.0,
            winddirection: 165,
            windmax: 1.5,
          },
        },
      ],
    }),
    'Geraldine',
  );
  assert.equal(gustBelowAvg.windGustMps, null);

  const calmEcan = parseEcanObservation(
    JSON.stringify({
      features: [
        {
          attributes: {
            station: 'Geraldine',
            date_time: now,
            windspeed_kph: 0.0,
            winddirection: 165,
            windmax: 0.0,
          },
        },
      ],
    }),
    'Geraldine',
  );
  assert.equal(calmEcan.windAvgMps, 0);
  assert.equal(calmEcan.windDirectionDeg, null);
});

test('Zephyr nulls direction when calm and survives 999 / 99.0 gust sentinels', () => {
  const calm = parseZephyrObservation(
    JSON.stringify({
      isOffline: false,
      isError: false,
      lastUpdate: '2026-10-27T12:00:00Z',
      currentAverage: 0,
      currentGust: 0,
      currentBearing: 250,
      currentTemperature: 14.0,
    }),
  );
  assert.equal(calm.windAvgMps, 0);
  assert.equal(calm.windDirectionDeg, null);

  const sentinel = parseZephyrObservation(
    JSON.stringify({
      isOffline: false,
      isError: false,
      lastUpdate: '2026-10-27T12:00:00Z',
      currentAverage: 18,
      currentGust: 999,
      currentBearing: 210,
    }),
  );
  assert.equal(sentinel.windAvgMps, 5);
  assert.equal(sentinel.windGustMps, null);
});

test('Holfuy falls back to keyless widget on global key auth rejection, converts widget °F, and filters battery %', async () => {
  const holfuy = INITIAL_SEED_STATIONS.find(station => station.uid === 'holfuy:1652');
  assert.ok(holfuy);
  const anchor = Date.parse('2026-10-26T18:00:00Z');

  // Global holfuyApiKey rejected with entitlement error -> falls back to keyless widget
  let widgetCalled = false;
  const globalConfig = holfuyProvider.toStationConfig(holfuy, { holfuyApiKey: 'global-key' });
  const globalResult = await globalConfig.load({
    environment: {
      now: () => new Date(anchor),
      cache: memoryCache(),
      logger: () => {},
      fetch: async input => {
        const url = String(input);
        if (url.includes('api.holfuy.com')) {
          return new Response(JSON.stringify({ error: 'Wrong password!' }));
        }
        if (url.includes('/en/weather/')) {
          return new Response('', { headers: { 'set-cookie': 'PHPSESSID=abc; Path=/' } });
        }
        widgetCalled = true;
        return new Response(
          JSON.stringify({ speed: 18, gust: 999, tu: 'F', temp: 68, timestamp: anchor }),
        );
      },
    },
    mode: 'current',
    historyHours: 1,
  });
  assert.equal(widgetCalled, true);
  assert.equal(globalResult.status, 'ok');
  assert.equal(globalResult.reading.windAvgMps, 5);
  assert.equal(globalResult.reading.windGustMps, null);
  assert.equal(globalResult.reading.temperatureC, 20);

  // Per-station password rejection still fails closed (no public fallback)
  let privateWidgetCalled = false;
  const privateConfig = holfuyProvider.toStationConfig(holfuy, {
    holfuyPasswords: { [holfuy.nativeId]: 'station-secret' },
  });
  const privateResult = await privateConfig.load({
    environment: {
      now: () => new Date(anchor),
      cache: memoryCache(),
      logger: () => {},
      fetch: async input => {
        const url = String(input);
        if (url.includes('api.holfuy.com')) return new Response('', { status: 403 });
        privateWidgetCalled = true;
        return new Response(JSON.stringify({ speed: 18, timestamp: anchor }));
      },
    },
    mode: 'current',
    historyHours: 1,
  });
  assert.equal(privateWidgetCalled, false);
  assert.equal(privateResult.status, 'unavailable');

  // Widget tu: 'F' conversion
  const widgetF = parseHolfuyWidgetJson(
    JSON.stringify({ speed: 18, tu: 'F', temp: 50, timestamp: anchor }),
  );
  assert.equal(widgetF.reading.temperatureC, 10);

  // Battery percentage (85, 100, 0) is rejected; plausible voltage (3.9, 12.6) is kept
  const pctObs = parseHolfuyObservation(
    JSON.stringify({
      stationId: 1652,
      dateTime: '2026-10-26 18:00:00',
      wind: { speed: 5, gust: 999, min: 99.0, direction: 180, unit: 'm/s' },
      battery: 85,
    }),
    '1652',
  );
  assert.equal(pctObs.telemetry, null);
  assert.equal(pctObs.reading.windAvgMps, 5);
  assert.equal(pctObs.reading.windGustMps, null);
  assert.equal(pctObs.reading.windLullMps, null);

  const voltObs = parseHolfuyObservation(
    JSON.stringify({
      stationId: 1652,
      dateTime: '2026-10-26 18:00:00',
      wind: { speed: 5, direction: 180, unit: 'm/s' },
      battery: 12.6,
    }),
    '1652',
  );
  assert.deepEqual(voltObs.telemetry, { batteryVoltage: 12.6 });
});

test('OpenWindMap, WindGuru, and CWOP survive 999 / 99.0 optional gust/lull sentinels', () => {
  const owm = parseOpenWindMapEntry({
    id: 999,
    meta: { name: 'Sentinel Test' },
    location: { latitude: 40.1, longitude: 44.4 },
    measurements: {
      date: '2026-10-26T18:00:00Z',
      wind_speed_avg: 18,
      wind_speed_max: 999,
      wind_speed_min: 99.0,
      wind_heading: 200,
    },
  });
  assert.ok(owm);
  assert.equal(owm.reading.windAvgMps, 5);
  assert.equal(owm.reading.windGustMps, null);
  assert.equal(owm.reading.windLullMps, null);

  const wg = parseWindGuruCurrent(
    JSON.stringify({
      id_station: 42,
      unixtime: 1793037600,
      wind_avg: 10,
      wind_max: 999,
      wind_min: 99.0,
      wind_direction: 180,
    }),
    '42',
  );
  assert.ok(Math.abs(wg.windAvgMps - 10 * KNOTS_TO_MPS) < 1e-9);
  assert.equal(wg.windGustMps, null);
  assert.equal(wg.windLullMps, null);

  const cwop = parseAprsWxPacket(
    'EW5449>APRS,TCPXX*:@261800z3944.08N/10514.53W_270/010g999t050h45b10152',
    Date.parse('2026-10-26T18:05:00Z'),
    'EW5449',
  );
  assert.ok(Math.abs(cwop.windAvgMps - 10 * MPH_TO_MPS) < 1e-9);
  assert.equal(cwop.windGustMps, null);
});

test('ClimateNet leaves seaLevelPressureHpa null for unreduced station pressure and OpenWindMap/Holfuy reject sub-MSLP barometers', () => {
  // ClimateNet 8 (1,322 m, 871 hPa) and ClimateNet 14 (1,041 m, 901 hPa) report raw BME280 pressure
  const cn8 = parseClimateNetLatest(
    JSON.stringify([
      { time: '2026-10-26T22:00:00', speed: 4.2, direction: 'NW', temperature: 11.4, humidity: 55, pressure: 871 },
    ]),
    'Asia/Yerevan',
  );
  assert.equal(cn8.conditions?.seaLevelPressureHpa, null);
  assert.equal(cn8.conditions?.relativeHumidityPercent, 55);

  const cn14 = parseClimateNetLatest(
    JSON.stringify([
      { time: '2026-10-26T22:00:00', speed: 3.0, direction: 'W', temperature: 14.0, pressure: 901 },
    ]),
    'Asia/Yerevan',
  );
  assert.equal(cn14.conditions, null);

  const cnGraph = parseClimateNetGraph(
    JSON.stringify([
      { time_interval: '2026-10-26T21:45:00', speed: 3.1, direction: 'W', temperature: 11.1, pressure: 871 },
      { time_interval: '2026-10-26T22:00:00', speed: 4.2, direction: 'NW', temperature: 11.4, pressure: 872 },
    ]),
    'Asia/Yerevan',
  );
  assert.ok(cnGraph);
  assert.equal(cnGraph.points[0].seaLevelPressureHpa, null);
  assert.equal(cnGraph.points[1].seaLevelPressureHpa, null);

  // OpenWindMap & Holfuy reject unreduced high-altitude pressures (< 850 hPa)
  const owmHighAlt = parseOpenWindMapEntry({
    id: 777,
    meta: { name: 'High Peak' },
    location: { latitude: 45.9, longitude: 6.8, altitude: 2200 },
    measurements: {
      date: '2026-10-26T18:00:00Z',
      wind_speed_avg: 18,
      wind_heading: 210,
      pressure: 780,
    },
  });
  assert.ok(owmHighAlt);
  assert.equal(owmHighAlt.station.capabilities.conditions, false);
  assert.equal(owmHighAlt.reading.conditions, null);

  const holfuyHighAlt = parseHolfuyObservation(
    JSON.stringify({
      stationId: 1652,
      dateTime: '2026-10-26 18:00:00',
      wind: { speed: 5, direction: 180, unit: 'm/s' },
      pressure: 816,
    }),
    '1652',
  );
  assert.equal(holfuyHighAlt.reading.conditions, null);

  const holfuyWidgetHighAlt = parseHolfuyWidgetJson(
    JSON.stringify({
      timestamp: 1793037600,
      speed: 18,
      dir: 180,
      pressure: 816,
      humidity: 52,
    }),
  );
  assert.equal(holfuyWidgetHighAlt.reading.conditions?.seaLevelPressureHpa, null);
  assert.equal(holfuyWidgetHighAlt.reading.conditions?.relativeHumidityPercent, 52);
});

test('SNOTEL requests WSPD/WDIR/TAVG and joins misaligned timestamp rows strictly by observation time', async () => {
  const triplet = '828:UT:SNTL';
  const wspdOnlyPayload = [
    {
      stationTriplet: triplet,
      data: [
        {
          stationElement: { elementCode: 'WSPD', storedUnitCode: 'mph' },
          values: [{ date: '2026-10-26 10:00', value: 12 }],
        },
        {
          stationElement: { elementCode: 'WDIR', storedUnitCode: 'deg' },
          values: [{ date: '2026-10-26 10:00', value: 245 }],
        },
        {
          stationElement: { elementCode: 'TAVG', storedUnitCode: 'degF' },
          values: [{ date: '2026-10-26 10:00', value: 32 }],
        },
      ],
    },
  ];
  const requests = [];
  const baseStation = INITIAL_SEED_STATIONS.find(station => station.vendor === 'snotel');
  assert.ok(baseStation);
  const loaded = await loadSnotelStation(
    {
      station: {
        ...baseStation,
        nativeId: triplet,
        uid: `snotel:${triplet}`,
        locator: { stationTriplet: triplet, dataTimeZone: -7 },
      },
    },
    {
      environment: {
        now: () => new Date('2026-10-26T18:00:00Z'),
        cache: memoryCache(),
        logger: () => {},
        fetch: async input => {
          requests.push(String(input));
          return new Response(JSON.stringify(wspdOnlyPayload));
        },
      },
    },
  );
  assert.equal(loaded.status, 'ok');
  const requestedElements = new URL(requests[0]).searchParams.get('elements')?.split(',') ?? [];
  for (const el of ['WSPDV', 'WSPD', 'WSPDX', 'WDIRV', 'WDIR', 'TOBS', 'TAVG']) {
    assert.ok(requestedElements.includes(el), `expected SNOTEL live query to include ${el}`);
  }
  assert.equal(loaded.reading.observedAt, '2026-10-26T17:00:00.000Z');
  assert.ok(Math.abs(loaded.reading.windAvgMps - 12 * MPH_TO_MPS) < 1e-8);
  assert.equal(loaded.reading.windDirectionDeg, 245);
  assert.equal(loaded.reading.temperatureC, 0);

  // Misaligned rows: 11:00 has gust/dir/temp (and invalid negative wind speed) while 10:00 has valid wind + matching gust/dir/temp
  const misalignedPayload = [
    {
      stationTriplet: triplet,
      data: [
        {
          stationElement: { elementCode: 'WSPDV', storedUnitCode: 'mph' },
          values: [
            { date: '2026-10-26 10:00', value: 10 },
            { date: '2026-10-26 11:00', value: -99 },
          ],
        },
        {
          stationElement: { elementCode: 'WSPDX', storedUnitCode: 'mph' },
          values: [
            { date: '2026-10-26 10:00', value: 18 },
            { date: '2026-10-26 11:00', value: 30 },
          ],
        },
        {
          stationElement: { elementCode: 'WDIRV', storedUnitCode: 'deg' },
          values: [
            { date: '2026-10-26 10:00', value: 210 },
            { date: '2026-10-26 11:00', value: 45 },
          ],
        },
        {
          stationElement: { elementCode: 'TOBS', storedUnitCode: 'degF' },
          values: [
            { date: '2026-10-26 10:00', value: 41 },
            { date: '2026-10-26 11:00', value: 50 },
          ],
        },
      ],
    },
  ];
  const joined = parseSnotelDataResponse(JSON.stringify(misalignedPayload), -7, triplet);
  assert.equal(joined.observedAt, '2026-10-26T17:00:00.000Z');
  assert.ok(Math.abs(joined.windAvgMps - 10 * MPH_TO_MPS) < 1e-8);
  assert.ok(Math.abs(joined.windGustMps - 18 * MPH_TO_MPS) < 1e-8);
  assert.equal(joined.windDirectionDeg, 210);
  assert.equal(joined.temperatureC, 5);
});

test('AviationWX parser rejects magnetic-only wind bearings as true-north windDirectionDeg', () => {
  const magneticOnly = parseWeatherLinkBulletin(
    JSON.stringify({
      weather: {
        observation_time: '2026-10-26T18:00:00Z',
        wind_speed: 10,
        gust_speed: 14,
        wind_direction: { magnetic_north: 210 },
        temperature: 12.5,
      },
      meta: { airport_id: 'wn55' },
    }),
  );
  assert.equal(magneticOnly.observedAt, '2026-10-26T18:00:00.000Z');
  assert.ok(Math.abs(magneticOnly.windAvgMps - 10 * KNOTS_TO_MPS) < 1e-8);
  assert.equal(magneticOnly.windDirectionDeg, null);

  const withTrueNorth = parseWeatherLinkBulletin(
    JSON.stringify({
      weather: {
        observation_time: '2026-10-26T18:00:00Z',
        wind_speed: 10,
        wind_direction: { true_north: 225, magnetic_north: 210 },
      },
      meta: { airport_id: 'wn55' },
    }),
  );
  assert.equal(withTrueNorth.windDirectionDeg, 225);
});
