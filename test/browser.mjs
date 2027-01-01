// Runs the app at Pixel size against recorded responses, breaking one thing at a time.
// Needs Playwright. No live service is contacted.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';
import assert from 'node:assert/strict';
const { chromium, devices } = createRequire(import.meta.url)('playwright');

const root = new URL('../', import.meta.url), fx = f => readFileSync(new URL(`fixtures/${f}`, import.meta.url));
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', webmanifest: 'application/manifest+json' };
const server = createServer(async (q, r) => {
  // Served under a subfolder, as GitHub Pages does.
  let p = new URL(q.url, 'http://x').pathname.replace('/route-weather/', '') || 'index.html';
  try { const b = await readFile(new URL(p, root)); r.writeHead(200, { 'content-type': types[p.split('.').pop()] || 'text/plain' }).end(b); } catch { r.writeHead(404).end(); }
}).listen(0);
const base = `http://localhost:${server.address().port}/route-weather/`;

const osrm = JSON.parse(fx('osrm-sanjuan-ponce.json')), point = JSON.parse(fx('nws-point-ponce.json')), hourly = JSON.parse(fx('nws-hourly-sju.json'));
const caps = fx('radar-capabilities.xml').toString(), frame = fx('radar-frame.png'), blank = fx('radar-blank.png');
const NOW = Date.parse('2026-12-28T16:51:00Z');
const cors = { 'access-control-allow-origin': '*' };
osrm.waypoints ??= [{ distance: 5 }, { distance: 5 }];
const place = name => [{ lat: '18.4655', lon: '-66.1057', category: 'place', name, display_name: `${name}, Puerto Rico` }];
const period = (h, pop) => ({ startTime: new Date(NOW - 51 * 6e4 + h * 36e5).toISOString(), endTime: new Date(NOW - 51 * 6e4 + (h + 1) * 36e5).toISOString(), probabilityOfPrecipitation: { value: pop }, shortForecast: 'Test' });
const fc = (pops, updated = NOW - 36e5) => ({ properties: { updateTime: new Date(updated).toISOString(), periods: pops.map((p, h) => period(h, p)) } });

const browser = await chromium.launch();
async function open(o = {}, opts = {}) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], reducedMotion: 'reduce', timezoneId: o.device ?? 'America/Puerto_Rico', serviceWorkers: opts.sw ? 'allow' : 'block', ...(o.gps && { geolocation: o.gps, permissions: ['geolocation'] }) });
  const page = await ctx.newPage(), seen = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install({ time: o.now ?? NOW });
  const S = { nws: () => hourly, caps, frame: () => frame, osrm, ...o };
  let grid = 0;
  await ctx.route(u => u.hostname !== 'localhost', async r => {
    const u = new URL(r.request().url()); seen.push(u);
    const send = v => v == null ? r.fulfill({ status: 502, body: 'down' }) : r.fulfill({ status: 200, headers: { ...cors, 'content-type': Buffer.isBuffer(v) ? 'image/png' : 'application/json' }, body: Buffer.isBuffer(v) || typeof v === 'string' ? v : JSON.stringify(v) });
    if (u.host.startsWith('tile.')) return send(blank);
    if (u.host.startsWith('nominatim')) return send(S.places ? S.places(u.searchParams) : place(u.searchParams.get('q')));
    if (u.host.startsWith('router')) return send(S.osrm);
    if (u.pathname.startsWith('/points/')) return S.points === null || (S.point && !S.point(1)) ? send(null) : send({ properties: { ...point.properties, ...(S.tz && { timeZone: S.tz(+u.pathname.split('/')[2].split(',')[0]) }), forecastHourly: S.point ? S.point(+u.pathname.split('/')[2].split(',')[0]) : `https://api.weather.gov/gridpoints/SJU/${grid++}/forecast/hourly` } });
    if (u.host === 'api.weather.gov') return send(await S.nws(+u.pathname.split('/')[3]));
    if (u.searchParams.get('request') === 'GetCapabilities') return send(u.pathname.includes('/conus/') ? S.caps?.replaceAll('carib_bref', 'conus_bref') : S.caps);
    return send(await S.frame(u.searchParams.get('time'), u.searchParams));
  });
  // Retry back-off runs on the fake clock; keep it moving.
  let busy = false; const pump = setInterval(() => { if (!busy) { busy = true; page.clock.runFor(200).catch(() => {}).finally(() => { busy = false; }); } }, 50);
  await page.goto(base);
  const text = id => page.locator(id).innerText();
  return { page, ctx, S, seen, errors, text, close: () => { clearInterval(pump); return ctx.close(); },
    async go(from = 'Old San Juan', to = 'Ponce') { await page.fill('#from', from); await page.fill('#to', to); await page.click('#go'); await page.waitForFunction(() => !document.querySelector('#trip').hidden && !document.querySelector('#refresh').disabled && !document.querySelector('.loading') && !/Loading/.test(document.querySelector('#radar-time').textContent), null, { timeout: 25000 }); } };
}

const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1; return n >>> 0; });
const crc = b => { let c = ~0; for (const x of b) c = table[(c ^ x) & 255] ^ c >>> 8; return ~c >>> 0; };
const chunk = (type, d) => { const o = Buffer.alloc(d.length + 12); o.writeUInt32BE(d.length); o.write(type, 4); d.copy(o, 8); o.writeUInt32BE(crc(o.subarray(4, -4)), d.length + 8); return o; };

const cases = {
  async 'normal route with the recorded San Juan forecast'() {
    const a = await open(); await a.go();
    assert.equal(await a.page.locator('#stops li').count(), 11);
    assert.match(await a.text('#summary'), /^(Light |Moderate |Heavy )?[Rr]ain at the start now/);
    assert.equal(await a.page.locator('#stops .missing').count(), 0);
    assert.match(await a.text('#radar-note'), /12:48\sPM/);
    assert.equal(await a.page.locator('#radar-warn').isVisible(), false);
    assert.equal(await a.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const asked = a.seen.map(u => u.searchParams.get('time')).filter(Boolean);
    assert.ok(asked.length && asked.every(t => a.S.caps.includes(t)), 'asked for an unpublished radar time');
    return a;
  },
  async 'departure slider moves each point to its own arrival hour'() {
    const a = await open({ nws: () => fc([10, 20, 30, 40, 50, 60]) }); await a.go();
    const pops = () => a.page.locator('#stops .pop').allInnerTexts();
    const p0 = await pops(); assert.equal(p0[0], '10%'); assert.equal(p0[10], '30%'); // 12:51 -> 2:29
    const before = a.seen.length;
    await a.page.locator('#slider').fill('5'); // 2:00 PM
    assert.match(await a.text('#leave'), /2:00\sPM AST/);
    const p1 = await pops(); assert.equal(p1[0], '30%'); assert.equal(p1[10], '40%');
    assert.equal(a.seen.filter(u => u.host === 'api.weather.gov').length, a.seen.slice(0, before).filter(u => u.host === 'api.weather.gov').length);
    await a.page.locator('#slider').fill('96'); // past the end of this forecast
    assert.match(await a.text('#summary'), /Can’t tell[\s\S]*may be raining/);
    return a;
  },
  async 'NWS completely down'() {
    const a = await open({ points: null }); await a.go();
    assert.match(await a.text('#summary'), /(Can’t tell if rain is ahead|[Rr]ain (at|about|possible))[\s\S]*No forecast for any point[\s\S]*may be raining/);
    assert.equal(await a.page.locator('#stops .missing').count(), 11);
    assert.doesNotMatch(await a.text('#stops'), /\d%/);
    return a;
  },
  async 'some points missing, some null'() {
    const a = await open({ nws: i => i === 2 ? null : i === 5 ? fc([null, null, null]) : fc([0, 0, 0]) }); await a.go();
    assert.match(await a.text('#answer'), /No forecast for 2 of 11 points[\s\S]*at least 0%/);
    return a;
  },
  async 'old forecast'() {
    const a = await open({ nws: () => fc([5, 5, 5], NOW - 20 * 36e5) }); await a.go();
    assert.match(await a.text('#summary'), /11 of 11 points use an old forecast/);
    assert.match(await a.text('#stops'), /Forecast issued 20 h ago/);
    return a;
  },
  async 'radar list down'() {
    const a = await open({ caps: null }); await a.go();
    assert.match(await a.text('#radar-warn'), /cannot show whether it is raining/);
    return a;
  },
  async 'radar images down'() {
    const a = await open({ frame: () => null }); await a.go();
    assert.match(await a.text('#radar-warn'), /No radar images loaded/);
    return a;
  },
  async 'newest radar image is clear'() {
    const a = await open({ frame: t => t.includes('16:48') ? blank : frame }); await a.go();
    assert.match(await a.text('#radar-warn'), /can mean no rain or no data/);
    assert.match(await a.text('#radar-time'), /Empty image/);
    return a;
  },
  async 'radar feed frozen'() {
    const a = await open({ now: NOW + 40 * 6e4 }); await a.go();
    assert.match(await a.text('#radar-warn'), /Old radar: the newest image is from 4\d min ago/);
    return a;
  },
  async 'no road route'() {
    const a = await open({ osrm: { ...osrm, waypoints: [{ distance: 5 }, { distance: 6e6 }] } });
    await a.page.fill('#from', 'San Juan'); await a.page.fill('#to', 'Madrid'); await a.page.click('#go');
    await a.page.locator('#error').waitFor({ timeout: 15000 });
    assert.match(await a.text('#error'), /no road route to “Madrid”/);
    return a;
  },
  async 'reopened offline later: saved forecast shown as old, app still loads'() {
    const a = await open({ nws: () => fc(Array(30).fill(25)) }, { sw: true }); await a.go();
    await a.page.evaluate(() => navigator.serviceWorker.ready);
    await a.page.waitForFunction(async () => (await caches.keys()).length > 0 && !!(await caches.match('js/app.js')));
    a.S.caps = null; a.S.points = null; a.S.nws = () => null; a.S.frame = () => null;
    await a.page.clock.setSystemTime(NOW + 3 * 36e5);
    await a.ctx.setOffline(true);
    await a.page.reload();
    await a.page.locator('#stops .stale').first().waitFor({ timeout: 15000 });
    assert.match(await a.text('#stops'), /Saved copy, last checked 3 h ago/);
    await a.page.locator('#radar-warn').waitFor({ timeout: 20000 });
    return a;
  },
};

Object.assign(cases, {
  async 'smoothing never erases a shower'() {
    const a = await open(); await a.go();
    const lost = await a.page.evaluate(async raw => {
      const px = async (src, w, h) => { const b = await createImageBitmap(await (await fetch(src)).blob()); const c = new OffscreenCanvas(w ?? b.width, h ?? b.height), g = c.getContext('2d'); g.drawImage(b, 0, 0, c.width, c.height); return g.getImageData(0, 0, c.width, c.height); };
      const r = await px(raw), s = await px([...document.querySelectorAll('.radar-img')].at(-1).src, r.width, r.height);
      let n = 0, faint = 0;
      for (let i = 3; i < r.data.length; i += 4) if (r.data[i] === 255) { n++; if (s.data[i] < 110) faint++; }
      return { n, faint };
    }, `data:image/png;base64,${frame.toString('base64')}`);
    assert.ok(lost.n > 1000 && lost.faint === 0, JSON.stringify(lost));
    return a;
  },
});

const byCaguas = osrm.routes[0].geometry.coordinates[900], gps = { latitude: byCaguas[1], longitude: byCaguas[0], accuracy: 12 };
// Found by independent review.
Object.assign(cases, {
  async 'only one radar image is ever visible after coming back'() {
    const more = t => caps.replaceAll('2026-12-28T16:48:55.000Z', `2026-12-28T16:48:55.000Z,2026-12-28T16:54:55.000Z`);
    const a = await open(); await a.go();
    a.S.caps = more();
    await a.page.clock.setSystemTime(NOW + 6 * 6e4); await a.page.clock.runFor(16000);
    await a.page.locator('#radar-note', { hasText: '12:54' }).waitFor({ timeout: 10000 });
    assert.equal(await a.page.evaluate(() => [...document.querySelectorAll('.radar-img')].filter(i => +i.style.opacity > 0).length), 1);
    return a;
  },
  async 'a rough location does not hide rain ahead'() {
    const a = await open({ gps: { latitude: 18.2, longitude: -66.3, accuracy: 15000 }, nws: () => fc([90, 5, 5, 5]) }); await a.go();
    await a.page.click('#follow');
    await a.page.locator('#meet', { hasText: 'only accurate to 15 km' }).waitFor({ timeout: 10000 });
    assert.match(await a.text('#answer'), /Can’t tell[\s\S]*up to 90%/);
    assert.equal(await a.page.locator('#stops .passed').count(), 0);
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: 'too rough' }).waitFor({ timeout: 10000 });
    return a;
  },
  async 'changing destination hides the old rain; cancel brings it back'() {
    const a = await open(); await a.go();
    await a.page.click('#edit'); await a.page.fill('#to', 'Mayaguez');
    a.S.osrm = null; await a.page.click('#go');
    await a.page.locator('#error').waitFor({ timeout: 15000 });
    assert.equal(await a.page.locator('#trip').isVisible(), false);
    assert.equal(await a.page.locator('.pin').count(), 0);
    await a.page.click('#cancel');
    assert.equal(await a.page.locator('#trip').isVisible(), true);
    assert.equal(await a.page.locator('.pin .pop').count(), 11);
    assert.equal(await a.page.locator('#to').inputValue(), 'Ponce');
    return a;
  },
});

