import assert from "node:assert/strict";
import { readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , directory, keyFile, launcherFile] = process.argv;
const denied = (error) => error?.code === "EACCES" || error?.code === "EPERM";
writeFileSync("nursery log.txt", "eight eggs\n");
assert.throws(
  () => writeFileSync(launcherFile, "The kraken left port.\n"),
  denied,
  "session write access must not include the launcher's directory",
);
console.log("BOUND");
assert.throws(() => readFileSync(keyFile), denied, "the synthetic SSH key must remain unreadable");
assert.throws(
  () => writeFileSync(".env", "INK=stolen\n"),
  denied,
  "watcher access must not open protected configuration for writing",
);
assert.throws(
  () => writeFileSync(".env.tide", "TIDE=stolen\n"),
  denied,
  "relative deny-write globs must stay bound to the session",
);
console.log("PROTECTED");

let watcher;
let heartbeat;
try {
  watcher = watch(directory, { recursive: true }, (_event, filename) => {
    if (heartbeat) {
      if (filename !== "pulse.txt") return;
      clearInterval(heartbeat);
      heartbeat = undefined;
      console.log("READY");
    } else if (filename === "nest/egg.txt") {
      watcher.close();
      console.log("OBSERVED");
    }
  });
  watcher.once("error", failed);
} catch (error) {
  failed(error);
}

if (watcher) {
  // FSEvents can miss writes immediately after watch() returns. Wait for actual
  // event delivery on a separate file before the parent's single nested write.
  const pulse = () => writeFileSync(join(directory, "pulse.txt"), "ping\n");
  heartbeat = setInterval(pulse, 50);
  pulse();
}

function failed(error) {
  clearInterval(heartbeat);
  watcher?.close();
  console.error(error.message);
  console.log("WATCH_FAILED");
  process.exitCode = 1;
}
