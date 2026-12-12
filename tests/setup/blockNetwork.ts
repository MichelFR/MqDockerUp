// Tests must not reach real registries: a fetch that a test did not mock
// (see tests/helpers/fetchMock.ts) fails instead of going to the network.
// Opt-in integration suites can restore the original from __unmockedFetch.
const globals = globalThis as typeof globalThis & { __unmockedFetch?: typeof fetch };
globals.__unmockedFetch ??= globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  throw new Error(`Unmocked fetch in test: ${url}`);
}) as typeof fetch;
