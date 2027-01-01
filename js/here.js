import { CONFIG, LIMITS, MIN } from './config.js';
import { rainAt, nextHours, whyStale, ago, clock, moment, metres, fallAt, fallWord, wintry, coldMonth, radarFor, FALL, rank } from './lib.js';
import { cachedEntry, fetchEntry } from './forecast.js';

const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls && { className: cls }, text != null && { textContent: text });

const toFix = ({ coords: c, timestamp }) => ({
  lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, at: Math.min(timestamp, Date.now()), // GPS and phone clocks can differ
  moving: c.speed > 3,
  heading: c.speed > 3 && Number.isFinite(c.heading) ? Math.round(c.heading) % 360 : null, // only trustworthy when moving
});
const toError = e => Object.assign(new Error(e.code === 1
  ? 'Location is blocked for this app. Allow it in Chrome’s site settings, then try again.'
  : 'Your phone could not find its location. Try again, or type a place.'), { denied: e.code === 1 });

/** One GPS fix. Only ever called from a tap. */
export function locate(maximumAge = 5000) {
  return new Promise((ok, no) => {
    if (!navigator.geolocation) return no(new Error('This browser cannot share your location.'));
    navigator.geolocation.getCurrentPosition(p => ok(toFix(p)), e => no(toError(e)), { enableHighAccuracy: true, timeout: 15000, maximumAge });
  });
}

