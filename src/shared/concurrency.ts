/**
 * Maps `items` through `work` with at most `limit` calls in flight, keeping
 * the input order in the results. The first failure rejects the whole map
 * after the calls already in flight settle.
 */
export async function mapWithLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    worker,
  );
  const settled = await Promise.allSettled(workers);
  const rejection = settled.find((outcome) => outcome.status === "rejected");
  if (rejection !== undefined) {
    throw rejection.reason;
  }
  return results;
}
