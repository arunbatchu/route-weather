// Pure functions: no DOM, no network. Tested in test/lib.test.mjs.
import { LIMITS, MIN } from './config.js';

/* ---------- route ---------- */

/** Seconds from the start at every vertex. Segment times leave out turn delays, so scale to the full duration. */
export function vertexTimes(route) {
  const cum = [0];
  for (const s of route.legs.flatMap(l => l.annotation.duration)) cum.push(cum.at(-1) + s);
  const k = cum.at(-1) ? route.duration / cum.at(-1) : 0;
  return cum.map(t => Math.round(t * k));
}

/** Where the car should be, `sec` seconds into the route. */
export function positionAt(line, times, sec) {
  if (sec <= 0) return line[0];
  let lo = 0, hi = times.length - 1;
  if (sec >= times[hi]) return line[hi];
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (times[m] <= sec) lo = m; else hi = m; }
  const f = (sec - times[lo]) / (times[hi] - times[lo] || 1), a = line[lo], b = line[hi];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/** Degrees between two compass directions, 0 to 180. */
export const turn = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

/** Where a position falls on the route: seconds from the start, and metres off the line. */
export function progress(line, times, lat, lon) {
  let best = { off: Infinity, sec: 0 };
  const ky = 111195, kx = ky * Math.cos(lat * Math.PI / 180);
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][1] - lon) * kx, ay = (line[i - 1][0] - lat) * ky;
    const dx = (line[i][1] - line[i - 1][1]) * kx, dy = (line[i][0] - line[i - 1][0]) * ky;
    const len = dx * dx + dy * dy;
    const f = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    const off = Math.hypot(ax + dx * f, ay + dy * f);
    if (off < best.off) best = { off, sec: times[i - 1] + (times[i] - times[i - 1]) * f, dir: Math.atan2(dx, dy) * 180 / Math.PI };
  }
  return best;
}

/** Points spaced evenly in driving time, start and destination included. */
export function samplePoints(route, everySec = 600, maxPoints = 24) {
  const coords = route.geometry.coordinates;
  const seg = route.legs.flatMap(l => l.annotation.duration);
  if (coords.length < 2 || seg.length !== coords.length - 1) {
    throw new Error('Route timing does not line up with its shape');
  }
  const cum = [0];
  for (const s of seg) cum.push(cum.at(-1) + s);
  const raw = cum.at(-1), total = route.duration;
  const n = Math.max(2, Math.min(maxPoints, Math.ceil(total / everySec) + 1));
  const miles = [0];
  for (let j = 1; j < coords.length; j++) miles.push(miles[j - 1] + metres(coords[j - 1], coords[j]) / 1609.344);
  const out = [];
  let i = 0;
  for (let k = 0; k < n; k++) {
    const target = raw * k / (n - 1);
    while (i < seg.length - 1 && cum[i + 1] < target) i++;
    const f = seg[i] > 0 ? Math.min(1, (target - cum[i]) / seg[i]) : 0;
    const [x1, y1] = coords[i], [x2, y2] = coords[i + 1];
    out.push({ lon: x1 + (x2 - x1) * f, lat: y1 + (y2 - y1) * f, offsetSec: total * k / (n - 1),
      miles: miles[i] + (miles[i + 1] - miles[i]) * f, road: roadAt(route, total * k / (n - 1)) });
  }
  return out;
}

export function metres([x1, y1], [x2, y2]) {
  const k = Math.PI / 180, dy = (y2 - y1) * k, dx = (x2 - x1) * k * Math.cos((y1 + y2) / 2 * k);
  return Math.hypot(dx, dy) * 6371000;
}

/** Road being driven at a time. (NWS place names are no use here: it calls Cidra "Bayamón".) */
function roadAt(route, sec) {
  let t = 0, name = '';
  for (const s of route.legs.flatMap(l => l.steps || [])) {
    name = s.ref?.split(';')[0].trim() || s.name || name; // ramps have no name: keep the last road
    t += s.duration;
    if (t > sec) break;
  }
  return name;
}