/** Live position until the returned function is called. */
export function watch(onFix, onError) {
  const id = navigator.geolocation?.watchPosition(p => onFix(toFix(p)), e => onError(toError(e)), { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  return () => navigator.geolocation?.clearWatch(id);
}

export const accuracyText = m => m >= 1000 ? `${Math.round(m / 1000)} km` : `${Math.max(5, Math.round(m / 5) * 5)} m`;

/** The "Weather here" card: this hour's forecast plus what radar shows overhead. */
export class Here {
  constructor(map, radar, ui) {
    Object.assign(this, { map, radar, ui, spot: null, entry: null, run: 0 });
    map.createPane('car').style.zIndex = 650; // above the rain-chance pins
    map.getPane('car').style.pointerEvents = 'none';
    this.dot = L.layerGroup().addTo(map);
    ui.close.onclick = () => this.close();
    ui.speak.hidden = !('speechSynthesis' in window);
    ui.speak.onclick = () => this.say();
  }

  say() {
    if (!this.spot || !this.spoken || !('speechSynthesis' in window)) return;
    speechSynthesis.cancel();
    speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(this.spoken), { lang: 'en-US' }));
  }

  /** While following a drive: keep the card on the car, refetching every couple of miles. */
  move(spot) {
    this.mark(spot);
    if (!this.spot) return;
    this.spot = spot;
    if (metres([this.base.lon, this.base.lat], [spot.lon, spot.lat]) > 3000) this.open(spot); else this.render();
  }

  mark(spot, lost = false) {
    const at = [spot.lat, spot.lon], color = lost ? '#75808a' : '#1a73e8';
    this.dot.clearLayers();
    L.circle(at, { radius: spot.accuracy, color, weight: 1, fillOpacity: .12, interactive: false }).addTo(this.dot);
    L.circleMarker(at, { pane: 'car', radius: 10, color: '#fff', weight: 3, fillColor: color, fillOpacity: 1, interactive: false }).addTo(this.dot);
  }

  async open(spot) {
    const before = this.spot && this.entry?.forecast ? { entry: this.entry, base: this.entry.origin || this.base } : null;
    this.spot = this.base = spot;
    this.before = before;
    this.mark(spot);
    this.entry = cachedEntry(spot);
    this.ui.card.hidden = false;
    this.render();
    await this.refresh();
  }

  close() {
    this.reveal = false; this.aloud = 0;
    this.spot = null; this.ui.card.hidden = true;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
  }

  async refresh() {
    const base = this.base;
    if (!this.spot) return;
    this.tried = Date.now();
    const entry = await fetchEntry(base, this.entry);
    if (this.spot && base === this.base) {
      const far = this.before && metres([this.before.base.lon, this.before.base.lat], [base.lon, base.lat]);
      // No signal: a forecast from a few miles back beats none, if it says so.
      this.entry = !entry.forecast && this.before && far < 15000 
        // Only the forecast is borrowed. The grid stays this place's own, so a retry asks about here.
        ? { forecast: this.before.entry.forecast, fetched: this.before.entry.fetched, grid: entry.grid, error: entry.error, back: far, origin: this.before.base }
        : entry; await this.render(); }
  }

  /** Called every few seconds while the page is open. */
  tick() {
    if (!this.spot) return;
    if (Date.now() - this.tried > (this.entry.error ? 2 : 20) * MIN) this.refresh(); else this.render();
  }

  /** What would be falling here now. */
  kind(now) { return fallAt(this.entry, now, !!radarFor(CONFIG.radars, this.spot)?.cold && coldMonth(now)); }

  async radarLine(now) {
    const word = s => fallWord(s, this.kind(now)).toLowerCase();
    const r = await this.radar.sample(this.spot.lat, this.spot.lon);
    if (!r) return { bad: true, text: 'Radar did not load, so it may be raining.' };
    if (r.loading) return { loading: true, text: 'Checking radar…' };
    const own = radarFor(CONFIG.radars, this.spot);
    if (r.outside && own && own !== this.radar.region) return { bad: true, text: 'The radar map is on your route, not here. Tap Weather here to check this spot.' };
    if (r.outside) return { bad: true, text: 'Radar does not cover this spot.' };
    const t = Date.parse(r.time), when = `${moment(t, this.entry.grid?.tz, now)}, ${ago(now - t)}`;
    if (now - t > LIMITS.radarStale) return { bad: true, text: `Radar is old (${when}), so it cannot say if it is raining now.` };
    if (r.blank) return { bad: true, text: 'The radar image is empty, so it may be raining.' };
    if (this.spot.accuracy > 1000) return { bad: true, text: 'Your location is too rough to say what radar shows over you.' };
    if (now - this.spot.at > 5 * MIN) {
      return { bad: true, text: `Radar shows ${r.echo ? word(r.echo) : `no ${FALL[this.kind(now)].noun}`} where you were, not where you are now (${when}).` };
    }
    // The answer above looks this far round the car too: the two must not seem to disagree.
    const near = rank(r.near) > rank(r.echo) ? `${word(r.near)} within about 3 miles` : '';
    return r.echo
      ? { text: `Radar shows ${word(r.echo)} over or beside you${near && `, and ${near}`} (${when}).` }
      : { text: `Radar shows no rain over you${near && `, but ${near}`} (${when}). It can miss light or low showers.` };
  }

  async render() {
    const run = ++this.run, now = Date.now(), { spot, entry } = this;
    const radar = await this.radarLine(now);
    if (run !== this.run || !this.spot) return; // a newer render has started, or the card was closed
    const r = rainAt(entry, now, now), kind = this.kind(now);
    if (kind !== 'rain') radar.text = wintry(radar.text);
    const head = r.kind === 'loading' ? 'Getting the forecast…' : r.pop === null ? `${kind === 'rain' ? 'Rain chance' : `Chance of ${FALL[kind].noun}`} unknown right now` : `${r.pop}% chance of ${FALL[kind].noun} this hour`;
    const sky = [r.text, r.temp].filter(Boolean).join(', ');
    const next = nextHours(entry, now, 3);
    const old = now - spot.at > 5 * MIN;
    const doubt = old || spot.accuracy > 1000;
    const where = `${old ? 'This is for where you were' : 'Your location'} at ${moment(spot.at, entry.grid?.tz, now)}, accurate to ${accuracyText(spot.accuracy)}.`;
    const place = el('p', doubt ? 'why' : 'fine', where + (old ? ' Tap Weather here to update.' : ''));
    const borrowed = entry.back && `${entry.error}. This forecast is for ${Math.max(1, Math.round(entry.back / 1609))} mi from here.`;
    const hour = h => clock(h.s, entry.grid?.tz).replace(':00', '');
    const oldNext = whyStale(entry, now) ? ' (old forecast)' : '';
    this.ui.body.replaceChildren(
      ...(doubt ? [place] : []), // a doubtful position comes before the weather for it
      el('strong', '', head),
      ...(sky ? [el('p', '', sky)] : []),
      ...(entry.back ? [el('p', 'why', borrowed)] : []),
      ...(r.why ? [el('p', 'why', `${r.why}.`)] : []),
      el('p', radar.bad ? 'why' : '', radar.text),
      ...(next.length ? [el('p', '', `Next${oldNext}: ${next.map(h => `${hour(h)} ${h.pop === null ? '?' : `${h.pop}%`}`).join(' · ')}`)] : []),
      ...(doubt ? [] : [place]),
    );
    this.spoken = [doubt && where.replace(/\.$/, ''), borrowed && borrowed.replace(/ mi from here\.$/, ' miles from here'), head, sky.replace(/°F/, ' degrees'), r.why, radar.text.replace(/[()]/g, ', '),
      next.length && `Next hours${oldNext}: ${next.map(h => `${hour(h)}, ${h.pop === null ? 'unknown' : `${h.pop} percent`}`).join('; ')}`].filter(Boolean).join('. ');
    if (this.reveal) this.ui.card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    if (r.kind === 'loading') return; // wait: it grows, and there is nothing to say yet
    this.reveal = false;
    // Said once, so wait for radar too, but not for ever.
    if (!this.aloud || (radar.loading && now - this.aloud < 15000)) return;
    if (radar.loading) this.spoken = this.spoken.replace(radar.text, kind === 'rain' ? 'Radar has not loaded, so it may be raining' : 'Radar has not loaded, so it may be raining or snowing');
    this.aloud = 0; this.say();
  }
}
