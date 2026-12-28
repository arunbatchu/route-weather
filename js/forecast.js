import { CONFIG, LIMITS } from './config.js';
import { trimForecast } from './lib.js';
import { get, store } from './net.js';

const pointKey = p => `${+p.lat.toFixed(4)},${+p.lon.toFixed(4)}`; // NWS wants 4 decimals, no trailing zeros

/** What this phone already has for a point, however old; rainAt() judges the age. */
export function cachedEntry(p) {
  const grid = (store.get('grids') || {})[pointKey(p)];
  const hit = grid && (store.get('forecasts') || {})[grid.url];
  return hit && Date.now() - hit.fetched < LIMITS.cacheKeep ? { ...hit, grid } : { loading: true, grid };
}

/**
 * Fresh entry for a point. Never throws: on failure the old entry comes back with an
 * error, so any saved forecast stays and ages into "stale".
 * `hourly` lets neighbouring points share one forecast request.
 */
export async function fetchEntry(p, old, hourly = new Map()) {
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
    const all = Object.entries(store.get('forecasts') || {}).filter(([k, v]) => k !== grid.url && fetched - v.fetched < LIMITS.cacheKeep).slice(-40);
    store.set('forecasts', Object.fromEntries([...all, [grid.url, { forecast, fetched }]]));
    return { grid, forecast, fetched };
  } catch (e) {
    const error = e.status === 404 ? 'NWS does not forecast this place' : navigator.onLine ? 'NWS did not answer' : 'You are offline';
    return { ...old, grid, loading: false, error };
  }
}
