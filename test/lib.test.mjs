import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as lib from '../js/lib.js';
import { stamp } from './stamp.mjs';

const read = f => readFileSync(new URL(`fixtures/${f}`, import.meta.url), 'utf8');
const H = 3600e3, T0 = Date.parse('2026-12-28T16:00:00Z');
const nws = (pops, updated = T0) => lib.trimForecast({ properties: {
  updateTime: new Date(updated).toISOString(),
  periods: pops.map((value, i) => ({
    startTime: new Date(T0 + i * H).toISOString(), endTime: new Date(T0 + (i + 1) * H).toISOString(),
    probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value }, shortForecast: 'Showers' })) } });
const entry = (pops, o = {}) => ({ forecast: nws(pops, o.updated), fetched: o.fetched ?? T0 });

test('real San Juan to Ponce route: even times, ends at full duration', () => {
  const r = JSON.parse(read('osrm-sanjuan-ponce.json')).routes[0];
  const p = lib.samplePoints(r);
  assert.equal(p.length, 11);
  assert.equal(p[0].offsetSec, 0);
  assert.equal(p.at(-1).offsetSec, r.duration);
  assert.ok(Math.abs(p.at(-1).lat - 18.011) < 0.01 && Math.abs(p[0].lat - 18.4655) < 0.01);
  assert.equal(p[5].road, 'PR-52');
  assert.ok(Math.abs(p.at(-1).miles - r.distance / 1609.344) < 0.5);
  const gaps = p.slice(1).map((q, i) => q.offsetSec - p[i].offsetSec);
  assert.ok(Math.max(...gaps) - Math.min(...gaps) < 1e-6);
});

test('a missing rain chance is never 0%', () => {
  for (const bad of [null, undefined, '', -1, 101]) {
    const r = lib.rainAt(entry([bad]), T0, T0);
    assert.equal(r.pop, null); assert.equal(r.kind, 'missing');
  }
  assert.deepEqual([lib.rainAt(entry([0]), T0, T0).pop, lib.rainAt(entry([0]), T0, T0).kind], [0, 'ok']);
});

test('uses the hour of arrival; the boundary belongs to the next hour', () => {
  const e = entry([10, 80]);
  assert.equal(lib.rainAt(e, T0 + H - 1, T0).pop, 10);
  assert.equal(lib.rainAt(e, T0 + H, T0).pop, 80);
  assert.equal(lib.rainAt(e, T0 + 2 * H, T0).kind, 'missing');
  assert.equal(lib.rainAt(e, T0 - 1, T0).kind, 'missing');
});

test('old forecasts are marked stale by issue time and by check time', () => {
  assert.equal(lib.rainAt(entry([5], { updated: T0 - 13 * H }), T0, T0).kind, 'stale');
  assert.equal(lib.rainAt(entry([5], { fetched: T0 - 2 * H }), T0, T0).kind, 'stale');
  assert.equal(lib.rainAt(entry([5]), T0, T0).kind, 'ok');
});

test('failed and loading points have no number', () => {
  assert.equal(lib.rainAt({ error: 'NWS did not answer' }, T0, T0).kind, 'missing');
  assert.equal(lib.rainAt({ loading: true }, T0, T0).kind, 'loading');
  const s = lib.summarize([{ kind: 'ok', pop: 0 }, { kind: 'missing', pop: null }, { kind: 'stale', pop: 30 }]);
  assert.deepEqual([s.missing, s.stale, s.max.pop, s.max.i], [1, 1, 30, 2]);
  assert.equal(lib.summarize([{ kind: 'missing', pop: null }]).max, null);
});

test('empty forecast body is an error, not an empty forecast', () => {
  assert.throws(() => lib.trimForecast({ properties: { periods: [] } }));
  assert.throws(() => lib.trimForecast({ status: 502 }));
});

test('radar: only published times are chosen, newest last', () => {
  const times = lib.radarTimes(read('radar-capabilities.xml'), 'carib_bref_qcd');
  assert.equal(times.length, 60);
  assert.equal(times.at(-1), '2026-12-28T16:48:55.000Z');
  const f = lib.chooseFrames(times);
  assert.ok(f.length >= 10 && f.length <= 12, String(f.length));
  assert.equal(f.at(-1), times.at(-1));
  assert.ok(f.every(t => times.includes(t)));
  assert.deepEqual(lib.radarTimes('<x/>', 'carib_bref_qcd'), []);
  assert.deepEqual(lib.chooseFrames([]), []);
});

test('a fully clear picture counts as blank', () => {
  assert.equal(lib.isBlank(new Uint8ClampedArray([255, 255, 255, 0, 255, 255, 255, 0])), true);
  assert.equal(lib.isBlank(new Uint8ClampedArray([255, 255, 255, 0, 10, 123, 13, 255])), false);
});

