/** Run Effects from tests, which are promises. */
import { Effect, Exit, Scope } from "effect";

export const run = Effect.runPromise;

/** Open something that lives in a scope. `close` closes that scope. */
export async function open<A, E>(what: Effect.Effect<A, E, Scope.Scope>): Promise<{ value: A; close: () => Promise<void> }> {
  const scope = await run(Scope.make());
  return { value: await run(Scope.provide(what, scope)), close: () => run(Scope.close(scope, Exit.void)) };
}
