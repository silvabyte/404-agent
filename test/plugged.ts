/**
 * A simulated 404 at the end of a cable the operating system knows about: a pseudo-terminal each for serial and MIDI, so
 * the real port code runs, and pulling the cable gives it the errors a real one does. The unit lives in a worker, because
 * a write to a serial port waits for the other end to read.
 */
import { join } from "node:path";
import type { Asked, Command } from "./plugged-worker";

export class PluggedUnit {
  readonly serial: string;
  readonly midi: string;
  private worker = new Worker(join(import.meta.dir, "plugged-worker.ts"));
  private answers: Array<() => void> = [];

  /** The ports show up in `dir`, once it's plugged in. */
  constructor(dir: string) {
    this.serial = join(dir, "serial");
    this.midi = join(dir, "midi");
    this.worker.onmessage = () => this.answers.shift()?.();
  }

  private ask(command: Command): Promise<void> {
    return new Promise((done) => {
      this.answers.push(done);
      this.worker.postMessage({ command, serial: this.serial, midi: this.midi } satisfies Asked);
    });
  }

  plug() { return this.ask({ do: "plug" }); }
  unplug() { return this.ask({ do: "unplug" }); }
  hit(pad: number) { return this.ask({ do: "hit", pad }); }
  /** Pull the cable once this many more bytes have come in over serial. Resolves when that has happened. */
  unplugAfter(bytes: number) { return this.ask({ do: "unplugAfter", bytes }); }
  /** Keep listening but stop answering, like a unit that's busy or still starting up. */
  mute(on: boolean) { return this.ask({ do: "mute", on }); }
  end() { this.worker.terminate(); }
}
