/**
 * Evaluates candidate catalogues against deployed/baseline catalogues across
 * total counts, per-vendor counts, per-region counts, US state-group counts,
 * `launchesIndexed`, and 10 km launch coverage.
 */
import { detectStationRelocations } from '@stations/contracts';
import { SYNOPTIC_US_STATE_BATCHES } from '@stations/providers';

export const DEFAULT_MIN_LAUNCHES_INDEXED = 1_200;
export const DEFAULT_LAUNCH_COVERAGE_KM = 10;
export const DEFAULT_MAX_RELOCATION_KM = 50;

export const US_STATE_GROUPS = SYNOPTIC_US_STATE_BATCHES.map((states, index) => ({
  id: `us-batch-${index}`,
  label: states,
  states: new Set(states.split(',').map(code => code.trim().toUpperCase())),
}));

const STATE_TO_GROUP_ID = new Map();
for (const group of US_STATE_GROUPS) {
  for (const state of group.states) {
    STATE_TO_GROUP_ID.set(state, group.id);
  }
}

/** Summarizes a station catalogue for publication gate comparison. */
export function summarizeCatalogueMetrics(catalogue, { launchCoverageKm = DEFAULT_LAUNCH_COVERAGE_KM } = {}) {
  const stations = Array.isArray(catalogue?.stations) ? catalogue.stations : [];
  const countsByVendor = {};
  const countsByRegion = {};
  const countsByUsStateGroup = Object.fromEntries(US_STATE_GROUPS.map(group => [group.id, 0]));
  const coveredLaunchSlugs = new Set();

  for (const station of stations) {
    if (!station || typeof station !== 'object') continue;
    const vendor = typeof station.vendor === 'string' ? station.vendor : 'unknown';
    countsByVendor[vendor] = (countsByVendor[vendor] ?? 0) + 1;

    if (typeof station.country === 'string' && station.country.length > 0) {
      countsByRegion[station.country] = (countsByRegion[station.country] ?? 0) + 1;
    }

    if (station.country === 'US' && typeof station.region === 'string') {
      const groupId = STATE_TO_GROUP_ID.get(station.region.trim().toUpperCase());
      if (groupId) {
        countsByUsStateGroup[groupId] = (countsByUsStateGroup[groupId] ?? 0) + 1;
      }
    }

    const ctx = station.launchContext;
    if (
      ctx &&
      typeof ctx.nearestLaunchSlug === 'string' &&
      ctx.nearestLaunchSlug.length > 0 &&
      typeof ctx.distanceKm === 'number' &&
      Number.isFinite(ctx.distanceKm) &&
      ctx.distanceKm <= launchCoverageKm
    ) {
      coveredLaunchSlugs.add(ctx.nearestLaunchSlug);
    }
  }

  return {
    totalStations: stations.length,
    countsByVendor,
    countsByRegion,
    countsByUsStateGroup,
    coveredLaunchSlugs,
    launchesCovered10Km: coveredLaunchSlugs.size,
  };
}

/**
 * Evaluates all regional, vendor, and launch-coverage publication gates.
 * Returns a structured report with specific human-readable failure messages.
 */
