/**
 * tests/fixtures/oklab-reference.mjs — REFERENCE ONLY, not our implementation.
 *
 * A faithful copy of the Desktop SDK's own colour helpers, same formulas and
 * constants, no cleverness. Used by tests/test_palette.py to prove the Python
 * engine agrees with the SDK across pseudo-random seeds.
 *
 * Source map — the four helper names the P1 brief cites are RE-EXPORTS at
 * apps/desktop/src/sdk/index.ts:1932-1942 and :1979-1981, not definitions:
 *
 *   hexToOklch   apps/desktop/src/sdk/index.ts:1933  -> @/themes/color
 *   maxChroma    apps/desktop/src/sdk/index.ts:1935  -> @/themes/color
 *   oklchToHex   apps/desktop/src/sdk/index.ts:1939  -> @/themes/color
 *   contrastRatio apps/desktop/src/sdk/index.ts:1981 -> @hermes/shared/color
 *
 * Definitions copied from:
 *   apps/desktop/src/themes/color.ts:84-216
 *     linearize01 (84), delinearize01 (85), rgbToOklab (111-122),
 *     oklchToRgbRaw (134-148), inSrgbGamut (150), oklchToHex (160-179),
 *     maxChroma (201-216)
 *   apps/shared/src/color.ts:18-94
 *     parseColor (25-51), toHex (53), channelLuminance (67-71),
 *     relativeLuminance (74-80), contrastRatio (83-94)
 *
 * CLI: read hex values on stdin, one per line; print one JSON object per line:
 *   {"hex", "oklch": {l,c,h}, "contrast", "maxChroma", "roundtrip"}
 * `contrast` is measured against the fixed desktop ink REFERENCE = '#161616'.
 * `roundtrip` is oklchToHex(hexToOklch(hex)), so a test can compare the Python
 * oklch_to_hex byte-for-byte with the SDK's on the same OKLCH coordinates.
 *
 * No imports from the app (this file must run under bare system node).
 */

import { readFileSync } from 'node:fs'

// ─── apps/shared/src/color.ts:18-94 ──────────────────────────────────────────
const HEX6_RE = /^#?([0-9a-f]{6})$/i
const HEX3_RE = /^#?([0-9a-f]{3})$/i
const RGB_FN_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i

const clampChannel = (v) => Math.max(0, Math.min(255, Math.round(v)))

function parseColor(input) {
  const value = input.trim()

  let m = HEX6_RE.exec(value)
  if (m) {
    const n = parseInt(m[1], 16)
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]
  }

  m = HEX3_RE.exec(value)
  if (m) {
    const [r, g, b] = m[1]
    return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16)]
  }

  m = RGB_FN_RE.exec(value)
  if (m) {
    return [clampChannel(Number(m[1])), clampChannel(Number(m[2])), clampChannel(Number(m[3]))]
  }

  return null
}

const toHex = (rgb) => '#' + rgb.map(c => clampChannel(c).toString(16).padStart(2, '0')).join('')

function channelLuminance(value) {
  const normalized = value / 255
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(color) {
  const rgb = parseColor(color)
  return rgb
    ? 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2])
    : null
}

function contrastRatio(a, b) {
  const la = relativeLuminance(a)
  const lb = relativeLuminance(b)
  if (la === null || lb === null) return null
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
  return (hi + 0.05) / (lo + 0.05)
}

// ─── apps/desktop/src/themes/color.ts:84-216 ─────────────────────────────────
const linearize01 = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const delinearize01 = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

function rgbToOklab([r255, g255, b255]) {
  const [r, g, b] = [r255, g255, b255].map(channel => linearize01(channel / 255))
  // Linear sRGB to the LMS cone response space, then cube-root to approximate
  // perceptual compression before the final XYZ-like rotation.
  const coneL = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const coneM = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const coneS = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

  return [
    0.2104542553 * coneL + 0.793617785 * coneM - 0.0040720468 * coneS,
    1.9779984951 * coneL - 2.428592205 * coneM + 0.4505937099 * coneS,
    0.0259040371 * coneL + 0.7827717662 * coneM - 0.808675766 * coneS
  ]
}