/** OSRM says "Ok" even after moving an endpoint across an ocean. */
export const badSnap = waypoints => waypoints.findIndex(w => w.distance > LIMITS.snapMeters);

export const hasFerry = route => route.legs.some(l => (l.steps || []).some(s => s.mode === 'ferry'));

/** The radar layer for a place, or undefined where there is none. */
export const radarFor = (radars, { lat, lon }) => radars.find(({ extent: [w, s, e, n] }) => lon >= w && lon <= e && lat >= s && lat < n);

const settlement = r => r.category === 'place' || r.category === 'boundary';
/** A bare name, not an address or "town, state". */
export const bareName = q => !/[\d,]/.test(q);
/**
 * Which of several places a bare name means: the well-known one, unless a fair-sized one is much
 * nearer. "Columbus" near Pittsburgh is Ohio's, not a village; "Rochester" near Minneapolis is Minnesota's.
 */
export function likeliest(results, q, near, least = .4) {
  const score = r => (r.importance ?? 0) - metres([near.lon, near.lat], [+r.lon, +r.lat]) / 3e6;
  const same = results.filter(r => settlement(r) && r.name?.toLowerCase() === q.toLowerCase() && r.importance >= least).sort((a, b) => score(b) - score(a));
  return same.length ? [same[0], ...results.filter(r => r !== same[0])] : results;
}
/** Is the first answer a town well known enough to stop looking? */
export const sureOf = (results, least) => !!results[0] && settlement(results[0]) && (results[0].importance ?? 1) >= least;

const STATES = Object.fromEntries('Alabama AL,Alaska AK,Arizona AZ,Arkansas AR,California CA,Colorado CO,Connecticut CT,Delaware DE,District of Columbia DC,Florida FL,Georgia GA,Hawaii HI,Idaho ID,Illinois IL,Indiana IN,Iowa IA,Kansas KS,Kentucky KY,Louisiana LA,Maine ME,Maryland MD,Massachusetts MA,Michigan MI,Minnesota MN,Mississippi MS,Missouri MO,Montana MT,Nebraska NE,Nevada NV,New Hampshire NH,New Jersey NJ,New Mexico NM,New York NY,North Carolina NC,North Dakota ND,Ohio OH,Oklahoma OK,Oregon OR,Pennsylvania PA,Rhode Island RI,South Carolina SC,South Dakota SD,Tennessee TN,Texas TX,Utah UT,Vermont VT,Virginia VA,Washington WA,West Virginia WV,Wisconsin WI,Wyoming WY'
  .split(',').map(s => [s.slice(0, -3), s.slice(-2)]));
/** What to call a place that was typed as a bare name: with its state, so a wrong match shows. */
export function placeLabel(q, { name, full }) {
  // Only the part right before the country: Puerto Rico has a town called Florida.
  const parts = full.split(', ').filter(x => x !== 'United States' && !/^\d/.test(x)), state = STATES[parts.at(-1)];
  return state && bareName(q) ? `${name}, ${state}` : q;
}

/** "Ponce" returns the municipality's centre (in the hills) before the city. */
export function orderPlaces(results) {
  const top = results[0];
  if (!top || top.category !== 'boundary') return results;
  const town = results.find(r => r.category === 'place' && r.name === top.name
    && metres([+top.lon, +top.lat], [+r.lon, +r.lat]) < 40000); // and not its namesake in another state
  return town ? [town, ...results.filter(r => r !== town)] : results;
}

/* ---------- forecast ---------- */

