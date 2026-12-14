/** Plausible terrestrial elevation bounds in metres (Dead Sea shore to high peaks). */
export const MIN_ELEVATION_M = -450;
export const MAX_ELEVATION_M = 6500;

/**
 * Returns `value` when it is a finite elevation within plausible terrestrial
 * bounds (`[-450, 6500]` m), otherwise `null`.
 */
export function plausibleElevationM(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (value < MIN_ELEVATION_M || value > MAX_ELEVATION_M) return null;
  return value;
}
