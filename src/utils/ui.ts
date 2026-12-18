import figures from 'figures';

/**
 * Standard CLI symbols based on `figures`, overriding glyphs that Windows Terminal /
 * macOS commonly promote to color emojis (`✔` U+2714, `⚠` U+26A0) with guaranteed
 * monochrome text equivalents (`✓` U+2713, `×` U+00D7, `!`).
 */
export const symbols = {
  ...figures,
  tick: '✓',
  cross: '×',
  warning: '!',
};
