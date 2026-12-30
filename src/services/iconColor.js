// The colour of a class icon (pure: no canvas, no DOM; the caller feeds it pixels).
// Transparent, grey, near-white and near-black pixels are ignored; the rest vote for their hue (weighted by saturation and brightness),
// the strongest hue bin wins and its average is normalised so it reads on the dark UI.

// Collision rule (classPalette -> assignDistinct): the icon is the standard, so each class takes its strongest tone. If another class already
// holds a hue within 30 degrees (even a slightly lighter/darker one), it takes its next tone: the next hue-distinct bin of its icon, or the
// "pastel wash" of an icon that is mostly white (a pale pink wash becomes a rose, hue nudged 28 degrees). A class with no distinct tone left
// gets a vivid hue-shifted version of its strongest tone, so two single-tone red icons still read as separate classes. Classes with fewer tones
// choose first, so a class that only has red keeps it. The chosen tones are then brought to an even visual weight (every fill the same
// relative luminance, saturation kept in a tasteful range; marks alike in contrast on the surface), hues stay untouched so the distinctions
// hold, and neighbouring hues get a lightness step so colour-blind readers can tell them apart; the icon, the 2-letter tag and the name
// always carry identity too.
const BINS = 30; // 12 degrees each

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  const hex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

// '#rrggbb' lightness / saturation brought into a readable range. mode 'dark' (default) = for the dark UI, 'light' = for a white image.
function shade(hex, mode = 'dark') {
  const n = parseInt(String(hex).slice(1), 16);
  const [h, s, l] = rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
  const sat = Math.min(0.9, Math.max(0.55, s));
  // on paper / white the tone is darkened by a fixed step (not clamped), so a pale tone stays lighter than a strong one of the same hue
  const light = mode === 'light' ? Math.min(0.56, Math.max(0.3, l - 0.16)) : Math.min(0.64, Math.max(0.52, l));
  return hslToHex(h, sat, light);
}

// The hue-distinct colours of an icon, strongest first: [{ hex, hue, share }] (share = part of the coloured pixels). Each is normalised like
// dominantColor. A hue spreads over neighbouring bins, so a winner suppresses the bins within 24 degrees before the next one is picked.
function dominantColors(rgba, width, height, max = 3) {
  const sum = new Float64Array(BINS);
  const rs = new Float64Array(BINS);
  const gs = new Float64Array(BINS);
  const bs = new Float64Array(BINS);
  const pixels = Math.min(width * height, Math.floor(rgba.length / 4));
  let all = 0;
  const pastel = { w: 0, r: 0, g: 0, b: 0 }; // pale, slightly coloured pixels (an icon that is mostly white with a pink wash)
  for (let i = 0; i < pixels; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 110) continue;
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const v = mx / 255;
    const sat = mx ? (mx - mn) / mx : 0;
    if (sat >= 0.12 && sat < 0.28 && v >= 0.6) {
      const w = sat * v * (a / 255);
      pastel.w += w;
      pastel.r += r * w;
      pastel.g += g * w;
      pastel.b += b * w;
    }
    if (sat < 0.28 || v < 0.25) continue; // grey, near-white, near-black
    const [h] = rgbToHsl(r, g, b);
    const bin = Math.min(BINS - 1, Math.floor((h / 360) * BINS));
    const w = sat * v * (a / 255);
    sum[bin] += w;
    rs[bin] += r * w;
    gs[bin] += g * w;
    bs[bin] += b * w;
    all += w;
  }
  const out = [];
  const taken = new Set();
  while (out.length < max) {
    let best = -1;
    let bestScore = 0;
    for (let k = 0; k < BINS; k++) {
      if (taken.has(k)) continue;
      const score = sum[k] + 0.5 * (sum[(k + 1) % BINS] + sum[(k + BINS - 1) % BINS]);
      if (score > bestScore) {
        bestScore = score;
        best = k;
      }
    }
    if (best < 0 || !(sum[best] > 0)) break;
    for (const d of [-2, -1, 0, 1, 2]) taken.add((best + d + BINS) % BINS);
    const [h, sat, l] = rgbToHsl(rs[best] / sum[best], gs[best] / sum[best], bs[best] / sum[best]);
    out.push({ hex: hslToHex(h, Math.min(0.9, Math.max(0.55, sat)), Math.min(0.64, Math.max(0.52, l))), hue: Math.round(h), share: sum[best] / all });
    if (out[out.length - 1].share < 0.06) out.pop(); // a stray accent, not a tone of the icon
  }
  // the pastel wash, when it is a real part of the icon, is the last tone: lighter and softer than the strong ones of the same hue
  if (out.length < max && pastel.w > 0 && pastel.w / (all + pastel.w) >= 0.25) {
    const [h, sat, l] = rgbToHsl(pastel.r / pastel.w, pastel.g / pastel.w, pastel.b / pastel.w);
    const rose = (h + 318) % 360; // a pale wash reads as rose / pink: its hue is nudged 42 degrees toward magenta
    out.push({ hex: hslToHex(rose, Math.min(0.75, Math.max(0.45, sat * 2.2)), Math.min(0.78, Math.max(0.68, l))), hue: Math.round(rose), share: pastel.w / (all + pastel.w), pastel: true });
  }
  return out;
}

