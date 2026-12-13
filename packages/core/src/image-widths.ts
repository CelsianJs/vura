export const DEFAULT_WIDTHS = [256, 384, 640, 750, 828, 1080, 1200, 1920];

/** Always supply the original width, even for an image smaller than every requested size. */
export function imageWidths(width: number, widths: readonly number[]): number[] {
  return [...new Set([...widths.filter(w => w < width), width])].sort((a, b) => a - b);
}
