/**
 * Runs usage syncs and remembers how many rows all of them added.
 * Two syncs can overlap, as when the page is reopened quickly. The later one then
 * reports nothing new, although the earlier one added rows after the list was read.
 */
export function createUsageSync(sync: () => Promise<number>) {
  let added = 0;
  const running = new Set<Promise<void>>();

  return {
    /** Take this before reading the list. */
    mark(): number {
      return added;
    },
    /**
     * Syncs, waits for any other sync still running, and says whether rows may have
     * arrived since `mark`. A sync that fails copied nothing.
     */
    async changedSince(mark: number): Promise<boolean> {
      const run: Promise<void> = sync()
        .then(
          (count) => {
            if (count !== 0) added += 1;
          },
          () => undefined,
        )
        .finally(() => running.delete(run));
      running.add(run);
      await run;
      while (running.size > 0) await Promise.all([...running]);
      return added !== mark;
    },
  };
}
