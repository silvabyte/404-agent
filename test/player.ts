/** Takes by the simulated player, for tests that measure timing. */
import { setSystemTime, spyOn } from "bun:test";
import type { FakeSp404 } from "../src/device/fake";

/**
 * Have the simulated player play for `ms`, ending now, without waiting. The real player runs, and its hits
 * go out over the unit's MIDI port as usual, but on a clock of our own: every hit lands exactly when it's
 * due. In real time a busy machine runs timers late, and tens of ms late is a different take.
 *
 * Nothing else runs meanwhile (this never awaits), so no one else sees that clock.
 */
export function playTake(unit: FakeSp404, bpm: number, ms: number): void {
  const end = Date.now();
  let now = end - ms, ids = 0, seed = 7;
  const timers = new Map<number, { at: number; act: () => void }>();
  const next = () => [...timers].sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
  const runUntil = (until: number) => {
    for (let t = next(); t && t[1].at <= until; t = next()) {
      timers.delete(t[0]);
      setSystemTime(now = Math.max(now, t[1].at));
      t[1].act();
    }
  };
  const mocks = [
    spyOn(globalThis, "setTimeout").mockImplementation(((act: () => void, wait = 0) => { timers.set(++ids, { at: now + wait, act }); return ids; }) as never),
    spyOn(globalThis, "clearTimeout").mockImplementation(((id: number) => { timers.delete(id); }) as never),
    // The player's looseness, the same every time.
    spyOn(Math, "random").mockImplementation(() => (seed = (seed * 16807) % 2147483647) / 2147483647),
  ];
  try {
    setSystemTime(now);
    unit.startPlayer(bpm);
    runUntil(end);
    unit.stopPlayer();
    runUntil(Infinity); // The last notes' note-offs.
  } finally {
    for (const m of mocks) m.mockRestore();
    setSystemTime();
  }
}
