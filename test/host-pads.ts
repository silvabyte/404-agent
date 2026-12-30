/** Preloaded into a CLI that a test runs: on exit it says which pads were played on the simulated unit, in order. */
import { FakeSp404 } from "../src/device/fake";

const played: number[] = [], midiPort = FakeSp404.prototype.midiPort;
FakeSp404.prototype.midiPort = function () {
  this.padsPlayedByHost = played;
  return midiPort.call(this);
};
process.on("exit", () => console.error(`played: ${played.join(" ")}`));
