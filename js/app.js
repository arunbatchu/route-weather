import { CONFIG, LIMITS, MIN } from './config.js';
import { samplePoints, badSnap, hasFerry, orderPlaces, trimForecast, rainAt, summarize, coverage, ago, dur, clock, stepToTime, timeToStep } from './lib.js';
import { get, pool, store } from './net.js';
import { Radar } from './radar.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls && { className: cls }, text != null && { textContent: text });

const state = { trip: null, departAt: null, job: 0, tried: 0 };

/* ---------- map ---------- */

const map = L.map('map', { zoomControl: false, attributionControl: true }).fitBounds(CONFIG.homeView);
map.attributionControl.setPrefix(false);
L.tileLayer(CONFIG.tiles, { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const radar = new Radar(map, { play: $('play'), scrub: $('scrub'), time: $('radar-time'), note: $('radar-note'), warn: $('radar-warn') });
new ResizeObserver(() => map.invalidateSize({ pan: false })).observe($('map'));

/* ---------- search and route ---------- */

let lastSearch = 0;
/** One request a second at most, only on submit, and answers are kept: Nominatim's rules. */
async function search(params) {
  const wait = lastSearch + 1100 - Date.now();
  lastSearch = Math.max(Date.now(), lastSearch + 1100);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  return get(`${CONFIG.geocoder}?${new URLSearchParams({ format: 'jsonv2', limit: 5, ...params })}`, { cache: 'default', tries: 2 });
}

async function findPlace(q) {
  const saved = store.get('places') || {}, key = q.toLowerCase();
  if (saved[key]) return saved[key];
  let found;
  try {
    found = await search({ q, viewbox: CONFIG.homeBox.join(), bounded: 1 });
    if (!found.length) found = await search({ q, countrycodes: 'us' });
  } catch { throw new Error('Place search is not answering. Try again in a minute.'); }
  if (!found.length) throw new Error(`No place found for “${q}”. Try adding the town.`);
  const places = orderPlaces(found).map(r => ({ lat: +r.lat, lon: +r.lon, name: r.name || r.display_name.split(',')[0], full: r.display_name }));
  store.set('places', Object.fromEntries([...Object.entries(saved).slice(-40), [key, places]]));
  return places;
}

async function findRoute(a, b) {
  let data;
  try {
    data = await get(`${CONFIG.router}${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson&annotations=duration&steps=true`,
      { cache: 'default', tries: 2, okStatus: [400] });
  } catch { throw new Error('The route service is not answering. Try again in a minute.'); }
  if (data.code !== 'Ok' || !data.routes?.length) throw new Error('No driving route between those places.');
  const bad = badSnap(data.waypoints);
  if (bad >= 0) throw new Error(`There is no road route to “${[a, b][bad].name}”. The nearest road the router can use is ${Math.round(data.waypoints[bad].distance / 1000)} km away.`);
  const r = data.routes[0];
  if (r.duration < 60) throw new Error('Those are the same place. Change one of them.');
  return { line: r.geometry.coordinates.map(([x, y]) => [+y.toFixed(5), +x.toFixed(5)]), points: samplePoints(r), duration: r.duration, distance: r.distance, ferry: hasFerry(r) };
}

function fail(msg) { $('error').textContent = msg || ''; $('error').hidden = !msg; }

async function plan(from, to, picks = [0, 0]) {
  const job = ++state.job;
  fail(''); $('go').disabled = true; $('go').textContent = 'Finding route…';
  try {
    const a = await findPlace(from), b = await findPlace(to);
    const route = await findRoute(a[picks[0]], b[picks[1]]);
    if (job !== state.job) return;
    const trip = { from, to, options: [a, b], picks, ...route };
    store.set('trip', trip);
    openTrip(trip);
  } catch (e) {
    if (job !== state.job) return;
    fail(e.message);
    editing(true);
    if (state.trip) drawPlaces(); // put the pickers back on the route still shown
  } finally {
    if (job === state.job) { $('go').disabled = false; $('go').textContent = 'Check route'; }
  }
}

function editing(on) {
  $('form').hidden = !on; $('edit').hidden = on || !state.trip;
}

function openTrip(trip) {
  state.trip = trip;
  trip.entries = trip.points.map(p => cachedEntry(p));
  $('from').value = trip.from; $('to').value = trip.to;
  $('route-name').textContent = `${trip.from} → ${trip.to}`;
  $('trip').hidden = false;
  editing(false);
  drawPlaces();
  drawRoute();
  const b = L.latLngBounds(trip.line);
  map.invalidateSize().fitBounds(b, { padding: [36, 36] });
  // Radar for the route plus about 70 km: enough to see what is heading for it.
  const p = 0.65;
  radar.setArea([b.getWest() - p, b.getSouth() - p, b.getEast() + p, b.getNorth() + p]);
  render();
  loadForecasts();
}

/* ---------- forecast ---------- */

const pointKey = p => `${+p.lat.toFixed(4)},${+p.lon.toFixed(4)}`; // NWS wants 4 decimals, no trailing zeros

function cachedEntry(p) {
  const grid = (store.get('grids') || {})[pointKey(p)];
  const hit = grid && (store.get('forecasts') || {})[grid.url];
  return hit && Date.now() - hit.fetched < LIMITS.cacheKeep ? { ...hit, grid } : { loading: true, grid };
}

async function loadForecasts() {
  const trip = state.trip;
  if (!trip || trip.busy) return;
  trip.busy = true; state.tried = Date.now();
  $('refresh').disabled = true; $('refresh').textContent = 'Checking…';
  const hourly = new Map(); // neighbouring points can share a forecast square
  await pool(trip.points.keys(), 6, async i => {
    const p = trip.points[i], old = trip.entries[i];
    let grid = old.grid;
    try {
      if (!grid) {
        const { properties: g } = await get(`${CONFIG.nws}/points/${pointKey(p)}`);
        if (!g?.forecastHourly) throw Object.assign(new Error(), { status: 404 });
        grid = { url: g.forecastHourly, tz: g.timeZone };
        store.set('grids', Object.fromEntries([...Object.entries(store.get('grids') || {}).slice(-150), [pointKey(p), grid]]));
      }
      if (!hourly.has(grid.url)) hourly.set(grid.url, get(grid.url).then(trimForecast));
      const forecast = await hourly.get(grid.url), fetched = Date.now();
      trip.entries[i] = { grid, forecast, fetched };
      const all = Object.entries(store.get('forecasts') || {}).filter(([k, v]) => k !== grid.url && fetched - v.fetched < LIMITS.cacheKeep).slice(-40);
      store.set('forecasts', Object.fromEntries([...all, [grid.url, { forecast, fetched }]]));
    } catch (e) {
      const error = e.status === 404 ? 'NWS does not forecast this place' : navigator.onLine ? 'NWS did not answer' : 'You are offline';
      trip.entries[i] = { ...old, grid, loading: false, error }; // keeps any saved forecast, which ages into "stale"
    }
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
    sel.onchange = () => plan(from, to, side ? [picks[0], +sel.value] : [+sel.value, picks[1]]);
    return [label, sel];
  }));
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

function render() {
  const trip = state.trip;
  if (!trip) return;
  const now = Date.now();
  if (state.departAt !== null && state.departAt <= now) state.departAt = null; // that time has passed: back to "now"
  const start = state.departAt ?? now;
  const tzAt = i => trip.entries[i].grid?.tz || trip.entries.find(e => e.grid?.tz)?.grid.tz || CONFIG.homeTz;
  const last = trip.points.length - 1;
  const isToday = (t, tz) => new Date(t).toLocaleDateString('en-US', { timeZone: tz }) === new Date(now).toLocaleDateString('en-US', { timeZone: tz });
  const at = (t, i, zone) => clock(t, tzAt(i), { zone, day: !isToday(t, tzAt(i)) });

  const leave = state.departAt === null ? `now, ${at(now, 0, true)}` : at(start, 0, true);
  $('slider').value = timeToStep(state.departAt, now);
  $('slider').setAttribute('aria-valuetext', leave);
  $('leave').textContent = leave;
  $('arrive').textContent = `Arrive ${at(start + trip.duration * 1000, last, true)} · ${dur(trip.duration)} · ${Math.round(trip.distance / 1609.34)} mi, no traffic${trip.ferry ? ' · includes a ferry, so check its schedule' : ''}`;

  const times = trip.points.map(p => start + p.offsetSec * 1000);
  const rains = trip.entries.map((e, i) => rainAt(e, times[i], now));
  const nameOf = i => i === 0 ? trip.from : i === last ? trip.to
    : [trip.points[i].road, `${Math.round(trip.points[i].miles)} mi in`].filter(Boolean).join(', ');

  rains.forEach((r, i) => {
    const [time, mid, chance] = $('stops').children[i].firstChild.children;
    time.textContent = at(times[i], i);
    mid.replaceChildren(nameOf(i));
    if (r.text) mid.append(el('small', '', r.text));
    if (r.why) mid.append(el('small', 'why', r.why));
    if (r.kind === 'loading') mid.append(el('small', '', 'Getting forecast…'));
    chance.replaceChildren(badge(r));
    chance.setAttribute('aria-label', r.pop === null ? 'Rain chance unknown' : `${r.pop}% chance of rain`);
    const icon = pins[i].getElement();
    icon?.replaceChildren(badge(r));
    icon?.setAttribute('aria-label', `${nameOf(i)}, ${at(times[i], i)}, ${r.pop === null ? 'rain chance unknown' : `${r.pop}% chance of rain`}`);
  });

  const s = summarize(rains), head = el('strong'), notes = [];
  if (s.max) head.textContent = `${s.missing || s.loading ? 'Highest known' : 'Highest'} rain chance ${s.max.pop}%, ${s.max.i === 0 ? 'at the start' : s.max.i === last ? 'at the end' : `on ${nameOf(s.max.i)}`}, ${at(times[s.max.i], s.max.i)}`;
  else head.textContent = s.loading ? 'Getting the forecast…' : 'Rain chance unknown for this drive';
  if (s.missing) notes.push(s.missing === s.total ? 'No forecast for any point on this route. It may be raining.' : `No forecast for ${s.missing} of ${s.total} points. It may be raining there.`);
  if (s.stale) notes.push(`${s.stale} of ${s.total} points use an old forecast.`);
  const cover = coverage(trip.points, CONFIG.radarExtent);
  if (cover === 'part') notes.push('Part of this route is outside the radar layer.');
  $('summary').replaceChildren(head, ...notes.map(n => el('p', 'warn', n)));

  const got = trip.entries.filter(e => e.forecast), oldest = key => Math.min(...got.map(key));
  const bits = [];
  if (got.length) {
    const issued = oldest(e => e.forecast.updated ?? 0);
    bits.push(issued ? `Forecast issued ${ago(now - issued)}, checked ${ago(now - oldest(e => e.fetched))}.` : `Forecast checked ${ago(now - oldest(e => e.fetched))}.`);
  }
  if (start - now > 15 * MIN) bits.push('Radar shows the past hour, not the time you leave.');
  $('meta').textContent = bits.join(' ');
}

/* ---------- events ---------- */

$('form').onsubmit = e => {
  e.preventDefault();
  document.activeElement?.blur();
  plan($('from').value.trim(), $('to').value.trim());
};
$('edit').onclick = () => { editing(true); $('from').focus(); };
const setStep = n => { state.departAt = stepToTime(Math.max(0, Math.min(96, n)), Date.now()); render(); };
$('slider').oninput = e => setStep(+e.target.value);
$('earlier').onclick = () => setStep(+$('slider').value - 1);
$('later').onclick = () => setStep(+$('slider').value + 1);
$('refresh').onclick = () => { loadForecasts(); radar.refresh(); };

let radarTried = Date.now();
function heartbeat() {
  if (document.hidden) return;
  const now = Date.now();
  radar.label(); render();
  if (now - radarTried > 2 * MIN) { radarTried = now; radar.refresh(); }
  const gaps = state.trip?.entries.some(e => e.error);
  if (state.trip && now - state.tried > (gaps ? 2 : 20) * MIN) loadForecasts();
}
setInterval(heartbeat, 15000);
document.addEventListener('visibilitychange', heartbeat);
addEventListener('online', () => { loadForecasts(); radar.refresh(); });

/* ---------- start ---------- */

const saved = store.get('trip');
if (saved?.points) openTrip(saved);
else radar.setArea([-68.2, 17.2, -64.4, 19.2]);
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const wait = setInterval(() => { if (radar.frames.length > 1) { clearInterval(wait); radar.play(); } }, 500);
  $('play').addEventListener('click', () => clearInterval(wait), { once: true });
  $('scrub').addEventListener('input', () => clearInterval(wait), { once: true });
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
