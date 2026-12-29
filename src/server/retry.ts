/**
 * Cloudflare restarts every account's object when a new version goes out, and a call that lands just then fails
 * with `retryable` set. Ask again, on a new stub each time: a failed one stays broken.
 * The first try may have run with only its reply lost, so every call that goes through here must be safe to run
 * twice. List the ones that aren't in `once`.
 */
export function retrying<T extends object>(stub: () => T, once: ReadonlySet<string> = new Set(), waitMs = 100): T {
  return new Proxy({} as T, {
    get: (_, method) => async (...args: unknown[]) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await (stub() as any)[method](...args);
        } catch (e) {
          const { retryable, overloaded } = e as { retryable?: boolean; overloaded?: boolean };
          if (!retryable || overloaded || attempt >= 2 || once.has(String(method))) throw e;
          await new Promise((r) => setTimeout(r, waitMs * 2 ** attempt * (0.5 + Math.random() / 2)));
        }
      }
    },
  });
}