test('an endpoint moved across the sea is rejected', () => {
  assert.equal(lib.badSnap([{ distance: 12 }, { distance: 6e6 }]), 1);
  assert.equal(lib.badSnap([{ distance: 12 }, { distance: 90 }]), -1);
});

test('the town wins over the municipality centre', () => {
  const r = lib.orderPlaces([{ name: 'Ponce', category: 'boundary', lat: '18.0668', lon: '-66.6140' }, { name: 'Ponce', category: 'place', type: 'city', lat: '18.0130', lon: '-66.6144' }]);
  assert.equal(r[0].category, 'place');
  const oh = { name: 'Columbus', category: 'boundary', lat: '39.96', lon: '-83.00' }, pa = { name: 'Columbus', category: 'place', lat: '41.94', lon: '-79.58' };
  assert.equal(lib.orderPlaces([oh, pa])[0], oh); // a namesake in another state is not its centre
});

test('departure steps: 0 is now, the rest are clock quarter hours', () => {
  const now = T0 + 7 * 60e3;
  assert.equal(lib.stepToTime(0, now), null);
  assert.equal(lib.stepToTime(1, now), T0 + 15 * 60e3);
  for (const s of [0, 1, 40, 96]) assert.equal(lib.timeToStep(lib.stepToTime(s, now), now), s);
});

test('radar coverage of a route', () => {
  const box = [-90, 10, -60, 25], sj = { lat: 18.4, lon: -66.1 }, mn = { lat: 45, lon: -93.5 };
  assert.deepEqual([lib.coverage([sj], box), lib.coverage([mn], box), lib.coverage([sj, mn], box)], ['all', 'none', 'part']);
});

test('offline cache is named after its contents (run `npm run stamp`)', () => {
  const s = stamp(); assert.equal(s.current, s.name);
});

test('the car is placed on the route, and rain is looked up where it comes from', () => {
  const line = [[18, -66], [18, -65], [19, -65]], times = [0, 100, 300];
  assert.deepEqual([-5, 50, 200, 999].map(s => lib.positionAt(line, times, s)), [[18, -66], [18, -65.5], [18.5, -65], [19, -65]]);
  const g = { w: 40, h: 40, k: new Uint8Array(1600) }; g.k[20 * 40 + 10] = lib.HEAVY; // rain at (10, 20)
  const m = { vx: .5, vy: -.25 }; // right and up
  assert.equal(lib.rainLater(g, m, 10.5, 20.5, 0), lib.HEAVY);
  assert.equal(lib.rainLater(g, m, 20.5, 15.5, 20), lib.HEAVY);
  assert.equal(lib.rainLater(g, m, 16.5, 20.5, 20), 0);
  assert.equal(lib.rainLater(g, m, 3, 20, 20), null); // would come from off the image
});

test('turn is the smaller angle', () => {
  assert.deepEqual([lib.turn(350, 10), lib.turn(10, 350), lib.turn(-170, 190), lib.turn(0, 180), lib.turn(90, 90)], [20, 20, 0, 180, 0]);
});

test('progress along the real route', () => {
  const r = JSON.parse(read('osrm-sanjuan-ponce.json')).routes[0];
  const line = r.geometry.coordinates.map(([x, y]) => [y, x]), times = lib.vertexTimes(r);
  assert.equal(times.length, line.length);
  assert.ok(Math.abs(times.at(-1) - r.duration) <= 1);
  for (const p of lib.samplePoints(r)) {
    const g = lib.progress(line, times, p.lat, p.lon);
    assert.ok(g.off < 5 && Math.abs(g.sec - p.offsetSec) < 5, JSON.stringify([g, p]));
  }
  assert.ok(lib.progress(line, times, 18.45, -66.7).off > 20000);
});

test('a missing hour still says the forecast is old', () => {
  const e = entry([null, 0], { updated: T0 - 30 * H });
  assert.match(lib.rainAt(e, T0, T0).why, /no rain chance.*issued 30 h ago/);
  assert.match(lib.rainAt(e, T0 + 9 * H, T0).why, /does not cover.*issued 30 h ago/);
});

test('yesterday is named, and miles are read between points', () => {
  assert.match(lib.moment(T0 - 24 * H, 'America/Puerto_Rico', T0), /^Sun/);
  assert.doesNotMatch(lib.moment(T0 - H, 'America/Puerto_Rico', T0), /Mon|AST/);
  const p = [{ offsetSec: 0, miles: 0 }, { offsetSec: 100, miles: 10 }];
  assert.deepEqual([lib.milesAt(p, 0), lib.milesAt(p, 50), lib.milesAt(p, 999)], [0, 5, 10]);
});

