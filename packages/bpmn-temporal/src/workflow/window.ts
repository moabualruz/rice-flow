type Run = <T>(call: () => Promise<T>) => Promise<T>;

/**
 * Runs at most `max` calls at a time, the others in their order. With room a call runs at once and in place, so an instance
 * that stays below `max` issues exactly the commands it would without the window.
 *
 * `capture` keeps the cancellation scope of the caller: a waiting call starts inside the callback of the one that ended.
 */
export function createWindow(max: number, capture: () => Run): Run {
  let open = 0;
  let waiting: (() => void)[] = [];
  let next = 0;
  const leave = () => {
    open--;
    const start = waiting[next];
    if (start === undefined) return;
    next++;
    if (next === waiting.length) {
      waiting = [];
      next = 0;
    }
    start();
  };
  return (call) => {
    const start = () => {
      open++;
      const result = call();
      result.then(leave, leave);
      return result;
    };
    if (open < max) return start();
    const run = capture();
    return new Promise((resolve, reject) => {
      waiting.push(() => run(start).then(resolve, reject));
    });
  };
}
