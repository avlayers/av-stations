import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROVIDERS,
  ZEPHYR_DIRECT_TYPE_MAP,
  unwrapAggregatorStation,
} from '@stations/providers';
import {
  DEPRECATED_WORKER_SECRET_NAMES,
  PROVIDER_SECRET_NAMES,
} from '../deploy/worker/credentials.ts';
import { REQUIRED_VENDOR_LOCATORS } from './export-deploy-catalogue.mjs';
import { root } from './workspace.mjs';

const VALID_DISCOVERY_MODES = new Set([
  'enumerated',
  'launch-probed',
  'seeded-only',
  'disabled',
]);

const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const WORKFLOW_DEPLOY_INFRA_ENV_VARS = new Set([
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
]);

const WINDSMOBI_UNWRAP_MAPPINGS = [
  { pvCode: 'holfuy', expectedVendor: 'holfuy', sampleId: '1652' },
  { pvCode: 'pioupiou', expectedVendor: 'openwindmap', sampleId: '402' },
  { pvCode: 'openwindmap', expectedVendor: 'openwindmap', sampleId: '403' },
  { pvCode: 'windguru', expectedVendor: 'windguru', sampleId: '1234' },
  { pvCode: 'wg', expectedVendor: 'windguru', sampleId: '1235' },
  { pvCode: 'metar', expectedVendor: 'awc', sampleId: 'ksea' },
];

