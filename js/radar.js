import { CONFIG, LIMITS, MIN } from './config.js';
import { radarTimes, chooseFrames, isBlank, strongest, radarFor, crop, wintry, coldMonth, rainGrid, rainMotion, rainLater, merc, ago, clock } from './lib.js';
import { get, pool } from './net.js';
import { handleOnly } from './touch.js';

const CELL = 2000; // metres on the map at Puerto Rico's latitude, for tracking movement
const KEY = 'No color can mean no rain or no radar data.', SNOW = ' For snow, pale colors can still be heavy.';
/** Rounded to 5 minutes: an estimate should not look exact. */
const soon = ms => {
  const m = Math.max(5, Math.round(ms / MIN / 5) * 5), h = Math.floor(m / 60);
  return [h && `${h} h`, m % 60 && `${m % 60} min`].filter(Boolean).join(' ');
};
const unmerc = (x, y) => [Math.atan(Math.sinh(y / 6378137)) * 180 / Math.PI, x / 6378137 * 180 / Math.PI];

/**
 * Blends the ~1 km squares into smooth shapes for display only; readings use the raw frame.
 * Blurring alone would fade small showers, so the result is stacked to win back their strength.
 */
async function smooth(bmp) {
  const k = Math.max(1, Math.min(3, 2000 / Math.max(bmp.width, bmp.height)));
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const soft = new OffscreenCanvas(w, h), a = soft.getContext('2d');
  a.imageSmoothingQuality = 'high';
  a.filter = `blur(${1.1 * k}px)`;
  a.drawImage(bmp, 0, 0, w, h);
  const out = new OffscreenCanvas(w, h), b = out.getContext('2d');
  for (let i = 0; i < 3; i++) b.drawImage(soft, 0, 0);
  return out.convertToBlob({ type: 'image/png' });
}

/**
 * Animated radar. Each frame is one image we fetch ourselves, not a tile layer,
 * so a failed or empty frame is noticed instead of looking like clear weather.
 *
 * `frames` are real images, oldest first; the last one is "now". `future` holds estimates:
 * the newest image slid along the rain's recent movement. The slider runs through both.
 */
export class Radar {
  constructor(map, ui) {
    this.map = map; this.ui = ui;
    this.frames = []; this.future = []; this.why = ''; this.at = -1; this.playing = false;
    this.failed = false; this.loading = false; this.covered = true;
    map.createPane('radar').style.zIndex = 350;
    this.outline = L.rectangle([[0, 0], [0, 0]], { color: '#5b6b7a', weight: 1.5, dashArray: '5 6', fill: false, interactive: false });
    ui.play.onclick = () => this.toggle();
    handleOnly(ui.scrub, i => { this.pause(); this.show(i); this.returnSoon(); });
  }

  /** Area to load: [west, south, east, north], clipped to what the layer publishes. */
  setArea([w, s, e, n]) {
    this.region = radarFor(CONFIG.radars, { lat: (s + n) / 2, lon: (w + e) / 2 });
    // How to word and time things here, until a route on this radar knows better.
    this.cold = !!this.region?.cold && coldMonth(Date.now()); this.zone = null;
    const x = this.region?.extent || [0, 0, 0, 0];
    // A mile takes up more of the map further north, so the squares grow to stay the same real size.
    this.stretch = Math.cos(18.3 * Math.PI / 180) / Math.cos((s + n) / 2 * Math.PI / 180);
    this.cell = CELL * this.stretch;
    const clip = pad => [Math.max(w - pad, x[0]), Math.max(s - pad, x[1]), Math.min(e + pad, x[2]), Math.min(n + pad, x[3])];
    const seen = clip(0), box = clip(this.region?.pad || 0);
    this.covered = seen[0] < seen[2] && seen[1] < seen[3];
    this.box = box;
    this.run = {}; this.loading = false; // disown any refresh of the old area
    this.clear();
    if (!this.covered) { this.pause(); this.outline.remove(); this.label(); return Promise.resolve(); }
    this.outline.setBounds(this.bounds()).addTo(this.map);
    return this.refresh();
  }

  clear() {
    for (const f of this.frames) this.drop(f);
    this.frames = []; this.future = []; this.tracked = null; this.said = ''; this.at = -1;
  }
  get now() { return this.frames.length - 1; }
  get stale() { return Date.now() - Date.parse(this.frames.at(-1)?.time) > LIMITS.radarStale; }
  /** The last moment an estimate reaches, or null when there is none. */
  get until() { return this.future.length && !this.stale ? Date.parse(this.frames.at(-1).time) + LIMITS.lookAhead : null; }
  get end() { return this.now + this.future.length; }
  drop(f) { f.layer?.remove(); if (f.url) URL.revokeObjectURL(f.url); }

