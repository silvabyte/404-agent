import { Effect, Schedule } from "effect";
import { fault, type Asks, type ServerFault } from "./services";

const passing = ({ cause }: ServerFault) => {
  const { retryable, overloaded } = (cause ?? {}) as { retryable?: boolean; overloaded?: boolean };
  return !!retryable && !overloaded;
};

/**
 * Cloudflare restarts every account's object when a new version goes out, and a call that lands just then fails
 * with `retryable` set. Ask again, on a new stub each time: a failed one stays broken.
 * The first try may have run with only its reply lost, so every call that goes through here must be safe to run
 * twice. List the ones that aren't in `once`.
 */
export function retrying<T extends object>(stub: () => T, o: { once?: ReadonlySet<string> | "all"; waitMs?: number } = {}): Asks<T> {
  const twice = (method: string) => o.once !== "all" && !o.once?.has(method);
  return new Proxy({}, {
    get: (_, method) => (...args: unknown[]) => Effect.tryPromise({ try: async () => (stub() as any)[method](...args), catch: fault }).pipe(
      Effect.retry({ times: 2, while: (f) => twice(String(method)) && passing(f), schedule: Schedule.jittered(Schedule.exponential(o.waitMs ?? 100)) }),
    ),
  }) as Asks<T>;
}
