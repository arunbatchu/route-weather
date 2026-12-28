import { CONFIG, LIMITS, MIN } from './config.js';
import { radarTimes, chooseFrames, isBlank, merc, ago, clock } from './lib.js';
import { get, pool } from './net.js';
import { handleOnly } from './touch.js';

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
 */
export class Radar {
  constructor(map, ui) {
    this.map = map; this.ui = ui;
    this.frames = []; this.at = -1; this.playing = false;
    this.failed = false; this.loading = false; this.covered = true;
    map.createPane('radar').style.zIndex = 350;
    this.outline = L.rectangle([[0, 0], [0, 0]], { color: '#5b6b7a', weight: 1.5, dashArray: '5 6', fill: false, interactive: false });
    ui.play.onclick = () => this.toggle();
    handleOnly(ui.scrub, i => { this.pause(); this.show(i); this.returnSoon(); });
  }

  /** Area to load: [west, south, east, north], clipped to what the layer publishes. */
  setArea([w, s, e, n]) {
    const x = CONFIG.radarExtent;
    const box = [Math.max(w, x[0]), Math.max(s, x[1]), Math.min(e, x[2]), Math.min(n, x[3])];
    this.covered = box[0] < box[2] && box[1] < box[3];
    this.box = box;
    this.run = {}; this.loading = false; // disown any refresh of the old area
    this.clear();
    if (!this.covered) { this.pause(); this.outline.remove(); this.label(); return Promise.resolve(); }
    this.outline.setBounds([[box[1], box[0]], [box[3], box[2]]]).addTo(this.map);
    return this.refresh();
  }

  clear() {
    for (const f of this.frames) this.drop(f);
    this.frames = []; this.at = -1;
  }
  drop(f) { f.layer?.remove(); if (f.url) URL.revokeObjectURL(f.url); }

