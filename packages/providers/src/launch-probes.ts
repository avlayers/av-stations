import {
  coverageForRegions,
  coversPoint,
  distanceKm,
  validPosition,
  type Position,
  type RegionCode,
} from '@stations/geography';

const UNDERSERVED_LAUNCH_PROBE_REGIONS: readonly RegionCode[] = ['CA', 'MX', 'AM'];

export function appendLaunchProbePoints(
  basePoints: readonly Position[],
  launches: readonly Position[] | undefined,
  regions: readonly RegionCode[],
  minSpacingKm = 35,
): Position[] {
  const points: Position[] = [...basePoints];
  if (!launches || launches.length === 0) return points;
  const probeRegions = UNDERSERVED_LAUNCH_PROBE_REGIONS.filter(code => regions.includes(code));
  if (probeRegions.length === 0) return points;
  const probeCoverage = coverageForRegions(probeRegions);

  for (const launch of launches) {
    if (!validPosition(launch) || !coversPoint(probeCoverage, launch)) continue;
    const tooClose = points.some(existing => distanceKm(existing, launch) < minSpacingKm);
    if (tooClose) continue;
    points.push({
      latitude: Math.round(launch.latitude * 1e4) / 1e4,
      longitude: Math.round(launch.longitude * 1e4) / 1e4,
    });
  }
  return points;
}
