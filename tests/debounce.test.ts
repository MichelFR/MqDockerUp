import { debounce } from "../src/utils/debounce";

describe("debounce", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test("calls once after the wait with the latest arguments", () => {
    const fn = jest.fn();
    const debounced = debounce(fn, 2000);

    debounced("a");
    debounced("b");
    debounced("c");
    expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1999);
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("c");
  });

  test("restarts the wait on every call (trailing only, no maxWait)", () => {
    const fn = jest.fn();
    const debounced = debounce(fn, 100);

    for (let i = 0; i < 10; i++) {
      debounced(i);
      jest.advanceTimersByTime(99);
    }
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(9);
  });

  test("starts a new burst after a call has run", () => {
    const fn = jest.fn();
    const debounced = debounce(fn, 100);

    debounced(1);
    jest.advanceTimersByTime(100);
    debounced(2);
    jest.advanceTimersByTime(100);

    expect(fn.mock.calls).toEqual([[1], [2]]);
  });

  test("keeps the calling context", () => {
    const target = { value: 42, read: debounce(function (this: { value: number }) { seen = this.value; }, 10) };
    let seen: number | undefined;

    target.read();
    jest.advanceTimersByTime(10);

    expect(seen).toBe(42);
  });

  test("returns the result of the last completed call", () => {
    let count = 0;
    const debounced = debounce(() => ++count, 10);

    expect(debounced()).toBeUndefined();
    jest.advanceTimersByTime(10);
    expect(debounced()).toBe(1);
  });

  test("cancel drops a pending call; flush runs it immediately", () => {
    const fn = jest.fn((value: string) => value.toUpperCase());
    const debounced = debounce(fn, 100);

    debounced("dropped");
    expect(debounced.pending()).toBe(true);
    debounced.cancel();
    expect(debounced.pending()).toBe(false);
    jest.advanceTimersByTime(100);
    expect(fn).not.toHaveBeenCalled();

    debounced("now");
    expect(debounced.flush()).toBe("NOW");
    expect(fn).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(debounced.flush()).toBe("NOW");
  });

  test("defaults to a zero wait", () => {
    const fn = jest.fn();
    const debounced = debounce(fn);

    debounced();
    expect(fn).not.toHaveBeenCalled();
    jest.advanceTimersByTime(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