/** Keep only what we show. A null rain chance stays null: it is not 0%. */
export function trimForecast(json) {
  const p = json?.properties;
  if (!Array.isArray(p?.periods) || !p.periods.length) throw new Error('Forecast had no hours in it');
  return {
    updated: Date.parse(p.updateTime) || null,
    periods: p.periods.map(h => {
      const v = h.probabilityOfPrecipitation?.value;
      return {
        s: Date.parse(h.startTime), e: Date.parse(h.endTime),
        pop: typeof v === 'number' && v >= 0 && v <= 100 ? v : null,
        text: h.shortForecast || '',
        temp: typeof h.temperature === 'number' ? `${h.temperature}°${h.temperatureUnit || 'F'}` : '',
      };
    }),
  };
}

/**
 * What can honestly be said about rain at time t.
 * kind: 'ok' | 'stale' | 'missing' | 'loading'. pop is null unless NWS gave a number.
 */
export function rainAt(entry, t, now) {
  if (!entry || entry.loading) return { kind: 'loading', pop: null };
  const fc = entry.forecast;
  if (!fc) return { kind: 'missing', pop: null, why: entry.error || 'No forecast received' };
  const h = fc.periods.find(p => p.s <= t && t < p.e), old = whyStale(entry, now);
  const also = old ? `. ${old}` : '';
  if (!h) return { kind: 'missing', pop: null, why: `NWS forecast does not cover this hour${also}` };
  if (h.pop === null) return { kind: 'missing', pop: null, why: `NWS gave no rain chance for this hour${also}`, text: h.text, temp: h.temp };
  const res = { kind: 'ok', pop: h.pop, text: h.text, temp: h.temp };
  return old ? { ...res, kind: 'stale', why: old } : res;
}

/* ---------- rain, snow or ice ---------- */

export const FALL = {
  rain: { noun: 'rain', falling: 'raining' },
  mix: { noun: 'rain or snow', falling: 'raining or snowing' },
  snow: { noun: 'snow or ice', falling: 'snowing' },
};
/**
 * What would fall at time t: 'rain', 'mix' or 'snow' (which includes ice). Radar cannot tell them
 * apart, so this is the forecast's words and temperature. `cold`: say "mix" when there is no forecast.
 */
export function fallAt(entry, t, cold = false) {
  const h = entry?.forecast?.periods.find(p => p.s <= t && t < p.e);
  if (!h) return cold ? 'mix' : 'rain';
  const text = h.text.replace(/freezing fog/i, ''), m = /^(-?\d+)°([FC])/.exec(h.temp);
  const f = m ? (m[2] === 'C' ? m[1] * 1.8 + 32 : +m[1]) : null;
  if (/freezing|sleet|\bice\b|icy|blizzard|wintry/i.test(text)) return 'snow';
  if (f !== null && f <= 32) return 'snow'; // rain included: it freezes on the road
  if (/snow|flurr/i.test(text)) return /rain|shower/i.test(text.replace(/snow showers?/ig, '')) ? 'mix' : 'snow';
  if (f === null) return cold ? 'mix' : 'rain';
  return f <= 39 ? 'mix' : 'rain';
}
/** Without a forecast to ask: could it be snowing? */
export const coldMonth = t => { const m = new Date(t).getMonth(); return m < 5 || m > 8; };
/** Forecast words that mean slippery roads, whatever the chance of rain says. */
export const icy = text => /freezing|sleet|\bice\b|icy|blowing snow|blizzard|wintry/i.test(text || '');

/** Strength words only for rain. For snow only "heavy" is safe to say: pale colours can be heavy snow too. */
export const fallWord = (s, kind) => {
  const { noun } = FALL[kind];
  return kind === 'rain' ? rainWord(s) : s === HEAVY ? `Heavy ${noun}` : noun[0].toUpperCase() + noun.slice(1);
};
/** Fixed sentences, reworded where it could be snowing. */
export const wintry = text => text
  .replace(/may be raining/g, 'may be raining or snowing').replace(/whether it is raining/g, 'whether it is raining or snowing')
  .replace(/may rain there/g, 'may rain or snow there').replace(/still raining/g, 'still falling')
  .replace(/if rain is ahead/g, 'if rain or snow is ahead').replace(/if it is raining/g, 'if it is raining or snowing')
  .replace(/New showers can form/g, 'New rain or snow can form, and radar can miss low snow')
  .replace(/too little rain to track/g, 'too little falling to track').replace(/no rain over/g, 'no rain or snow over')
  .replace(/light or low showers/g, 'light rain and low snow').replace(/no rain or no (radar|data)/g, 'nothing falling or no $1')
  .replace(/No forecast for any point on this route. It may be raining(?! or)/g, 'No forecast for any point on this route. It may be raining or snowing');

