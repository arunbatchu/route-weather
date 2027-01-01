import { CONFIG, LIMITS, MIN, HOUR } from './config.js';
import { samplePoints, vertexTimes, positionAt, fallAt, fallWord, wintry, icy, FALL, rank, HEAVY, radarFor, coldMonth, bareName, likeliest, sureOf, placeLabel, progress, turn, badSnap, hasFerry, orderPlaces, rainAt, summarize, coverage, ago, dur, clock, moment, milesAt, stepToTime, timeToStep } from './lib.js';
import { get, pool, store } from './net.js';
import { Radar } from './radar.js';
import { cachedEntry, fetchEntry } from './forecast.js';
import { handleOnly } from './touch.js';
import { Here, locate, watch, accuracyText } from './here.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls && { className: cls }, text != null && { textContent: text });

const state = { trip: null, departAt: null, job: 0, tried: 0, watch: null, fix: null, centered: true, driveStart: null, passedSec: 0, offRoute: false };

/* ---------- map ---------- */

const PR = { lat: 18.22, lon: -66.4 };
/** Where the app was last used, so it opens and searches there. */
const lastArea = () => store.get('area') || PR;
const regionAt = p => radarFor(CONFIG.radars, p);
const homeView = () => { const a = lastArea(); return regionAt(a)?.id === 'carib' ? CONFIG.homeView : [[a.lat - .9, a.lon - 1], [a.lat + .9, a.lon + 1]]; };
const keepArea = ({ lat, lon }) => { const a = lastArea(); if (Math.hypot(a.lat - lat, a.lon - lon) > .3) store.set('area', { lat: +lat.toFixed(1), lon: +lon.toFixed(1) }); };

