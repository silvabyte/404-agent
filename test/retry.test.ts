import { expect, test } from "bun:test";
import { retrying } from "../src/server/retry";

const failing = (times: number, error: object) => {
  const seen = { stubs: 0, calls: 0 };
  const stub = () => { seen.stubs++; return { add: async (a: number, b: number) => { if (seen.calls++ < times) throw Object.assign(new Error("reset"), error); return a + b; } }; };
  return { seen, stub };
};

test("a call that lands during a deploy is asked again on a new stub", async () => {
  const { seen, stub } = failing(2, { retryable: true });
  expect(await retrying(stub, new Set(), 1).add(1, 2)).toBe(3);
  expect(seen).toEqual({ stubs: 3, calls: 3 });
});

test("it gives up after three tries", async () => {
  const { seen, stub } = failing(9, { retryable: true });
  await expect(retrying(stub, new Set(), 1).add(1, 2)).rejects.toThrow("reset");
  expect(seen.calls).toBe(3);
});

test("other errors, overload and single-use calls aren't repeated", async () => {
  for (const [error, once] of [[{}, []], [{ retryable: true, overloaded: true }, []], [{ retryable: true }, ["add"]]] as const) {
    const { seen, stub } = failing(1, error);
    await expect(retrying(stub, new Set<string>(once), 1).add(1, 2)).rejects.toThrow("reset");
    expect(seen.calls).toBe(1);
  }
});
