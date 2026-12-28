const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Fetch with a deadline and retries. Retries skip the browser cache: NWS sends its
 * 502 pages with max-age up to 24 h, so a brief outage would otherwise stick all day.
 */
export async function get(url, { as = 'json', tries = 3, timeout = 15000, cache = 'no-cache', okStatus = [] } = {}) {
  let err;
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(1000 * 2 ** i);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(url, { cache: i ? 'reload' : cache, signal: ctl.signal });
      if (!res.ok && !okStatus.includes(res.status)) {
        err = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        if (res.status >= 400 && res.status < 500 && res.status !== 429) break;
        continue;
      }
      return await res[as]();
    } catch (e) {
      err = e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw err;
}

/** Runs jobs a few at a time. */
export async function pool(items, size, job) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) await job(queue.shift());
  }));
}

export const store = {
  // Named for this app: every site on the same github.io address shares this storage.
  // Reads fall back to the unprefixed names the first versions used.
  get(k) {
    try { return JSON.parse(localStorage.getItem(`route-rain:${k}`) ?? localStorage.getItem(k)); } catch { return null; }
  },
  set(k, v) {
    const key = `route-rain:${k}`, text = JSON.stringify(v);
    try { localStorage.setItem(key, text); } catch {
      // Full: give up saved forecasts first. If it still fails, forget the old value
      // rather than bring it back later as if it were current.
      try {
        if (k !== 'forecasts') { localStorage.removeItem('route-rain:forecasts'); localStorage.removeItem('forecasts'); }
        localStorage.setItem(key, text);
      } catch { try { localStorage.setItem(key, 'null'); } catch { /* blocked: run without */ } }
    }
  },
};