export function evaluatePublicationGates({
  candidate,
  manifest = null,
  baseline = null,
  minStations = 1,
  minTotalRatio = 0.9,
  minLaunchesIndexed = null,
  minVendorBaseline = 20,
  minVendorRatio = 0.8,
  minRegionBaseline = 20,
  minRegionRatio = 0.85,
  minStateGroupBaseline = 20,
  minStateGroupRatio = 0.8,
  minCoveredLaunchesBaseline = 10,
  minLaunchCoverageRatio = 0.9,
  protectedLaunchSlugs = [],
  launchCoverageKm = DEFAULT_LAUNCH_COVERAGE_KM,
  maxRelocationKm = DEFAULT_MAX_RELOCATION_KM,
} = {}) {
  const candidateMetrics = summarizeCatalogueMetrics(candidate, { launchCoverageKm });
  const baselineMetrics = baseline
    ? summarizeCatalogueMetrics(baseline, { launchCoverageKm })
    : null;

  const failures = [];
  const warnings = [];
  const degradedVendors = [];

  if (manifest?.vendorRuns && typeof manifest.vendorRuns === 'object') {
    for (const [vendor, run] of Object.entries(manifest.vendorRuns)) {
      if (!run || typeof run !== 'object') continue;
      const diagnostics = Array.isArray(run.diagnostics) ? run.diagnostics : [];
      const hasQueryFailureOutcome = diagnostics.some(
        d => d && typeof d.outcome === 'string' && d.outcome !== 'ok' && d.outcome !== 'empty_valid',
      );
      const candCount = candidateMetrics.countsByVendor[vendor] ?? 0;
      const baseCount = baselineMetrics ? (baselineMetrics.countsByVendor[vendor] ?? 0) : null;
      const isZeroStationLegacyRowSkip =
        run.status === 'partial' &&
        !run.carriedForward &&
        !hasQueryFailureOutcome &&
        candCount === 0 &&
        (baseCount === null || baseCount === 0);
      if (
        run.carriedForward ||
        run.status === 'auth_denied' ||
        run.status === 'fallback' ||
        (run.status === 'partial' && !isZeroStationLegacyRowSkip)
      ) {
        degradedVendors.push({
          vendor,
          status: run.status,
          carriedForward: Boolean(run.carriedForward),
          sourceGeneratedAt: run.sourceGeneratedAt ?? null,
          diagnostics,
        });
      }
    }
  }

  // 1. Total station floor
  if (candidateMetrics.totalStations < minStations) {
    failures.push(
      `Total stations ${candidateMetrics.totalStations} is below required minimum ${minStations}`,
    );
  }
  if (baselineMetrics && baselineMetrics.totalStations > 0) {
    const floor = Math.floor(baselineMetrics.totalStations * minTotalRatio);
    if (candidateMetrics.totalStations < floor) {
      failures.push(
        `Total stations dropped to ${candidateMetrics.totalStations} vs baseline ${baselineMetrics.totalStations} (below ${Math.round(minTotalRatio * 100)}% floor ${floor})`,
      );
    }
  }

  // 2. Launches indexed floor
  if (minLaunchesIndexed !== null && minLaunchesIndexed > 0) {
    const launchesIndexed = Number(manifest?.launchesIndexed ?? 0);
    if (!Number.isFinite(launchesIndexed) || launchesIndexed < minLaunchesIndexed) {
      failures.push(
        `launchesIndexed is ${Number.isFinite(launchesIndexed) ? launchesIndexed : 0}, below required floor ${minLaunchesIndexed} (check ../windgrams and ../flyingsites launch sources)`,
      );
    }
  }

  // 3. Per-vendor comparison
  const allVendors = [
    ...new Set([
      ...Object.keys(candidateMetrics.countsByVendor),
      ...Object.keys(baselineMetrics?.countsByVendor ?? {}),
      ...Object.keys(manifest?.vendorRuns ?? {}),
    ]),
  ].sort();

  const vendorDiffs = [];
  for (const vendor of allVendors) {
    const candCount = candidateMetrics.countsByVendor[vendor] ?? 0;
    const baseCount = baselineMetrics ? (baselineMetrics.countsByVendor[vendor] ?? 0) : null;
    const delta = baseCount === null ? null : candCount - baseCount;
    const run = manifest?.vendorRuns?.[vendor] ?? null;
    vendorDiffs.push({
      vendor,
      baseline: baseCount,
      candidate: candCount,
      delta,
      status: run?.status ?? 'unknown',
      carriedForward: Boolean(run?.carriedForward),
      sourceGeneratedAt: run?.sourceGeneratedAt ?? null,
    });
    if (baseCount !== null && baseCount >= minVendorBaseline) {
      const floor = Math.floor(baseCount * minVendorRatio);
      if (candCount < floor) {
        failures.push(
          `Vendor "${vendor}" dropped to ${candCount} stations vs baseline ${baseCount} (below ${Math.round(minVendorRatio * 100)}% floor ${floor})`,
        );
      }
    }
  }

  // 4. Per-region comparison
  const allRegions = [
    ...new Set([
      ...Object.keys(candidateMetrics.countsByRegion),
      ...Object.keys(baselineMetrics?.countsByRegion ?? {}),
    ]),
  ].sort();

  const regionDiffs = [];
  for (const region of allRegions) {
    const candCount = candidateMetrics.countsByRegion[region] ?? 0;
    const baseCount = baselineMetrics ? (baselineMetrics.countsByRegion[region] ?? 0) : null;
    regionDiffs.push({
      region,
      baseline: baseCount,
      candidate: candCount,
      delta: baseCount === null ? null : candCount - baseCount,
    });
    if (baseCount !== null && baseCount >= minRegionBaseline) {
      const floor = Math.floor(baseCount * minRegionRatio);
      if (candCount < floor) {
        failures.push(
          `Region "${region}" dropped to ${candCount} stations vs baseline ${baseCount} (below ${Math.round(minRegionRatio * 100)}% floor ${floor})`,
        );
      }
    }
  }

  // 5. Per-US-state-group comparison
  const usStateGroupDiffs = [];
  for (const group of US_STATE_GROUPS) {
    const candCount = candidateMetrics.countsByUsStateGroup[group.id] ?? 0;
    const baseCount = baselineMetrics ? (baselineMetrics.countsByUsStateGroup[group.id] ?? 0) : null;
    usStateGroupDiffs.push({
      id: group.id,
      states: group.label,
      baseline: baseCount,
      candidate: candCount,
      delta: baseCount === null ? null : candCount - baseCount,
    });
    if (baseCount !== null && baseCount >= minStateGroupBaseline) {
      const floor = Math.floor(baseCount * minStateGroupRatio);
      if (candCount < floor) {
        failures.push(
          `US state group ${group.id} (${group.label}) dropped to ${candCount} stations vs baseline ${baseCount} (below ${Math.round(minStateGroupRatio * 100)}% floor ${floor})`,
        );
      }
    }
  }

  // 6. Protected launch 10 km coverage
  if (baselineMetrics && baselineMetrics.launchesCovered10Km >= minCoveredLaunchesBaseline) {
    const floor = Math.floor(baselineMetrics.launchesCovered10Km * minLaunchCoverageRatio);
    if (candidateMetrics.launchesCovered10Km < floor) {
      const lost = [...baselineMetrics.coveredLaunchSlugs]
        .filter(slug => !candidateMetrics.coveredLaunchSlugs.has(slug))
        .sort();
      const sample = lost.slice(0, 5).join(', ');
      failures.push(
        `Launch ${launchCoverageKm} km coverage dropped to ${candidateMetrics.launchesCovered10Km} launches vs baseline ${baselineMetrics.launchesCovered10Km} (below ${Math.round(minLaunchCoverageRatio * 100)}% floor ${floor}${sample ? `; lost e.g. ${sample}` : ''})`,
      );
    }
  }
  if (protectedLaunchSlugs.length > 0) {
    const missingProtected = protectedLaunchSlugs.filter(
      slug =>
        (!baselineMetrics || baselineMetrics.coveredLaunchSlugs.has(slug)) &&
        !candidateMetrics.coveredLaunchSlugs.has(slug),
    );
    if (missingProtected.length > 0) {
      failures.push(
        `Protected launches lost ${launchCoverageKm} km station coverage: ${missingProtected.join(', ')}`,
      );
    }
  }

  if (degradedVendors.length > 0) {
    for (const item of degradedVendors) {
      warnings.push(
        `Vendor "${item.vendor}" degraded (${item.status}${item.carriedForward ? `, carried forward from ${item.sourceGeneratedAt}` : ''})`,
      );
    }
  }

  const relocatedStations =
    Array.isArray(baseline?.stations) && Array.isArray(candidate?.stations)
      ? detectStationRelocations(baseline.stations, candidate.stations, maxRelocationKm)
      : [];
  if (relocatedStations.length > 0) {
    warnings.push(
      `${relocatedStations.length} station(s) relocated > ${maxRelocationKm} km vs baseline ` +
        `(e.g. ${relocatedStations.slice(0, 5).map(r => `${r.uid} (${r.distanceKm} km)`).join(', ')})`,
    );
  }

  return {
    ok: failures.length === 0,
    degraded: degradedVendors.length > 0,
    failures,
    warnings,
    degradedVendors,
    relocatedStations,
    vendorDiffs,
    regionDiffs,
    usStateGroupDiffs,
    metrics: {
      candidateTotalStations: candidateMetrics.totalStations,
      baselineTotalStations: baselineMetrics?.totalStations ?? null,
      launchesIndexed: manifest?.launchesIndexed ?? null,
      candidateLaunchesCovered10Km: candidateMetrics.launchesCovered10Km,
      baselineLaunchesCovered10Km: baselineMetrics?.launchesCovered10Km ?? null,
      relocatedStationsCount: relocatedStations.length,
    },
  };
}

