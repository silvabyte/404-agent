/**
 * Cloudflare restarts every account's object when a new version goes out, and a call that lands just then fails
 * with `retryable` set. Ask again, on a new stub each time: a failed one stays broken.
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
