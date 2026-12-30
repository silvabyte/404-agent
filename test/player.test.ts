import { expect, test } from "bun:test";
import { FakeSp404 } from "../src/device/fake";
import { onClock, type Clock } from "./clock";

/** When the unit's hits on `pad` came, in ms. */
function record(clock: Clock, unit: FakeSp404, pad: number): number[] {
  const at: number[] = [];
  const hit = unit.hit.bind(unit);
  unit.hit = (p, velocity) => { if (p === pad) at.push(clock.now()); hit(p, velocity); };
  return at;
}

test("the simulated player rushes every hat, also the ones on a bar's downbeat", () => onClock(async (clock) => {
  const unit = new FakeSp404();
  const kicks = record(clock, unit, 0), hats = record(clock, unit, 2);
  unit.startPlayer(120);
  await clock.pass(8000);
  unit.stopPlayer();
  // Kicks on steps 0 and 10, eight hats a bar: the downbeat's kick and hat, bar by bar.
  const early = [0, 1, 2, 3].map((bar) => hats[bar * 8]! - kicks[bar * 2]!);
  for (const ms of early) expect(Math.abs(ms + 18)).toBeLessThanOrEqual(9);
}));

test("a stopped player plays nothing more, even if it's started again", () => onClock(async (clock) => {
  const unit = new FakeSp404();
  const hats = record(clock, unit, 2);
  unit.startPlayer(240);
  await clock.pass(20);
  unit.stopPlayer();
  hats.length = 0;
  unit.startPlayer(1); // Only its first hat is due before 30 s.
  await clock.pass(20_000);
  unit.stopPlayer();
  expect(hats.length).toBe(1);
}));