  async refresh() {
    if (!this.covered || !this.box) return;
    const box = this.box, run = this.run = {};
    this.loading = true; this.since = Date.now(); this.label();
    setTimeout(() => this.label(), 6000);
    try {
      const xml = await get(`${this.region.url}?service=WMS&version=1.3.0&request=GetCapabilities`, { as: 'text' });
      const times = chooseFrames(radarTimes(xml, this.region.layer));
      if (!times.length) throw new Error('No frames published');
      if (run !== this.run) return;
      const have = new Map(this.frames.filter(f => f.state !== 'failed').map(f => [f.time, f]));
      const next = times.map(time => have.get(time) || { time, state: 'loading' });
      // The newest first and on screen by itself: it must not wait for the replay.
      const latest = next.at(-1);
      if (latest.state === 'loading') await this.load(latest, box);
      if (run === this.run) { this.commit(next.filter(f => f.state !== 'loading')); this.onupdate?.(); }
      await pool(next.filter(f => f.state === 'loading').reverse(), 3, f => run === this.run && this.load(f, box));
      if (run !== this.run) { next.forEach(f => !this.frames.includes(f) && this.drop(f)); return; }
      this.commit(next);
      this.failed = false;
    } catch {
      if (run === this.run) this.failed = true;
    } finally {
      if (run === this.run) { this.loading = false; this.label(); this.onupdate?.(); }
    }
  }

  /** Swap in a new list, staying on "now" or on the time being looked at. */
  commit(next) {
    for (const f of this.frames) if (!next.includes(f)) this.drop(f);
    this.place(next);
  }

  /** Time passes even when nothing loads: retire estimates that are past, or rest on old radar. */
  tidy() { if (this.frames.length) this.place(this.frames); else this.label(); }

  place(next) {
    const shown = this.at === this.now ? null : [...this.frames, ...this.future][this.at];
    this.frames = next;
    this.lookAhead();
    if (shown?.lead && !this.future.length) this.pause();
    let at = this.now;
    if (shown?.lead) {
      const t = Date.parse(shown.time), i = this.future.findIndex(f => Date.parse(f.time) >= t - 5 * MIN);
      if (i >= 0) at = this.now + 1 + i;
    } else if (shown) {
      const i = next.indexOf(shown);
      if (i >= 0) at = i;
    }
    this.ui.scrub.max = Math.max(0, this.end);
    this.ui.scrub.parentElement.style.setProperty('--now', this.end > 0 ? this.now / this.end : 1);
    this.ui.scrub.classList.toggle('ahead', this.future.length > 0);
    this.show(at);
  }

  /** Work out where the newest image is heading, or say why we cannot. */
  lookAhead() {
    const newest = this.frames.at(-1), usable = this.frames.filter(f => f.grid);
    this.future = []; this.why = '';
    if (!newest) return;
    const t0 = Date.parse(newest.time);
    if (newest.state === 'failed' || this.stale) { this.why = 'the newest image is missing or old'; return; }
    // On the mainland one drive can pass under several weather systems: follow the one near the car.
    const near = this.region.id === 'conus' && this.focus?.(), id = usable.map(f => f.time).join() + (near || '');
    if (this.tracked?.id !== id) {
      const found = rainMotion(usable.map(f => ({ t: Date.parse(f.time), grid: near ? this.cropTo(f.grid, near) : f.grid })), 3); // three squares a minute
      this.tracked = { id, ...found };
    }
    const { motion, why } = this.tracked;
    if (!motion) { this.why = why; return; }
    for (let lead = 10 * MIN; lead <= LIMITS.lookAhead; lead += 10 * MIN) {
      if (t0 + lead < Date.now() + 2.5 * MIN) continue;
      this.future.push({ lead, time: new Date(t0 + lead).toISOString(), dx: motion.vx * this.cell * lead / MIN, dy: -motion.vy * this.cell * lead / MIN });
    }
  }

  cropTo(grid, [w, s, e, n]) {
    const [x1] = merc(this.box[0], this.box[1]), [, y2] = merc(this.box[2], this.box[3]), [a, b] = merc(w, n), [c, d] = merc(e, s);
    return crop(grid, (a - x1) / this.cell, (y2 - b) / this.cell, (c - x1) / this.cell, (y2 - d) / this.cell);
  }

  /** The loaded area, moved by (dx, dy) map metres. */
  bounds(dx = 0, dy = 0) {
    const [w, s, e, n] = this.box, [x1, y1] = merc(w, s), [x2, y2] = merc(e, n);
    return [unmerc(x1 + dx, y1 + dy), unmerc(x2 + dx, y2 + dy)];
  }