test('rain movement: right direction, and refused when there is none to see', () => {
  let r0 = 7; const rnd = () => (r0 = r0 * 48271 % 2147483647) / 2147483647; // irregular: a repeating pattern has no single answer
  const W = 120, H = 90, seeds = Array.from({ length: 40 }, () => [rnd() * 160 - 20, rnd() * 130 - 20, 2 + rnd() * 3]);
  const at = (min, vx, vy) => {
    const v = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (seeds.some(([a, b, r]) => (x - a - vx * min) ** 2 + (y - b - vy * min) ** 2 < r * r)) v[y * W + x] = 1;
    return { t: T0 + min * 6e4, grid: { w: W, h: H, v } };
  };
  for (const [vx, vy] of [[-.4, .1], [.25, -.5], [0, 0]]) {
    const { motion } = lib.rainMotion([0, 6, 12, 18, 24, 30, 36].map(m => at(m, vx, vy)), 3);
    assert.ok(Math.abs(motion.vx - vx) < .08 && Math.abs(motion.vy - vy) < .08, `${motion.vx}, ${motion.vy}`);
  }
  const dry = { w: W, h: H, v: new Float32Array(W * H) };
  assert.match(lib.rainMotion([0, 12, 24].map(m => ({ t: T0 + m * 6e4, grid: dry })), 3).why, /too little/);
  assert.match(lib.rainMotion([at(0, 0, 0)], 3).why, /not enough/);
  let s = 1; const noise = () => ({ w: W, h: H, v: Float32Array.from({ length: W * H }, () => (s = s * 16807 % 2147483647) % 10 < 2 ? 1 : 0) });
  assert.match(lib.rainMotion([0, 12, 24, 36].map(m => ({ t: T0 + m * 6e4, grid: noise() })), 3).why, /unclear/);
});

test('radar colours: heavy is never called light, on the legend and as measured', async () => {
  const { readFile } = await import('node:fs/promises');
  const { legend, measured } = JSON.parse(await readFile(new URL('./fixtures/radar-colours.json', import.meta.url)));
  const of = hex => lib.strength(...hex.match(/../g).map(x => parseInt(x, 16)), 255);
  for (const [dbz, hex] of legend) {
    if (dbz >= 34.6) assert.equal(of(hex), lib.HEAVY, `${dbz} #${hex}`);
    else if (dbz >= 28.5 && dbz < 34) assert.equal(of(hex), lib.MODERATE, `${dbz} #${hex}`);
    else if (dbz >= 8 && dbz < 27) assert.equal(of(hex), lib.LIGHT, `${dbz} #${hex}`);
  }
  for (const [dbz, hex] of measured) {
    if (dbz >= 37) assert.equal(of(hex), lib.HEAVY, `measured ${dbz} #${hex}`);
    if (dbz >= 30) assert.ok(of(hex) >= lib.MODERATE, `measured ${dbz} #${hex}`);
    if (dbz < 26) assert.ok(of(hex) <= lib.LIGHT, `measured ${dbz} #${hex}`);
  }
  // No hole between neighbouring legend colours, where an in-between shade would go ungraded.
  const rgb = hex => hex.match(/../g).map(x => parseInt(x, 16)), on = legend.filter(([dbz]) => dbz >= 8 && dbz < 47);
  for (let i = 1; i < on.length; i++) for (const f of [.25, .5, .75]) {
    const [p, q] = [rgb(on[i - 1][1]), rgb(on[i][1])], mix = p.map((x, j) => Math.round(x + (q[j] - x) * f));
    assert.ok(lib.strength(...mix, 255) >= Math.min(of(on[i - 1][1]), of(on[i][1])), `between ${on[i - 1]} and ${on[i]}`);
  }
  assert.equal(lib.strength(0, 0, 0, 0), 0);
  assert.equal(lib.strength(128, 128, 128, 255), 1); // unknown colour: rain, strength not claimed
  assert.equal(lib.rainWord(1), 'Rain');
  const px = (...cs) => new Uint8ClampedArray(cs.flat());
  assert.equal(lib.strongest(px([0, 200, 0, 255], [128, 128, 128, 255])), 1); // light beside unknown: not "light"
  assert.equal(lib.rainLater({ w: 3, h: 3, k: Uint8Array.of(0, 0, 0, 0, 2, 1, 0, 0, 0) }, { vx: 0, vy: 0 }, 1.5, 1.5, 0), 1);
});

