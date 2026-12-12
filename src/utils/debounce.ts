export interface DebouncedFunction<A extends unknown[], R> {
  /** Schedules a call with these arguments, replacing any pending call. Returns the result of the last completed call. */
  (...args: A): R | undefined;
  /** Drops a pending call. */
  cancel(): void;
  /** Runs a pending call immediately and returns its result. */
  flush(): R | undefined;
  /** Whether a call is scheduled. */
  pending(): boolean;
}

/**
 * Delays calls to `fn` until `wait` milliseconds have passed without another
 * call, then calls it once with the latest arguments. Same semantics as
 * lodash's `debounce(fn, wait)` with its default (trailing-only) options.
 */
export function debounce<A extends unknown[], R>(fn: (...args: A) => R, wait = 0): DebouncedFunction<A, R> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastArgs: A | undefined;
  let lastThis: unknown;
  let result: R | undefined;

  const invoke = (): R | undefined => {
    const args = lastArgs!;
    const thisArg = lastThis;
    timer = undefined;
    lastArgs = undefined;
    lastThis = undefined;
    result = fn.apply(thisArg, args);
    return result;
  };

  const debounced = function (this: unknown, ...args: A): R | undefined {
    lastArgs = args;
    lastThis = this;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(invoke, wait);
    return result;
  } as DebouncedFunction<A, R>;

  debounced.cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    lastArgs = undefined;
    lastThis = undefined;
  };

  debounced.flush = () => {
    if (timer === undefined) return result;
    clearTimeout(timer);
    return invoke();
  };

  debounced.pending = () => timer !== undefined;

  return debounced;
}