function sortedUnique(values) {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function sameStringSet(a, b) {
  const sa = sortedUnique(a);
  const sb = sortedUnique(b);
  return sa.length === sb.length && sa.every((value, i) => value === sb[i]);
}

function sameCapabilities(a, b) {
  const keys = sortedUnique([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return keys.every(key => a?.[key] === b?.[key]);
}

/**
 * Extracts declared env var names (`KEY=...`) from a `.env.example` file.
 */
export function parseEnvExampleKeys(text) {
  const keys = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (match) keys.push(match[1]);
  }
  return sortedUnique(keys);
}

/**
 * Extracts `env:` key->value pairs from a named step in a GitHub Actions workflow YAML.
 */
export function parseWorkflowStepEnv(yamlText, stepName) {
  const lines = yamlText.split(/\r?\n/);
  let inStep = false;
  let stepIndent = -1;
  let inEnv = false;
  let envIndent = -1;
  const env = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;

    if (!inStep) {
      const nameMatch = /^-\s+name:\s*(.+)$/.exec(trimmed);
      if (nameMatch && nameMatch[1].trim().replace(/^['"]|['"]$/g, '') === stepName) {
        inStep = true;
        stepIndent = indent;
      }
      continue;
    }

    if (indent <= stepIndent && trimmed.startsWith('-')) {
      break;
    }

    if (!inEnv) {
      if (trimmed === 'env:') {
        inEnv = true;
        envIndent = indent;
      }
      continue;
    }

    if (indent <= envIndent) {
      break;
    }

    const kvMatch = /^([A-Z][A-Z0-9_]*)\s*:\s*(.+)$/.exec(trimmed);
    if (kvMatch) {
      env[kvMatch[1]] = kvMatch[2].trim();
    }
  }

  return inStep && inEnv ? env : null;
}

function syntheticAggregatorStation(vendor, locator, targetManifest) {
  const caps = targetManifest.defaultCapabilities;
  return {
    uid: `${vendor}:synthetic-1`,
    vendor,
    nativeId: 'synthetic-1',
    name: 'Synthetic Aggregator Station',
    latitude: 47.5,
    longitude: -122.0,
    elevationM: 500,
    country: 'US',
    region: 'WA',
    timeZone: 'America/Los_Angeles',
    pageUrl: null,
    capabilities: {
      gustLull: !caps.gustLull,
      temperature: !caps.temperature,
      conditions: !caps.conditions,
      history: !caps.history,
    },
    samplingWindowSeconds: (targetManifest.samplingWindowSeconds ?? 60) + 123,
    recommendedPollSeconds: targetManifest.recommendedPollSeconds + 123,
    locator,
  };
}

/**
 * Verifies that every provider manifest, Worker credentials table, `.env.example`,
 * GitHub Actions workflow secret wiring, `unwrapAggregatorStation` metadata, and
 * deploy catalogue locator checks stay in lockstep.
 */
export function checkManifestLockstep({
  providers = PROVIDERS,
  workerSecretNames = PROVIDER_SECRET_NAMES,
  deprecatedSecretNames = DEPRECATED_WORKER_SECRET_NAMES,
  envExampleText = readFileSync(resolve(root, '.env.example'), 'utf8'),
  deployWorkflowText = readFileSync(resolve(root, '.github/workflows/deploy.yml'), 'utf8'),
  catalogueWorkflowText = readFileSync(resolve(root, '.github/workflows/catalogue.yml'), 'utf8'),
  requiredVendorLocators = REQUIRED_VENDOR_LOCATORS,
  unwrapStation = unwrapAggregatorStation,
  zephyrDirectTypeMap = ZEPHYR_DIRECT_TYPE_MAP,
} = {}) {
  const errors = [];
  const deprecatedSet = new Set(deprecatedSecretNames);
  const workerManifestSecrets = [];
  const crawlManifestSecrets = [];

  for (const [vendor, provider] of Object.entries(providers)) {
    const manifest = provider?.manifest;
    if (!manifest || typeof manifest !== 'object') {
      errors.push(`${vendor}: missing required provider.manifest`);
      continue;
    }

    if (!VALID_DISCOVERY_MODES.has(manifest.discoveryMode)) {
      errors.push(`${vendor}: invalid manifest.discoveryMode "${String(manifest.discoveryMode)}"`);
    }
    if (provider.discoveryMode !== undefined && provider.discoveryMode !== manifest.discoveryMode) {
      errors.push(
        `${vendor}: provider.discoveryMode (${provider.discoveryMode}) drifts from manifest.discoveryMode (${manifest.discoveryMode})`,
      );
    }

    if (!Array.isArray(manifest.secretEnvVars)) {
      errors.push(`${vendor}: manifest.secretEnvVars must be an array`);
    } else {
      for (const name of manifest.secretEnvVars) {
        if (typeof name !== 'string' || !ENV_VAR_NAME_RE.test(name)) {
          errors.push(`${vendor}: invalid manifest.secretEnvVars entry "${String(name)}"`);
        } else if (deprecatedSet.has(name)) {
          errors.push(`${vendor}: manifest.secretEnvVars includes deprecated secret "${name}"`);
        } else {
          workerManifestSecrets.push(name);
          crawlManifestSecrets.push(name);
        }
      }
    }

    if (manifest.crawlSecretEnvVars !== undefined) {
      if (!Array.isArray(manifest.crawlSecretEnvVars)) {
        errors.push(`${vendor}: manifest.crawlSecretEnvVars must be an array`);
      } else {
        for (const name of manifest.crawlSecretEnvVars) {
          if (typeof name !== 'string' || !ENV_VAR_NAME_RE.test(name)) {
            errors.push(`${vendor}: invalid manifest.crawlSecretEnvVars entry "${String(name)}"`);
          } else if (deprecatedSet.has(name)) {
            errors.push(`${vendor}: manifest.crawlSecretEnvVars includes deprecated secret "${name}"`);
          } else {
            crawlManifestSecrets.push(name);
          }
        }
      }
    }

    if (!Array.isArray(manifest.requiredLocatorKeys)) {
      errors.push(`${vendor}: manifest.requiredLocatorKeys must be an array`);
    } else {
      for (const key of manifest.requiredLocatorKeys) {
        if (typeof key !== 'string' || !key.trim()) {
          errors.push(`${vendor}: invalid manifest.requiredLocatorKeys entry "${String(key)}"`);
        }
      }
    }

    const caps = manifest.defaultCapabilities;
    if (
      !caps ||
      typeof caps.gustLull !== 'boolean' ||
      typeof caps.temperature !== 'boolean' ||
      typeof caps.conditions !== 'boolean' ||
      typeof caps.history !== 'boolean'
    ) {
      errors.push(`${vendor}: manifest.defaultCapabilities must define boolean gustLull, temperature, conditions, history`);
    }

    if (
      manifest.samplingWindowSeconds !== null &&
      (!Number.isSafeInteger(manifest.samplingWindowSeconds) || manifest.samplingWindowSeconds <= 0)
    ) {
      errors.push(`${vendor}: manifest.samplingWindowSeconds must be null or a positive integer`);
    }
    if (!Number.isSafeInteger(manifest.recommendedPollSeconds) || manifest.recommendedPollSeconds <= 0) {
      errors.push(`${vendor}: manifest.recommendedPollSeconds must be a positive integer`);
    }

    if (provider.defaults) {
      if (!sameCapabilities(provider.defaults.capabilities, manifest.defaultCapabilities)) {
        errors.push(`${vendor}: provider.defaults.capabilities drifts from manifest.defaultCapabilities`);
      }
      if (provider.defaults.samplingWindowSeconds !== manifest.samplingWindowSeconds) {
        errors.push(`${vendor}: provider.defaults.samplingWindowSeconds drifts from manifest.samplingWindowSeconds`);
      }
      if (provider.defaults.recommendedPollSeconds !== manifest.recommendedPollSeconds) {
        errors.push(`${vendor}: provider.defaults.recommendedPollSeconds drifts from manifest.recommendedPollSeconds`);
      }
    }
  }

  // 1. Worker credentials.ts lockstep
  const expectedWorkerSecrets = sortedUnique(workerManifestSecrets);
  const actualWorkerSecrets = sortedUnique(workerSecretNames);
  for (const name of expectedWorkerSecrets) {
    if (!actualWorkerSecrets.includes(name)) {
      errors.push(`deploy/worker/credentials.ts: missing provider manifest secret ${name}`);
    }
  }
  for (const name of actualWorkerSecrets) {
    if (!expectedWorkerSecrets.includes(name)) {
      errors.push(`deploy/worker/credentials.ts: undeclared secret ${name} not present in any provider manifest`);
    }
  }

  // 2. .env.example lockstep
  const expectedAllSecrets = sortedUnique(crawlManifestSecrets);
  const envExampleKeys = parseEnvExampleKeys(envExampleText);
  for (const name of expectedAllSecrets) {
    if (!envExampleKeys.includes(name)) {
      errors.push(`.env.example: missing provider manifest secret ${name}`);
    }
  }
  for (const deprecated of deprecatedSecretNames) {
    if (envExampleKeys.includes(deprecated)) {
      errors.push(`.env.example: still declares deprecated secret ${deprecated}`);
    }
  }

  // 3. .github/workflows/deploy.yml lockstep
  const deployEnv = parseWorkflowStepEnv(
    deployWorkflowText,
    'Sync provider secrets from GitHub to the Worker',
  );
  if (!deployEnv) {
    errors.push('.github/workflows/deploy.yml: missing "Sync provider secrets from GitHub to the Worker" env block');
  } else {
    for (const name of expectedWorkerSecrets) {
      const expectedExpr = `\${{ secrets.${name} }}`;
      if (deployEnv[name] !== expectedExpr) {
        errors.push(
          `.github/workflows/deploy.yml: secret ${name} must be mapped to ${expectedExpr} (got ${deployEnv[name] ?? 'missing'})`,
        );
      }
    }
    for (const name of Object.keys(deployEnv)) {
      if (WORKFLOW_DEPLOY_INFRA_ENV_VARS.has(name) || deprecatedSet.has(name)) continue;
      if (!expectedWorkerSecrets.includes(name)) {
        errors.push(`.github/workflows/deploy.yml: undeclared provider secret ${name}`);
      }
    }
  }

  // 4. .github/workflows/catalogue.yml lockstep
  const catalogueEnv = parseWorkflowStepEnv(catalogueWorkflowText, 'Crawl upstream networks');
  if (!catalogueEnv) {
    errors.push('.github/workflows/catalogue.yml: missing "Crawl upstream networks" env block');
  } else {
    for (const name of expectedAllSecrets) {
      const expectedExpr = `\${{ secrets.${name} }}`;
      if (catalogueEnv[name] !== expectedExpr) {
        errors.push(
          `.github/workflows/catalogue.yml: secret ${name} must be mapped to ${expectedExpr} (got ${catalogueEnv[name] ?? 'missing'})`,
        );
      }
    }
    for (const name of Object.keys(catalogueEnv)) {
      if (deprecatedSet.has(name)) {
        errors.push(`.github/workflows/catalogue.yml: passes deprecated secret ${name}`);
      } else if (!expectedAllSecrets.includes(name)) {
        errors.push(`.github/workflows/catalogue.yml: undeclared provider secret ${name}`);
      }
    }
  }

  // 5. export-deploy-catalogue.mjs REQUIRED_VENDOR_LOCATORS lockstep
  for (const [vendor, provider] of Object.entries(providers)) {
    const declaredKeys = provider?.manifest?.requiredLocatorKeys ?? [];
    const rule = requiredVendorLocators[vendor];
    if (declaredKeys.length > 0) {
      if (!rule) {
        errors.push(
          `scripts/export-deploy-catalogue.mjs: missing REQUIRED_VENDOR_LOCATORS rule for ${vendor} (${declaredKeys.join(', ')})`,
        );
      } else if (!sameStringSet(rule.fields ?? [], declaredKeys)) {
        errors.push(
          `scripts/export-deploy-catalogue.mjs: REQUIRED_VENDOR_LOCATORS.${vendor}.fields (${(rule.fields ?? []).join(', ')}) drifts from manifest.requiredLocatorKeys (${declaredKeys.join(', ')})`,
        );
      }
    } else if (rule) {
      errors.push(
        `scripts/export-deploy-catalogue.mjs: REQUIRED_VENDOR_LOCATORS.${vendor} exists but manifest.requiredLocatorKeys is empty`,
      );
    }
  }
  for (const vendor of Object.keys(requiredVendorLocators)) {
    if (!Object.hasOwn(providers, vendor)) {
      errors.push(`scripts/export-deploy-catalogue.mjs: REQUIRED_VENDOR_LOCATORS references unknown vendor "${vendor}"`);
    }
  }

  // 6. unwrapAggregatorStation lockstep with target provider manifests
  const unwrapCases = [
    ...WINDSMOBI_UNWRAP_MAPPINGS.map(({ pvCode, expectedVendor, sampleId }) => ({
      label: `windsmobi(${pvCode}) -> ${expectedVendor}`,
      sourceVendor: 'windsmobi',
      locator: { windsMobiId: `wm-${sampleId}`, pvCode, pvId: sampleId },
      expectedVendor,
    })),
    ...Object.entries(zephyrDirectTypeMap).map(([zephyrType, mapped]) => ({
      label: `zephyr(${zephyrType}) -> ${mapped.vendor}`,
      sourceVendor: 'zephyr',
      locator: { zephyrId: `z-${zephyrType}`, zephyrType, externalId: '1234' },
      expectedVendor: mapped.vendor,
    })),
  ];

  for (const testCase of unwrapCases) {
    const targetProvider = providers[testCase.expectedVendor];
    if (!targetProvider?.manifest) {
      errors.push(`unwrapAggregatorStation(${testCase.label}): target provider "${testCase.expectedVendor}" has no manifest`);
      continue;
    }
    const synthetic = syntheticAggregatorStation(
      testCase.sourceVendor,
      testCase.locator,
      targetProvider.manifest,
    );
    const unwrapped = unwrapStation(synthetic);
    if (unwrapped.vendor !== testCase.expectedVendor) {
      errors.push(
        `unwrapAggregatorStation(${testCase.label}): expected vendor ${testCase.expectedVendor}, got ${unwrapped.vendor}`,
      );
      continue;
    }
    if (!sameCapabilities(unwrapped.capabilities, targetProvider.manifest.defaultCapabilities)) {
      errors.push(
        `unwrapAggregatorStation(${testCase.label}): unwrapped capabilities drift from ${testCase.expectedVendor}.manifest.defaultCapabilities`,
      );
    }
    if (unwrapped.samplingWindowSeconds !== targetProvider.manifest.samplingWindowSeconds) {
      errors.push(
        `unwrapAggregatorStation(${testCase.label}): samplingWindowSeconds (${unwrapped.samplingWindowSeconds}) drifts from manifest (${targetProvider.manifest.samplingWindowSeconds})`,
      );
    }
    if (unwrapped.recommendedPollSeconds !== targetProvider.manifest.recommendedPollSeconds) {
      errors.push(
        `unwrapAggregatorStation(${testCase.label}): recommendedPollSeconds (${unwrapped.recommendedPollSeconds}) drifts from manifest (${targetProvider.manifest.recommendedPollSeconds})`,
      );
    }
    for (const key of targetProvider.manifest.requiredLocatorKeys) {
      if (!(key in (unwrapped.locator ?? {}))) {
        errors.push(
          `unwrapAggregatorStation(${testCase.label}): missing required locator key "${key}" declared by ${testCase.expectedVendor}.manifest`,
        );
      }
    }
  }

  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkManifestLockstep();
  if (errors.length > 0) {
    console.error(`Provider manifest lockstep check failed:\n- ${errors.join('\n- ')}`);
    process.exit(1);
  }
  console.log(
    `Provider manifests passed (${Object.keys(PROVIDERS).length} providers, ${PROVIDER_SECRET_NAMES.length} Worker secrets).`,
  );
}
