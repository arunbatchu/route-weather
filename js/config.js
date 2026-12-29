// Every outside service lives here, so any of them can be switched in one edit.
export const CONFIG = {
  tiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  geocoder: 'https://nominatim.openstreetmap.org/search',
  router: 'https://router.project-osrm.org/route/v1/driving/',
  nws: 'https://api.weather.gov',
  // extent: what NOAA publishes, [west, south, east, north]. pad: degrees loaded beyond the view,
  // so rain can move in from outside it (mainland weather moves faster). cold: it can snow here.
  radars: [
    { id: 'conus', url: 'https://opengeo.ncep.noaa.gov/geoserver/conus/ows', layer: 'conus_bref_qcd', extent: [-130, 23, -60, 50], pad: 1.6, cold: true },
    { id: 'carib', url: 'https://opengeo.ncep.noaa.gov/geoserver/carib/ows', layer: 'carib_bref_qcd', extent: [-90, 10, -60, 23], pad: 1, tz: 'America/Puerto_Rico' },
  ],
  // Where the app opens, and searches first, until it has been used somewhere else.
  homeBox: [-68, 17.6, -64.5, 18.7],
  homeView: [[17.85, -67.35], [18.6, -65.5]],
};
export const MIN = 60e3, HOUR = 3600e3;
export const LIMITS = {
  radarStale: 10 * MIN,       // frames normally arrive every ~2 min, ~3 min late
  lookAhead: 120 * MIN,       // about 2 in 3 right at 2 h (see README); do not extend untested
  heavySoon: 30 * MIN,        // heavy rain moved ahead was heavy 44% of the time at 30 min, 30% at 1 h
  heavyLater: 60 * MIN,
  forecastIssued: 12 * HOUR,  // NWS has not updated the forecast in this long
  forecastFetched: 1 * HOUR,  // this phone has not managed to re-check in this long
  scan: 180 * MIN,            // without an estimate: how far along the drive to look for rain now
  cacheKeep: 24 * HOUR,
  snapMeters: 2000,           // router moved the start/end further than this: reject
};
