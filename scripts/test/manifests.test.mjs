import assert from 'node:assert/strict';
import test from 'node:test';
import * as rootProviders from '@stations/providers';
import * as cwopMod from '@stations/providers/cwop';
import * as synopticMod from '@stations/providers/synoptic';
import * as wundergroundMod from '@stations/providers/wunderground';
import * as ambientMod from '@stations/providers/ambient';
import * as windyMod from '@stations/providers/windy';
import { PROVIDERS, unwrapAggregatorStation } from '@stations/providers';
import { REQUIRED_VENDOR_LOCATORS } from '../export-deploy-catalogue.mjs';
import {
  checkManifestLockstep,
  parseEnvExampleKeys,
  parseWorkflowStepEnv,
} from '../check-manifests.mjs';

test('checkManifestLockstep passes against live repository state', () => {
  const errors = checkManifestLockstep();
  assert.deepEqual(errors, []);
});

test('every registered provider declares a complete manifest', () => {
  const vendors = Object.keys(PROVIDERS);
  assert.ok(vendors.length >= 31);
  for (const vendor of vendors) {
    const provider = PROVIDERS[vendor];
    assert.ok(provider.manifest, `${vendor} must define manifest`);
    assert.ok(Array.isArray(provider.manifest.secretEnvVars));
    assert.ok(Array.isArray(provider.manifest.requiredLocatorKeys));
    assert.equal(typeof provider.manifest.defaultCapabilities.history, 'boolean');
    assert.equal(typeof provider.manifest.recommendedPollSeconds, 'number');
  }
});

test('cwop monolith is split into focused single-vendor modules with identical root exports', () => {
  assert.equal(cwopMod.cwopProvider, rootProviders.cwopProvider);
  assert.equal(cwopMod.loadCwopStation, rootProviders.loadCwopStation);
  assert.equal(cwopMod.parseAprsWxPacket, rootProviders.parseAprsWxPacket);
  assert.equal('synopticProvider' in cwopMod, false);
  assert.equal('wundergroundProvider' in cwopMod, false);
  assert.equal('ambientProvider' in cwopMod, false);
  assert.equal('windyProvider' in cwopMod, false);

  assert.equal(synopticMod.synopticProvider, rootProviders.synopticProvider);
  assert.equal(synopticMod.loadSynopticStation, rootProviders.loadSynopticStation);
  assert.equal(synopticMod.classifySynopticResponse, rootProviders.classifySynopticResponse);

  assert.equal(wundergroundMod.wundergroundProvider, rootProviders.wundergroundProvider);
  assert.equal(wundergroundMod.loadWuPwsStation, rootProviders.loadWuPwsStation);
  assert.equal(wundergroundMod.parseWuNearLocations, rootProviders.parseWuNearLocations);

  assert.equal(ambientMod.ambientProvider, rootProviders.ambientProvider);
  assert.equal(ambientMod.loadAmbientStation, rootProviders.loadAmbientStation);
  assert.equal(ambientMod.parseAmbientDeviceObservation, rootProviders.parseAmbientDeviceObservation);

  assert.equal(windyMod.windyProvider, rootProviders.windyProvider);
  assert.equal(windyMod.loadWindyStation, rootProviders.loadWindyStation);
  assert.equal(windyMod.parseWindyPwsResponse, rootProviders.parseWindyPwsResponse);
});

test('checkManifestLockstep fails when provider secretEnvVars drifts from credentials.ts', () => {
  const driftedProviders = {
    ...PROVIDERS,
    cwop: {
      ...PROVIDERS.cwop,
      manifest: {
        ...PROVIDERS.cwop.manifest,
        secretEnvVars: ['CWOP_NEW_TOKEN'],
      },
    },
  };
  const errors = checkManifestLockstep({ providers: driftedProviders });
  assert.ok(
    errors.some(e => e.includes('deploy/worker/credentials.ts') && e.includes('CWOP_NEW_TOKEN')),
    `Expected credentials.ts drift error, got: ${errors.join('\n')}`,
  );
  assert.ok(
    errors.some(e => e.includes('.env.example') && e.includes('CWOP_NEW_TOKEN')),
    `Expected .env.example drift error, got: ${errors.join('\n')}`,
  );
  assert.ok(
    errors.some(e => e.includes('deploy.yml') && e.includes('CWOP_NEW_TOKEN')),
    `Expected deploy.yml drift error, got: ${errors.join('\n')}`,
  );
  assert.ok(
    errors.some(e => e.includes('catalogue.yml') && e.includes('CWOP_NEW_TOKEN')),
    `Expected catalogue.yml drift error, got: ${errors.join('\n')}`,
  );
});

