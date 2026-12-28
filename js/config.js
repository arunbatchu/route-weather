// Every outside service lives here, so any of them can be switched in one edit.
export const CONFIG = {
  tiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  geocoder: 'https://nominatim.openstreetmap.org/search',
  router: 'https://router.project-osrm.org/route/v1/driving/',
  nws: 'https://api.weather.gov',
  radar: 'https://opengeo.ncep.noaa.gov/geoserver/carib/ows',
  radarLayer: 'carib_bref_qcd',
  // Published extent of the Caribbean layer: [west, south, east, north]
  radarExtent: [-90, 10, -60, 25],
  radarPad: 1, // degrees loaded beyond the view, so rain can move in from outside it
  // Searched first; the rest of the US only if nothing matches here.
  homeBox: [-68, 17.6, -64.5, 18.7],
  homeView: [[17.85, -67.35], [18.6, -65.5]],
  homeTz: 'America/Puerto_Rico',
};
export const MIN = 60e3, HOUR = 3600e3;
export const LIMITS = {
  radarStale: 10 * MIN,       // frames normally arrive every ~2 min, ~3 min late
  lookAhead: 120 * MIN,       // about 2 in 3 right at 2 h (see README); do not extend untested
  heavySoon: 30 * MIN,        // heavy rain moved ahead was heavy 44% of the time at 30 min, 30% at 1 h
  heavyLater: 60 * MIN,
  forecastIssued: 12 * HOUR,  // NWS has not updated the forecast in this long
  forecastFetched: 1 * HOUR,  // this phone has not managed to re-check in this long
  cacheKeep: 24 * HOUR,
  snapMeters: 2000,           // router moved the start/end further than this: reject
};
