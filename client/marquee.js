/**
 * Hover reveal for a clipped session title.
 *
 * Match the native speed and dead zone. CSS interpolates the full distance in one pass.
 * At 60 Hz a frame travels only half a pixel, so rounding each offset would skip frames.
 */
export const MARQUEE_PX_PER_MS = 0.03;
export const MIN_REVEAL_PX = 8;

/**
 * @param {{scrollWidth: number, clientWidth: number}|null} element - a measured title element
 * @returns {{range: number, durationMs: number}|null} null when the title fits, or is clipped so
 *   little that moving it would read as jitter
 */
export function marqueePlan(element) {
  if (!element) return null;
  const range = Number(element.scrollWidth) - Number(element.clientWidth);
  if (!Number.isFinite(range) || range <= MIN_REVEAL_PX) return null;
  return { range, durationMs: range / MARQUEE_PX_PER_MS };
}
