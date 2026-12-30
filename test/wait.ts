/**
 * Waiting on things that don't know a test's clock (clock.ts): other processes, workers, ports, sockets. Only to wait
 * for something to happen, never to measure how long it took: a busy machine can take any time over it.
 */

/** Wait until `ok`. */
export async function until(ok: () => Promise<boolean> | boolean, what: () => string = () => "it") {
  // Long enough for a busy CI machine. A test that passes never waits for it.
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(10)) if (await ok()) return;
  throw new Error(`timed out waiting for ${what()}`);
}

/** Give the far end of a real port a moment. The test has to hold however long this takes. */
export const pause = (ms: number) => Bun.sleep(ms);

/** A time in the past, in whole seconds since 1970, as requests are signed with. */
export const secondsAgo = (s: number) => Math.floor(Date.now() / 1000) - s;