  async load(f, [w, s, e, n]) {
    try {
      const [x1, y1] = merc(w, s), [x2, y2] = merc(e, n);
      const scale = Math.min(1 / (500 * this.stretch), 2000 / Math.max(x2 - x1, y2 - y1)); // data is ~1 km
      const q = new URLSearchParams({
        service: 'WMS', version: '1.3.0', request: 'GetMap', layers: this.region.layer, styles: '',
        format: 'image/png', transparent: 'true', crs: 'EPSG:3857', bbox: [x1, y1, x2, y2].join(),
        width: Math.round((x2 - x1) * scale), height: Math.round((y2 - y1) * scale),
        time: f.time, // only ever a published time; anything else returns a clear image
      });
      const blob = await get(`${this.region.url}?${q}`, { as: 'blob', cache: 'default', tries: 2, timeout: 10000 });
      if (!blob.type.startsWith('image/')) throw new Error('Not an image');
      f.blob = blob;
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      const { data } = g.getImageData(0, 0, c.width, c.height);
      f.state = isBlank(data) ? 'blank' : 'ok';
      f.grid = rainGrid(data, c.width, c.height, this.cell * scale);
      f.url = URL.createObjectURL(await smooth(bmp).catch(() => blob));
      f.layer = L.imageOverlay(f.url, [[s, w], [n, e]], { pane: 'radar', opacity: 0, className: 'radar-img' }).addTo(this.map);
    } catch {
      f.state = 'failed';
    }
  }

  show(i) {
    for (const f of this.frames) f.layer?.setOpacity(0); // all: a refresh may have moved them
    this.at = i;
    const est = this.future[i - this.now - 1], f = est ? this.frames.at(-1) : this.frames[i];
    // An estimate is the newest image, moved, and fainter the further ahead it goes. The dashed
    // edge moves with it: beyond that edge nothing is known.
    const at = this.box && this.bounds(est?.dx, est?.dy);
    if (at) { this.frames.at(-1)?.layer?.setBounds(at); this.outline.setBounds(at); }
    f?.layer?.setOpacity(est ? 0.7 - 0.15 * est.lead / LIMITS.lookAhead : 0.7);
    this.ui.scrub.value = i;
    this.label();
  }

  covers(lat, lon) {
    const b = this.box;
    return !!b && this.covered && lon > b[0] && lon < b[2] && lat > b[1] && lat < b[3];
  }

  /** Newest frame at one spot, give or take 1 km. null when that frame is not usable. */
  async sample(lat, lon) {
    if (!this.covers(lat, lon)) return { outside: true };
    if (!this.frames.length && this.loading) return { loading: true };
    const near = this.over(lat, lon);
    const f = this.frames.at(-1);
    if (!f?.blob || f.state === 'failed') return null;
    if (f.state === 'blank') return { time: f.time, blank: true };
    const [w, s, e, n] = this.box, [x1, y1] = merc(w, s), [x2, y2] = merc(e, n), [x, y] = merc(lon, lat);
    const bmp = await createImageBitmap(f.blob);
    const c = new OffscreenCanvas(5, 5), g = c.getContext('2d');
    g.drawImage(bmp, 2 - Math.floor((x - x1) / (x2 - x1) * bmp.width), 2 - Math.floor((y2 - y) / (y2 - y1) * bmp.height));
    return { time: f.time, echo: strongest(g.getImageData(0, 0, 5, 5).data), near };
  }

  /** Strongest rain within 2 to 4 km of a spot in the newest image, not an estimate. */
  over(lat, lon) {
    const f = this.frames.at(-1);
    if (!f?.grid || this.stale) return null;
    const [x1] = merc(this.box[0], this.box[1]), [, y2] = merc(this.box[2], this.box[3]), [x, y] = merc(lon, lat);
    return rainLater(f.grid, { vx: 0, vy: 0 }, (x - x1) / this.cell, (y2 - y) / this.cell, 0);
  }

  /** Why the newest image cannot be relied on, or null. */
  trouble() {
    const f = this.frames.at(-1), bad = text => ({ bad: true, text: `${text}, so this is the forecast alone. It may be raining.` });
    if (!this.covered) return bad('There is no radar here');
    if (!f) return this.loading ? { text: 'Checking radar…' } : bad('Radar did not load');
    if (f.state === 'failed') return bad('The newest radar image is missing');
    if (this.stale) return bad('Radar is old');
    if (f.state === 'blank') return bad('The newest radar image is empty');
    return null;
  }

