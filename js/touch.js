/**
 * Makes a range input safe on a scrolling page: a touch counts only if it starts on the
 * handle, and is undone if it turns into a scroll. Mouse and keys always work.
 */
export function handleOnly(input, apply) {
  let ok = true, before = 0, moved = false;
  input.addEventListener('pointerdown', e => {
    const r = input.getBoundingClientRect(), x = r.left + 12 + (r.width - 24) * input.value / (input.max || 1);
    ok = e.pointerType === 'mouse' || Math.abs(e.clientX - x) < 32;
    before = +input.value; moved = false;
  });
  input.addEventListener('pointercancel', () => { if (moved) apply(before); ok = false; });
  input.addEventListener('keydown', () => { ok = true; });
  input.addEventListener('input', () => {
    if (!ok) { input.value = before; return; }
    moved = true; apply(+input.value);
  });
}
