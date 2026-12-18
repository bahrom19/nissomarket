"use strict";

/*
 * One-shot Argon2 worker. The parent terminates this process after every
 * result and uses SIGKILL on timeout, so a native operation cannot outlive
 * its concurrency slot.
 */
const argon2 = require("argon2");

process.once("message", async (job) => {
  try {
    const hash = await argon2.hash(job.password, job.options);
    if (process.connected) process.send({ ok: true, hash });
  } catch {
    // Never return native error details, password material or parameters.
    if (process.connected) process.send({ ok: false });
  }
});

process.on("disconnect", () => process.exit(0));

// Keep this one-shot process alive until the parent terminates it. The parent
// always terminates after receiving a result, a timeout or a worker failure.
setInterval(() => {}, 1 << 30);