test('checkManifestLockstep fails when credentials.ts contains an undeclared secret', () => {
  const errors = checkManifestLockstep({
    workerSecretNames: ['HOLFUY_API_KEY', 'TEMPEST_TOKEN', 'WU_API_KEY', 'SYNOPTIC_TOKEN', 'ECOWITT_APP_KEY', 'ECOWITT_API_KEY', 'AMBIENT_API_KEY', 'AMBIENT_APP_KEY', 'PHANTOM_KEY'],
  });
  assert.ok(
    errors.some(e => e.includes('deploy/worker/credentials.ts') && e.includes('PHANTOM_KEY')),
    `Expected undeclared secret error, got: ${errors.join('\n')}`,
  );
});

test('checkManifestLockstep fails when .env.example omits a manifest secret or declares a deprecated one', () => {
  const errors = checkManifestLockstep({
    envExampleText: 'SYNOPTIC_API_KEY=\nSYNOPTIC_TOKEN=\n',
  });
  assert.ok(errors.some(e => e.includes('.env.example') && e.includes('SYNOPTIC_API_KEY')));
  assert.ok(errors.some(e => e.includes('.env.example') && e.includes('SYNOPTIC_CRAWL_TOKEN')));
  assert.ok(errors.some(e => e.includes('.env.example') && e.includes('WU_API_KEY')));
});

test('checkManifestLockstep fails when unwrapAggregatorStation drifts from target manifest defaultCapabilities', () => {
  const driftedProviders = {
    ...PROVIDERS,
    awc: {
      ...PROVIDERS.awc,
      manifest: {
        ...PROVIDERS.awc.manifest,
        defaultCapabilities: {
          ...PROVIDERS.awc.manifest.defaultCapabilities,
          history: true,
        },
      },
    },
  };
  const errors = checkManifestLockstep({ providers: driftedProviders });
  assert.ok(
    errors.some(e => e.includes('unwrapAggregatorStation(windsmobi(metar) -> awc)') && e.includes('capabilities drift')),
    `Expected unwrapAggregatorStation drift error, got: ${errors.join('\n')}`,
  );

  const staleUnwrap = station => {
    const out = unwrapAggregatorStation(station);
    if (out.vendor === 'awc') {
      return { ...out, capabilities: { ...out.capabilities, history: true } };
    }
    return out;
  };
  const unwrapErrors = checkManifestLockstep({ unwrapStation: staleUnwrap });
  assert.ok(
    unwrapErrors.some(e => e.includes('unwrapAggregatorStation(windsmobi(metar) -> awc)') && e.includes('capabilities drift')),
    `Expected stale unwrap error, got: ${unwrapErrors.join('\n')}`,
  );
});

test('checkManifestLockstep fails when export-deploy-catalogue REQUIRED_VENDOR_LOCATORS drifts from manifest.requiredLocatorKeys', () => {
  const { campbell: _omitted, ...withoutCampbell } = REQUIRED_VENDOR_LOCATORS;
  const missingErrors = checkManifestLockstep({ requiredVendorLocators: withoutCampbell });
  assert.ok(
    missingErrors.some(e => e.includes('REQUIRED_VENDOR_LOCATORS') && e.includes('campbell')),
    `Expected missing locator rule error, got: ${missingErrors.join('\n')}`,
  );

  const extraErrors = checkManifestLockstep({
    requiredVendorLocators: {
      ...REQUIRED_VENDOR_LOCATORS,
      cwop: { fields: ['callsign'], valid: () => true },
    },
  });
  assert.ok(
    extraErrors.some(e => e.includes('REQUIRED_VENDOR_LOCATORS.cwop')),
    `Expected extra locator rule error, got: ${extraErrors.join('\n')}`,
  );
});

test('workflow and env parsers handle comments, quotes, and step boundaries cleanly', () => {
  assert.deepEqual(
    parseEnvExampleKeys('# comment\nFOO_KEY=\nBAR_KEY=123\n'),
    ['BAR_KEY', 'FOO_KEY'],
  );
  const sampleYaml = [
    'jobs:',
    '  job:',
    '    steps:',
    '      - name: First step',
    '        env:',
    '          OTHER: value',
    '      - name: Target step',
    '        run: echo hi',
    '        env:',
    '          ALPHA: ${{ secrets.ALPHA }}',
    '          BETA: ${{ secrets.BETA }}',
    '      - name: Next step',
    '        env:',
    '          GAMMA: ${{ secrets.GAMMA }}',
  ].join('\n');
  assert.deepEqual(parseWorkflowStepEnv(sampleYaml, 'Target step'), {
    ALPHA: '${{ secrets.ALPHA }}',
    BETA: '${{ secrets.BETA }}',
  });
});