/** Why a forecast is too old to trust quietly, or ''. */
export function whyStale(entry, now) {
  const fc = entry?.forecast;
  if (!fc) return '';
  if (!fc.updated) return 'Forecast age unknown';
  if (now - fc.updated > LIMITS.forecastIssued) return `Forecast issued ${ago(now - fc.updated)}`;
  if (now - entry.fetched > LIMITS.forecastFetched) return `Saved copy, last checked ${ago(now - entry.fetched)}`;
  return '';
}

export const nextHours = (entry, now, n) => (entry?.forecast?.periods || []).filter(p => p.s > now && p.s <= now + n * 3600e3);

/** Counts for the headline. The headline must never be quieter than the gaps. */
export function summarize(rains) {
  const known = rains.map((r, i) => ({ ...r, i })).filter(r => r.pop !== null);
  return {
    total: rains.length,
    loading: rains.filter(r => r.kind === 'loading').length,
    missing: rains.filter(r => r.kind === 'missing').length,
    stale: rains.filter(r => r.kind === 'stale').length,
    max: known.reduce((a, b) => (a === null || b.pop > a.pop ? b : a), null),
  };
}

/* ---------- radar ---------- */

/** Published frame times for one layer of a WMS capabilities document. */
export function radarTimes(xml, layer) {
  const at = xml.indexOf(`<Name>${layer}</Name>`);
  if (at < 0) return [];
  const m = /<Dimension name="time"[^>]*>([^<]*)<\/Dimension>/.exec(xml.slice(at));
  if (!m) return [];
  return m[1].split(',').map(s => s.trim()).filter(s => !Number.isNaN(Date.parse(s))).sort();
}

/**
 * About one frame per `step` over the last `span`, plus the newest. Picks are tied to the
 * clock, not to the newest frame, so a refresh reuses what is already loaded.
 */
export function chooseFrames(times, span = 60 * MIN, step = 6 * MIN) {
  if (!times.length) return [];
  const last = Date.parse(times.at(-1)), slots = new Map();
  for (const time of times) {
    const t = Date.parse(time), slot = Math.floor(t / step);
    if (last - t <= span + MIN && !slots.has(slot)) slots.set(slot, time);
  }
  return [...new Set([...slots.values(), times.at(-1)])];
}

/** The server answers a missing frame with HTTP 200 and a fully clear picture. */
export function isBlank(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 0) return false;
  return true;
}

export const LIGHT = 2, MODERATE = 3, HEAVY = 4;
/**
 * Rain strength from a NOAA radar colour: 0 none, 1 rain of unknown strength, then as above.
 * Read off the numbered legend and checked against measured values (README). Moderate starts at
 * 28 dBZ and heavy at 35: about 2.5 and 7.6 mm an hour in tropical rain.
 */
export function strength(r, g, b, a) {
  if (!a) return 0;
  if ((r >= 0x70 && b < 0x40) || (b >= 0xe0) || (r >= 0x50 && !g && b >= 0xc0)) return HEAVY; // yellow, red, pink, purple
  if (b < 0x20 && g <= 0x95 && g > r) return MODERATE; // dark green to olive
  if (r < 0x60 && g > r && Math.max(g, b) >= 0x90) return LIGHT; // blue, teal, bright green
  return 1; // a colour we do not know is never called light
}

