/** Programs that usb.test.ts starts: one that holds a port until it's killed, and two for the background link to keep running. */
import { existsSync, writeFileSync } from "node:fs";
import { openHelped } from "../src/device/usb";

const [what, ...args] = process.argv.slice(2);
if (what === "hold") {
  await openHelped("serial", args[0]!);
  console.log("open");
  setInterval(() => {}, 1000);
}
if (what === "until-stopped") {
  // Ctrl-C comes while it's in the middle of something.
  process.on("SIGINT", () => setTimeout(() => { console.log("done"); process.exit(0); }, 300));
  setInterval(() => {}, 1000);
  console.log(JSON.stringify([process.env.GREETING, ...args]));
}
if (what === "fail-once") {
  console.log("start");
  if (!existsSync(args[0]!)) { writeFileSync(args[0]!, ""); process.exit(3); }
}
