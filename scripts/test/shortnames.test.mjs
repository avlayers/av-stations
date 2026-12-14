import assert from 'node:assert/strict';
import test from 'node:test';
import { SHORT_NAME_MAX_LENGTH } from '@stations/contracts';
import {
  deriveShortName,
  extractCompassHint,
  fitLabel,
  generateRegionChunk,
  generateShortNameOverrides,
  mergeOverrides,
  uniquifyShortNames,
} from '../generate-shortnames.mjs';

test('deriveShortName strips CoCoRaHS offsets and callsigns', () => {
  assert.equal(deriveShortName('Clarksville 4 NNE'), 'Clarksville');
  assert.equal(deriveShortName('KB3HHA-13 Germantown'), 'Germantown');
  assert.equal(deriveShortName('FW3803 Chesterfield'), 'Chesterfld');
  assert.equal(deriveShortName('8631044 - Wachapreague, VA'), 'Wachapreagu');
  assert.equal(deriveShortName('Woodstock (KVAWOODS74)'), 'Woodstock');
  assert.equal(deriveShortName('CWOP GW5845'), 'GW5845');
  assert.equal(deriveShortName('CWOP KG4QXL-1'), 'KG4QXL-1');
  assert.equal(deriveShortName('Seven Fountains (KVASEVEN1)'), 'Seven Fount');
});

test('deriveShortName keeps airport place labels under eleven chars', () => {
  assert.equal(deriveShortName('Joint Base Andrews'), 'Andrews Apt');
  assert.equal(deriveShortName('Garrett County Airport-2G4'), 'Garrett Apt');
  assert.equal(deriveShortName('College Park Airport'), 'Coll Park');
  assert.equal(deriveShortName('Bumpass/Lake Anna'), 'Lake Anna');
  assert.ok(deriveShortName('Cambridge-Dorchester Regional Airport (CGE)').length <= SHORT_NAME_MAX_LENGTH);
});

test('deriveShortName prefers landmarks and Assateague', () => {
  assert.equal(deriveShortName('MD-24 at Rocks State Park'), 'Rocks SP');
  assert.equal(deriveShortName('US 1 at Conowingo Dam'), 'Conowingo');
  assert.equal(deriveShortName('ASSATEAGUE ISLAND'), 'Assateague');
  assert.equal(deriveShortName('CATOCTIN MOUNTAIN'), 'Catoctin');
  assert.equal(deriveShortName('Upper Marlboro 3 NNW'), 'U Marlboro');
  assert.equal(deriveShortName('Princess Anne 2 S'), 'Pr Anne');
});

test('deriveShortName handles RWIS offsets and CDOT codes', () => {
  assert.equal(deriveShortName('3 WNW WOFFORD HEIGHTS'), 'Wofford Hts');
  assert.equal(deriveShortName('070E217 US 6 LOVELAND PASS'), 'Loveland');
  assert.equal(deriveShortName('99NB at Dillard Road'), 'Dillard');
  assert.equal(deriveShortName('0.6 mi E of CO-91 Copper Mtn'), 'Copper Mtn');
  assert.equal(deriveShortName('1.3 mi W of Frisco'), 'Frisco');
  assert.equal(deriveShortName('0.2 mi N of I-225'), 'I-225');
  assert.equal(deriveShortName('I-94 @ I-65'), 'I-94/I-65');
  assert.equal(deriveShortName('CR-82'), 'CR-82');
  assert.equal(deriveShortName('Alaska Highway @ Dot Lake MP 1360.4'), 'Dot Lake');
  assert.equal(deriveShortName('Albany Intl, NY, US'), 'Albany Apt');
});

test('deriveShortName strips agency prefixes and keeps place pairs', () => {
  assert.equal(deriveShortName('SCE Diamond Valley Lake'), 'Diamond Vly');
  assert.equal(deriveShortName('FSWN Kissimmee Lakefront Park'), 'Kissimmee');
  assert.equal(deriveShortName('LADDER BUTTE'), 'Ladder Bte');
  assert.equal(deriveShortName('Hungry Horse RAWS'), 'Hungry Hrs');
  assert.equal(deriveShortName('Desert Ridge'), 'Desert Rdg');
  assert.equal(deriveShortName('T.H.52 - Cannon Falls - MP 90'), 'Cannon Fls');
  assert.equal(deriveShortName('SR-99 - Fresno River'), 'Fresno Riv');
  assert.equal(deriveShortName('I80 - Strouss Hill'), 'Strouss Hl');
  assert.equal(deriveShortName('BLM Kidd'), 'Kidd');
  assert.equal(deriveShortName('BELDING AG MESONET'), 'Belding');
});