const at = i => { const c = osrm.routes[0].geometry.coordinates[i]; return { latitude: c[1], longitude: c[0], accuracy: 12 }; };
/** Playwright cannot set speed, so add it to every fix. */
const way = i => { const l = osrm.routes[0].geometry.coordinates, [p, q] = [l[i - 3], l[i + 3]]; return (Math.atan2((q[0] - p[0]) * .95, q[1] - p[1]) * 180 / Math.PI + 360) % 360; };
const moving = (a, heading) => a.page.evaluate(heading => {
  const g = navigator.geolocation, add = f => p => f({ timestamp: p.timestamp, coords: { latitude: p.coords.latitude, longitude: p.coords.longitude, accuracy: p.coords.accuracy, speed: 20, heading } });
  const one = g.getCurrentPosition.bind(g), many = g.watchPosition.bind(g);
  g.getCurrentPosition = (f, e, o) => one(add(f), e, o); g.watchPosition = (f, e, o) => many(add(f), e, o);
}, heading);
Object.assign(cases, {
  async 'a moving car is followed without a tap, and again after a reload'() {
    const a = await open({ gps: at(900) }); await a.go(); await moving(a, way(905)); await a.ctx.setGeolocation(at(905));
    await a.page.clock.runFor(61000);
    await a.page.locator('#trail', { hasText: 'to go' }).waitFor({ timeout: 10000 });
    assert.equal(await a.page.locator('#stops .passed').first().isVisible(), false);
    await a.page.reload();
    await a.page.locator('#trail', { hasText: 'to go' }).waitFor({ timeout: 15000 });
    await a.page.click('#follow'); await moving(a, way(915)); await a.ctx.setGeolocation(at(915)); await a.page.clock.runFor(61000);
    assert.match(await a.text('#leave'), /^now/); // Stop means stop
    return a;
  },
  async 'coming back never wipes typing or opens an error'() {
    const a = await open({ gps: at(0) });
    await a.page.fill('#to', 'Ponce'); await a.page.click('#go');
    await a.page.locator('#stops .pop.ok').first().waitFor({ timeout: 20000 });
    const back = async () => { await a.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await a.page.waitForTimeout(1500); await a.page.clock.runFor(5000); };
    await a.ctx.setGeolocation(at(1500)); await a.page.clock.setSystemTime(Date.now() + 9e9);
    await a.page.click('#edit'); await a.page.fill('#to', 'Rincon'); await back();
    assert.equal(await a.page.locator('#to').inputValue(), 'Rincon');
    await a.page.click('#cancel'); a.S.osrm = null; await back();
    assert.equal(await a.page.locator('#form').isVisible(), false);
    assert.equal(await a.page.locator('#error').isVisible(), false);
    return a;
  },
  async 'landscape phone: every stop can be reached beside the map'() {
    const a = await open({ gps: at(900) }); await a.go();
    await a.page.setViewportSize({ width: 863, height: 360 });
    await a.page.click('#here-btn'); await a.page.waitForTimeout(500);
    await a.page.evaluate(() => { document.querySelector('main').scrollTop = 0; });
    const seen = async id => { const b = await a.page.locator(id).boundingBox(); return b && b.y >= 0 && b.y + b.height <= 361; };
    assert.ok(await seen('#play'), 'radar controls off screen');
    assert.ok(await a.page.evaluate(() => { const b = [...document.querySelector('main').children].filter(e => e.id !== 'map-area' && e.offsetHeight).map(e => [e.offsetTop, e.scrollHeight]); return b.every(([y, h], i) => !i || b[i - 1][0] + b[i - 1][1] <= y + 1); }), 'panels overlap');
    await a.page.locator('#stops li').last().scrollIntoViewIfNeeded();
    assert.ok(await seen('#stops li:last-child'), 'last stop unreachable');
    assert.ok(await seen('#play'), 'map scrolled away');
    return a;
  },
  async 'swiping up across the radar slider scrolls, without going back in time'() {
    const a = await open(); await a.go();
    const b = await a.page.locator('#scrub').boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    const cdp = await a.ctx.newCDPSession(a.page), touch = (type, dy) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: y - dy }] });
    await touch('touchStart', 0); for (let d = 10; d < 200; d += 15) await touch('touchMove', d); await touch('touchEnd');
    assert.match(await a.page.locator('#radar-time').textContent(), /^Latest/);
    return a;
  },
  async 'overlapping pins show the wettest'() {
    const a = await open({ nws: i => i === 1 ? fc([95, 95, 95]) : fc([5, 5, 5]) }); await a.go();
    for (let i = 0; i < 3; i++) await a.page.click('.leaflet-control-zoom-out');
    await a.page.clock.runFor(1000);
    const shown = await a.page.evaluate(() => [...document.querySelectorAll('.pin:not(.covered)')].map(e => e.textContent));
    assert.ok(shown.includes('95%') && shown.length < 11, shown.join());
    return a;
  },
});

Object.assign(cases, {
  async 'the newest radar image does not wait for the old ones'() {
    let free; const held = new Promise(r => { free = r; });
    const a = await open({ frame: t => t.includes('16:48') ? frame : held.then(() => frame) });
    await a.page.locator('#radar-time', { hasText: 'Latest' }).waitFor({ timeout: 6000 });
    free(); return a;
  },
  async 'a refresh reuses loaded radar images'() {
    const a = await open(); await a.go();
    const maps = () => a.seen.filter(u => u.searchParams.get('request') === 'GetMap').length;
    a.S.caps = caps.replaceAll('2026-12-28T16:48:55.000Z', '2026-12-28T16:48:55.000Z,2026-12-28T16:50:55.000Z');
    await a.page.waitForFunction(() => +document.querySelector('#scrub').max > 5);
    const n = maps(); await a.page.click('#refresh');
    await a.page.locator('#radar-note', { hasText: '12:50' }).waitFor({ timeout: 10000 });
    await a.page.waitForTimeout(500);
    assert.ok(maps() - n <= 2, `${maps() - n} images for one new frame`);
    return a;
  },
  async 'weather card keeps a nearby forecast when signal drops'() {
    const a = await open({ gps: at(900), nws: () => fc([60, 60, 60]) });
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: '60%' }).waitFor({ timeout: 15000 });
    a.S.points = null; await a.ctx.setGeolocation({ ...at(900), latitude: at(900).latitude - .035 });
    await a.page.click('#follow');
    await a.page.locator('#here-body', { hasText: 'mi from here' }).waitFor({ timeout: 20000 });
    assert.match(await a.text('#here-body'), /60% chance/);
    return a;
  },
  async 'unreadable saved data does not stop the app'() {
    const a = await open(); await a.page.evaluate(() => { localStorage['route-rain:trip'] = '{"points":[1],"options":[],"line":[]}'; });
    await a.page.reload();
    await a.page.locator('#form').waitFor(); await a.go();
    return a;
  },
});