// The strongest colour of an icon (what dominantColors puts first), or null.
function dominantColor(rgba, width, height) {
  const top = dominantColors(rgba, width, height, 1)[0];
  return top ? top.hex : null;
}

const hueOf = (hex) => {
  const n = parseInt(String(hex).slice(1), 16);
  return rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255)[0];
};
const hueGap = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
};

// Collision-aware colours for a set of classes. items: [[key, [hex, ...]]] (the guild's class order), each list the icon's tones strongest
// first. A class takes its strongest tone unless another class already holds a hue within `minGap` degrees; then it takes its next distinct
// tone (an icon that is mostly white with a pink wash gives a rose). No distinct tone left: its strongest hue is rotated away by `minGap`
// steps until it no longer clashes, keeping it saturated and bright so it still stands out.
// -> Map key -> hex (classes without any tone are absent).
function assignDistinct(items, minGap = 30) {
  const chosen = new Map();
  const used = [];
  // classes with the fewest tones choose first (a class that only has red keeps it; the one with a spare tone moves over)
  const order = items.map((it, i) => [it, i]).filter(([it]) => it[1] && it[1].length).sort((x, y) => x[0][1].length - y[0][1].length || x[1] - y[1]);
  const apart = (hex) => used.every((u) => hueGap(hueOf(hex), u) >= minGap);
  const shifted = (hex, delta) => {
    const n = parseInt(hex.slice(1), 16);
    const [h, s, l] = rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
    return hslToHex((h + delta + 360) % 360, Math.min(0.95, Math.max(0.75, s)), Math.min(0.64, Math.max(0.54, l)));
  };
  const distinct = (hex) => {
    if (apart(hex)) return hex;
    for (let step = 1; step <= 8; step++) {
      for (const sign of [-1, 1]) {
        const candidate = shifted(hex, sign * step * minGap);
        if (apart(candidate)) return candidate;
      }
    }
    return shifted(hex, minGap);
  };
  for (const [[key, list]] of order) {
    const pick = distinct(list.find(apart) || list[0]);
    chosen.set(key, pick);
    used.push(hueOf(pick));
  }
  return chosen;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// WCAG relative luminance of '#rrggbb' (0 = black, 1 = white).
function luminanceOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f((n >> 16) & 255) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}

// WCAG contrast of two '#rrggbb'.
function contrastOf(a, b) {
  const [hi, lo] = [luminanceOf(a), luminanceOf(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// The colour of hue h and saturation sat whose relative luminance is target (hue stays exact, so distinct hues stay distinct).
function toneAtLuminance(h, sat, target) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 26; i++) {
    const mid = (lo + hi) / 2;
    if (luminanceOf(hslToHex(h, sat, mid)) < target) lo = mid;
    else hi = mid;
  }
  return hslToHex(h, sat, (lo + hi) / 2);
}

// The tone as a MARK on a light surface (accent bar, icon rim, legend ring): the same hue darkened until it holds 2.6:1 against the surface (the tag text and the icon carry identity too).
function markTone(hex, surface) {
  const n = parseInt(hex.slice(1), 16);
  const [h, s, l0] = rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
  const sat = Math.min(0.95, Math.max(0.72, s)); // a dark tone keeps its chroma: it must not fall to grey
  let l = Math.min(0.58, l0);
  let out = hslToHex(h, sat, l);
  while (contrastOf(out, surface) < 2.6 && l > 0.26) {
    l -= 0.02;
    out = hslToHex(h, sat, l);
  }
  return out;
}

// Every fill lands on the same relative luminance (so yellow, red and violet carry the same weight), and every mark on the same contrast
// against the surface; neighbouring hues within 50 degrees take a second, darker step so colour-blind readers can tell them apart.
const FILL_LUMINANCE = 0.34;
const MARK_CONTRAST = 3.4;
// The class palette for a light surface. items: [[key, [tone, ...]]] as for assignDistinct. -> Map key -> { fill, mark }
function classPalette(items, surface = '#eee6d2') {
  const chosen = assignDistinct(items, 32); // a little over the 30-degree rule: rounding to 8-bit hex must not close a gap
  const keys = [...chosen.keys()].sort((a, b) => hueOf(chosen.get(a)) - hueOf(chosen.get(b)));
  const markTarget = Math.max(0.02, (luminanceOf(surface) + 0.05) / MARK_CONTRAST - 0.05);
  const out = new Map();
  const done = [];
  for (const key of keys) {
    const n = parseInt(chosen.get(key).slice(1), 16);
    const [h, s] = rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255);
    const fill = toneAtLuminance(h, clamp(s, 0.64, 0.8), FILL_LUMINANCE);
    const sat = clamp(s, 0.64, 0.86);
    let target = markTarget;
    let mark = toneAtLuminance(h, sat, target);
    const lum = luminanceOf(mark);
    if (done.some((d) => hueGap(hueOf(mark), d.hue) < 50 && Math.abs(lum - d.lum) < 0.08)) {
      target *= 0.6;
      mark = toneAtLuminance(h, sat, target);
    }
    out.set(key, { fill, mark });
    done.push({ hue: hueOf(mark), lum: luminanceOf(mark) });
  }
  return out;
}

module.exports = { classPalette, markTone, contrastOf, dominantColor, dominantColors, assignDistinct, shade, hueOf, hueGap };