function formatDelta(delta) {
  if (delta === null || delta === undefined) return '—';
  return delta > 0 ? `+${delta}` : String(delta);
}

/** Formats a publication gate report as Markdown for `$GITHUB_STEP_SUMMARY` or issue alerts. */
export function formatPublicationSummaryMarkdown(report, { title = 'Catalogue Publication Summary' } = {}) {
  const lines = [`## ${title}`, ''];
  const state = !report.ok
    ? 'BLOCKED'
    : report.degraded
      ? 'PUBLISHED (DEGRADED — CARRIED FORWARD)'
      : 'PUBLISHED';
  lines.push(`**Status:** ${state}`);
  lines.push(
    `**Total stations:** ${report.metrics.candidateTotalStations}` +
      (report.metrics.baselineTotalStations !== null
        ? ` (baseline: ${report.metrics.baselineTotalStations}, delta: ${formatDelta(report.metrics.candidateTotalStations - report.metrics.baselineTotalStations)})`
        : ''),
  );
  if (report.metrics.launchesIndexed !== null) {
    lines.push(`**Launches indexed:** ${report.metrics.launchesIndexed}`);
  }
  lines.push(
    `**Launches covered (<= 10 km):** ${report.metrics.candidateLaunchesCovered10Km}` +
      (report.metrics.baselineLaunchesCovered10Km !== null
        ? ` (baseline: ${report.metrics.baselineLaunchesCovered10Km})`
        : ''),
  );
  lines.push('');

  if (report.failures.length > 0) {
    lines.push('### Publication Gate Failures');
    for (const failure of report.failures) {
      lines.push(`- ${failure}`);
    }
    lines.push('');
  }

  if (report.degradedVendors.length > 0) {
    lines.push('### Degraded / Carried-Forward Vendors');
    for (const item of report.degradedVendors) {
      const diagSummary = item.diagnostics
        .slice(0, 3)
        .map(d =>
          [d.outcome ?? d.code, d.httpStatus ? `HTTP ${d.httpStatus}` : null, d.summaryCode !== undefined && d.summaryCode !== null ? `summary=${d.summaryCode}` : null, d.regionBatch ?? null, d.credentialLabel ?? null]
            .filter(Boolean)
            .join(' '),
        )
        .join('; ');
      lines.push(
        `- **${item.vendor}**: \`${item.status}\`${item.carriedForward ? ` (carried forward from \`${item.sourceGeneratedAt}\`)` : ''}${diagSummary ? ` — ${diagSummary}` : ''}`,
      );
    }
    lines.push('');
  }

  if (Array.isArray(report.relocatedStations) && report.relocatedStations.length > 0) {
    lines.push('### Relocated Stations (> 50 km)');
    for (const item of report.relocatedStations.slice(0, 20)) {
      lines.push(
        `- **${item.uid}**: moved ${item.distanceKm} km from (${item.previousLatitude}, ${item.previousLongitude}) to (${item.latitude}, ${item.longitude})`,
      );
    }
    if (report.relocatedStations.length > 20) {
      lines.push(`- … and ${report.relocatedStations.length - 20} more`);
    }
    lines.push('');
  }

  if (report.vendorDiffs.length > 0) {
    lines.push('### Per-Vendor Diff');
    lines.push('| Vendor | Baseline | Candidate | Delta | Status | Source Date |');
    lines.push('| --- | ---: | ---: | ---: | --- | --- |');
    for (const row of report.vendorDiffs) {
      const statusLabel = row.carriedForward ? `${row.status} (carried forward)` : row.status;
      lines.push(
        `| ${row.vendor} | ${row.baseline ?? '—'} | ${row.candidate} | ${formatDelta(row.delta)} | ${statusLabel} | ${row.sourceGeneratedAt ?? '—'} |`,
      );
    }
    lines.push('');
  }

  if (report.usStateGroupDiffs.some(row => row.baseline !== null || row.candidate > 0)) {
    lines.push('### US State-Group Diff');
    lines.push('| Group | States | Baseline | Candidate | Delta |');
    lines.push('| --- | --- | ---: | ---: | ---: |');
    for (const row of report.usStateGroupDiffs) {
      lines.push(
        `| ${row.id} | ${row.states} | ${row.baseline ?? '—'} | ${row.candidate} | ${formatDelta(row.delta)} |`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}
