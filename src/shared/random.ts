/**
 * A seeded pseudo-random generator, so every random choice BackfillLab makes
 * (which commits to interrupt, which workload statement to run) can be
 * reproduced from the run's seed.
 */
export interface Random {
  /** A number in [0, 1). */
  next(): number;
  /** An integer in [min, max], both inclusive. */
  integer(min: number, max: number): number;
  /** A new array with the same items in random order. */
  shuffle<T>(items: readonly T[]): T[];
  /**
   * A generator derived from this one, for an independent named stream.
   * Derivation consumes one output of the parent, so call forks in a fixed
   * order before concurrent work starts.
   */
  fork(label: string): Random;
}

/** Largest seed accepted on the command line. */
export const MAX_SEED = 2 ** 32 - 1;

/**
 * Creates a generator from a seed and a stream name. The same seed with
 * different stream names gives independent sequences, so adding a random
 * choice in one place does not shift every other one.
 */
export function createRandom(seed: number, stream = ""): Random {
  const [a, b, c, d] = hash(`${seed}:${stream}`);
  const next = sfc32(a, b, c, d);
  // Discard the first outputs, which correlate with the seed.
  for (let index = 0; index < 12; index += 1) {
    next();
  }
  const random: Random = {
    next,
    integer(min, max) {
      return min + Math.floor(next() * (max - min + 1));
    },
    shuffle(items) {
      const shuffled = [...items];
      for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const other = random.integer(0, index);
        const item = shuffled[index] as (typeof shuffled)[number];
        shuffled[index] = shuffled[other] as (typeof shuffled)[number];
        shuffled[other] = item;
      }
      return shuffled;
    },
    fork(label) {
      return createRandom(random.integer(0, MAX_SEED), label);
    },
  };
  return random;
}

/** Parses a seed given on the command line; undefined when it is not one. */
export function parseSeed(text: string): number | undefined {
  if (!/^\d{1,10}$/.test(text)) {
    return undefined;
  }
  const seed = Number(text);
  return seed <= MAX_SEED ? seed : undefined;
}

/** sfc32: small, fast and statistically sound for this purpose. */
function sfc32(a: number, b: number, c: number, d: number): () => number {
  let s0 = a >>> 0;
  let s1 = b >>> 0;
  let s2 = c >>> 0;
  let s3 = d >>> 0;
  return () => {
    const t = (((s0 + s1) | 0) + s3) | 0;
    s3 = (s3 + 1) | 0;
    s0 = s1 ^ (s1 >>> 9);
    s1 = (s2 + (s2 << 3)) | 0;
    s2 = (s2 << 21) | (s2 >>> 11);
    s2 = (s2 + t) | 0;
    return (t >>> 0) / 4_294_967_296;
  };
}

/** cyrb128: four 32-bit hashes of a string, to seed sfc32. */
function hash(text: string): [number, number, number, number] {
  let h1 = 1_779_033_703;
  let h2 = 3_144_134_277;
  let h3 = 1_013_904_242;
  let h4 = 2_773_480_762;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = h2 ^ Math.imul(h1 ^ code, 597_399_067);
    h2 = h3 ^ Math.imul(h2 ^ code, 2_869_860_233);
    h3 = h4 ^ Math.imul(h3 ^ code, 951_274_213);
    h4 = h1 ^ Math.imul(h4 ^ code, 2_716_044_179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597_399_067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2_869_860_233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951_274_213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2_716_044_179);
  h1 ^= h2 ^ h3 ^ h4;
  h2 ^= h1;
  h3 ^= h1;
  h4 ^= h1;
  return [h1 >>> 0, h2 >>> 0, h3 >>> 0, h4 >>> 0];
}
