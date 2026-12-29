/** Upper bound of the pause after repeated failures. */
export const MAX_PAUSE_MS = 30_000;

/**
 * Repeat one piece of upkeep until the returned function is called; that function waits for the round that runs. Rounds
 * never overlap, so a slow server does not pile them up. Each failure is reported, and the pause doubles until a round
 * succeeds again.
 */
export function every(pauseMs: number, round: () => Promise<unknown>, onError: (error: unknown) => void): () => Promise<void> {
  let stopped = false;
  let wake: () => void = () => undefined;
  const loop = (async () => {
    let pause = pauseMs;
    while (!stopped) {
      try {
        await round();
        pause = pauseMs;
      } catch (error) {
        onError(error);
        pause = Math.min(pause * 2, MAX_PAUSE_MS);
      }
      if (stopped) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pause);
        timer.unref();
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();
  return () => {
    stopped = true;
    wake();
    return loop;
  };
}