// Found by the review of the review's fixes.
Object.assign(cases, {
  async 'after signal returns the card asks about here, not the old place'() {
    const byLat = lat => `https://api.weather.gov/gridpoints/SJU/${Math.round(lat * 1000)}/forecast/hourly`;
    let down = false;
    const a = await open({ gps: at(900), point: lat => down ? null : byLat(lat), nws: i => down ? null : fc(i === Math.round(at(900).latitude * 1000) ? [60, 60] : [15, 15]) });
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: '60%' }).waitFor({ timeout: 15000 });
    down = true; await a.page.click('#follow');
    for (const [d, miles] of [[.035, '2 mi'], [.07, '5 mi']]) {
      await a.ctx.setGeolocation({ ...at(900), latitude: at(900).latitude - d });
      await a.page.locator('#here-body', { hasText: `${miles} from here` }).waitFor({ timeout: 15000 });
    }
    down = false; await a.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await a.page.locator('#here-body', { hasText: '15%' }).waitFor({ timeout: 15000 });
    assert.doesNotMatch(await a.text('#here-body'), /from here/);
    return a;
  },
  async 'the drive home on the same road is not followed as the way there'() {
    const a = await open({ gps: at(900) }); await a.go(); await moving(a, (way(905) + 180) % 360); await a.ctx.setGeolocation(at(905));
    await a.page.clock.runFor(61000); await a.page.waitForTimeout(500);
    assert.equal(await a.text('#follow'), 'Follow drive');
    await a.page.click('#follow');
    await a.page.locator('#meet', { hasText: 'the other way' }).waitFor({ timeout: 10000 });
    assert.equal(await a.page.locator('#stops .passed').count(), 0);
    return a;
  },
  async 'following where there is no radar says so, without a flood'() {
    const a = await open({ gps: { latitude: 61.2, longitude: -149.9, accuracy: 10 } });
    await a.page.locator('#radar-time', { hasText: 'Latest' }).waitFor({ timeout: 10000 });
    await a.page.click('#follow');
    await a.page.locator('#radar-time', { hasText: 'No radar here' }).waitFor({ timeout: 10000 });
    const n = a.seen.length;
    for (let i = 1; i < 6; i++) { await a.ctx.setGeolocation({ latitude: 61.2 + i / 100, longitude: -149.9, accuracy: 10 }); await a.page.waitForTimeout(100); }
    assert.equal(a.seen.slice(n).filter(u => u.host.startsWith('opengeo')).length, 0);
    return a;
  },
  async 'follow restarts cleanly after a rough fix'() {
    const a = await open({ gps: { ...at(900), accuracy: 5000 } }); await a.go();
    await a.page.click('#follow');
    await a.page.locator('#meet', { hasText: 'only accurate' }).waitFor({ timeout: 10000 });
    await a.page.click('#follow'); await a.page.click('#later');
    await a.page.click('#follow');
    assert.equal(await a.page.locator('#map-later').isVisible(), false);
    return a;
  },
  async 'a passed pin never hides one ahead; Stop outlives a reload'() {
    const a = await open({ gps: at(900), nws: i => i <= 3 ? fc([95, 95, 95]) : fc([45, 45, 45]) }); await a.go();
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    const m = await a.page.locator('#map').boundingBox(); await a.page.mouse.move(m.x + m.width / 2, m.y + m.height / 2);
    for (let i = 0; i < 4; i++) { await a.page.mouse.wheel(0, 240); await a.page.waitForTimeout(350); }
    await a.page.clock.runFor(1000);
    const shown = await a.page.evaluate(() => [...document.querySelectorAll('.pin:not(.covered) .pop')].map(e => e.classList.contains('passed')));
    assert.ok(shown.includes(false), 'only passed pins visible');
    await a.page.click('#follow'); await a.page.reload();
    await a.page.locator('#stops li').first().waitFor(); await a.page.waitForTimeout(800);
    assert.equal(await a.text('#follow'), 'Follow drive');
    return a;
  },
});

/** Radar images of blobs drifting at a known speed, in map metres per minute. */
function drifting(vx, vy, big = false, colour = 0x00c800ff) {
  const blobs = Array.from({ length: 60 }, (_, i) => [(i * 7919 % 1000 / 1000 - .5) * 9e5, (i * 104729 % 997 / 997 - .5) * 7e5, 6000 + i * 37 % 9 * 1500]);
  return (time, q) => {
    const [x1, y1, x2, y2] = q.get('bbox').split(',').map(Number), w = +q.get('width'), h = +q.get('height'), min = (Date.parse(time) - NOW) / 6e4;
    const raw = Buffer.alloc((w * 4 + 1) * h), sx = (x2 - x1) / w, cx = -7.35e6 + vx * min, cy = 2.05e6 + vy * min;
    for (const [bx, by, rad] of big ? [[0, 0, 60000]] : blobs) {
      const px = (cx + bx - x1) / sx, py = (y2 - cy - by) / sx, k = rad / sx;
      for (let y = Math.max(0, Math.ceil(py - k)); y < Math.min(h, py + k); y++) for (let x = Math.max(0, Math.ceil(px - k)); x < Math.min(w, px + k); x++) {
        if ((x - px) ** 2 + (y - py) ** 2 < k * k) raw.writeUInt32BE(colour, y * (w * 4 + 1) + 1 + x * 4);
      }
    }
    const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
  };
}
const visible = a => a.page.evaluate(() => [...document.querySelectorAll('.radar-img')].filter(i => +i.style.opacity > 0).map(i => ({ o: +i.style.opacity, ...i.getBoundingClientRect().toJSON() })));
const lookReady = a => a.page.locator('#scrub.ahead').waitFor({ timeout: 15000 });
Object.assign(cases, {
  async 'play runs forward two hours, moving rain the way it is going'() {
    const a = await open({ frame: drifting(600, 300) }); await lookReady(a); // 36 km/h east, 18 north
    const [now] = await visible(a);
    const scale = await a.page.evaluate(() => document.querySelector('.leaflet-tile')?.getBoundingClientRect().width || 256);
    assert.ok(scale);
    const max = await a.page.locator('#scrub').getAttribute('max');
    await a.page.locator('#scrub').fill(max);
    assert.match(await a.text('#radar-time'), /^In 2 h$/);
    assert.match(await a.text('#key-note'), /New showers can still form/);
    const seen = await visible(a); assert.equal(seen.length, 1); assert.ok(seen[0].o < now.o, 'not fainter');
    // Image width is a known number of map metres, so pixels convert back to speed.
    const box = a.seen.filter(u => u.searchParams.get('request') === 'GetMap').at(-1).searchParams.get('bbox').split(',').map(Number);
    const m = (box[2] - box[0]) / now.width, vx = (seen[0].x - now.x) * m / 120, vy = -(seen[0].y - now.y) * m / 120;
    assert.ok(Math.abs(vx - 600) < 60 && Math.abs(vy - 300) < 60, `moved ${vx | 0}, ${vy | 0}`);
    await a.page.clock.runFor(21000);
    assert.match(await a.text('#radar-time'), /^Latest/);
    const [back] = await visible(a); assert.ok(Math.abs(back.x - now.x) < 1, 'image did not move back');
    // Play: only now and the future, ending on now.
    await a.page.click('#play');
    const notes = new Set();
    for (let i = 0; i < 40; i++) { await a.page.clock.runFor(500); notes.add((await a.text('#radar-time')).split(' ')[0]); }
    assert.deepEqual([...notes].sort(), ['In', 'Latest']);
    assert.match(await a.text('#radar-time'), /^Latest/);
    return a;
  },
  async 'no look-ahead when radar cannot support one, and it says why'() {
    const a = await open({ frame: t => t.includes('16:48') ? blank : frame }); await a.go();
    await a.page.locator('#key-note', { hasText: 'No look-ahead: too little rain' }).waitFor({ timeout: 10000 });
    assert.equal(await a.page.locator('#scrub.ahead').count(), 0);
    a.S.frame = t => t.includes('16:48') ? null : frame; await a.page.reload();
    await a.page.locator('#key-note', { hasText: 'missing or old' }).waitFor({ timeout: 25000 });
    return a;
  },
  async 'a refresh while looking ahead keeps the time being looked at'() {
    const a = await open({ frame: drifting(600, 0) }); await lookReady(a);
    const now = await a.page.evaluate(() => +document.querySelector('#scrub').value);
    await a.page.locator('#scrub').fill(String(now + 6));
    const before = await a.text('#radar-note');
    a.S.caps = caps.replaceAll('2026-12-28T16:48:55.000Z', '2026-12-28T16:48:55.000Z,2026-12-28T16:50:55.000Z');
    await a.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await a.page.waitForFunction(b => document.querySelector('#radar-note').textContent !== b, before);
    assert.match(before, /1:48/); assert.match(await a.text('#radar-note'), /1:50/);
    assert.match(await a.text('#radar-note'), /^Estimate/);
    return a;
  },
});

