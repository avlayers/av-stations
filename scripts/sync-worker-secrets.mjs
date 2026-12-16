/**
 * Mirrors the provider secrets from the current environment (GitHub Actions
 * secrets in the deploy workflow) onto the Cloudflare Worker.
 *
 * Inputs: the names in `deploy/worker/credentials.ts`, read from `process.env`,
 * plus Wrangler authentication (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`)
 * and the Worker name from `wrangler.json`.
 * Effect: one atomic `wrangler secret bulk` that sets every non-empty name.
 * Deleting secrets present on the Worker but omitted here requires an explicit
 * `--allow-delete` flag so a blank/missing CI env var cannot wipe live keys.
 *
 * Usage: node scripts/sync-worker-secrets.mjs [--dry-run] [--allow-delete]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEPRECATED_WORKER_SECRET_NAMES, PROVIDER_SECRET_NAMES } from '../deploy/worker/credentials.ts';
import { wrangler } from './workspace.mjs';

/**
 * Rejects ambiguous or deprecated Synoptic credential configurations at deploy sync.
 */
export function validateWorkerSecretEnv(env) {
  const deprecatedKey = env?.SYNOPTIC_API_KEY?.trim();
  const synopticToken = env?.SYNOPTIC_TOKEN?.trim();
  if (deprecatedKey && synopticToken) {
    throw new Error(
      'Ambiguous Synoptic credentials: both SYNOPTIC_TOKEN and deprecated SYNOPTIC_API_KEY are set; remove SYNOPTIC_API_KEY and use pre-provisioned SYNOPTIC_TOKEN only',
    );
  }
  if (deprecatedKey) {
    throw new Error(
      'Deprecated SYNOPTIC_API_KEY is set without SYNOPTIC_TOKEN; provision a Synoptic API token and configure SYNOPTIC_TOKEN instead',
    );
  }
}

/**
 * Decides the merge patch for `wrangler secret bulk`; `null` removes a secret.
 * Omitted provider secrets that still exist on the Worker are only added as
 * `null` deletions when `allowDelete` is explicitly true; otherwise they are
 * recorded in `blockedRemovals` so callers can refuse unflagged deletions.
 * Deprecated secrets still on the Worker are always deleted.
 */
export function planWorkerSecrets(names, env, existing, options = {}) {
  const normalizedOptions = Array.isArray(options)
    ? { deprecatedNames: options, allowDelete: false }
    : options;
  const {
    allowDelete = false,
    deprecatedNames = DEPRECATED_WORKER_SECRET_NAMES,
  } = normalizedOptions;

  validateWorkerSecretEnv(env);
  const existingSet = new Set(existing);
  const patch = {};
  const added = [];
  const updated = [];
  const set = [];
  const removed = [];
  const blockedRemovals = [];
  const absent = [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) {
      patch[name] = value;
      set.push(name);
      if (existingSet.has(name)) updated.push(name);
      else added.push(name);
    } else if (existingSet.has(name)) {
      if (allowDelete) {
        patch[name] = null;
        removed.push(name);
      } else {
        blockedRemovals.push(name);
      }
    } else {
      absent.push(name);
    }
  }
  // Deprecated names are never read by the Worker, so removing them cannot take a live key away.
  for (const deprecated of deprecatedNames) {
    if (!names.includes(deprecated) && existingSet.has(deprecated)) {
      patch[deprecated] = null;
      removed.push(deprecated);
    }
  }
  return { patch, added, updated, set, removed, blockedRemovals, absent };
}

function runWrangler(args, input) {
  return wrangler(args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
}

export function listWorkerSecrets() {
  const result = runWrangler(['secret', 'list', '--format', 'json']);
  if (result.status !== 0) {
    throw new Error('wrangler secret list failed; deploy the Worker before syncing its secrets');
  }
  return JSON.parse(result.stdout).map(secret => secret.name);
}

function applyWorkerSecretBulk(patch, log) {
  const result = runWrangler(['secret', 'bulk'], JSON.stringify(patch));
  if (result.stdout) log(result.stdout.trimEnd());
  if (result.status !== 0) throw new Error('wrangler secret bulk failed');
}

export function syncWorkerSecrets({
  dryRun = false,
  allowDelete = false,
  env = process.env,
  log = console.log,
  listSecrets = listWorkerSecrets,
  applyBulk = applyWorkerSecretBulk,
} = {}) {
  const existing = listSecrets();
  const plan = planWorkerSecrets(PROVIDER_SECRET_NAMES, env, existing, { allowDelete });
  const describe = names => (names.length ? names.join(', ') : 'none');
  log(`Add:     ${describe(plan.added)}`);
  log(`Update:  ${describe(plan.updated)}`);
  log(`Set:     ${describe(plan.set)}`);
  log(`Remove:  ${describe(plan.removed)}`);
  if (plan.blockedRemovals.length > 0) {
    log(`Blocked removals: ${describe(plan.blockedRemovals)} (pass --allow-delete to remove)`);
  }
  log(`Not set: ${describe(plan.absent)} (those networks stay not_configured)`);
  if (plan.blockedRemovals.length > 0) {
    throw new Error(
      `Refusing to delete existing Worker secret(s) without --allow-delete: ${plan.blockedRemovals.join(', ')}`,
    );
  }
  if (dryRun) {
    log('Dry run: no changes applied.');
    return plan;
  }
  if (Object.keys(plan.patch).length === 0) {
    log('Nothing to sync.');
    return plan;
  }
  applyBulk(plan.patch, log);
  return plan;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      'allow-delete': { type: 'boolean', default: false },
    },
  });
  syncWorkerSecrets({
    dryRun: values['dry-run'],
    allowDelete: values['allow-delete'],
  });
}