const map = L.map('map', { zoomControl: false, attributionControl: true }).fitBounds(homeView());
map.attributionControl.setPrefix(false);
L.tileLayer(CONFIG.tiles, { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const radar = new Radar(map, { play: $('play'), scrub: $('scrub'), time: $('radar-time'), note: $('radar-note'), warn: $('radar-warn'), key: $('key-note') });
const here = new Here(map, radar, { card: $('here'), body: $('here-body'), speak: $('speak'), close: $('here-close') });
radar.onupdate = () => { if (here.spot) here.render(); render(); };
radar.onshow = t => lookAhead(t);
new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($('map'));
// The answer stays pinned unless it is so tall (large text) that it would cover the app.
const pin = new ResizeObserver(() => {
  const main = document.querySelector('main'), h = $('answer').offsetHeight, tall = h > main.clientHeight * .4;
  $('answer').classList.toggle('tall', tall);
  main.style.setProperty('--pinned', `${tall ? 0 : h}px`);
});
pin.observe($('answer')); pin.observe(document.querySelector('main'));

/* ---------- search and route ---------- */

let lastSearch = 0;
/** One request a second at most, only on submit, and answers are kept: Nominatim's rules. */
async function search(params) {
  const wait = lastSearch + 1100 - Date.now();
  lastSearch = Math.max(Date.now(), lastSearch + 1100);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  return get(`${CONFIG.geocoder}?${new URLSearchParams({ format: 'jsonv2', limit: 5, ...params })}`, { cache: 'default', tries: 2 });
}

// The usual misspelling; "Pittsburg, KS" is left alone.
const respell = q => /^pittsburg$/i.test(q) ? 'Pittsburgh' : q;

/** Places for what was typed, the likeliest first, looking around `near`. */
async function findPlace(typed, near) {
  const q = respell(typed), home = regionAt(near)?.id === 'carib';
  const saved = store.get('places') || {}, key = home ? q.toLowerCase() : `${q.toLowerCase()} @${Math.round(near.lat / 3)},${Math.round(near.lon / 3)}`;
  if (saved[key]) return saved[key];
  let found, partial = false;
  try {
    found = await search(home ? { q, viewbox: CONFIG.homeBox.join(), bounded: 1 }
      : { q, countrycodes: 'us', viewbox: [near.lon - 3, near.lat + 2.5, near.lon + 3, near.lat - 2.5].join() });
    // A street or a village is a poor answer to a bare name: see whether a city has it.
    if (!found.length || (bareName(q) && !sureOf(found, home ? 0 : .5))) {
      const more = await search({ q, countrycodes: 'us' }).catch(e => { if (!found.length) throw e; partial = true; return []; });
      found = [...found, ...more.filter(r => !found.some(f => f.place_id !== undefined && f.place_id === r.place_id))];
    }
    if (bareName(q) && !(home && sureOf(found, 0))) found = likeliest(found, q, near, home ? .6 : .4);
  } catch { throw new Error('Place search is not answering. Try again in a minute.'); }
  if (!found.length) throw new Error(`No place found for “${q}”. Try adding the town.`);
  const places = orderPlaces(found).slice(0, 8).map(r => ({ lat: +r.lat, lon: +r.lon, name: r.name || r.display_name.split(',')[0], full: r.display_name }));
  if (!partial) store.set('places', Object.fromEntries([...Object.entries(saved).slice(-40), [key, places]]));
  return places;
}

/** Your position as a route start. */
async function herePlace() {
  const p = await locate();
  here.mark(p);
  return [{ ...p, name: 'your location', full: `Your location, accurate to ${accuracyText(p.accuracy)}` }];
}

async function findRoute(a, b, useHeading = true) {
  let data;
  // On a divided highway, start on the side the car is actually travelling.
  const facing = useHeading && a.heading != null ? `&bearings=${a.heading},45;` : '';
  try {
    data = await get(`${CONFIG.router}${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson&annotations=duration&steps=true${facing}`,
      { cache: 'default', tries: 2, okStatus: [400] });
  } catch { throw new Error('The route service is not answering. Try again in a minute.'); }
  if (data.code !== 'Ok' && facing) return findRoute(a, b, false);
  if (data.code !== 'Ok' || !data.routes?.length) throw new Error('No driving route between those places.');
  const bad = badSnap(data.waypoints);
  if (bad >= 0) throw new Error(`There is no road route to “${[a, b][bad].name}”. The nearest road the router can use is ${Math.round(data.waypoints[bad].distance / 1000)} km away.`);
  const r = data.routes[0];
  if (r.duration < 60) throw new Error('Those are the same place. Change one of them.');
  return { line: r.geometry.coordinates.map(([x, y]) => [+y.toFixed(5), +x.toFixed(5)]), times: vertexTimes(r), points: samplePoints(r), duration: r.duration, distance: r.distance, ferry: hasFerry(r) };
}

function fail(msg) { $('error').textContent = msg || ''; $('error').hidden = !msg; }

const isEditing = () => !$('form').hidden;

/**
 * quiet: a refresh nobody tapped for. It must never disturb the screen if it fails.
 * known: places already found, [starts, destinations]. A pick is a position in such a list, and a
 * new search from somewhere else can order it differently, so a pick always comes with its list.
 */
async function plan(from, to, picks = [0, 0], quiet = false, known = []) {
  const job = ++state.job;
  if (!quiet) { fail(''); for (const id of ['go', 'reroute', 'replan']) $(id).disabled = true; }
  if (!quiet) $('go').textContent = from ? 'Finding route…' : 'Finding you…';
  try {
    const a = from ? known[0] || await findPlace(from, state.fix || lastArea()) : await herePlace(), b = known[1] || await findPlace(to, a[picks[0]]);
    const route = await findRoute(a[picks[0]], b[picks[1]]);
    if (job !== state.job || (quiet && isEditing())) return;
    const trip = { from, to, hereAt: from ? null : a[0].at, stopped: state.stopped && state.trip?.to === to, options: [a, b], picks,
      names: [from && placeLabel(from, a[picks[0]]), placeLabel(to, b[picks[1]])], ...route };
    store.set('trip', trip);
    openTrip(trip);
  } catch (e) {
    if (job !== state.job || quiet) return; // the old route keeps its own "starts where you were" note
    fail(e.message);
    editing(true);
    if (state.trip) drawPlaces(); // put the pickers back on the route still shown
  } finally {
    if (job === state.job) idle();
  }
}

function idle() {
  for (const id of ['go', 'reroute', 'replan']) $(id).disabled = false;
  $('go').textContent = 'Check route';
}

const endName = trip => trip.names?.[1] || trip.to;
const startName = trip => trip.names?.[0] || trip.from || `My location, ${moment(trip.hereAt, trip.entries?.[0]?.grid?.tz, Date.now())}`;

function editing(on) {
  $('clear').hidden = $('cancel').hidden = !state.trip;
  // The old route's rain must not sit under a new destination.
  document.body.classList.toggle('editing', on && !!state.trip);
  if (on && state.trip) routeLayer.remove(); else routeLayer.addTo(map);
  $('answer').hidden = on || !state.trip;
  $('form').hidden = !on; $('edit').hidden = on || !state.trip;
}

function openTrip(trip) {
  if (state.looking) state.zoomed = false; // following zooms back in by itself
  state.looking = null; routeLayer.removeLayer(ghost);
  state.trip = trip; state.rains = null; state.stopped = !!trip.stopped;
  state.driveStart = null; state.passedSec = 0; state.offRoute = false;
  trip.entries = trip.points.map(p => cachedEntry(p));
  keepArea(trip.points[0]);
  $('from').value = trip.from; $('to').value = trip.to;
  $('route-name').textContent = `${startName(trip)} → ${endName(trip)}`;
  $('trip').hidden = false;
  editing(false);
  drawPlaces();
  drawRoute();
  const b = L.latLngBounds(trip.line);
  map.invalidateSize().fitBounds(b, { paddingTopLeft: [36, 76], paddingBottomRight: [36, 36] });
  routeRadar();
  if (state.fix) onFix(state.fix);
  render();
  loadForecasts();
}

/** Radar for the route plus about 70 km: enough to see what is heading for it. */
function routeRadar() {
  const b = L.latLngBounds(state.trip.line), p = 0.65;
  radar.setArea([b.getWest() - p, b.getSouth() - p, b.getEast() + p, b.getNorth() + p]);
}

function saveTrip() {
  const { entries, busy, ...keep } = state.trip;
  store.set('trip', keep);
}

function closeTrip() {
  state.job++; idle(); fail('');
  if (state.looking) state.zoomed = false; // following zooms back in by itself
  state.looking = null; routeLayer.removeLayer(ghost);
  state.trip = null; state.driveStart = null; state.offRoute = false; state.departAt = null;
  store.set('trip', null);
  routeLayer.clearLayers(); pins = [];
  $('trip').hidden = true; document.body.classList.remove('unsure'); $('from').value = $('to').value = '';
  editing(true); followNote();
  if (!state.watch) map.fitBounds(homeView());
  homeRadar();
}

const homeRadar = () => {
  const a = lastArea();
  return radar.setArea(regionAt(a)?.id === 'carib' ? [-68.2, 17.2, -64.4, 19.2] : [a.lon - 1.6, a.lat - 1.3, a.lon + 1.6, a.lat + 1.3]);
};

const outsideRadar = p => !regionAt(p);

/** The drive's next two hours and what could reach it: the radar works out movement for this part. */
radar.focus = () => {
  const trip = state.trip;
  if (!trip?.times) return null;
  const from = state.watch && state.driveStart !== null ? state.passedSec : 0;
  const part = [positionAt(trip.line, trip.times, from), ...trip.line.filter((_, i) => trip.times[i] >= from && trip.times[i] <= from + 7200)], b = L.latLngBounds(part);
  return [b.getWest() - 1.6, b.getSouth() - 1.2, b.getEast() + 1.6, b.getNorth() + 1.2].map(x => Math.round(x * 2) / 2);
};

/** Make sure the radar picture includes a spot, along with the route if there is one. */
function radarAround({ lat, lon }, asked = false) {
  // Only a tap may take the radar away from a route in another region.
  if (!asked && state.trip && regionAt(state.trip.points[0]) && regionAt({ lat, lon }) !== regionAt(state.trip.points[0])) return;
  if (radar.covers(lat, lon)) return;
  if (outsideRadar({ lat, lon })) {
    // An empty box makes the radar say it has nothing here. A route keeps its own radar.
    if (!state.trip && radar.covered) radar.setArea([lon, lat, lon, lat]);
    return;
  }
  const b = L.latLngBounds([[lat - 1, lon - 1], [lat + 1, lon + 1]]);
  if (state.trip && regionAt(state.trip.points[0]) === regionAt({ lat, lon })) b.extend(L.latLngBounds(state.trip.line).pad(.2));
  radar.setArea([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
}

/* ---------- where I am ---------- */

async function weatherHere() {
  const b = $('here-btn');
  b.disabled = true; b.textContent = 'Finding you…'; fail('');
  try {
    const spot = state.fix && Date.now() - state.fix.at < 15000 ? state.fix : await locate();
    keepArea(spot);
    radarAround(spot, true);
    radar.latest(); // the card is about now, so the map above it must be too
    map.setView([spot.lat, spot.lon], Math.max(map.getZoom(), 11));
    here.reveal = true; here.aloud = state.watch ? Date.now() : 0; // driving: eyes on the road
    here.open(spot);
  } catch (e) { fail(e.message); } finally { b.disabled = false; b.textContent = 'Weather here'; }
}

let screenLock = null;
/** Keeps the screen on; the browser stops location updates when it is off. */
async function keepAwake() {
  try {
    if (!state.watch || (screenLock && !screenLock.released)) return;
    const lock = await navigator.wakeLock?.request('screen');
    if (state.watch && (!screenLock || screenLock.released)) screenLock = lock; else lock?.release(); // stopped while asking
  } catch { /* battery saver: carry on */ }
}

function follow(on) {
  store.set('follow', on ? Date.now() : null);
  if (state.watch) state.watch();
  state.watch = null; state.fix = null; state.driveStart = null; state.passedSec = 0; state.offRoute = false; state.vague = state.wrongWay = false;
  screenLock?.release().catch(() => {}); screenLock = null;
  if (on) {
    state.looking = null; state.centered = true; state.departAt = null; state.zoomed = false; state.since = Date.now(); fail('');
    state.watch = watch(onFix, e => {
      if (e.denied) { follow(false); fail(e.message); } else followNote();
    });
    keepAwake();
    const t = state.trip; // saved before live tracking existed: fetch its timings
    if (t && !t.times) plan(t.from, t.to, t.picks, false, t.options);
  }
  document.body.classList.toggle('following', !!on);
  $('follow').setAttribute('aria-pressed', !!on);
  $('follow').textContent = on ? 'Stop following' : 'Follow drive';
  $('recenter').hidden = true;
  followNote(); render();
}

function onFix(fix) {
  state.fix = fix;
  if (Date.now() - (store.get('follow') || 0) > MIN) { store.set('follow', Date.now()); keepArea(fix); }
  const trip = state.trip;
  if (trip?.times) {
    const p = progress(trip.line, trip.times, fix.lat, fix.lon);
    state.vague = fix.accuracy > 300; // too rough to place on a road: keep the last good position
    if (!state.vague) { // and a rough fix never talks us out of being off route
      state.wrongWay = fix.heading !== null && turn(fix.heading, p.dir) > 120;
      state.offRoute = p.off > 400 + fix.accuracy;
    }
    if (!state.vague && !state.offRoute && !state.wrongWay) { state.driveStart = fix.at - p.sec * 1000; state.passedSec = p.sec; state.goodAt = fix.at; }
  }
  here.move(fix);
  radarAround(fix);
  if (state.centered && !state.looking) {
    map.setView([fix.lat, fix.lon], state.zoomed ? map.getZoom() : Math.max(map.getZoom(), 12), { animate: true });
    state.zoomed = true;
  }
  followNote(); render();
}

function followNote() {
  let text = '';
  if (state.watch) {
    const quiet = Date.now() - (state.fix?.at ?? state.since);
    if (quiet > 30000) {
      text = state.fix ? `Lost your location ${ago(quiet)}. The dot and times may be behind.` : 'Still looking for your location.';
      if (state.fix) here.mark(state.fix, true);
    } else if (!state.fix) text = '';
    else if (state.trip && state.vague) text = `Your location is only accurate to ${accuracyText(state.fix.accuracy)}, so the times are not following you.`;
    else if (state.trip && state.offRoute) text = 'You are off this route, so its times are not following you. Tap “New route from where I am”.';
    else if (state.trip && state.wrongWay) text = 'You are driving this route the other way, so its times are not following you. Tap Change to set where you are going.';
    else if (outsideRadar(state.fix)) text = 'You are outside the radar layer. The map cannot show rain here.';
  }
  $('follow-note').textContent = text; $('follow-note').hidden = !text;
}

/* ---------- forecast ---------- */

async function loadForecasts() {
  const trip = state.trip;
  if (!trip || trip.busy) return;
  trip.busy = true; state.tried = Date.now();
  $('refresh').disabled = true; $('refresh').textContent = 'Checking…';
  const hourly = new Map(); // neighbouring points can share a forecast square
  await pool(trip.points.keys(), 6, async i => {
    trip.entries[i] = await fetchEntry(trip.points[i], trip.entries[i], hourly);
    if (trip === state.trip) render();
  });
  trip.busy = false;
  $('refresh').disabled = false; $('refresh').textContent = 'Refresh weather';
  if (trip !== state.trip) loadForecasts(); else render();
}

/* ---------- drawing ---------- */

const level = pop => pop >= 70 ? 'p4' : pop >= 40 ? 'p3' : pop >= 15 ? 'p2' : 'p1';
const badge = r => {
  const b = el('span', `pop ${r.kind} ${r.pop === null ? '' : level(r.pop)}`, r.pop === null ? (r.kind === 'loading' ? '…' : '?') : `${r.pop}%`);
  return b;
};

function drawPlaces() {
  const { options, picks, from, to } = state.trip;
  $('places').replaceChildren(...options.flatMap((list, side) => {
    const id = `pick-${side}`, title = side ? 'Destination used' : 'Start used';
    if (list.length < 2) return [el('span', 'fine', title), el('p', '', list[0].full)];
    const label = Object.assign(el('label', '', title), { htmlFor: id });
    const sel = Object.assign(el('select'), { id });
    list.forEach((p, i) => sel.append(new Option(p.full, i, false, i === picks[side])));
    sel.onchange = () => plan(from, to, side ? [picks[0], +sel.value] : [+sel.value, picks[1]], false, options);
    return [label, sel];
  }));
}

/**
 * While following: do we know where on the route the car is? One rough fix is ridden out from the
 * last good one; a minute of them, or three minutes of silence, is not.
 */
const placed = now => state.driveStart !== null && !state.offRoute && !state.wrongWay && now - state.goodAt < (state.vague ? 1 : 3) * MIN;

/** When the drive started or will start, or null when we cannot place the car on the route. */
function driveFrom(now) {
  const trip = state.trip;
  if (!trip?.times || isEditing()) return null;
  if (!state.watch) return state.departAt ?? now;
  return placed(now) ? state.driveStart : null;
}

/* What would fall, and whose clock to use, at a place along the drive. */
const nearest = (trip, sec) => trip.points.reduce((a, p, i) => Math.abs(p.offsetSec - sec) < Math.abs(trip.points[a].offsetSec - sec) ? i : a, 0);
const tripCold = (trip, t) => !!regionAt(trip.points[0])?.cold && coldMonth(t);
const kindAt = (sec, t) => fallAt(state.trip.entries[nearest(state.trip, sec)], t, tripCold(state.trip, t));
const tzAt = i => { const trip = state.trip; return trip.entries[i].grid?.tz || trip.entries.find(e => e.grid?.tz)?.grid.tz || regionAt(trip.points[0])?.tz; };
/** Does the drive change time zone, differ from this phone's, or run through a clock change? Then every time names its zone. */
const zoned = now => {
  const trip = state.trip, zoneOf = t => clock(t, tzAt(0), { zone: true }).split(/\s/).at(-1);
  const start = (state.watch && state.driveStart) || state.departAt || now; // 1:08 AM comes twice the night clocks go back
  return zoneOf(start) !== zoneOf(start + trip.duration * 1000) || new Set([clock(now), ...trip.points.map((_, i) => clock(now, tzAt(i)))]).size > 1;
};
const clk = (t, start) => clock(t, tzAt(nearest(state.trip, (t - start) / 1000)), { zone: zoned(Date.now()) });

const ghost = L.marker([0, 0], { pane: 'car', interactive: false, keyboard: false, zIndexOffset: 2000 });
/** While the radar shows a time ahead, show where the car should be then. */
function lookAhead(t) {
  const trip = state.trip, start = t === null ? null : driveFrom(Date.now());
  if (start === null) {
    routeLayer.removeLayer(ghost); // not ghost.remove(): the layer would bring it back
    const v = state.looking; state.looking = null;
    // Put the map back, unless it was moved by hand meanwhile.
    if (v && !v.moved && map.getZoom() === v.fitted) map.setView(state.centered && state.fix && state.watch ? [state.fix.lat, state.fix.lon] : v.center, v.zoom, { animate: false });
    return;
  }
  const sec = (t - start) / 1000, [lat, lon] = positionAt(trip.line, trip.times, sec);
  const rain = radar.expect(lat, lon, t);
  const where = sec < 0 ? 'Not left yet' : sec >= trip.duration ? 'Arrived' : `You, ${clk(t, start)}`;
  ghost.setLatLng([lat, lon]).setIcon(L.divIcon({ className: 'ghost', html: el('span', '', `${where}${rain ? ` · ${FALL[kindAt(sec, t)].noun}${rain === HEAVY && t - Date.now() <= LIMITS.heavyLater ? ', maybe heavy' : ''}` : rain === null ? ' · radar unknown' : ''}`).outerHTML })).addTo(routeLayer);
  if (!state.looking) {
    // Following is zoomed in on the car now; the car later would be off the screen.
    state.looking = { center: map.getCenter(), zoom: map.getZoom(), moved: false };
    const from = Math.max(0, (Date.now() - start) / 1000), ahead = trip.line.filter((_, i) => trip.times[i] >= from && trip.times[i] <= from + 7200);
    const b = L.latLngBounds([positionAt(trip.line, trip.times, from), positionAt(trip.line, trip.times, from + 7200), ...ahead]);
    if (!map.getBounds().contains(b)) map.fitBounds(b, { paddingTopLeft: [70, 80], paddingBottomRight: [80, 50], maxZoom: 12, animate: false });
    state.looking.fitted = map.getZoom();
  }
}

/** When the drive meets estimated rain, checked minute by minute. null when radar cannot look ahead. */
function radarAhead(now) {
  const trip = state.trip, start = driveFrom(now), until = radar.until;
  if (start === null || until === null) return null;
  const arrive = start + trip.duration * 1000, end = Math.min(arrive, until), first = Math.max(now, start);
  const look = t => radar.expect(...positionAt(trip.line, trip.times, (t - start) / 1000), t);
  const spells = [];
  // For this minute the image itself counts as well as the estimate made from it. Its strength is
  // named only when the estimate is no worse: a word like "light" is for what was really seen.
  const guess = look(first), seen = first === now ? radar.over(...positionAt(trip.line, trip.times, (now - start) / 1000)) : 0;
  const here = seen ? rank(guess) > rank(seen) ? 1 : seen : guess && 1;
  if (first > arrive - 3 * MIN) return { arriving: true, unknown: here === null, spells: here ? [{ from: first, to: first, now: here, heavy: guess === HEAVY ? first : undefined }] : spells };
  if (first > end) return null; // leaves after the estimate stops
  let unknown = false;
  for (let t = first; t <= end; t += MIN) {
    const rain = t === first && first === now ? here : look(t), last = spells.at(-1);
    if (rain && last && t - last.to <= 5 * MIN) last.to = t; // a gap this short is not worth a mention
    else if (rain) spells.push({ from: t, to: t, now: rain });
    if (look(t) === HEAVY && t - now <= LIMITS.heavyLater) spells.at(-1).heavy ??= t;
    if (rain === null) unknown = true;
  }
  return { spells, unknown, end, limited: end < arrive };
}

/** What radar can still say when it cannot look ahead. Its silence must never read as "dry". */
function radarOnly(now) {
  const trip = state.trip, start = driveFrom(now), trouble = radar.trouble();
  if (start === null) return {};
  if (trouble) return trouble;
  if (start > (radar.until ?? now + LIMITS.lookAhead)) return { text: 'Radar only looks two hours ahead, so this is the forecast alone.' };
  // It cannot say where rain will be, but rain on the road now must be said, all the way along.
  const from = Math.max(0, (now - start) / 1000), seen = sec => radar.over(...positionAt(trip.line, trip.times, sec));
  const rain = seen(from);
  let far = null, unseen = rain === null;
  const stop = Math.min(trip.duration, from + LIMITS.scan / 1000);
  for (let sec = from; sec <= stop; sec += 30) {
    const s = seen(sec);
    if (s === null) unseen = true;
    else if (rank(s) > rank(far?.s ?? rain)) far = { s, sec };
  }
  const miles = far && Math.max(1, Math.round(milesAt(trip.points, far.sec) - milesAt(trip.points, from)));
  const there = far && `${fallWord(far.s, kindAt(far.sec, now)).toLowerCase()} about ${miles} mi ${state.watch || !trip.from ? 'ahead' : 'from the start'}`;
  const cannot = radar.loading ? 'Checking where it is going…' : `It cannot say ${rain ? 'for how long' : 'where that will be when you get there'}: ${radar.why}.`;
  const blind = (unseen ? ' Radar cannot see part of your drive. It may rain there.' : '') + (stop < trip.duration ? ' Only the next 3 hours of driving were checked.' : '');
  if (rain || far) return { rain, far: far?.s, sec: rain ? from : far.sec, text: `Radar shows ${rain ? `it${far ? `, and ${there}` : ''}` : there} now. ${cannot}${blind}` };
  if (radar.loading) return { text: `Checking radar ahead…${blind}` };
  return { text: `Radar cannot look ahead: ${radar.why}. New showers can form.${blind}` };
}

const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; $(id).hidden = !text; };

/** "heavy " when the forecast says so. Radar cannot grade snow, so its headline never replaces this. */
const heavySnow = r => r.fall !== 'rain' && /heavy|blizzard/i.test(r.text) ? 'heavy ' : '';

/**
 * One answer to "will I hit rain, and when?": radar first, then the forecast. Everything that
 * makes it doubtful is said in the same place, so no line on its own can sound dry.
 */
function answer({ now, s, times, at, notes, driving, trail, snow, cold }) {
  const trip = state.trip, finding = !!state.watch && !state.fix && now - state.since < 30000, unsure = !!state.watch && !finding && !placed(now);
  const m = unsure || finding ? null : radarAhead(now), sky = m || unsure || finding ? {} : radarOnly(now), begin = driveFrom(now) ?? now, at2 = t => clk(t, begin), kind = t => kindAt((t - begin) / 1000, t), one = m?.spells[0], two = m?.spells[1], more = m?.spells.length > 2;
  const gaps = s.missing || s.loading, top = s.max && at(times[s.max.i], s.max.i);
  let head, detail = '';
  if (finding) head = 'Finding you…';
  else if (unsure) {
    head = 'Can’t tell if rain is ahead';
    detail = `${$('follow-note').textContent} It may be raining.${s.max ? ` Forecast along this route: ${gaps ? 'at least' : 'up to'} ${s.max.pop}%.` : ''}`;
  } else if (one) {
    const mins = Math.round((one.from - now) / MIN), heavy = m.spells.find(x => x.heavy)?.heavy;
    // Ahead of time only "heavy" is worth saying, as a possibility: light rain can turn heavy on the way.
    const early = heavy && heavy - one.from <= 5 * MIN && heavy - now <= LIMITS.heavySoon, noun = FALL[kind(one.from)].noun, soon = early ? `Heavy ${noun} possible` : fallWord(0, kind(one.from));
    head = mins < 1 ? `${fallWord(one.now, kind(one.from))} ${driving || !trip.from ? 'near you' : 'at the start'} now`
      : driving ? `${soon} in about ${mins > 10 ? Math.round(mins / 5) * 5 : mins} min` : `${soon} about ${at2(one.from)}`;
    const maybe = heavy && !(mins < 1 ? one.now === HEAVY : early) ? ` May be heavy ${heavy - now < MIN ? 'now' : `about ${at2(heavy)}`}.` : '';
    if (m.arriving) detail = maybe;
    else {
      // Say how far this looked: silence must never cover road that was not checked.
      detail = `Radar estimate${one.to + 5 * MIN >= m.end ? (m.limited ? `, still raining at ${at2(m.end)}` : ', for the rest of the way') : one.to - one.from >= 5 * MIN ? `, until about ${at2(one.to)}` : ', briefly'}`
        + `${two ? `, then ${more ? 'on and off from' : 'again'} about ${at2(two.from)}` : ''}.${maybe}${m.limited ? ` It cannot see past ${at2(m.end)}.` : ''}${m.unknown ? ' It cannot see part of your drive.' : ''}`;
    }
    if (s.max) detail += ` Forecast: ${gaps ? 'at least' : 'up to'} ${s.max.pop}%.`;
  } else {
    head = !s.max ? (s.loading ? 'Getting the forecast…' : 'Can’t tell if rain is ahead')
      : gaps || s.max.pop < 15 ? `Highest ${gaps ? 'known ' : ''}${s.max.fall === 'rain' ? 'rain chance' : `chance of ${heavySnow(s.max)}${FALL[s.max.fall].noun}`} ${s.max.pop}%, about ${top}` : `${s.max.pop}% chance of ${heavySnow(s.max)}${FALL[s.max.fall].noun} about ${top}`;
    if (m && (!m.arriving || m.unknown)) {
      detail = m.unknown ? 'Radar cannot see part of your drive. It may rain there.'
        : m.limited ? `Radar estimate shows none up to ${at2(m.end)} and cannot see past that. New showers can form.`
          : 'Radar estimate shows none on your way yet. New showers can form.';
    }
    if (sky.rain || sky.far) {
      if (s.max) sky.text += ` Forecast: ${gaps ? 'at least' : 'up to'} ${s.max.pop}%.`;
      const what = fallWord(sky.rain || sky.far, kindAt(sky.sec, now));
      head = sky.rain ? `${what} ${driving || !trip.from ? 'near you' : 'at the start'} now` : `${what} on your route now`;
    }
    if (sky.text) detail = sky.text;
  }
  // A radar headline is about the next few minutes; a forecast one is about its highest point.
  const byRadar = !!(one || sky.rain || sky.far), soonest = one?.from ?? now;
  const told = x => byRadar ? head.toLowerCase().includes(x.noun) && Math.abs(x.t - soonest) < 20 * MIN && (!x.heavy || /heavy/i.test(head)) : !unsure && x.i === s.max?.i;
  if (!finding) notes = [...notes, ...snow.filter(x => !told(x)).map(x => x.text)];
  if (cold) { head = wintry(head); detail = wintry(detail); notes = notes.map(wintry); }
  const text = [head, ...notes].join('|');
  if ($('summary').dataset.text !== text) {
    $('summary').dataset.text = text;
    $('summary').replaceChildren(el('strong', '', head), ...notes.map(n => el('p', 'warn', n)));
  }
  setText('meet', detail.trim());
  setText('trail', unsure || finding ? '' : trail);
  $('replan').hidden = !unsure || !(state.offRoute || state.wrongWay);
  $('answer').classList.toggle('bad', unsure || !!sky.bad || (!s.max && !s.loading) || !!s.missing);
  document.body.classList.toggle('unsure', unsure); // the note is in the answer, so do not repeat it
}

let pins = [];
function drawRoute() {
  const { line, points } = state.trip;
  routeLayer.clearLayers();
  L.polyline(line, { color: '#fff', weight: 9, opacity: .9, interactive: false }).addTo(routeLayer);
  L.polyline(line, { color: '#12324a', weight: 5, interactive: false }).addTo(routeLayer);
  pins = points.map((p, i) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'pin', html: '' }), zIndexOffset: i === 0 || i === points.length - 1 ? 500 : 0 })
    .on('click', () => $('stops').children[i]?.scrollIntoView({ block: 'center', behavior: 'smooth' })).addTo(routeLayer));
  $('stops').replaceChildren(...points.map((p, i) => {
    const li = el('li'), b = Object.assign(el('button'), { type: 'button' });
    b.onclick = () => { map.setView([p.lat, p.lon], Math.max(map.getZoom(), 11)); $('map-area').scrollIntoView({ behavior: 'smooth' }); };
    b.append(el('time'), el('span'), el('span'));
    li.append(b);
    return li;
  }));
}

