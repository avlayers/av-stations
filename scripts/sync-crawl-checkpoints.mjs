/**
 * Mirrors the private crawl checkpoints between `.cache/stations-crawl/` and R2.
 *
 * The scheduled crawl restores them first so `pnpm deploy:catalogue` can
 * hydrate adapter locators and `--resume` can continue an interrupted run,
 * then uploads the refreshed set. Checkpoints carry private locators, so they
 * live in the same private bucket as the hydrated catalogue and never in
 * Actions cache or git.
 *
 * Inputs: the bucket from `wrangler.json`; Cloudflare auth via
 * `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` or a `wrangler login`.
 * Usage: node scripts/sync-crawl-checkpoints.mjs --restore | --upload
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readWorkerConfig, root, wrangler } from './workspace.mjs';

/** One tarball in the private bucket, next to the catalogue objects. */
export const CHECKPOINTS_KEY = 'checkpoints/stations-crawl.tar.gz';

/** Sidecar file inside `.cache/stations-crawl/` recording vendors that failed in the latest run. */
export const RUN_STATE_FILE = '_run-state.json';

/** Key for a failed or partial run's checkpoint snapshot, never overwriting last-good. */
export function runCheckpointsKey(runId) {
  const trimmed = String(runId ?? '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid runId for checkpoint key: ${runId}`);
  }
  return `checkpoints/runs/${trimmed}.tar.gz`;
}

/** Reads failed vendor names from `_run-state.json` if present. */
export function readFailedVendors(checkpointsDir = CHECKPOINTS_DIR) {
  const path = resolve(checkpointsDir, RUN_STATE_FILE);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed?.failedVendors && typeof parsed.failedVendors === 'object') {
      return Object.keys(parsed.failedVendors);
    }
  } catch {
    return [];
  }
  return [];
}

const CACHE_DIR = resolve(root, '.cache');
const CHECKPOINTS_DIR = resolve(CACHE_DIR, 'stations-crawl');

/** Wrangler's message for an absent key; a first restore is not a failure. */
export function isMissingObject(output) {
  return /specified key does not exist/i.test(output ?? '');
}

/** Checkpoint files are `<vendor>-<scope>.json`; `._*` are macOS metadata sidecars. */
function isCheckpointName(name) {
  return name.endsWith('.json') && !name.startsWith('._');
}

// macOS bsdtar stores extended attributes as `._name` entries unless
// COPYFILE_DISABLE is set; GNU tar on Linux would extract those as plain
// files that are not JSON. Suppress them when creating and drop them when
// extracting so every `.json` in the directory is a real checkpoint.
function tar(args) {
  const result = spawnSync('tar', ['--exclude', '._*', ...args], {
    stdio: 'inherit',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (result.status !== 0) throw new Error(`tar ${args[0]} failed`);
}

function withTemporaryFile(use) {
  const directory = mkdtempSync(join(tmpdir(), 'stations-checkpoints-'));
  try {
    return use(join(directory, 'stations-crawl.tar.gz'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function checkpointFiles() {
  if (!existsSync(CHECKPOINTS_DIR)) return [];
  return readdirSync(CHECKPOINTS_DIR).filter(isCheckpointName);
}

export function uploadCheckpoints({ log = console.log, runId = null, checkpointsDir = CHECKPOINTS_DIR } = {}) {
  const files = existsSync(checkpointsDir)
    ? readdirSync(checkpointsDir).filter(isCheckpointName)
    : [];
  if (files.length === 0) {
    log('No checkpoints in .cache/stations-crawl; nothing uploaded');
    return { uploaded: 0, key: runId ? runCheckpointsKey(runId) : CHECKPOINTS_KEY };
  }
  const failedVendors = readFailedVendors(checkpointsDir);
  if (!runId && failedVendors.length > 0) {
    throw new Error(
      `Refusing to overwrite last-good ${CHECKPOINTS_KEY} with failed/partial vendor state (${failedVendors.join(', ')}); pass --run-id <id> to upload to checkpoints/runs/<runId>.tar.gz`,
    );
  }
  const key = runId ? runCheckpointsKey(runId) : CHECKPOINTS_KEY;
  const { bucket } = readWorkerConfig();
  withTemporaryFile(file => {
    tar(['-czf', file, '-C', CACHE_DIR, 'stations-crawl']);
    log(`Uploading ${files.length} checkpoints to ${bucket}/${key}`);
    const result = wrangler([
      'r2', 'object', 'put', `${bucket}/${key}`,
      '--file', file, '--content-type', 'application/gzip', '--remote',
    ]);
    if (result.status !== 0) throw new Error(`wrangler r2 object put failed for ${key}`);
  });
  return { uploaded: files.length, key };
}

export function restoreCheckpoints({ log = console.log, runId = null } = {}) {
  const key = runId ? runCheckpointsKey(runId) : CHECKPOINTS_KEY;
  const { bucket } = readWorkerConfig();
  return withTemporaryFile(file => {
    const result = wrangler(
      ['r2', 'object', 'get', `${bucket}/${key}`, '--file', file, '--remote'],
      { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' },
    );
    if (result.status !== 0) {
      if (isMissingObject(`${result.stdout}\n${result.stderr}`)) {
        log(`No checkpoints at ${bucket}/${key}; the crawl starts from scratch`);
        return { restored: 0, key };
      }
      process.stderr.write(`${result.stdout ?? ''}${result.stderr ?? ''}`);
      throw new Error(`wrangler r2 object get failed for ${key}`);
    }
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    tar(['-xzf', file, '-C', CACHE_DIR]);
    const files = checkpointFiles();
    log(`Restored ${files.length} checkpoints from ${key} to .cache/stations-crawl`);
    return { restored: files.length, key };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      restore: { type: 'boolean', default: false },
      upload: { type: 'boolean', default: false },
      'run-id': { type: 'string' },
    },
  });
  if (values.restore === values.upload) throw new Error('Choose one of --restore or --upload');
  const runId = values['run-id']?.trim() || null;
  if (values.restore) restoreCheckpoints({ runId });
  else uploadCheckpoints({ runId });
}
