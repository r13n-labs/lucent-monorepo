import { ProcessLock } from "../../src/shared/storage/process-lock.js";
const lock = new ProcessLock(process.argv[2] as string, `child-${process.pid}`);
process.on("message", (message) => {
  if (message === "acquire") {
    try {
      lock.acquire();
      process.send?.({ acquired: true });
    } catch {
      process.send?.({ acquired: false });
    }
  }
  if (message === "release") {
    lock.release();
    process.exit(0);
  }
});
process.send?.({ ready: true });