/** Where pins would overlap, show the wettest (or unknown) one: never hide rain behind a low number. */
function declutter(rains = state.rains) {
  if (!rains || !pins.length || !map.hasLayer(routeLayer)) return;
  state.rains = rains;
  const kept = [], rank = r => r.kind === 'passed' ? -1 : r.pop ?? 101;
  for (const i of rains.map((_, i) => i).sort((a, b) => rank(rains[b]) - rank(rains[a]) || a - b)) {
    const p = map.latLngToContainerPoint(pins[i].getLatLng());
    const hide = kept.some(k => Math.abs(k.x - p.x) < 42 && Math.abs(k.y - p.y) < 28);
    if (!hide) kept.push(p);
    pins[i].getElement()?.classList.toggle('covered', hide);
  }
}
map.on('zoomend', () => declutter());

function render() {
  const trip = state.trip;
  if (!trip) return;
  const now = Date.now();
  if (state.departAt !== null && state.departAt <= now) state.departAt = null; // that time has passed: back to "now"
  const driving = !!state.watch && state.driveStart !== null;
  const start = driving ? state.driveStart : state.departAt ?? now;
  const mixed = zoned(now);
  const last = trip.points.length - 1;
  const isToday = (t, tz) => new Date(t).toLocaleDateString('en-US', { timeZone: tz }) === new Date(now).toLocaleDateString('en-US', { timeZone: tz });
  const at = (t, i, zone = mixed) => clock(t, tzAt(i), { zone, day: !isToday(t, tzAt(i)) });

  const leave = state.departAt === null ? `now, ${at(now, 0, true)}` : at(start, 0, true);
  $('slider').value = timeToStep(state.departAt, now);
  $('slider').setAttribute('aria-valuetext', leave);
  // A later departure must be impossible to mistake for the weather now.
  const later = !driving && state.departAt !== null;
  $('map-later').hidden = !later;
  if (later) $('map-later').textContent = `Rain chances for ${at(start, 0)}. Back to now`;
  $('route-name').textContent = `${startName(trip)} → ${endName(trip)}`;
  const driven = driving ? milesAt(trip.points, state.passedSec) : 0;
  $('depart').hidden = driving;
  $('leave').textContent = leave;
  const trail = driving ? `${dur(Math.max(0, trip.duration - state.passedSec))} to go · ${Math.round(trip.distance / 1609.34 - driven)} mi · arrive ${at(start + trip.duration * 1000, last)}, no traffic` : '';
  $('arrive').textContent = `Arrive ${at(start + trip.duration * 1000, last, true)} · ${dur(trip.duration)} · ${Math.round(trip.distance / 1609.34)} mi, no traffic${trip.ferry ? ' · includes a ferry, so check its schedule' : ''}`;

  const times = trip.points.map(p => start + p.offsetSec * 1000);
  const rains = trip.entries.map((e, i) => ({ ...rainAt(e, times[i], now), fall: fallAt(e, times[i], tripCold(trip, times[i])) }));
  const nameOf = i => i === 0 ? startName(trip) : i === last ? endName(trip)
    : [trip.points[i].road, driving ? `in ${Math.max(0, Math.round(trip.points[i].miles - driven))} mi` : `${Math.round(trip.points[i].miles)} mi in`].filter(Boolean).join(', ');

  const passed = i => driving && trip.points[i].offsetSec < state.passedSec - 30;

  rains.forEach((r, i) => {
    $('stops').children[i].classList.toggle('passed', passed(i));
    const [time, mid, chance] = $('stops').children[i].firstChild.children;
    time.textContent = at(times[i], i);
    mid.replaceChildren(nameOf(i));
    if (r.text) mid.append(el('small', '', r.fall === 'rain' ? r.text : [r.text, r.temp].filter(Boolean).join(', ')));
    if (r.why) mid.append(el('small', 'why', r.why));
    if (r.kind === 'loading') mid.append(el('small', '', 'Getting forecast…'));
    chance.replaceChildren(badge(r));
    chance.setAttribute('aria-label', r.pop === null ? 'Rain chance unknown' : `${r.pop}% chance of ${FALL[r.fall].noun}`);
    const icon = pins[i].getElement();
    icon?.replaceChildren(badge(r));
    icon?.firstChild.classList.toggle('passed', passed(i));
    icon?.setAttribute('aria-label', `${nameOf(i)}, ${at(times[i], i)}, ${r.pop === null ? 'rain chance unknown' : `${r.pop}% chance of ${FALL[r.fall].noun}`}`);
  });

  // Points behind the car no longer matter; keep their numbering.
  const ahead = rains.map((r, i) => passed(i) ? { kind: 'passed', pop: null } : r);
  declutter(ahead);
  // Any cold stretch ahead changes the wording everywhere, the radar's own labels included.
  const cold = ahead.some(r => r.fall && r.fall !== 'rain'), zone = [tzAt(nearest(trip, driving ? state.passedSec : 0)), { zone: mixed }];
  // "Weather here" may have moved the radar to the phone, far from this route: then it is not ours to word.
  const ours = radar.region === regionAt(trip.points[0]);
  if (ours && (radar.cold !== cold || String(radar.zone?.[0]) !== String(zone[0]) || radar.zone?.[1].zone !== mixed)) {
    radar.cold = cold; radar.zone = zone;
    if (!radar.relabel) { radar.relabel = true; radar.label(); radar.relabel = false; }
  }
  lookAhead(radar.ahead ?? null);
  const s = summarize(ahead), notes = [];
  if (s.missing) notes.push(s.missing === s.total ? 'No forecast for any point on this route. It may be raining.' : `No forecast for ${s.missing} of ${s.total} points. It may be raining there.`);
  if (s.stale) notes.push(`${s.stale} of ${s.total} points use an old forecast.`);
  if (trip.hereAt && !driving && now - trip.hereAt > 10 * MIN) notes.push(`This route starts where you were at ${moment(trip.hereAt, tzAt(0), now)}.`);
  const ice = ahead.findIndex(r => icy(r.text));
  if (ice >= 0) notes.push(`${rains[ice].text[0] + rains[ice].text.slice(1).toLowerCase()} forecast about ${at(times[ice], ice)}. Roads may be icy.`);
  // The worst stretch of snow or ice, and of rain or snow where that is likelier: the answer adds
  // them unless its headline is already about that very stretch.
  const bad = r => r.pop + (heavySnow(r) ? 30 : 0);
  const worst = fall => ahead.reduce((a, r, i) => r.fall === fall && r.pop >= 15 && (a < 0 || bad(r) > bad(ahead[a])) ? i : a, -1);
  const snow = worst('snow'), mix = worst('mix');
  const coldest = [snow, mix >= 0 && (snow < 0 || ahead[mix].pop > ahead[snow].pop) ? mix : -1].filter(i => i >= 0)
    .sort((a, b) => a - b).map(i => ({ i, t: times[i], heavy: !!heavySnow(ahead[i]), noun: FALL[ahead[i].fall].noun, text: `${ahead[i].pop}% chance of ${heavySnow(ahead[i])}${FALL[ahead[i].fall].noun} about ${at(times[i], i)}, ${nameOf(i)}.` }));
  const layer = regionAt(trip.points[0]) || regionAt(trip.points.at(-1)), cover = layer ? coverage(trip.points, layer.extent) : 'none';
  if (cover === 'none') notes.push('This route is outside the radar layer. The map cannot show rain on it.');
  if (cover === 'part') notes.push('Part of this route is outside the radar layer.');
  answer({ now, s, times, at, notes, driving, trail, snow: coldest, cold });

  const got = trip.entries.filter(e => e.forecast), oldest = key => Math.min(...got.map(key));
  const bits = [];
  if (got.length) {
    const issued = oldest(e => e.forecast.updated ?? 0);
    bits.push(issued ? `Forecast issued ${ago(now - issued)}, checked ${ago(now - oldest(e => e.fetched))}.` : `Forecast checked ${ago(now - oldest(e => e.fetched))}.`);
  }
  if (radar.until !== null && start > radar.until) bits.push('Radar only looks two hours ahead, so it stops before you leave.');
  if (driving) bits.push('Times ahead assume no traffic. Location only updates while this screen is open.');
  $('meta').textContent = bits.join(' ');
}

