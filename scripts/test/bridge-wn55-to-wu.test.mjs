import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWuUploadUrl, forwardAviationWxOnce } from '../bridge-wn55-to-wu.mjs';

test('WN55 WU bridge refuses undated payloads instead of substituting now', async () => {
  assert.throws(
    () =>
      buildWuUploadUrl(
        {
          weather: {
            wind_speed: 8,
            wind_direction: { true_north: 220 },
          },
          meta: {},
        },
        'KWA123',
        'secret',
      ),
    /observation_time/i,
  );

  assert.throws(
    () =>
      buildWuUploadUrl(
        {
          weather: {
            observation_time: 'not-a-timestamp',
            wind_speed: 8,
            wind_direction: { true_north: 220 },
          },
          meta: {},
        },
        'KWA123',
        'secret',
      ),
    /observation_time/i,
  );

  let uploadAttempted = false;
  await assert.rejects(
    () =>
      forwardAviationWxOnce({
        airport: 'wn55',
        stationId: 'KWA123',
        password: 'secret',
        fetch: async url => {
          if (String(url).includes('wunderground.com')) {
            uploadAttempted = true;
          }
          return new Response(
            JSON.stringify({
              weather: { wind_speed: 8, wind_direction: { true_north: 220 } },
              meta: { airport_name: 'Randle-Kiona Airpark' },
            }),
          );
        },
      }),
    /observation_time/i,
  );
  assert.equal(uploadAttempted, false);
});

test('WN55 WU bridge refuses magnetic-only bearings and uploads valid true-north observations', () => {
  assert.throws(
    () =>
      buildWuUploadUrl(
        {
          weather: {
            observation_time: '2026-10-26T18:00:00Z',
            wind_speed: 10,
            wind_direction: { magnetic_north: 210 },
          },
          meta: {},
        },
        'KWA123',
        'secret',
      ),
    /magnetic_north|true north/i,
  );

  const valid = buildWuUploadUrl(
    {
      weather: {
        observation_time: '2026-10-26T18:00:00Z',
        wind_speed: 10,
        gust_speed: 14,
        wind_direction: { true_north: 225, magnetic_north: 210 },
        temperature: 15,
      },
      meta: {},
    },
    'KWA123',
    'secret',
  );
  assert.equal(valid.searchParams.get('dateutc'), '2026-10-26 18:00:00');
  assert.equal(valid.searchParams.get('winddir'), '225');
  assert.equal(valid.searchParams.get('windspeedmph'), '11.5');
  assert.equal(valid.searchParams.get('windgustmph'), '16.1');
  assert.equal(valid.searchParams.get('tempf'), '59.0');

  // Calm / missing wind direction is allowed without winddir parameter
  const calm = buildWuUploadUrl(
    {
      weather: {
        observation_time: '2026-10-26T18:00:00Z',
        wind_speed: 0,
        wind_direction: null,
      },
      meta: {},
    },
    'KWA123',
    'secret',
  );
  assert.equal(calm.searchParams.get('dateutc'), '2026-10-26 18:00:00');
  assert.equal(calm.searchParams.get('winddir'), null);
});
