/** Loaded before every test file (bunfig.toml). Whatever a test starts says so to the server (src/link/mark.ts). A take can only be measured on a test's own clock. */
import { LiveSession } from "../src/live/session";
import { onOwnClock } from "./clock";

process.env.SP404_AGENT_TEST = "1";

const take = LiveSession.prototype.take;
LiveSession.prototype.take = function (...args) {
  if (!onOwnClock()) throw new Error("this test measures a take in real time, so a busy machine can fail it. Run it on a clock of its own: onClock in test/clock.ts");
  return take.apply(this, args);
};