/* ---------- events ---------- */

$('form').onsubmit = e => {
  e.preventDefault();
  document.activeElement?.blur();
  const typed = [$('from').value.trim(), $('to').value.trim()], t = state.trip;
  // A place chosen from the list stays chosen while its name is left alone.
  const keep = side => t && typed[side] && t.picks[side] > 0 && typed[side] === [t.from, t.to][side];
  plan(...typed, [0, 1].map(i => keep(i) ? t.picks[i] : 0), false, [0, 1].map(i => keep(i) && t.options[i]));
};
$('edit').onclick = () => { editing(true); $('to').focus(); };
$('use-here').onclick = () => {
  $('from').value = '';
  if ($('to').value.trim()) $('form').requestSubmit(); else $('to').focus();
};
$('clear').onclick = closeTrip;
$('cancel').onclick = () => {
  state.job++; idle(); fail(''); // drop any search still running
  $('from').value = state.trip.from; $('to').value = state.trip.to;
  editing(false); render();
};
$('reroute').onclick = $('replan').onclick = () => plan('', state.trip.to, [0, state.trip.picks[1]], false, state.trip.options);
$('here-btn').onclick = weatherHere;
// The card may have moved the radar to where the phone is: give it back to the route.
$('here-close').addEventListener('click', () => { if (state.trip && radar.region !== regionAt(state.trip.points[0])) routeRadar(); });
$('follow').onclick = () => { 
  state.stopped = !!state.watch;
  if (state.trip) { state.trip.stopped = state.stopped; saveTrip(); } // "stop" outlives a reload
  follow(!state.watch); };
