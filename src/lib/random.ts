/** Deterministic PRNG (mulberry32) so seeds and tests are reproducible. */
export type Rng = ReturnType<typeof createRng>;

export function createRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => Math.floor(next() * (max - min + 1)) + min;
  return {
    next,
    int,
    chance: (p: number) => next() < p,
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)],
    weighted<T>(items: readonly T[], weight: (t: T) => number): T {
      let total = 0;
      for (const i of items) total += weight(i);
      let r = next() * total;
      for (const i of items) {
        r -= weight(i);
        if (r <= 0) return i;
      }
      return items[items.length - 1];
    },
    poisson(lambda: number): number {
      if (lambda <= 0) return 0;
      const L = Math.exp(-lambda);
      let k = 0;
      let p = 1;
      do {
        k++;
        p *= next();
      } while (p > L && k < 50);
      return k - 1;
    },
    shuffle<T>(arr: readonly T[]): T[] {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
      }
      return out;
    },
    uuid(): string {
      const h = (n: number) => Math.floor(next() * 16 ** n).toString(16).padStart(n, "0");
      return `${h(8)}-${h(4)}-4${h(3)}-${"89ab"[int(0, 3)]}${h(3)}-${h(12)}`;
    },
  };
}