/** Sorts strengths; rain we cannot grade ranks above light, so it is never hidden behind it. */
export const rank = s => [0, 2, 1, 3, 4][s] ?? 0;

/** For rain seen in the newest image, never for an estimate. */
export const rainWord = s => ({ [LIGHT]: 'Light rain', [MODERATE]: 'Moderate rain', [HEAVY]: 'Heavy rain' })[s] || 'Rain';

/** The strongest in an image, by the same rule as `rainLater`. */
export function strongest(rgba) {
  let top = 0, odd = false;
  for (let i = 0; i < rgba.length; i += 4) {
    const k = strength(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]);
    if (k === 1) odd = true;
    if (k > top) top = k;
  }
  return odd && top === LIGHT ? 1 : top;
}

/** How much of each `cell`-pixel square of an image has echo, 0 to 1, read from a few pixels. */
export function rainGrid(rgba, width, height, cell) {
  const w = Math.floor(width / cell), h = Math.floor(height / cell), v = new Float32Array(w * h), k = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let n = 0, top = 0, odd = false;
    for (const a of [.2, .5, .8]) for (const b of [.2, .5, .8]) {
      const i = (Math.floor((y + a) * cell) * width + Math.floor((x + b) * cell)) * 4;
      const s = strength(rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]);
      if (s) n++;
      if (s === 1) odd = true;
      if (s > top) top = s;
    }
    v[y * w + x] = n / 9;
    k[y * w + x] = odd && top === LIGHT ? 1 : top;
  }
  return { w, h, v, k };
}

function blur({ w, h, v }) {
  const pass = (src, step, len, at) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const p = at(i);
      out[i] = ((p > 0 ? src[i - step] : 0) + src[i] + (p < len - 1 ? src[i + step] : 0)) / 3;
    }
    return out;
  };
  for (let k = 0; k < 2; k++) v = pass(pass(v, 1, w, i => i % w), w, h, i => Math.floor(i / w));
  return { w, h, v };
}

/** How alike `a` is to `b` moved back by (dx, dy) cells: 1 same, 0 unrelated. */
function alike(a, b, dx, dy, skip) {
  let n = 0, sa = 0, sb = 0, aa = 0, bb = 0, ab = 0, all = 0;
  dx = Math.round(dx); dy = Math.round(dy);
  for (let y = 0; y < a.h; y += skip) for (let x = y / skip % 2; x < a.w; x += skip) {
    all++;
    const X = x + dx, Y = y + dy;
    if (X < 0 || Y < 0 || X >= b.w || Y >= b.h) continue;
    const p = a.v[y * a.w + x], q = b.v[Y * b.w + X];
    n++; sa += p; sb += q; aa += p * p; bb += q * q; ab += p * q;
  }
  const va = aa - sa * sa / n, vb = bb - sb * sb / n;
  return n < all / 2 || va < 1e-6 || vb < 1e-6 ? 0 : (ab - sa * sb / n) / Math.sqrt(va * vb);
}

/** Part of a grid, for following the weather near the car instead of a thousand miles away. */
export function crop({ w, h, v }, x0, y0, x1, y1) {
  x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0)); x1 = Math.min(w, Math.ceil(x1)); y1 = Math.min(h, Math.ceil(y1));
  const W = Math.max(0, x1 - x0), H = Math.max(0, y1 - y0), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) out.set(v.subarray((y + y0) * w + x0, (y + y0) * w + x1), y * W);
  return { w: W, h: H, v: out };
}

/**
 * The one movement that best explains recent frames, in cells per minute.
 * `frames` is [{ t, grid }], oldest first. null when there is too little rain to track,
 * or when it is changing too much to say where it is going.
 */