function hexToOklch(hex) {
  const rgb = parseColor(hex)
  if (!rgb) return null
  const [okL, okA, okB] = rgbToOklab(rgb)
  return {
    l: okL,
    c: Math.hypot(okA, okB),
    h: ((Math.atan2(okB, okA) * 180) / Math.PI + 360) % 360
  }
}

function oklchToRgbRaw({ l: okL, c: chroma, h: hueDegrees }) {
  // Polar to rectangular: chroma and hue become the a/b axes.
  const rad = (hueDegrees * Math.PI) / 180
  const okA = chroma * Math.cos(rad)
  const okB = chroma * Math.sin(rad)

  // Undo the cube root of the cone response, then rotate back to linear sRGB.
  const coneL = (okL + 0.3963377774 * okA + 0.2158037573 * okB) ** 3
  const coneM = (okL - 0.1055613458 * okA - 0.0638541728 * okB) ** 3
  const coneS = (okL - 0.0894841775 * okA - 1.291485548 * okB) ** 3

  return [
    4.0767416621 * coneL - 3.3077115913 * coneM + 0.2309699292 * coneS,
    -1.2684380046 * coneL + 2.6097574011 * coneM - 0.3413193965 * coneS,
    -0.0041960863 * coneL - 0.7034186147 * coneM + 1.707614701 * coneS
  ]
}

const inSrgbGamut = (rgb) => rgb.every(channel => channel >= -0.001 && channel <= 1.001)

function oklchToHex(color) {
  if (inSrgbGamut(oklchToRgbRaw(color))) {
    return toHex(oklchToRgbRaw(color).map(channel => delinearize01(channel) * 255))
  }

  // Out of gamut: bisect chroma down until the colour lands inside sRGB. 24
  // halvings is below 1e-7 of the starting range, far tighter than 8-bit hex.
  let lowChroma = 0
  let highChroma = color.c
  for (let step = 0; step < 24; step += 1) {
    const midChroma = (lowChroma + highChroma) / 2
    if (inSrgbGamut(oklchToRgbRaw({ ...color, c: midChroma }))) {
      lowChroma = midChroma
    } else {
      highChroma = midChroma
    }
  }
  return toHex(oklchToRgbRaw({ ...color, c: lowChroma }).map(channel => delinearize01(channel) * 255))
}

/** Largest in-gamut chroma at this lightness and hue, for a normalisation bound. */
function maxChroma(lightness, hueDegrees) {
  let lowChroma = 0
  let highChroma = 0.4
  for (let step = 0; step < 20; step += 1) {
    const midChroma = (lowChroma + highChroma) / 2
    if (inSrgbGamut(oklchToRgbRaw({ l: lightness, c: midChroma, h: hueDegrees }))) {
      lowChroma = midChroma
    } else {
      highChroma = midChroma
    }
  }
  return lowChroma
}

// ─── CLI ─────────────────────────────────────────────────────────────────────
// Reads one hex per line on stdin, writes one JSON object per line on stdout.
// The contrast reference is the host's default dark canvas, so the numbers the
// palette tests compare against are the ones the desktop actually renders.
const REFERENCE = '#161616'
const input = readFileSync(0, 'utf8')
const lines = []
for (const rawLine of input.split(/\r?\n/)) {
  const hex = rawLine.trim()
  if (!hex) continue
  const oklch = hexToOklch(hex)
  if (!oklch) {
    lines.push(JSON.stringify({ hex, error: 'unparseable' }))
    continue
  }
  lines.push(JSON.stringify({
    hex: hex.toLowerCase(),
    oklch,
    contrast: contrastRatio(hex, REFERENCE),
    maxChroma: maxChroma(oklch.l, oklch.h),
    roundtrip: oklchToHex(oklch)
  }))
}
if (lines.length) process.stdout.write(lines.join('\n') + '\n')
