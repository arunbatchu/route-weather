// Names the offline cache after a hash of the files in it.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const root = new URL('../', import.meta.url), sw = new URL('sw.js', root);
export function stamp() {
  const src = readFileSync(sw, 'utf8'), h = createHash('sha256');
  for (const [, f] of /SHELL = \[([\s\S]*?)\]/.exec(src)[1].matchAll(/'([^']+)'/g)) h.update(readFileSync(new URL(f === './' ? 'index.html' : f, root)));
  const name = `route-rain-${h.digest('hex').slice(0, 12)}`;
  return { src, name, current: /route-rain-[0-9a-f]{12}/.exec(src)[0] };
}
if (process.argv[2] === 'write') { const s = stamp(); writeFileSync(sw, s.src.replace(s.current, s.name)); console.log(s.name); }