test('uniquify prefers compass hints over bare numbers', () => {
  assert.equal(extractCompassHint('Frederick 2N'), 'N');
  assert.equal(extractCompassHint('Baltimore 3 NNE'), 'NNE');
  const unique = uniquifyShortNames([
    { uid: 'a', shortName: 'Baltimore', compassHint: 'NNE', name: 'Baltimore 3 NNE' },
    { uid: 'b', shortName: 'Baltimore', compassHint: 'S', name: 'Baltimore 1 S' },
  ]);
  assert.equal(unique[0].shortName, 'Baltimore');
  assert.equal(unique[1].shortName, 'Baltimore S');
});

test('fitLabel never exceeds SHORT_NAME_MAX_LENGTH', () => {
  const long = fitLabel('Anheuser Busch Coastal Research Center Near Cape Charles');
  assert.ok(long.length <= SHORT_NAME_MAX_LENGTH);
  assert.ok(long.length >= 1);
});

test('region chunks uniquify collisions deterministically', () => {
  const chunk = generateRegionChunk([
    {
      uid: 'synoptic:a',
      vendor: 'synoptic',
      nativeId: 'a',
      name: 'Baltimore 3 NNE',
      region: 'MD',
    },
    {
      uid: 'synoptic:b',
      vendor: 'synoptic',
      nativeId: 'b',
      name: 'Baltimore 1 S',
      region: 'MD',
    },
  ]);
  const unique = uniquifyShortNames(chunk);
  assert.equal(unique[0].shortName, 'Baltimore');
  assert.equal(unique[1].shortName, 'Baltimore S');
  assert.ok(unique.every((row) => row.shortName.length <= SHORT_NAME_MAX_LENGTH));
});

test('deriveShortName handles Canadian/Mexican station names and ECCC suffixes cleanly', () => {
  assert.equal(deriveShortName('FORT CHIPEWYAN RCS'), 'Ft Chipewya');
  assert.equal(deriveShortName('BRANDON RCS'), 'Brandon');
  assert.equal(deriveShortName('GIMLI CLIMATE'), 'Gimli');
  assert.equal(deriveShortName('LA POCATIERE'), 'La Pocatier');
  assert.equal(deriveShortName('Aeropuerto Internacional de Monterrey'), 'Monterrey');
  assert.ok(deriveShortName('El Peñón Launch').length <= SHORT_NAME_MAX_LENGTH);
});

