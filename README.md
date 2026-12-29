# Route Rain

Radar and hourly rain chance along a drive. A static page that installs on a phone.
No backend, no keys, no build step.

## Put it on GitHub Pages

1. Push this folder to a repository. On a free GitHub plan it must be public.
2. Settings → Pages → Deploy from a branch → `main`, `/ (root)`.
3. Open the address in Chrome on the phone, then menu → Add to Home screen → Install.

## Run and test

```bash
npm start              # http://localhost:8080
npm test               # logic, against recorded responses
npm run test:browser   # Pixel-size browser, breaking one service at a time (needs Playwright)
```

## How it avoids implying "dry"

| What the service does | What the app does |
| --- | --- |
| NOAA radar answers a missing frame with HTTP 200 and a fully clear image | Requests only times on the published list, checks the pixels, labels clear frames "empty frame" |
| NOAA radar substitutes the nearest frame for a time it lacks | Same: never asks for an unlisted time |
| Radar cannot tell "no rain" from "no coverage" | Says so under the map |
| NWS sends 502 errors that browsers may cache for up to 24 hours | Retries skip the browser cache |
| NWS rain chance can be null | Shows "?", never 0% |
| OSRM reports success after moving an endpoint across an ocean | Rejects endpoints moved more than 2 km |

Limits are in `js/config.js`: radar is old after 10 minutes, a forecast after 12 hours since
NWS issued it or 1 hour since this phone last checked it.

## Your location

Used only after a tap on **Weather here**, **Follow drive** or **Use my location**. The app then
keeps that up to date while it is open: the weather card, a route that starts from you, and following
a drive along the open route without a tap, unless you pressed **Stop following**.
Following works while the app is on screen (it keeps the screen on) and nothing is shared
with other people. The phone keeps the last route, including its starting point.

After changing any app file run `npm run stamp`, or installed phones keep the old version.
`npm test` fails if you forget.

## Services

All are free and shared; each address is in `js/config.js`.

- **Place search: Nominatim.** Read the [usage policy](https://operations.osmfoundation.org/policies/nominatim/)
  before sharing this app. At most 1 request a second across *all* users, no search-as-you-type,
  attribution required, moderate use only. The app searches only on submit and keeps the answers.
  For more than a few users, switch provider.
- **Map: OpenStreetMap tiles.** [Policy](https://operations.osmfoundation.org/policies/tiles/): no prefetching or offline download.
- **Routes: OSRM demo server.** Light use, no uptime promise. Drive times ignore traffic.
- **Forecast: api.weather.gov.** US and territories only.
- **Radar: NOAA MRMS**, `carib_bref_qcd` for Puerto Rico and the Virgin Islands, `conus_bref_qcd` for the mainland.
  Alaska, Hawaii and Guam get forecasts but no radar.

What you type goes to Nominatim, the route's ends to OSRM, and points along it to NWS.
Your coordinates go to OSRM and NWS when you use your location, and map tiles show OpenStreetMap the area you view.
The app itself keeps the last route and forecasts on the phone only.

Leaflet 1.9.4 is bundled under its BSD licence (`vendor/leaflet/LICENSE`).

## Radar look-ahead

NOAA publishes no future radar for Puerto Rico, so the two hours after "now" are worked out on
the phone: `rainMotion` finds the one movement that best explains the last ~36 minutes, and the
newest image is slid along it. It cannot foresee showers forming, growing or dying. It is always
labelled **Estimate**, fades with distance, never feeds the "Weather here" card, and is refused
when the newest image is old, missing or empty, when there is too little rain to track, or when
the movement is unclear.

With a route open, the look-ahead also marks where the car should be at that time, and says in words
when the drive meets estimated rain (any echo within about 3 km, checked for each minute). Neither
is shown when the car cannot be placed on the route.

Scored on archived San Juan composites (Iowa Environmental Mesonet, 5 days in December 2026,
about 200 starts, rain of 15 dBZ or more over the island, a hit is rain within about 5 km):

| Ahead | Shown rain that came true | Real rain that was shown |
| --- | --- | --- |
| 30 min | 90% | 91% |
| 1 h | 78% | 79% |
| 2 h | 65% | 66% |

Guessing scores about 35%. December trade-wind showers move steadily; summer afternoon storms
have not been tested and are likely to score worse.

### Mainland

Built for and tried on drives in Minnesota, Michigan, Ohio and Pennsylvania. One drive can pass
under several weather systems, so movement is worked out only from the area around the next two
hours of driving. Scored on six days of 2026 (IEM `uscomp` n0q, the area around eight cities from
Minneapolis to Philadelphia, rain of 15 dBZ or more, "shown" meaning within one 2 km square of the
estimate as in the app, a hit is rain within about 5 km):

| Ahead | Jun–Aug: came true / was shown | Dec–Feb: came true / was shown |
| --- | --- | --- |
| 30 min | 83% / 85% | 88% / 87% |
| 1 h | 72% / 70% | 82% / 78% |
| 2 h | 60% / 49% | 74% / 65% |

Guessing scores about 13% in summer and 35% in winter. That is three days per season, so rough. In
30% of summer and 18% of winter starts there was too little rain, or its movement was unclear, so no
estimate was made. (The Puerto Rico table above counts only the exact square, which scores higher.)

Radar cannot tell rain from snow. The app says "rain or snow" or "snow or ice" from the forecast's
words and temperature (32°F or less, or 33 to 39), and "rain or snow" in the cold months when there
is no forecast. Snow is never called light: pale colours can be heavy snow. Freezing fog, sleet,
freezing rain and wintry mix are always mentioned, whatever the rain chance.

### How heavy

Strength comes from the radar colour. NOAA's legend image is numbered, and 12 of its frames
compared pixel by pixel with the same moments in the Iowa archive agreed within about 2 dBZ.
Moderate starts at 28 dBZ, heavy at 35 (yellow-olive and up). A colour that is not on
the scale is just "rain", unless stronger rain is right beside it.

"Light", "moderate" and "heavy" are said only for the newest image. Ahead of time the app says
only "heavy rain possible" (within 30 minutes) or "may be heavy" (within an hour). On the archived
days, rain shown as heavy was heavy within about 3 km 58% of the time at 15 minutes, 44% at 30 and
30% at an hour, against 5% by chance; 29% of the heavy rain that fell had looked light 30 minutes
before, which is why "light" is never forecast.

When the app cannot tell how rain is moving (one small storm is too little to track), it still
checks the newest image along the whole road and says what is there now and how far away.