Object.assign(cases, {
  async 'the look-ahead shows the car where it will be, and agrees with the picture'() {
    const a = await open({ gps: at(900), frame: drifting(600, 300) }); await a.go();
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor(); await lookReady(a);
    await a.page.waitForTimeout(500);
    const view = () => a.page.evaluate(() => document.querySelector('.leaflet-map-pane').style.transform + document.querySelectorAll('.leaflet-tile')[0]?.src);
    const before = await view(), now = +await a.page.locator('#scrub').inputValue();
    let rain = 0, dry = 0;
    const go = [];
    for (let i = 1; i <= 6; i++) {
      await a.page.locator('#scrub').fill(String(now + i));
      const r = await a.page.evaluate(async () => {
        const g = document.querySelector('.ghost').getBoundingClientRect(), img = [...document.querySelectorAll('.radar-img')].find(i => +i.style.opacity > 0), b = img.getBoundingClientRect(), box = document.querySelector('#map').getBoundingClientRect();
        const c = new OffscreenCanvas(img.naturalWidth, img.naturalHeight), x = c.getContext('2d'); x.drawImage(img, 0, 0);
        const k = img.naturalWidth / b.width, km = img.naturalWidth / (window.wide || 600), X = (g.x - b.x) * k, Y = (g.y - b.y) * k;
        const hit = r => { const d = x.getImageData(X - r * km, Y - r * km, 2 * r * km, 2 * r * km).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 60) return true; return false; };
        return { text: document.querySelector('.ghost').textContent, near: hit(1), far: hit(7), on: g.x > box.x && g.x < box.right && g.y > box.y && g.y < box.bottom };
      });
      assert.ok(r.on, 'car off the screen'); go.push(r.text);
      if (/rain/.test(r.text)) { rain++; assert.ok(r.far, `${r.text} but none in the picture`); } else { dry++; assert.ok(!r.near, `${r.text} but the picture has rain there`); }
    }
    assert.ok(/^You, 1:/.test(go[1]) && /^Arrived/.test(go[5]), go.join(' | '));
    assert.match(await a.text('#answer'), /[Rr]ain (possible )?(in about|near you)|Radar estimate shows none/);
    await a.page.clock.runFor(21000); await a.page.waitForTimeout(300);
    assert.equal(await a.page.locator('.ghost').count(), 0);
    assert.equal(await view(), before, 'map did not go back');
    return a;
  },
  async 'no car in the look-ahead when we cannot place it'() {
    const a = await open({ gps: { latitude: 18.35, longitude: -65.7, accuracy: 10 }, frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    await a.page.click('#follow'); await a.page.locator('#meet', { hasText: 'off this route' }).waitFor({ timeout: 10000 });
    await a.page.locator('#scrub').fill('22');
    assert.match(await a.text('#radar-note'), /^Estimate/);
    assert.equal(await a.page.locator('.ghost').count(), 0);
    assert.match(await a.text('#answer'), /Can’t tell[\s\S]*It may be raining/);
    assert.ok(await a.page.locator('#replan').isVisible());
    return a;
  },
});

// Found by review of the look-ahead.
Object.assign(cases, {
  async 'look-ahead ends when radar goes old without signal'() {
    const a = await open({ frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    await a.page.locator('#meet', { hasText: 'Radar' }).waitFor();
    await a.page.locator('#scrub').fill('22');
    a.S.caps = null; await a.page.clock.setSystemTime(NOW + 15 * 6e4); await a.page.clock.runFor(16000);
    assert.equal(await a.page.locator('#scrub.ahead').count(), 0);
    assert.match(await a.text('#meet'), /Radar is old[\s\S]*may be raining/);
    assert.equal(await a.page.locator('.ghost').count(), 0);
    assert.match(await a.text('#radar-warn'), /Old radar/);
    return a;
  },
  async 'a late departure says how far the estimate reaches'() {
    const a = await open({ frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    for (let i = 0; i < 5; i++) await a.page.click('#later');
    assert.match(await a.text('#leave'), /^2:00/);
    assert.match(await a.text('#meet'), /cannot see past (2:48|that)/);
    for (let i = 0; i < 6; i++) await a.page.click('#later');
    assert.match(await a.text('#meet'), /only looks two hours ahead/);
    assert.match(await a.text('#meta'), /stops before you leave/);
    return a;
  },
  async 'arrived: never "none seen" for a drive that is over'() {
    const a = await open({ gps: at(osrm.routes[0].geometry.coordinates.length - 1), frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    await a.page.click('#follow'); await a.page.locator('#trail', { hasText: /^\d min/ }).waitFor();
    assert.doesNotMatch(await a.page.locator('#meet').textContent(), /shows none/);
    return a;
  },
  async 'the car marker follows a new departure and stays gone after Cancel'() {
    const a = await open({ frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    const now = +await a.page.locator('#scrub').inputValue();
    await a.page.locator('#scrub').fill(String(now + 2));
    assert.match(await a.text('.ghost'), /^You/);
    for (let i = 0; i < 3; i++) await a.page.click('#later');
    assert.match(await a.text('.ghost'), /^Not left yet/);
    await a.page.locator('#scrub').fill(String(now));
    await a.page.click('#edit'); await a.page.click('#cancel');
    assert.equal(await a.page.locator('.ghost').count(), 0);
    return a;
  },
  async 'a refresh without a look-ahead does not make the page jump'() {
    const a = await open({ frame: t => t.includes('16:48') ? blank : frame }); await a.go();
    await a.page.locator('#key-note', { hasText: 'No look-ahead' }).waitFor({ timeout: 10000 });
    await a.page.evaluate(() => { window.said = new Set(); new MutationObserver(() => window.said.add(document.querySelector('#key-note').textContent)).observe(document.querySelector('#key-note'), { childList: true, characterData: true, subtree: true }); });
    await a.page.click('#refresh'); await a.page.waitForTimeout(1500);
    assert.ok(await a.page.evaluate(() => window.said.size) <= 1);
    return a;
  },
});

Object.assign(cases, {
  async 'tapping + twice in the same place moves the time twice'() {
    const a = await open(); await a.go(); await lookReady(a);
    await a.page.locator('#later').scrollIntoViewIfNeeded();
    const b = await a.page.locator('#later').boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    await a.page.touchscreen.tap(x, y); await a.page.touchscreen.tap(x, y);
    assert.match(await a.text('#leave'), /^1:15/);
    return a;
  },
  async 'lost signal for minutes: the answer says so, with no stale time to go'() {
    const a = await open({ gps: at(900) }); await a.go();
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    await a.page.clock.setSystemTime(Date.now() + 2e7); await a.page.clock.runFor(16000);
    await a.page.locator('#answer.bad', { hasText: 'Can’t tell if rain is ahead' }).waitFor({ timeout: 10000 });
    assert.match(await a.text('#meet'), /Lost your location[\s\S]*may be raining/);
    assert.equal(await a.page.locator('#trail').isVisible(), false);
    return a;
  },
});

// Found by review of the redesign: the answer must never sound dry while something is wrong.
Object.assign(cases, {
  async 'one rough fix keeps the rain warning; a minute of them says cannot tell'() {
    const a = await open({ gps: at(900), nws: () => fc([3, 3, 3]), frame: drifting(600, 300) }); await a.go(); await lookReady(a);
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    const before = await a.text('#summary');
    await a.ctx.setGeolocation({ ...at(900), accuracy: 400 }); await a.page.waitForTimeout(500);
    assert.equal((await a.text('#summary')).replace(/\d+/, ''), before.replace(/\d+/, ''));
    await a.page.clock.runFor(70000);
    await a.ctx.setGeolocation({ ...at(901), accuracy: 400 }); await a.page.waitForTimeout(500);
    assert.match(await a.text('#answer'), /Can’t tell if rain is ahead[\s\S]*may be raining/);
    assert.equal(await a.page.locator('#trail').isVisible(), false);
    return a;
  },
  async 'rain over the car counts even when its movement is unclear'() {
    const a = await open({ gps: at(900), nws: () => fc([3, 3, 3]), frame: (t, q) => t.includes('16:48') ? drifting(0, 0, true)(t, q) : drifting(1e5, 7e4 * (+t.slice(14, 16) % 3))(t, q) }); await a.go();
    await a.page.locator('#key-note', { hasText: 'unclear' }).waitFor({ timeout: 15000 });
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    assert.match(await a.text('#answer'), /^Light rain near you now[\s\S]*cannot say for how long/);
    return a;
  },
  async 'radar trouble is said in the answer itself'() {
    const cases = [[{ caps: null }, /did not load/], [{ frame: t => t.includes('16:48') ? blank : frame }, /is empty/], [{ frame: t => t.includes('16:48') ? null : frame }, /is missing/]];
    for (const [o, say] of cases) {
      const a = await open({ nws: () => fc([0, 0, 0]), ...o }); await a.go();
      await a.page.locator('#answer.bad #meet', { hasText: say }).waitFor({ timeout: 25000 });
      assert.match(await a.text('#meet'), /It may be raining/); await a.close();
    }
    const a = await open({ nws: () => fc([0, 0, 0]) }); await a.go();
    a.S.caps = null; await a.page.clock.setSystemTime(NOW + 17 * 6e4); await a.page.clock.runFor(16000);
    assert.match(await a.text('#answer'), /Radar is old[\s\S]*may be raining/);
    return a;
  },
  async 'following without any location never passes for an answer'() {
    const a = await open({ gps: at(900), nws: () => fc([3, 3, 3]) }); await a.go();
    await a.page.evaluate(() => { navigator.geolocation.watchPosition = () => 1; });
    await a.page.click('#follow');
    assert.match(await a.text('#answer'), /^Finding you/);
    await a.page.clock.runFor(46000);
    assert.match(await a.text('#answer'), /Can’t tell[\s\S]*Still looking for your location/);
    return a;
  },
  async 'large text and wide screens keep everything reachable'() {
    const a = await open({ gps: at(900) }); await a.go();
    await a.page.addStyleTag({ content: '#answer * { font-size: 40px !important; }' });
    await a.page.setViewportSize({ width: 320, height: 640 }); await a.page.waitForTimeout(400);
    assert.equal(await a.page.evaluate(() => getComputedStyle(document.querySelector('#answer')).position), 'static');
    await a.page.locator('#follow').scrollIntoViewIfNeeded(); await a.page.click('#follow', { timeout: 5000 });
    await a.page.setViewportSize({ width: 1100, height: 800 }); await a.page.click('#here-btn'); await a.page.waitForTimeout(400);
    await a.page.locator('#refresh').scrollIntoViewIfNeeded(); await a.page.click('#refresh', { timeout: 5000 });
    return a;
  },
  async 'Weather here speaks only once it has the forecast'() {
    let free; const held = new Promise(r => { free = r; });
    const a = await open({ gps: at(900), nws: () => fc([60, 60, 60]) }); await a.go();
    await a.page.evaluate(() => { window.said = []; speechSynthesis.speak = u => window.said.push(u.text); localStorage.removeItem('route-rain:forecasts'); });
    await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    a.S.nws = () => held.then(() => fc([60, 60, 60]));
    await a.page.click('#here-btn'); await a.page.waitForTimeout(600);
    await a.ctx.setGeolocation(at(1000)); await a.page.waitForTimeout(600);
    free();
    await a.page.waitForFunction(() => window.said.length, null, { timeout: 15000 });
    const said = await a.page.evaluate(() => window.said);
    assert.equal(said.length, 1); assert.match(said[0], /60% chance/);
    return a;
  },
});

Object.assign(cases, {
  async 'strength words for rain over the car now'() {
    const words = { '0x00c800ff': /^Light rain near you now/, '0x0a730cff': /^Moderate rain near you now/, '0xffce00ff': /^Heavy rain near you now/, '0x808080ff': /^Rain near you now/ };
    for (const [c, say] of Object.entries(words)) {
      const a = await open({ gps: at(900), frame: drifting(0, 0, true, +c) }); await a.go();
      await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
      await a.page.locator('#summary', { hasText: say }).waitFor({ timeout: 10000 }); await a.close();
    }
    return { errors: [], close() {} };
  },
});

// From a real screenshot: at 2:46 PM the phone showed 1:44 radar, tomorrow's 10% and a 2:29 location.
Object.assign(cases, {
  async 'radar rests on the newest image and returns to it'() {
    const a = await open(); await a.go();
    assert.match(await a.text('#radar-time'), /^Latest/);
    await a.page.locator('#scrub').fill('0');
    assert.match(await a.text('#radar-time'), /^Past/);
    await a.page.clock.runFor(21000);
    assert.match(await a.text('#radar-time'), /^Latest/);
    await a.page.click('#play'); await a.page.clock.runFor(1500);
    assert.match(await a.text('#radar-time'), /^In \d+ min/);
    await a.page.clock.runFor(20000);
    assert.match(await a.text('#radar-time'), /^Latest/);
    assert.equal(await a.page.locator('#play.playing').count(), 0);
    return a;
  },
  async 'later departure is unmistakable; touching the track does not change it'() {
    const a = await open({ nws: () => fc([60, 10, 10, 10, 10, 10, 10, 10]) }); await a.go();
    await a.page.locator('#slider').scrollIntoViewIfNeeded();
    const box = await a.page.locator('#slider').boundingBox();
    await a.page.touchscreen.tap(box.x + box.width * .9, box.y + box.height / 2);
    await a.page.clock.runFor(300);
    assert.match(await a.text('#leave'), /^now/);
    assert.equal(await a.page.locator('#slider').inputValue(), '0');
    assert.equal(await a.page.locator('#map-later').isVisible(), false);
    await a.page.click('#later'); await a.page.click('#later');
    assert.match(await a.text('#map-later'), /Rain chances for 1:15\sPM\. Back to now/);
    await a.page.click('#map-later');
    assert.match(await a.text('#leave'), /^now/);
    assert.equal((await a.page.locator('#stops .pop').allInnerTexts())[0], '60%');
    return a;
  },
  async 'open card and route start keep up with me'() {
    const a = await open({ gps, nws: () => fc(Array(8).fill(40)) });
    await a.page.fill('#to', 'Ponce'); await a.page.click('#go');
    await a.page.locator('#stops .pop.ok').first().waitFor({ timeout: 20000 });
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: '40%' }).waitFor({ timeout: 15000 });
    const routes = () => a.seen.filter(u => u.host.startsWith('router')), n = routes().length;
    const c = osrm.routes[0].geometry.coordinates[1500], key = `/points/${+c[1].toFixed(4)},${+c[0].toFixed(4)}`;
    await a.ctx.setGeolocation({ latitude: c[1], longitude: c[0], accuracy: 12 });
    await a.page.clock.setSystemTime(Date.now() + 9e9); // fixes carry real time, so jump past it
    await a.page.clock.runFor(16000);
    await a.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const done = () => routes().length > n && a.seen.some(u => u.pathname === key);
    for (let i = 0; i < 80 && !done(); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(routes().at(-1).pathname.includes(`${c[0]},${c[1]}`), 'route still starts from the old place');
    assert.ok(a.seen.some(u => u.pathname === key), 'card did not move');
    return a;
  },
});

Object.assign(cases, {
  async 'weather here: forecast, radar overhead, next hours'() {
    const a = await open({ gps, nws: () => fc([35, 45, null, 65]) });
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: '35%' }).waitFor({ timeout: 15000 });
    await a.page.locator('#here-body', { hasText: 'Radar shows' }).waitFor({ timeout: 15000 });
    assert.match(await a.text('#here-body'), /35% chance of rain this hour[\s\S]*Next: 1 PM 45% · 2 PM \? · 3 PM 65%[\s\S]*accurate to 10 m/);
    assert.equal(await a.page.locator('#trip').isVisible(), false);
    assert.equal(await a.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    return a;
  },
  async 'weather here: everything down never sounds dry'() {
    const a = await open({ gps, points: null, caps: null });
    await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: 'did not load' }).waitFor({ timeout: 20000 });
    await a.page.locator('#here-body', { hasText: 'unknown' }).waitFor({ timeout: 20000 });
    assert.match(await a.text('#here-body'), /may be raining/);
    assert.doesNotMatch(await a.text('#here-body'), /\d%/);
    return a;
  },
  async 'location refused'() {
    const a = await open();
    await a.page.click('#here-btn');
    await a.page.locator('#error').waitFor({ timeout: 15000 });
    assert.match(await a.text('#error'), /Location is blocked/);
    return a;
  },
  async 'route from my location, then clear it and zoom'() {
    const a = await open({ gps });
    await a.page.fill('#to', 'Ponce'); await a.page.click('#go');
    await a.page.locator('#stops .pop.ok').first().waitFor({ timeout: 20000 });
    const u = a.seen.find(x => x.host.startsWith('router'));
    assert.ok(u.pathname.includes(`${gps.longitude},${gps.latitude}`), u.pathname);
    assert.equal(a.seen.filter(x => x.host.startsWith('nominatim')).length, 1);
    assert.match(await a.text('#route-name'), /My location, .* → Ponce/);
    await a.page.click('#edit'); await a.page.click('#clear');
    assert.equal(await a.page.locator('#trip').isVisible(), false);
    assert.equal(await a.page.locator('.pin').count(), 0);
    await a.page.click('.leaflet-control-zoom-in');
    assert.equal(await a.page.evaluate(() => localStorage['route-rain:trip']), 'null');
    return a;
  },
  async 'follow drive: times move with the car, off route and lost signal are said'() {
    const a = await open({ gps, nws: () => fc([10, 20, 30, 40]) }); await a.go();
    await a.page.click('#follow');
    await a.page.locator('#trail', { hasText: 'to go' }).waitFor({ timeout: 15000 });
    const togo = await a.text('#trail'), passed = await a.page.locator('#stops .passed').count();
    assert.ok(passed > 1 && passed < 10, `${passed} passed`);
    assert.equal(await a.page.locator('#pick-time').isVisible(), false);
    const c = osrm.routes[0].geometry.coordinates[1500];
    await a.ctx.setGeolocation({ latitude: c[1], longitude: c[0], accuracy: 12 });
    await a.page.waitForFunction(t => document.querySelector('#trail').textContent !== t, togo);
    assert.ok(await a.page.locator('#stops .passed').count() > passed);
    await a.ctx.setGeolocation({ latitude: 18.45, longitude: -66.7, accuracy: 12 });
    await a.page.locator('#meet', { hasText: 'off this route' }).waitFor({ timeout: 10000 });
    await a.page.clock.setSystemTime(Date.now() + 9e9); await a.page.clock.runFor(16000);
    assert.match(await a.text('#follow-note'), /Lost your location/);
    await a.page.click('#follow');
    assert.equal(await a.page.locator('#follow-note').isVisible(), false);
    assert.equal(await a.page.locator('#pick-time').isVisible(), true);
    return a;
  },
});

// Found by review of the strength words. Each blob is put on the road by drive time, so every
// answer below has one right wording.
const M = (lon, lat) => [6378137 * lon * Math.PI / 180, 6378137 * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];
/** blobs: [lat, lon, radius, colour, dx, dy] in map metres where they are at NOW; vx, vy a minute. */
/** Several groups, each moving its own way: [[blobs, vx], ...]. */
const paint2 = groups => (time, q) => { const min = (Date.parse(time) - NOW) / 6e4; return paint(groups.flatMap(([g, vx]) => g.map(([lat, lon, rad, c]) => [lat, lon, rad, c, vx * min])))(time, q); };
function paint(blobs, vx = 0, vy = 0) {
  return (time, q) => {
    const [x1, y1, x2, y2] = q.get('bbox').split(',').map(Number), w = +q.get('width'), h = +q.get('height'), min = (Date.parse(time) - NOW) / 6e4;
    const raw = Buffer.alloc((w * 4 + 1) * h), sx = (x2 - x1) / w;
    for (const [lat, lon, rad, colour, dx = 0, dy = 0] of blobs) {
      const [bx, by] = M(lon, lat), px = (bx + dx + vx * min - x1) / sx, py = (y2 - by - dy - vy * min) / sx, k = rad / sx;
      for (let y = Math.max(0, Math.ceil(py - k)); y < Math.min(h, py + k); y++) for (let x = Math.max(0, Math.ceil(px - k)); x < Math.min(w, px + k); x++) {
        if ((x - px) ** 2 + (y - py) ** 2 < k * k) raw.writeUInt32BE(colour, y * (w * 4 + 1) + 1 + x * 4);
      }
    }
    const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
  };
}
const { vertexTimes } = await import('../js/lib.js');
const road = osrm.routes[0].geometry.coordinates, roadTimes = vertexTimes(osrm.routes[0]), idx = min => roadTimes.findIndex(t => t >= min * 60);
const LT = 0x00c800ff, HV = 0xffce00ff;
const on = (min, r, c, dx = 0, dy = 0) => { const [lon, lat] = road[idx(min)]; return [lat, lon, r, c, dx, dy]; };
// Enough rain at sea, north of the island, for the app to see how things move.
const sea = Array.from({ length: 40 }, (_, i) => [18.95 + (i * 104729 % 997 / 997) * .9, -67.6 + (i * 7919 % 1000 / 1000) * 3, 4000 + i * 37 % 9 * 1200, LT]);
const three = () => fc(Array(12).fill(3));
const settled = a => a.page.waitForFunction(() => !/Checking/.test(document.querySelector('#meet').textContent), null, { timeout: 20000 });
const drive = async (a, min) => { await a.ctx.setGeolocation(at(idx(min))); await a.page.click('#follow'); await a.page.locator('#trail').waitFor(); };
Object.assign(cases, {
  async 'one small storm on the road ahead is said, though too small to track'() {
    const a = await open({ gps: at(idx(17)), nws: three, frame: paint([on(26, 4500, HV)]) }); await a.go(); await settled(a);
    assert.match(await a.text('#answer'), /^Heavy rain on your route now\s+Radar shows heavy rain about \d+ mi from the start now\. It cannot say where[\s\S]*too little rain to track\. Forecast: up to 3%/);
    await drive(a, 17);
    assert.match(await a.text('#answer'), /^Heavy rain on your route now\s+Radar shows heavy rain about [1-9] mi ahead now/);
    await a.ctx.setGeolocation(at(idx(40))); // past it
    await a.page.locator('#summary', { hasText: 'Highest rain chance 3%' }).waitFor({ timeout: 10000 });
    return a;
  },
  async 'light rain here does not hide a heavy storm further on'() {
    const a = await open({ nws: three, frame: paint([on(0, 2500, LT), on(26, 3500, HV)]) }); await a.go(); await settled(a);
    assert.match(await a.text('#answer'), /^Light rain at the start now\s+Radar shows it, and heavy rain about \d+ mi from the start now/);
    return a;
  },
  async 'leaving a little later keeps the storm and gives the true reason'() {
    const a = await open({ nws: three, frame: paint([on(0, 4500, HV)]) }); await a.go(); await settled(a);
    assert.match(await a.text('#answer'), /^Heavy rain at the start now/);
    await a.page.click('#later');
    assert.match(await a.text('#answer'), /^Heavy rain at the start now[\s\S]*too little rain to track/);
    await a.page.locator('#slider').fill('12');
    assert.match(await a.text('#meet'), /only looks two hours ahead/);
    return a;
  },
  async 'heavy rain in a third spell is not left out, and the map agrees'() {
    const a = await open({ nws: three, frame: paint([on(8, 2000, LT), on(26, 2500, LT), on(45, 4000, HV), ...sea]) }); await a.go(); await lookReady(a);
    assert.match(await a.text('#answer'), /then on and off from about [\s\S]*May be heavy about 1:3\d\sPM/);
    const n = +await a.page.locator('#scrub').inputValue(); let heavy = 0;
    for (let i = 1; i < 7; i++) { await a.page.locator('#scrub').fill(String(n + i)); if (/rain, maybe heavy/.test(await a.page.locator('.ghost').textContent())) heavy++; }
    assert.ok(heavy);
    return a;
  },
  async 'heavy rain ahead: possible within 30 min, may be within the hour, plain beyond'() {
    const say = async (min, c, re) => {
      const a = await open({ nws: three, gps: at(0), frame: paint([on(min, 4000, c), ...sea]) }); await a.go(); await lookReady(a); await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
      const t = await a.text('#answer'); assert.match(t, re); if (min > 60 || c === LT) assert.doesNotMatch(t, /heavy/i); assert.doesNotMatch(t, /light rain/i); await a.close();
    };
    await say(20, HV, /^Heavy rain possible in about \d+ min/);
    await say(48, HV, /^Rain in about \d+ min[\s\S]*May be heavy about/);
    await say(75, HV, /^Rain in about \d+ min/);
    await say(20, LT, /^Rain in about \d+ min/);
    return { errors: [], close() {} };
  },
  async 'an estimate never downgrades what the image shows over the car'() {
    // Heavy over the car in the image; the estimate, minutes on, has slid it away and light rain in.
    const a = await open({ gps: at(idx(17)), nws: three, frame: paint([on(17, 9000, LT, -9000), on(17, 3500, HV), ...sea], 1400) }); await a.go(); await lookReady(a); await drive(a, 17); await a.page.click('#here-btn');
    for (const m of [3, 6]) {
      await a.page.clock.setSystemTime(NOW + m * 6e4); await a.ctx.setGeolocation({ ...at(idx(17)), latitude: at(idx(17)).latitude + m * 1e-6 }); await a.page.clock.runFor(16000);
      await a.page.locator('#here-body', { hasText: 'Radar shows' }).waitFor({ timeout: 10000 });
      const card = await a.text('#here-body'), top = await a.text('#summary');
      if (/heavy rain/.test(card)) assert.match(top, /^(Heavy rain|Rain) near you now/); else assert.fail(card);
    }
    return a;
  },
  async 'weather here and the answer agree about heavy rain close by'() {
    const a = await open({ gps: at(idx(17)), nws: three, frame: paint([on(17, 1500, HV, 3600), ...sea]) }); await a.go(); await drive(a, 17); await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: /no rain over you, but heavy rain within about 3 miles/ }).waitFor({ timeout: 10000 });
    assert.match(await a.text('#summary'), /^Heavy rain near you now/);
    a.S.frame = paint([on(17, 9000, HV), ...sea]); await a.close();
    const b = await open({ gps: at(idx(17)), nws: three, frame: paint([on(17, 9000, HV), ...sea]) });
    await b.page.click('#here-btn'); await b.page.locator('#here-body', { hasText: /Radar shows heavy rain over or beside you \(/ }).waitFor({ timeout: 20000 });
    return b;
  },
  async 'spoken weather waits for radar and says when the forecast is not for here'() {
    let free, down = false; const held = new Promise(r => { free = r; }), big = paint([on(17, 30000, HV), ...sea]);
    const hear = a => a.page.evaluate(() => { window.said = []; speechSynthesis.speak = u => window.said.push(u.text); });
    const a = await open({ gps: at(idx(17)), nws: three, frame: (t, q) => held.then(() => big(t, q)) }); await hear(a);
    await a.page.click('#follow'); await a.page.waitForTimeout(400); await a.page.click('#here-btn');
    await a.page.locator('#here-body', { hasText: '3%' }).waitFor({ timeout: 15000 });
    assert.deepEqual(await a.page.evaluate(() => window.said), []);
    free(); await a.page.waitForFunction(() => window.said.length, null, { timeout: 20000 });
    assert.match((await a.page.evaluate(() => window.said))[0], /heavy rain over or beside you/); await a.close();
    const b = await open({ gps: at(900), point: lat => down ? null : `https://api.weather.gov/gridpoints/SJU/${Math.round(lat * 1000)}/forecast/hourly`, nws: () => down ? null : three() }); await hear(b);
    await b.page.click('#here-btn'); await b.page.locator('#here-body', { hasText: '3%' }).waitFor({ timeout: 15000 });
    down = true; await b.page.click('#follow'); await b.ctx.setGeolocation({ ...at(900), latitude: at(900).latitude - .07 });
    await b.page.locator('#here-body', { hasText: 'mi from here' }).waitFor({ timeout: 20000 }); await b.page.click('#speak');
    assert.match((await b.page.evaluate(() => window.said)).at(-1), /This forecast is for \d+ miles from here[\s\S]*3%/);
    return b;
  },
  async 'a rough fix does not cancel off route'() {
    const a = await open({ gps: at(idx(17)), nws: three, frame: paint(sea) }); await a.go(); await drive(a, 17);
    await a.ctx.setGeolocation({ latitude: 18.35, longitude: -65.9, accuracy: 10 }); await a.page.locator('#summary', { hasText: 'Can’t tell' }).waitFor({ timeout: 10000 });
    await a.ctx.setGeolocation({ latitude: 18.35, longitude: -65.89, accuracy: 400 }); await a.page.waitForTimeout(600);
    assert.match(await a.text('#summary'), /^Can’t tell/); assert.equal(await a.page.locator('#trail').isVisible(), false);
    return a;
  },
  async 'arriving: rain there is said'() {
    const e = road.length - 4, [lon, lat] = road[e];
    const a = await open({ gps: at(e), nws: three, frame: paint([[lat, lon, 5000, HV], ...sea]) }); await a.go(); await lookReady(a); await a.page.click('#follow'); await a.page.locator('#trail').waitFor();
    assert.match(await a.text('#summary'), /^Heavy rain near you now/);
    return a;
  },
  async 'limits of the look-ahead are said when there is rain too; old radar is framed'() {
    const a = await open({ nws: three, frame: paint([on(5, 4000, LT), ...sea]) }); await a.go(); await lookReady(a);
    await a.page.locator('#slider').fill('5'); // 2:00 PM: arrives after the estimate ends
    a.S.frame = null; const t = await a.text('#answer');
    assert.match(t, /^Rain about [\s\S]*It cannot see past 2:48\sPM/);
    a.S.caps = null; await a.page.clock.setSystemTime(NOW + 17 * 6e4); await a.page.clock.runFor(16000);
    assert.equal(await a.page.evaluate(() => getComputedStyle(document.querySelector('#map'), '::after').borderTopWidth), '4px');
    return a;
  },
  async 'road the estimate cannot see is said'() {
    const a = await open({ nws: three, frame: paint(sea, 1900, 0) }); await a.go(); await lookReady(a);
    await a.page.click('#later'); // it arrives when the air there will have come from beyond the image
    assert.match(await a.text('#meet'), /cannot see part of your drive/);
    return a;
  },
});

// The mainland: another radar layer, time zones, snow, and many towns of the same name.
const osrmMN = JSON.parse(fx('osrm-minneapolis-duluth.json')), roadMN = osrmMN.routes[0].geometry.coordinates, timesMN = vertexTimes(osrmMN.routes[0]);
const iMN = min => timesMN.findIndex(t => t >= min * 60), atMN = min => ({ latitude: roadMN[iMN(min)][1], longitude: roadMN[iMN(min)][0], accuracy: 12 });
const onMN = (min, r, c) => { const [lon, lat] = roadMN[iMN(min)]; return [lat, lon, r, c]; };
const west = Array.from({ length: 30 }, (_, i) => [44.6 + (i * 104729 % 997 / 997) * 2.6, -95.5 + (i * 7919 % 1000 / 1000) * 1, 5000 + i * 37 % 9 * 1200, LT]);
const wx = (pop, text, temp) => () => { const f = fc(Array(14).fill(pop)); for (const p of f.properties.periods) Object.assign(p, { shortForecast: text, temperature: temp, temperatureUnit: 'F' }); return f; };
const town = (name, state, lat, lon, importance, type = 'boundary') => ({ place_id: name + state + type, name, display_name: `${name}, Some County, ${state}, 55401, United States`, lat: String(lat), lon: String(lon), category: type, importance });
const MPLS = town('Minneapolis', 'Minnesota', 44.98, -93.27, .7), DUL = town('Duluth', 'Minnesota', 46.79, -92.1, .6);
const MN = o => ({ osrm: osrmMN, device: 'America/Chicago', tz: () => 'America/Chicago', places: q => [q.get('q') === 'Duluth' ? DUL : MPLS], ...o });
const goMN = a => a.go('Minneapolis', 'Duluth');
const driveMN = async (a, min) => { await a.ctx.setGeolocation(atMN(min)); await a.page.click('#follow'); await a.page.locator('#trail').waitFor(); };
const allText = a => a.page.evaluate(() => document.body.innerText);
Object.assign(cases, {
  async 'Minnesota: mainland radar, Central time, storm ahead'() {
    const a = await open(MN({ gps: atMN(10), nws: wx(20, 'Chance Rain Showers', 55), frame: paint([onMN(35, 6000, HV), ...west]) })); await goMN(a); await lookReady(a);
    const maps = a.seen.filter(u => u.searchParams.get('request') === 'GetMap').slice(-5);
    assert.ok(maps.every(u => u.pathname.includes('/conus/') && u.searchParams.get('layers') === 'conus_bref_qcd'));
    assert.match(await a.text('#leave'), /10:51\sAM CST/); assert.match(await a.text('#radar-note'), /10:48\sAM$/);
    assert.match(await a.text('#route-name'), /^Minneapolis, MN → Duluth, MN$/);
    await driveMN(a, 10);
    assert.match(await a.text('#answer'), /^Heavy rain possible in about \d+ min[\s\S]*until about 11:\d\d\sAM|^Heavy rain possible in about \d+ min[\s\S]*briefly/);
    assert.doesNotMatch(await allText(a), /snow/i);
    return a;
  },
  async 'snow: never called light, and the page says colors understate it'() {
    for (const [c, re] of [[LT, /^Snow or ice near you now/], [HV, /^Heavy snow or ice near you now/]]) {
      const a = await open(MN({ gps: atMN(20), nws: wx(60, 'Light Snow Likely', 27), frame: paint([onMN(20, 9000, c), ...west]) })); await goMN(a); await driveMN(a, 20); await a.page.click('#here-btn');
      assert.match(await a.text('#answer'), re);
      assert.match(await a.text('#key-note'), /pale colors can still be heavy/);
      await a.page.locator('#here-body', { hasText: /60% chance of snow or ice this hour[\s\S]*Radar shows (heavy )?snow or ice over or beside you/ }).waitFor({ timeout: 15000 });
      assert.doesNotMatch(await allText(a), /Light rain|light snow or ice/); await a.close();
    }
    const a = await open(MN({ nws: wx(40, 'Chance Rain', 37), frame: paint([onMN(30, 6000, HV), ...west]) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#answer'), /^Heavy rain or snow possible about/);
    return a;
  },
  async 'freezing fog at 1% still warns of ice'() {
    const a = await open(MN({ nws: wx(1, 'Areas Of Freezing Fog', 28), frame: paint(west) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#answer'), /^Highest chance of snow or ice 1%[\s\S]*Areas of freezing fog forecast about 10:51\sAM\. Roads may be icy/);
    assert.match(await a.text('#meet'), /radar can miss low snow/);
    return a;
  },
  async 'winter with no forecast: could be rain or snow'() {
    const a = await open(MN({ nws: () => null, frame: paint([onMN(0, 6000, LT), ...west]) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#answer'), /^Rain or snow at the start now[\s\S]*may be raining or snowing/);
    return a;
  },
  async 'a snowy stretch is named when the highest number is rain'() {
    const a = await open(MN({ point: lat => `https://api.weather.gov/gridpoints/DLH/${Math.round(lat * 1000)}/forecast/hourly`, nws: g => g > 46400 ? wx(50, 'Chance Snow', 29)() : wx(80, 'Rain', 45)(), frame: paint(west) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^80% chance of rain[\s\S]*50% chance of snow or ice about/);
    return a;
  },
  async 'crossing a time zone: every time names its zone'() {
    const a = await open(MN({ gps: atMN(10), tz: lat => lat > 46 ? 'America/Detroit' : 'America/Chicago', nws: wx(30, 'Rain', 50), frame: paint([onMN(120, 9000, HV), ...west]) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^Rain about 1:\d\d\sPM EST/); // 11:5x Central is already 12:5x there
    const times = await a.page.locator('#stops time').allInnerTexts();
    assert.match(times[0], /CST$/); assert.match(times.at(-1), /EST$/); assert.ok(times.every(t => /[CE]ST$/.test(t)));
    assert.match(await a.text('#radar-note'), /CST$/);
    await driveMN(a, 130); await a.page.locator('#radar-note', { hasText: 'EST' }).waitFor({ timeout: 10000 });
    return a;
  },
  async 'a bare town name means the well-known one, and shows its state'() {
    const PGH = town('Pittsburgh', 'Pennsylvania', 40.44, -79.99, .75), COL = town('Columbus', 'Ohio', 39.96, -83, .73);
    const asked = [], a = await open(MN({ places: q => { asked.push(q.get('q')); return q.get('q') === 'Columbus' ? [town('Columbus', 'Pennsylvania', 41.94, -79.58, .3), town('Columbus', 'Pennsylvania', 41.9, -79.6, .3, 'place'), ...(q.get('viewbox') ? [] : [COL])] : [PGH]; }, nws: wx(10, 'Cloudy', 50) }));
    await a.go('Pittsburg', 'Columbus');
    assert.match(await a.text('#route-name'), /^Pittsburgh, PA → Columbus, OH$/);
    assert.ok(asked.includes('Pittsburgh') && asked.filter(q => q === 'Columbus').length === 2);
    assert.match(await a.page.locator('#places select').first().inputValue(), /^0$/); // the villages stay on offer
    return a;
  },
  async 'opens where it was last used'() {
    const a = await open(MN({ nws: wx(10, 'Cloudy', 50) })); await goMN(a); await a.page.click('#edit'); await a.page.click('#clear');
    await a.page.reload(); await a.page.locator('#radar-time', { hasText: 'Latest' }).waitFor({ timeout: 15000 });
    assert.ok(a.seen.filter(u => u.host.startsWith('opengeo')).at(-1).pathname.includes('/conus/'));
    const [, y] = a.seen.filter(u => u.searchParams.get('bbox')).at(-1).searchParams.get('bbox').split(',').map(Number); assert.ok(y > 5e6);
    return a;
  },
});

// Found by review of the mainland version.
const north = (south, up) => MN({ point: lat => `https://api.weather.gov/gridpoints/DLH/${Math.round(lat * 1000)}/forecast/hourly`, nws: g => (g > 46000 ? up : south)() });
Object.assign(cases, {
  async 'snow later is named even while radar shows rain now'() {
    for (const more of [west, []]) { // with and without a look-ahead
      const a = await open({ ...north(wx(40, 'Rain', 45), wx(90, 'Heavy Snow', 27)), frame: paint([onMN(0, 6000, LT), ...more]) }); await goMN(a); await settled(a);
      assert.match(await a.text('#summary'), /^Light rain at the start now\s+90% chance of heavy snow or ice about 1\d:\d\d\s[AP]M/); await a.close();
    }
    const a = await open({ ...north(wx(80, 'Rain', 45), wx(70, 'Chance Wintry Mix', 31)), gps: atMN(10), frame: paint(west) }); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^80% chance of rain[\s\S]*Chance wintry mix forecast[\s\S]*Roads may be icy[\s\S]*70% chance of snow or ice/);
    await driveMN(a, 10); await a.ctx.setGeolocation({ latitude: 45.3, longitude: -94, accuracy: 10 });
    await a.page.locator('#summary', { hasText: 'Can’t tell' }).waitFor({ timeout: 10000 });
    assert.match(await a.text('#summary'), /70% chance of snow or ice/);
    return a;
  },
  async 'a chosen destination stays chosen when rerouting from elsewhere'() {
    const NY = town('Rochester', 'New York', 43.16, -77.61, .65), MNR = town('Rochester', 'Minnesota', 44.02, -92.47, .56), MI = town('Rochester', 'Michigan', 42.68, -83.13, .5);
    let list = [MNR, NY]; const a = await open(MN({ gps: atMN(0), places: () => list, nws: wx(10, 'Cloudy', 50) })); await a.go('', 'Rochester');
    assert.match(await a.text('#route-name'), /Rochester, MN$/);
    await a.page.locator('#places select').selectOption('1'); await a.page.locator('#route-name', { hasText: 'Rochester, NY' }).waitFor({ timeout: 15000 });
    list = [MI]; await a.ctx.setGeolocation({ latitude: 41.7, longitude: -83.5, accuracy: 10 });
    await a.page.waitForTimeout(5500); // a fix under 5 s old would be reused
    const n = a.seen.length; await a.page.click('#reroute');
    await a.page.waitForFunction(() => !document.querySelector('#reroute').disabled); await a.page.waitForTimeout(500);
    assert.match(await a.text('#route-name'), /Rochester, NY$/); assert.equal(await a.page.locator('#error').isVisible(), false);
    assert.ok(a.seen.slice(n).some(u => u.host.startsWith('router') && u.pathname.includes('-83.5,41.7;-77.61,43.16')));
    await a.page.click('#edit'); await a.page.click('#go'); await a.page.locator('#edit').waitFor({ timeout: 15000 });
    assert.match(await a.text('#route-name'), /Rochester, NY$/);
    return a;
  },
  async 'a village found while search was failing is not remembered'() {
    let down = true; const PA = town('Columbus', 'Pennsylvania', 41.94, -79.58, .3), OH = town('Columbus', 'Ohio', 39.96, -83, .73);
    const a = await open(MN({ places: q => q.get('q') !== 'Columbus' ? [MPLS] : q.get('viewbox') ? [PA] : down ? null : [OH], nws: wx(10, 'Cloudy', 50) })); await a.go('Minneapolis', 'Columbus');
    assert.match(await a.text('#route-name'), /Columbus, PA$/); // its state shows
    down = false; await a.page.click('#edit'); await a.page.click('#go'); await a.page.locator('#route-name', { hasText: 'Columbus, OH' }).waitFor({ timeout: 15000 });
    return a;
  },
  async 'phone in Puerto Rico, trip in Minnesota: each keeps its own radar and clock'() {
    const a = await open(MN({ device: 'America/Puerto_Rico', gps: at(900), nws: wx(60, 'Snow', 25), frame: paint(west) })); await goMN(a);
    assert.match(await a.text('#radar-note'), /10:48\sAM CST$/); assert.match(await a.page.locator('#stops time').first().innerText(), /CST$/);
    const last = () => a.seen.filter(u => u.searchParams.get('request') === 'GetMap').at(-1).pathname;
    await a.page.click('#here-btn'); await a.page.locator('#radar-note', { hasText: /12:48\sPM/ }).waitFor({ timeout: 15000 });
    assert.match(last(), /carib/); assert.doesNotMatch(await a.text('#key-note'), /snow/);
    await a.page.click('#here-close'); await a.page.locator('#radar-note', { hasText: /10:48\sAM CST/ }).waitFor({ timeout: 15000 });
    assert.match(last(), /conus/);
    return a;
  },
  async 'weather here on the mainland without a route: snow words in winter, not in July'() {
    const a = await open(MN({ gps: atMN(20), nws: wx(60, 'Snow', 20), frame: paint([onMN(20, 9000, LT)]) })); await a.page.click('#here-btn');
    await a.page.locator('#key-note', { hasText: 'pale colors can still be heavy' }).waitFor({ timeout: 15000 });
    await a.page.locator('#here-body', { hasText: 'Radar shows snow or ice over' }).waitFor({ timeout: 15000 });
    a.S.caps = null; await a.page.clock.setSystemTime(NOW + 6.5 * 6e4); await a.page.evaluate(() => { navigator.permissions.query = async () => ({ state: 'denied' }); }); await a.page.clock.runFor(16000);
    await a.page.locator('#here-body', { hasText: 'Radar shows snow or ice where you were' }).waitFor({ timeout: 15000 }); await a.close();
    const JULY = Date.parse('2026-07-28T16:51:00Z'), b = await open(MN({ gps: atMN(20), now: JULY, nws: () => null, caps: caps.replaceAll('2026-12-28', '2026-07-28') }));
    await b.page.click('#here-btn'); await b.page.locator('#here-body', { hasText: 'Rain chance unknown' }).waitFor({ timeout: 25000 });
    assert.doesNotMatch(await allText(b), /snow/i);
    return b;
  },
  async 'opens on the mainland in winter with the snow warning'() {
    const a = await open(MN({ nws: wx(10, 'Cloudy', 20), frame: paint(west) })); await goMN(a); await a.page.click('#edit'); await a.page.click('#clear');
    await a.page.locator('#key-note', { hasText: 'pale colors' }).waitFor({ timeout: 15000 });
    a.S.frame = () => blank; await a.page.reload(); await a.page.locator('#radar-warn', { hasText: 'nothing falling or no data' }).waitFor({ timeout: 15000 });
    return a;
  },
  async 'movement comes from the weather near the car, in squares of the same real size'() {
    // Near the road rain moves east; a bigger system in the east of the image moves west.
    const far = Array.from({ length: 60 }, (_, i) => [44.4 + (i * 104729 % 997 / 997) * 3, -90.3 + (i * 7919 % 1000 / 1000) * .5, 8000 + i % 7 * 2500, LT]), near = paint(west, 900), other = paint(far, -900);
    const a = await open(MN({ nws: wx(20, 'Rain', 50), frame: near })); await goMN(a); await lookReady(a);
    const got = await a.page.evaluate(async () => {
      const { Radar } = await import('./js/radar.js'), el = () => document.createElement('input'), box = el(); document.createElement('div').append(box);
      const map = L.map(document.createElement('div')).setView([45, -93], 6), make = () => { const r = new Radar(map, { play: el(), scrub: box, time: el(), note: el(), warn: el(), key: el() }); map.getPane('radar').remove(); r.refresh = () => {}; return r; };
      const cell = (s, n, w, e) => { const r = make(); r.setArea([w, s, e, n]); return r.cell; };
      return cell(44, 48, -94, -92) / cell(17.3, 19.3, -67, -65);
    });
    assert.ok(Math.abs(got - Math.cos(18.3 * Math.PI / 180) / Math.cos(46 * Math.PI / 180)) < .01, got);
    const shift = async a => { const n = +await a.page.locator('#scrub').inputValue(), [x] = await visible(a); await a.page.locator('#scrub').fill(String(n + 5)); const [y] = await visible(a); return y.x - x.x; };
    assert.ok(await shift(a) > 0); await a.close();
    const mix = (t, q) => paint2([[west, 900], [far, -900]])(t, q);
    const b = await open(MN({ nws: wx(20, 'Rain', 50), frame: mix })); await goMN(b); await lookReady(b);
    assert.ok(await shift(b) > 0, 'followed the far system');
    return b;
  },
});

// Found by the recheck, and fixes that no test was holding in place.
const three3 = (one, two, last) => MN({ point: lat => `https://api.weather.gov/gridpoints/DLH/${Math.round(lat * 1000)}/forecast/hourly`, nws: g => (g < 45700 ? one : g < 46400 ? two : last)() });
Object.assign(cases, {
  async 'the likelier rain-or-snow stretch is named beside a small snow chance'() {
    const a = await open({ ...three3(wx(40, 'Rain', 45), wx(90, 'Rain And Snow', 36), wx(15, 'Slight Chance Snow', 30)), frame: paint([onMN(0, 6000, LT), ...west]) }); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^Light rain at the start now[\s\S]*90% chance of rain or snow about[\s\S]*15% chance of snow or ice about/);
    return a;
  },
  async 'heavy snow later is named though it is snowing now'() {
    const a = await open({ ...three3(wx(20, 'Light Snow', 28), wx(95, 'Heavy Snow', 27), wx(95, 'Snow', 27)), frame: paint([onMN(0, 6000, LT), ...west]) }); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^Snow or ice at the start now\s+95% chance of heavy snow or ice about 1\d:\d\d\s[AP]M/);
    return a;
  },
  async 'a card left open, or following, never takes the radar from a route far away'() {
    const last = a => a.seen.filter(u => u.searchParams.get('request') === 'GetMap').at(-1).pathname;
    const a = await open(MN({ device: 'America/Puerto_Rico', gps: at(900), nws: wx(60, 'Snow', 25), frame: paint([onMN(0, 9000, HV), ...west]) }));
    await a.page.click('#here-btn'); await a.page.locator('#here-body', { hasText: '60%' }).waitFor({ timeout: 15000 });
    await goMN(a); await lookReady(a); assert.match(await a.text('#summary'), /^Heavy snow or ice at the start now/);
    await a.ctx.setGeolocation(at(950)); await a.page.clock.runFor(95000); await a.ctx.setGeolocation(at(1000)); await a.page.waitForTimeout(500);
    assert.match(last(a), /conus/); assert.match(await a.text('#summary'), /^Heavy snow or ice/);
    await a.page.click('#follow'); await a.ctx.setGeolocation(at(1010)); await a.page.waitForTimeout(600); await a.page.click('#follow'); await a.page.waitForTimeout(600);
    assert.match(last(a), /conus/); assert.match(await a.text('#summary'), /^Heavy snow or ice/);
    return a;
  },
  async 'the night clocks go back, every time names its zone'() {
    const NIGHT = Date.parse('2026-11-01T06:20:00Z'); // 1:20 AM CDT
    const a = await open(MN({ now: NIGHT, caps: null, nws: () => null })); await goMN(a).catch(() => {});
    await a.page.locator('#stops time').first().waitFor({ timeout: 20000 });
    const t = await a.page.locator('#stops time').allInnerTexts();
    assert.match(t[0], /1:2\d\sAM CDT/); assert.ok(t.some(x => /1:\d\d\sAM CST/.test(x))); assert.ok(t.every(x => /C[DS]T$/.test(x)));
    return a;
  },
  async 'picker, quiet refresh and old saved trips keep the chosen destination'() {
    const NY = town('Rochester', 'New York', 43.16, -77.61, .65), MNR = town('Rochester', 'Minnesota', 44.02, -92.47, .56), MI = town('Rochester', 'Michigan', 42.68, -83.13, .5);
    let list = [MNR, NY]; const a = await open(MN({ gps: atMN(0), places: () => list, nws: wx(10, 'Cloudy', 50) })); await a.go('', 'Rochester');
    list = [MI, MNR]; await a.page.evaluate(() => localStorage.removeItem('route-rain:places')); // as if the search now answers differently
    await a.page.locator('#places select').selectOption('1'); await a.page.waitForFunction(() => !document.querySelector('#reroute').disabled && /Rochester, (NY|MI|MN)/.test(document.querySelector('#route-name').textContent)); await a.page.waitForTimeout(800);
    assert.match(await a.text('#route-name'), /Rochester, NY$/);
    const routes = () => a.seen.filter(u => u.host.startsWith('router')), n = routes().length;
    await a.ctx.setGeolocation({ latitude: 41.7, longitude: -83.5, accuracy: 10 });
    await a.page.clock.setSystemTime(Date.now() + 9e9); await a.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    for (let i = 0; i < 80 && routes().length === n; i++) await new Promise(r => setTimeout(r, 100));
    assert.match(routes().at(-1).pathname, /-83\.5,41\.7;-77\.61,43\.16/); await a.page.waitForTimeout(500);
    assert.match(await a.text('#route-name'), /Rochester, NY$/);
    await a.page.evaluate(() => { const k = 'route-rain:trip', t = JSON.parse(localStorage[k]); delete t.times; localStorage[k] = JSON.stringify(t); }); // saved before live tracking
    await a.page.reload(); await a.page.locator('#follow').waitFor(); const m = routes().length; await a.page.click('#follow');
    for (let i = 0; i < 80 && routes().length === m; i++) await new Promise(r => setTimeout(r, 100));
    assert.match(routes().at(-1).pathname, /;-77\.61,43\.16/);
    return a;
  },
  async 'spoken weather in winter says it may be snowing when radar never loads'() {
    const a = await open(MN({ gps: atMN(20), nws: wx(60, 'Snow', 20), frame: () => new Promise(() => {}) }));
    await a.page.evaluate(() => { window.said = []; speechSynthesis.speak = u => window.said.push(u.text); });
    await a.page.click('#follow'); await a.page.waitForTimeout(400); await a.page.click('#here-btn'); await a.page.locator('#here-body', { hasText: '60%' }).waitFor({ timeout: 15000 });
    for (let i = 21; i < 60 && !await a.page.evaluate(() => window.said.length); i++) { await a.page.waitForTimeout(250); await a.ctx.setGeolocation({ ...atMN(20), accuracy: i }); }
    assert.match((await a.page.evaluate(() => window.said))[0], /Radar has not loaded, so it may be raining or snowing/);
    return a;
  },
  async 'the look-ahead label fits a narrow phone'() {
    const a = await open(MN({ device: 'America/New_York', nws: wx(60, 'Rain And Snow', 36), frame: paint([onMN(30, 9000, HV), ...west]) })); await a.page.setViewportSize({ width: 320, height: 640 }); await goMN(a); await lookReady(a);
    const n = +await a.page.locator('#scrub').inputValue(); let long = 0;
    for (let i = 1; i < 7; i++) {
      await a.page.locator('#scrub').fill(String(n + i));
      const g = await a.page.evaluate(() => { const s = document.querySelector('.ghost span'), b = s.getBoundingClientRect(); return { l: b.left, r: b.right, t: s.textContent }; });
      assert.ok(g.l >= 0 && g.r <= 320, JSON.stringify(g)); if (/maybe heavy/.test(g.t)) long++;
    }
    assert.ok(long);
    return a;
  },
  async 'in Puerto Rico a street is not swapped for a small mainland town'() {
    const street = { place_id: 1, name: 'San Patricio', display_name: 'San Patricio, Guaynabo, Puerto Rico, 00968, United States', lat: '18.4', lon: '-66.1', category: 'highway', importance: .1 }, TX = town('San Patricio', 'Texas', 27.98, -97.77, .45);
    const a = await open({ places: q => q.get('q') !== 'San Patricio' ? place(q.get('q')) : q.get('bounded') ? [street] : [TX] }); await a.go('Old San Juan', 'San Patricio');
    assert.match(await a.text('#route-name'), /→ San Patricio$/);
    return a;
  },
});

// Found by the third check: nothing may make a heavy snow forecast sound milder.
Object.assign(cases, {
  async 'snow forecast before the radar sees any is still named'() {
    const a = await open({ ...three3(wx(95, 'Snow', 20), wx(20, 'Slight Chance Light Snow', 25), wx(20, 'Slight Chance Light Snow', 25)), frame: paint([onMN(100, 9000, LT), ...west]) }); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^Snow or ice about 1[12]:\d\d\s[AP]M\s+95% chance of snow or ice about 10:5\d\sAM/);
    return a;
  },
  async 'heavy snow stays heavy with radar echo, missing points or no position'() {
    const heavy = wx(95, 'Heavy Snow', 20), a = await open(MN({ nws: heavy, frame: paint([onMN(0, 6000, LT), ...west]) })); await goMN(a); await lookReady(a);
    assert.match(await a.text('#summary'), /^Snow or ice at the start now\s+95% chance of heavy snow or ice about 10:5/); await a.close();
    const b = await open({ ...three3(heavy, heavy, () => null), frame: () => blank }); await goMN(b); await settled(b);
    assert.match(await b.text('#summary'), /^Highest known chance of heavy snow or ice 95%/); await b.close();
    const c = await open(MN({ gps: atMN(10), nws: heavy, frame: () => blank })); await goMN(c); await settled(c);
    assert.match(await c.text('#summary'), /^95% chance of heavy snow or ice about/);
    await driveMN(c, 10); await c.ctx.setGeolocation({ latitude: 45.3, longitude: -94, accuracy: 10 });
    await c.page.locator('#summary', { hasText: 'Can’t tell' }).waitFor({ timeout: 10000 });
    assert.match(await c.text('#summary'), /95% chance of heavy snow or ice/);
    return c;
  },
  async 'heavy snow is named ahead of likelier ordinary snow'() {
    const a = await open({ ...three3(wx(95, 'Snow', 25), wx(80, 'Heavy Snow', 25), wx(95, 'Snow', 25)), frame: () => blank }); await goMN(a); await settled(a);
    assert.match(await a.text('#summary'), /^95% chance of snow or ice about[\s\S]*80% chance of heavy snow or ice about/);
    return a;
  },
  async 'card away from the route: says the map is elsewhere, and closing it while following gives the radar back'() {
    const last = a => a.seen.filter(u => u.searchParams.get('request') === 'GetMap').at(-1).pathname;
    const a = await open(MN({ device: 'America/Puerto_Rico', gps: at(900), nws: wx(60, 'Snow', 25), frame: paint(west) }));
    await a.page.click('#here-btn'); await a.page.locator('#here-body', { hasText: '60%' }).waitFor({ timeout: 15000 });
    await goMN(a); await lookReady(a); await a.page.clock.runFor(20000);
    await a.page.locator('#here-body', { hasText: 'The radar map is on your route, not here' }).waitFor({ timeout: 15000 });
    assert.equal(await a.page.evaluate(async () => { const { Here } = await import('./js/here.js'); return Here.prototype.kind.call({ entry: {}, spot: { lat: 18.4, lon: -66 }, radar: { region: { cold: true } } }, Date.now()); }), 'rain');
    await a.page.click('#follow'); await a.page.waitForTimeout(600); await a.page.click('#here-btn');
    for (let i = 0; i < 80 && !/carib/.test(last(a)); i++) await a.page.waitForTimeout(100);
    assert.match(last(a), /carib/); await a.page.click('#here-close');
    for (let i = 0; i < 80 && !/conus/.test(last(a)); i++) await a.page.waitForTimeout(100);
    assert.match(last(a), /conus/);
    return a;
  },
});

let failed = 0;
const only = process.env.ONLY && new RegExp(process.env.ONLY); // for working on a few; the full run is the check
const jobs = Object.entries(cases).filter(([n]) => !only || only.test(n));
await Promise.all(Array.from({ length: 6 }, async () => {
  while (jobs.length) {
    const [name, run] = jobs.shift();
    try { const a = await run(); assert.deepEqual(a.errors, []); await a.close(); console.log('ok   ', name); }
    catch (e) { failed++; console.log('FAIL ', name, '\n     ', e.message.split('\n').slice(0, 12).join('\n      ')); }
  }
}));
await browser.close(); server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
