/** Returns a copy of `list` with the item at `from` moved to `to` (both clamped). Same array back if nothing moves. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const n = list.length;
  if (from < 0 || from >= n) return list as T[];
  const dest = Math.max(0, Math.min(n - 1, to));
  if (dest === from) return list as T[];
  const out = list.slice();
  const [item] = out.splice(from, 1);
  out.splice(dest, 0, item!);
  return out;
}