export function rainMotion(frames, reach) {
  const last = frames.at(-1);
  if (!last || last.grid.v.reduce((n, x) => n + (x > 0), 0) < 25) return { motion: null, why: 'too little rain to track' };
  const soft = new Map(), g = f => soft.get(f) || soft.set(f, blur(f.grid)).get(f);
  const pairs = [];
  for (const [from, to] of [[12, 0], [24, 0], [36, 12]]) {
    const near = m => frames.reduce((a, b) => Math.abs(last.t - b.t - m * MIN) < Math.abs(last.t - a.t - m * MIN) ? b : a);
    const a = near(from), b = near(to), min = (b.t - a.t) / MIN;
    if (min >= 8 && min <= 40) pairs.push([a, b, min]);
  }
  if (!pairs.length) return { motion: null, why: 'not enough recent images' };
  let best = { fit: -1 };
  const look = (vx, vy, skip) => {
    const fit = pairs.reduce((n, [a, b, min]) => n + alike(g(a), g(b), vx * min, vy * min, skip), 0) / pairs.length;
    if (fit > best.fit) best = { fit, vx, vy };
  };
  const step = reach / 12;
  look(0, 0, 4);
  for (let y = -12; y <= 12; y++) for (let x = -12; x <= 12; x++) look(x * step, y * step, 4);
  const { vx, vy } = best;
  best = { fit: -1 };
  for (let y = -3; y <= 3; y++) for (let x = -3; x <= 3; x++) look(vx + x * step / 4, vy + y * step / 4, 2);
  return best.fit < 0.35 ? { motion: null, why: 'its movement is unclear' } : { motion: best };
}

/**
 * Will there be rain within a cell of (x, y), `min` minutes on? Looks up where that air is now.
 * Answers with the strongest there (0 for none), or null where it would come from beyond the edge of the image.
 */
export function rainLater({ w, h, k }, { vx, vy }, x, y, min) {
  const X = Math.floor(x - vx * min), Y = Math.floor(y - vy * min);
  if (X < 1 || Y < 1 || X >= w - 1 || Y >= h - 1) return null;
  let top = 0, odd = false;
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const s = k[(Y + j) * w + X + i];
    if (s === 1) odd = true;
    if (s > top) top = s;
  }
  return odd && top === LIGHT ? 1 : top;
}

export function coverage(points, [w, s, e, n]) {
  const inside = points.filter(p => p.lon >= w && p.lon <= e && p.lat >= s && p.lat <= n).length;
  return inside === points.length ? 'all' : inside ? 'part' : 'none';
}

const R = 6378137;
export const merc = (lon, lat) => [R * lon * Math.PI / 180, R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];

/* ---------- time ---------- */

export function ago(ms) {
  const m = Math.max(0, Math.round(ms / MIN));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h${h < 6 && m % 60 ? ` ${m % 60} min` : ''} ago` : `${Math.round(h / 24)} days ago`;
}

export function dur(sec) {
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function clock(t, tz, { zone = false, day = false } = {}) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit',
    ...(zone && { timeZoneName: 'short' }), ...(day && { weekday: 'short' }),
  }).format(t);
}

/** A past moment: adds the weekday if it was not today, and the zone if we had to guess it. */
export function moment(t, tz, now) {
  const d = x => new Date(x).toLocaleDateString('en-US', { timeZone: tz });
  return clock(t, tz, { zone: !tz, day: d(t) !== d(now) });
}

/** Miles driven at a time, read between the sampled points. */
export function milesAt(points, sec) {
  const i = points.findIndex(p => p.offsetSec >= sec);
  if (i < 0) return points.at(-1).miles;
  if (i === 0) return points[0].miles;
  const a = points[i - 1], b = points[i];
  return a.miles + (b.miles - a.miles) * (sec - a.offsetSec) / (b.offsetSec - a.offsetSec);
}

const QUARTER = 15 * MIN;
/** Slider step 0 is "now"; the rest are quarter hours on the clock. */
export const stepToTime = (step, now) => step === 0 ? null : (Math.floor(now / QUARTER) + step) * QUARTER;
export const timeToStep = (t, now) => t === null || t <= now ? 0 : Math.round(t / QUARTER) - Math.floor(now / QUARTER);
