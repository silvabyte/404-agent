import { expect, test } from "bun:test";
import { FakeSp404 } from "../src/device/fake";
import { playTake } from "./player";

/** When the unit's hits on `pad` came, in ms. */
function record(unit: FakeSp404, pad: number): number[] {
  const at: number[] = [];
  const hit = unit.hit.bind(unit);
  unit.hit = (p, velocity) => { if (p === pad) at.push(Date.now()); hit(p, velocity); };
  return at;
}

test("the simulated player rushes every hat, also the ones on a bar's downbeat", () => {
  const unit = new FakeSp404();
  const kicks = record(unit, 0), hats = record(unit, 2);
  playTake(unit, 120, 8000);
  // Kicks on steps 0 and 10, eight hats a bar: the downbeat's kick and hat, bar by bar.
  const early = [0, 1, 2, 3].map((bar) => hats[bar * 8]! - kicks[bar * 2]!);
  for (const ms of early) expect(Math.abs(ms + 18)).toBeLessThanOrEqual(9);
});

test("a stopped player plays nothing more, even if it's started again", async () => {
  const unit = new FakeSp404();
  const hats = record(unit, 2);
  unit.startPlayer(240);
  await Bun.sleep(20);
  unit.stopPlayer();
  hats.length = 0;
  unit.startPlayer(1); // Only its first hat is due before 30 s.
  await Bun.sleep(400);
  unit.stopPlayer();
  expect(hats.length).toBe(1);
});