  async refresh() {
    if (!this.covered || !this.box) return;
    const box = this.box, run = this.run = {};
    this.loading = true; this.since = Date.now(); this.label();
    setTimeout(() => this.label(), 6000);
    try {
      const xml = await get(`${CONFIG.radar}?service=WMS&version=1.3.0&request=GetCapabilities`, { as: 'text' });
      const times = chooseFrames(radarTimes(xml, CONFIG.radarLayer));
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

  /** Swap in a new list, staying on the newest frame or on the one being looked at. */
  commit(next) {
    const wasLast = this.at < 0 || this.at === this.frames.length - 1;
    const showing = this.frames[this.at]?.time;
    for (const f of this.frames) if (!next.includes(f)) this.drop(f);
    this.frames = next;
    this.ui.scrub.max = Math.max(0, next.length - 1);
    const same = next.findIndex(f => f.time === showing);
    this.show(wasLast || same < 0 ? next.length - 1 : same);
  }

  async load(f, [w, s, e, n]) {
    try {
      const [x1, y1] = merc(w, s), [x2, y2] = merc(e, n);
      const scale = Math.min(1 / 500, 1400 / Math.max(x2 - x1, y2 - y1)); // data is ~1 km
      const q = new URLSearchParams({
        service: 'WMS', version: '1.3.0', request: 'GetMap', layers: CONFIG.radarLayer, styles: '',
        format: 'image/png', transparent: 'true', crs: 'EPSG:3857', bbox: [x1, y1, x2, y2].join(),
        width: Math.round((x2 - x1) * scale), height: Math.round((y2 - y1) * scale),
        time: f.time, // only ever a published time; anything else returns a clear image
      });
      const blob = await get(`${CONFIG.radar}?${q}`, { as: 'blob', cache: 'default', tries: 2, timeout: 10000 });
      if (!blob.type.startsWith('image/')) throw new Error('Not an image');
      f.blob = blob;
      const bmp = await createImageBitmap(blob);
      const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(bmp, 0, 0);
      f.state = isBlank(g.getImageData(0, 0, c.width, c.height).data) ? 'blank' : 'ok';
      f.url = URL.createObjectURL(await smooth(bmp).catch(() => blob));
      f.layer = L.imageOverlay(f.url, [[s, w], [n, e]], { pane: 'radar', opacity: 0, className: 'radar-img' }).addTo(this.map);
    } catch {
      f.state = 'failed';
    }
  }

  show(i) {
    for (const f of this.frames) f.layer?.setOpacity(0); // all: a refresh may have moved them
    this.at = i;
    this.frames[i]?.layer?.setOpacity(0.7);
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
    const f = this.frames.at(-1);
    if (!f?.blob || f.state === 'failed') return null;
    if (f.state === 'blank') return { time: f.time, blank: true };
    const [w, s, e, n] = this.box, [x1, y1] = merc(w, s), [x2, y2] = merc(e, n), [x, y] = merc(lon, lat);
    const bmp = await createImageBitmap(f.blob);
    const c = new OffscreenCanvas(5, 5), g = c.getContext('2d');
    g.drawImage(bmp, 2 - Math.floor((x - x1) / (x2 - x1) * bmp.width), 2 - Math.floor((y2 - y) / (y2 - y1) * bmp.height));
    return { time: f.time, echo: !isBlank(g.getImageData(0, 0, 5, 5).data) };
  }

  /** The past never stays on screen by itself: go back to the newest image. */
  returnSoon() {
    clearTimeout(this.back);
    this.back = setTimeout(() => { if (!this.playing && this.frames.length) this.show(this.frames.length - 1); }, 20000);
  }
  toggle() { if (this.playing) { this.pause(); this.returnSoon(); } else this.play(); }
  pause() { this.playing = false; clearTimeout(this.timer); this.button(); }
  play() {
    if (this.frames.length < 2) return;
    this.playing = true; this.button(); clearTimeout(this.back);
    let passes = 0;
    const tick = () => {
      if (!this.playing) return;
      if (this.frames.length) this.show((this.at + 1) % this.frames.length);
      if (this.at === this.frames.length - 1 && ++passes === 2) return this.pause(); // ends on the newest
      this.timer = setTimeout(tick, this.at === this.frames.length - 1 ? 1800 : 450);
    };
    tick();
  }
  button() {
    this.ui.play.classList.toggle('playing', this.playing);
    this.ui.play.setAttribute('aria-label', this.playing ? 'Pause radar' : 'Play radar');
  }

  /** Words for the frame on screen, and a warning that stays put while it animates. */
  label() {
    const { time, note, warn, scrub, play } = this.ui;
    const now = Date.now(), f = this.frames[this.at], newest = this.frames.at(-1);
    scrub.disabled = play.disabled = this.frames.length < 2;
    let w = '';
    if (!this.covered) {
      time.textContent = 'No radar here'; note.textContent = '';
      w = 'This area is outside the Caribbean radar layer. Rain there is not shown.';
    } else if (!f) {
      time.textContent = this.loading ? 'Loading radar…' : 'No radar'; note.textContent = '';
      if (this.loading && Date.now() - this.since > 5500) w = 'Radar is still loading. The map cannot show whether it is raining yet.';
      if (!this.loading) w = 'Radar did not load. The map cannot show whether it is raining.';
    } else {
      const t = Date.parse(f.time);
      time.textContent = clock(t, CONFIG.homeTz, { zone: true });
      note.textContent = f.state === 'failed' ? 'frame missing' : f.state === 'blank' ? 'empty frame' : `${f === newest ? 'Latest' : 'Past'}, ${ago(now - t)}`;
      const age = now - Date.parse(newest.time);
      const gaps = this.frames.filter(x => x.state === 'failed').length;
      if (this.frames.every(x => x.state === 'failed')) w = 'No radar images loaded. The map cannot show whether it is raining.';
      else if (age > LIMITS.radarStale) w = `Old radar: the newest image is from ${ago(age)}.`;
      else if (newest.state === 'failed') w = 'The newest radar image did not load.';
      else if (newest.state === 'blank') w = 'The newest radar image is empty. That can mean no rain or no data.';
      else if (gaps) w = `${gaps} of ${this.frames.length} radar images did not load.`;
      if (this.failed) w = `${w || `Showing radar from ${ago(age)}.`} Could not get newer images.`;
    }
    time.classList.toggle('bad', !!f && f.state !== 'ok');
    warn.textContent = w; warn.hidden = !w;
  }
}