test('generateShortNameOverrides covers CA, MX, and countryless corridor stations without clobbering curated overrides', async () => {
  const stations = [
    {
      uid: 'climatenet:56',
      vendor: 'climatenet',
      nativeId: '56',
      name: 'Tsaghkunk Armenia Long Name',
      country: 'AM',
      region: 'Gegharkunik',
      latitude: 40.55,
      longitude: 44.95,
    },
    {
      uid: 'eccc:CWST',
      vendor: 'eccc',
      nativeId: 'CWST',
      name: 'LA POCATIERE',
      country: 'CA',
      region: 'Quebec',
      latitude: 47.35,
      longitude: -70.03,
    },
    {
      uid: 'awc:MMMX',
      vendor: 'awc',
      nativeId: 'MMMX',
      name: 'Mexico City Intl Airport',
      country: 'MX',
      region: 'CDMX',
      latitude: 19.43,
      longitude: -99.07,
    },
    {
      uid: 'cwop:CW9999',
      vendor: 'cwop',
      nativeId: 'CW9999',
      name: 'Valle Launch Ridge',
      country: null,
      region: null,
      latitude: 19.16,
      longitude: -100.12,
      launchContext: {
        nearestLaunchSlug: 'mx-valle',
        nearestLaunchName: 'El Penon',
        distanceKm: 2.1,
        bearingDeg: 90,
      },
    },
    {
      uid: 'eccc:CURATED',
      vendor: 'eccc',
      nativeId: 'CURATED',
      name: 'Very Long Curated Canadian Name',
      country: 'CA',
      region: 'BC',
      latitude: 49.2,
      longitude: -121.9,
    },
  ];

  const existing = {
    schemaVersion: 1,
    stations: {
      'climatenet:56': { shortName: 'Tsaghkunk', elevationM: 1863 },
      'eccc:CURATED': { shortName: 'HandPicked', place: 'mountain' },
    },
  };

  const { generated, preservedCount, merged } = await generateShortNameOverrides(
    stations,
    existing,
    { regions: ['CA', 'MX'] },
  );

  assert.equal(preservedCount, 1);
  assert.equal(merged.stations['climatenet:56'].shortName, 'Tsaghkunk');
  assert.equal(merged.stations['climatenet:56'].elevationM, 1863);
  assert.equal(merged.stations['eccc:CURATED'].shortName, 'HandPicked');
  assert.equal(merged.stations['eccc:CURATED'].place, 'mountain');
  assert.ok(merged.stations['eccc:CWST'].shortName.length <= SHORT_NAME_MAX_LENGTH);
  assert.ok(merged.stations['awc:MMMX'].shortName.length <= SHORT_NAME_MAX_LENGTH);
  assert.ok(merged.stations['cwop:CW9999'].shortName.length <= SHORT_NAME_MAX_LENGTH);
  assert.equal(generated.length, 3);

  // Direct mergeOverrides also protects curated shortNames by default
  const protectedMerge = mergeOverrides(existing, [
    { uid: 'eccc:CURATED', shortName: 'Clobbered' },
  ]);
  assert.equal(protectedMerge.stations['eccc:CURATED'].shortName, 'HandPicked');
});

test('generateShortNameOverrides does not bleed overlapping sub-region codes across countries', async () => {
  const stations = [
    {
      uid: 'eccc:CA-BC',
      vendor: 'eccc',
      nativeId: 'CA-BC',
      name: 'Whistler Peak',
      country: 'CA',
      region: 'BC',
      latitude: 50.11,
      longitude: -122.95,
    },
    {
      uid: 'eccc:CA-NL',
      vendor: 'eccc',
      nativeId: 'CA-NL',
      name: 'St Johns Airport',
      country: 'CA',
      region: 'NL',
      latitude: 47.62,
      longitude: -52.75,
    },
    {
      uid: 'awc:MX-BC',
      vendor: 'awc',
      nativeId: 'MX-BC',
      name: 'Tijuana Baja Airport',
      country: 'MX',
      region: 'BC',
      latitude: 32.54,
      longitude: -116.97,
    },
    {
      uid: 'awc:MX-NL',
      vendor: 'awc',
      nativeId: 'MX-NL',
      name: 'Monterrey Nuevo Leon',
      country: 'MX',
      region: 'NL',
      latitude: 25.78,
      longitude: -100.11,
    },
    {
      uid: 'awc:US-CO',
      vendor: 'awc',
      nativeId: 'US-CO',
      name: 'Boulder Colorado',
      country: 'US',
      region: 'CO',
      latitude: 40.01,
      longitude: -105.27,
    },
    {
      uid: 'awc:MX-CO',
      vendor: 'awc',
      nativeId: 'MX-CO',
      name: 'Saltillo Coahuila',
      country: 'MX',
      region: 'CO',
      latitude: 25.55,
      longitude: -100.93,
    },
  ];
  const empty = { schemaVersion: 1, stations: {} };

  const caOnly = await generateShortNameOverrides(stations, empty, { regions: ['CA'] });
  assert.deepEqual(
    caOnly.generated.map((row) => row.uid),
    ['eccc:CA-BC', 'eccc:CA-NL'],
  );

  const usOnly = await generateShortNameOverrides(stations, empty, { regions: ['US'] });
  assert.deepEqual(
    usOnly.generated.map((row) => row.uid),
    ['awc:US-CO'],
  );
});