$('recenter').onclick = () => { state.centered = true; $('recenter').hidden = true; if (state.fix) onFix(state.fix); };
map.on('dragstart', () => { if (state.looking) state.looking.moved = true; if (state.watch) { state.centered = false; $('recenter').hidden = false; } });
const setStep = n => { state.departAt = stepToTime(Math.max(0, Math.min(96, n)), Date.now()); render(); };
handleOnly($('slider'), setStep);
$('map-later').onclick = () => setStep(0);
$('earlier').onclick = () => setStep(+$('slider').value - 1);
$('later').onclick = () => setStep(+$('slider').value + 1);
$('refresh').onclick = () => { loadForecasts(); radar.refresh(); };

/** A fresh fix without a prompt, or null. Only used to keep up something already asked for. */
async function allowed() {
  try { return (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; } catch { return false; }
}
async function quietFix() {
  try { return await allowed() ? await locate(0) : null; } catch { return null; }
}

let hereTried = 0;
/** While the "Weather here" card is open, keep it where you are. */
async function freshenHere() {
  const now = Date.now();
  if (!here.spot || state.watch || now - here.spot.at < 60000 || now - hereTried < 45000) return;
  hereTried = now;
  const fix = await quietFix();
  if (fix && here.spot && !state.watch) { radarAround(fix); here.move(fix); }
}

let startTried = 0;
/**
 * "Leave now" is wrong once the car has left. If location is already allowed, notice a car
 * moving along this route and follow it; on coming back, restart a "my location" route from here.
 */
async function freshenStart(returning = false) {
  const trip = state.trip;
  const idleNow = () => trip && trip === state.trip && trip.times && !state.watch && !state.stopped && state.departAt === null && !isEditing() && !$('go').disabled;
  if (!idleNow() || (!returning && Date.now() - startTried < 45000)) return;
  startTried = Date.now();
  const fix = await quietFix();
  if (!fix || !idleNow()) return;
  const p = progress(trip.line, trip.times, fix.lat, fix.lon);
  // Same road, same direction: not the drive home, and not a road that crosses this one.
  if (fix.moving && fix.heading !== null && fix.accuracy <= 300 && p.off < 200 && turn(fix.heading, p.dir) < 60) return follow(true);
  if (!returning || !trip.hereAt || Date.now() - trip.hereAt < 3 * MIN) return;
  if (map.distance([fix.lat, fix.lon], trip.line[0]) > 500 + fix.accuracy) plan('', trip.to, [0, trip.picks[1]], true, trip.options);
  else { trip.hereAt = fix.at; saveTrip(); render(); }
}

let hiddenAt = Date.now();
function onReturn() {
  if (state.departAt !== null && Date.now() - hiddenAt > 15 * MIN) state.departAt = null;
  heartbeat(); keepAwake(); freshenStart(true);
}

let radarTried = Date.now();
function heartbeat() {
  if (document.hidden) return;
  const now = Date.now();
  radar.tidy(); followNote(); render(); here.tick(); freshenHere(); freshenStart();
  if (now - radarTried > 2 * MIN) { radarTried = now; radar.refresh(); }
  const gaps = state.trip?.entries.some(e => e.error);
  if (state.trip && now - state.tried > (gaps ? 2 : 20) * MIN) loadForecasts();
}
setInterval(heartbeat, 15000);
document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else onReturn(); });
addEventListener('online', () => { loadForecasts(); here.refresh(); radar.refresh(); });

/* ---------- start ---------- */

const saved = store.get('trip');
let opened = false;
if (saved?.points && saved.options && saved.line) {
  try { openTrip(saved); opened = true; } catch { closeTrip(); } // not a trip we can read
}
if (opened) {
  // Reloaded mid-drive (Android does this to save memory): carry on following.
  if (!state.stopped && Date.now() - (store.get('follow') || 0) < 30 * MIN) allowed().then(ok => { if (ok && !state.watch) follow(true); });
  else freshenStart(true);
}
else homeRadar();
if ('serviceWorker' in navigator) {
  // A new version loads whole on the next open; switch at once only if this page just opened.
  const had = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (had && performance.now() < 8000 && !state.watch) location.reload(); });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
