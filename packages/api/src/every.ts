/** Upper bound of the pause after repeated failures. */
export const MAX_PAUSE_MS = 30_000;

/**
 * Repeat one piece of upkeep until the returned function is called; that function waits for the round that runs. Rounds
 * never overlap, so a slow server does not pile them up. Each failure is reported, and the pause doubles until a round
 * succeeds again.
 */
export function every(pauseMs: number, round: (signal: AbortSignal) => Promise<unknown>, onError: (error: unknown) => void): () => Promise<void> {
  const controller = new AbortController();
  let wake: () => void = () => undefined;
  const loop = (async () => {
    let pause = pauseMs;
    while (!controller.signal.aborted) {
      try {
        await round(controller.signal);
        pause = pauseMs;
      } catch (error) {
        if (controller.signal.aborted && error === controller.signal.reason) return;
        try {
          onError(error);
        } catch (reporterError) {
          // The upkeep goes on without its reporter.
          console.error(error, reporterError);
        }
        pause = Math.min(pause * 2, MAX_PAUSE_MS);
      }
      if (controller.signal.aborted) return;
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
    controller.abort();
    wake();
    return loop;
  };
}