  /** Estimated rain strength near a spot at a time up to two hours ahead: 0 none, null unknown. */
  expect(lat, lon, t) {
    const f = this.frames.at(-1), min = f && (t - Date.parse(f.time)) / MIN;
    if (this.until === null || t > this.until) return null;
    const [x1] = merc(this.box[0], this.box[1]), [, y2] = merc(this.box[2], this.box[3]), [x, y] = merc(lon, lat);
    return rainLater(f.grid, this.tracked.motion, (x - x1) / this.cell, (y2 - y) / this.cell, Math.max(0, min));
  }

  /** Neither the past nor a guess stays on screen by itself: go back to the newest image. */
  returnSoon() {
    clearTimeout(this.back);
    this.back = setTimeout(() => { if (!this.playing && this.frames.length) this.show(this.now); }, 20000);
  }
  latest() { this.pause(); clearTimeout(this.back); if (this.frames.length) this.show(this.now); }
  toggle() { if (this.playing) { this.pause(); this.returnSoon(); } else this.play(); }
  pause() { this.playing = false; clearTimeout(this.timer); this.button(); }
  /** From now to two hours ahead, twice, then back to now. With no look-ahead, the past hour. */
  play() {
    if (this.end < 1) return;
    this.playing = true; this.button(); clearTimeout(this.back);
    let passes = 0;
    const tick = () => {
      if (!this.playing) return;
      const start = this.future.length ? this.now : 0;
      if (this.at >= this.end) {
        if (passes === 2) { this.show(this.now); return this.pause(); }
        this.show(start);
      } else this.show(this.at + 1);
      const last = this.at >= this.end;
      if (last) passes++;
      this.timer = setTimeout(tick, last ? 1800 : this.at === start ? 900 : 500);
    };
    tick();
  }
  button() {
    this.ui.play.classList.toggle('playing', this.playing);
    this.ui.play.setAttribute('aria-label', this.playing ? 'Pause radar' : 'Play radar');
  }

  /** Words for the frame on screen, and a warning that stays put while it animates. */
  label() {
    const { time, note, warn, scrub, play, key } = this.ui;
    const now = Date.now(), newest = this.frames.at(-1);
    const est = this.future[this.at - this.now - 1], f = est ? newest : this.frames[this.at];
    scrub.disabled = play.disabled = this.end < 1;
    if (!this.loading) this.said = this.why; // hold the last reason during a refresh, so the page does not jump
    const said = this.said;
    const say = this.cold ? wintry : x => x;
    key.textContent = est ? 'Estimate only. New showers can still form.'
      : say(f && f === newest && said ? `${KEY} No look-ahead: ${said}.` : KEY) + (this.cold ? SNOW : '');
    time.classList.toggle('est', !!est);
    let w = '';
    if (!this.covered) {
      time.textContent = 'No radar here'; note.textContent = '';
      w = 'This app has no radar for this area. Rain there is not shown.';
    } else if (!f) {
      time.textContent = this.loading ? 'Loading radar…' : 'No radar'; note.textContent = '';
      if (this.loading && Date.now() - this.since > 5500) w = 'Radar is still loading. The map cannot show whether it is raining yet.';
      if (!this.loading) w = 'Radar did not load. The map cannot show whether it is raining.';
    } else {
      const t = Date.parse((est || f).time);
      const at = clock(t, ...(this.zone || [this.region?.tz]));
      // The bold words are never a bare time: next to a phone's clock that reads as a slow clock.
      [time.textContent, note.textContent] = est ? [`In ${soon(t - now)}`, `Estimate, ${at}`]
        : f.state === 'failed' ? ['Image missing', at] : f.state === 'blank' ? ['Empty image', at]
          : f !== newest ? ['Past radar', `${ago(now - t)}, ${at}`]
            : [this.stale ? 'Old radar' : 'Latest radar', `${ago(now - t)}, ${at}`];
      const age = now - Date.parse(newest.time);
      const gaps = this.frames.filter(x => x.state === 'failed').length;
      if (this.frames.every(x => x.state === 'failed')) w = 'No radar images loaded. The map cannot show whether it is raining.';
      else if (age > LIMITS.radarStale) w = `Old radar: the newest image is from ${ago(age)}.`;
      else if (newest.state === 'failed') w = 'The newest radar image did not load.';
      else if (newest.state === 'blank') w = 'The newest radar image is empty. That can mean no rain or no data.';
      else if (gaps) w = `${gaps} of ${this.frames.length} radar images did not load.`;
      if (this.failed) w = `${w || `Showing radar from ${ago(age)}.`} Could not get newer images.`;
    }
    time.classList.toggle('bad', !!f && (f.state !== 'ok' || this.stale));
    time.classList.toggle('old', !!newest && this.stale); // frames the map in amber
    warn.textContent = say(w); warn.hidden = !w;
    this.ahead = est ? Date.parse(est.time) : null;
    this.onshow?.(this.ahead);
  }
}