test('rain, snow or ice from the forecast words and temperature', () => {
  const on = (text, temp) => ({ forecast: { periods: [{ s: 0, e: 10, text, temp }] } }), k = (text, temp) => lib.fallAt(on(text, temp), 5);
  assert.equal(k('Slight Chance Rain Showers', '55°F'), 'rain');
  assert.equal(k('Chance Rain Showers', '30°F'), 'snow'); // rain that freezes
  assert.equal(k('Rain', '37°F'), 'mix');
  assert.equal(k('Rain And Snow Likely', '36°F'), 'mix');
  assert.equal(k('Chance Snow Showers', '41°F'), 'snow');
  assert.equal(k('Freezing Rain', '33°F'), 'snow');
  assert.equal(k('Chance Wintry Mix', '36°F'), 'snow'); assert.ok(lib.icy('Chance Wintry Mix'));
  assert.equal(k('Rain And Snow', '30°F'), 'snow');
  assert.ok(lib.coldMonth(Date.UTC(2026, 11, 15)) && lib.coldMonth(Date.UTC(2026, 3, 15)) && !lib.coldMonth(Date.UTC(2026, 6, 15)));
  assert.match(lib.wintry('That can mean no rain or no data.'), /nothing falling or no data/);
  assert.equal(k('Areas Of Freezing Fog', '45°F'), 'rain'); // fog says nothing about what falls
  assert.equal(k('Cloudy', '-4°F'), 'snow');
  assert.equal(k('Cloudy', '1°C'), 'mix');
  assert.equal(lib.fallAt({}, 5), 'rain'); assert.equal(lib.fallAt({}, 5, true), 'mix');
  assert.equal(lib.fallAt(on('Rain', ''), 5, true), 'mix');
  assert.ok(lib.icy('Areas Of Freezing Fog') && lib.icy('Patchy Blowing Snow') && !lib.icy('Slight Chance Snow Showers'));
  for (const s of [1, lib.LIGHT, lib.MODERATE]) assert.equal(lib.fallWord(s, 'snow'), 'Snow or ice');
  assert.equal(lib.fallWord(lib.HEAVY, 'snow'), 'Heavy snow or ice');
  assert.equal(lib.fallWord(lib.LIGHT, 'rain'), 'Light rain');
});

test('places: the right radar, the likeliest town, and its state', async () => {
  const { CONFIG } = await import('../js/config.js'), at = (lat, lon) => lib.radarFor(CONFIG.radars, { lat, lon })?.id;
  assert.equal(at(18.4, -66.1), 'carib');
  for (const p of [[44.98, -93.27], [46.5, -84.35], [47.5, -88], [39.96, -83], [40.44, -80], [39.95, -75.17], [25.8, -80.2]]) assert.equal(at(...p), 'conus', p);
  assert.equal(at(61.2, -149.9), undefined);
  const t = (name, lat, lon, importance) => ({ name, lat, lon, importance, category: 'boundary' });
  const near = { lat: 45, lon: -93.3 }, ny = t('Rochester', 43.2, -77.6, .65), mn = t('Rochester', 44, -92.5, .55);
  assert.equal(lib.likeliest([ny, mn], 'rochester', near)[0], mn);
  const street = { name: 'Detroit', lat: 45, lon: -93, importance: .1, category: 'highway' }, city = t('Detroit', 42.3, -83, .77);
  assert.equal(lib.likeliest([street, city], 'Detroit', near)[0], city);
  const place = { name: 'Pittsburgh', full: 'Pittsburgh, Allegheny County, Pennsylvania, United States' };
  assert.equal(lib.placeLabel('pittsburgh', place), 'Pittsburgh, PA');
  assert.equal(lib.placeLabel('12 Main St, Pittsburgh', place), '12 Main St, Pittsburgh');
  assert.equal(lib.placeLabel('Ponce', { name: 'Ponce', full: 'Ponce, Puerto Rico, United States' }), 'Ponce');
  assert.equal(lib.placeLabel('Buffalo', { name: 'Buffalo', full: 'Buffalo, Erie County, New York, 14202, United States' }), 'Buffalo, NY');
  assert.equal(lib.placeLabel('Florida', { name: 'Florida', full: 'Florida, Puerto Rico, 00650, United States' }), 'Florida');
  assert.equal(lib.placeLabel('Washington', { name: 'Washington', full: 'Washington, Washington County, Pennsylvania, 15301, United States' }), 'Washington, PA');
  const g = lib.crop({ w: 4, h: 3, v: Float32Array.from({ length: 12 }, (_, i) => i) }, 1, 1, 9, 9);
  assert.deepEqual([g.w, g.h, ...g.v], [3, 2, 5, 6, 7, 9, 10, 11]);
});
