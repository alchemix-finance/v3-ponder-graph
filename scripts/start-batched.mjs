// Production entry point: `pnpm start:batched`.
//
// Runs two Ponder processes against the same database schema:
//   - `ponder serve`  — the public HTTP API, always on.
//   - `ponder start`  — the indexer, stopped and started again on a timer.
//
// Why restart: Ponder's realtime sync fetches every block of every chain, which
// on Arbitrum and Base costs millions of RPC requests a month. Their polling
// interval in ponder.config.ts is set so long that realtime never runs for
// them. Each restart resumes from the stored checkpoint and catches up to
// "head minus reorg window" with a handful of ranged eth_getLogs calls.
//
// Must be launched through pnpm so that `ponder` is on PATH.

import { spawn } from "node:child_process";

const RESTART_INTERVAL_MS =
  readPositiveInt("INDEXER_RESTART_INTERVAL_SECONDS", 300) * 1000;
const API_PORT = String(readPositiveInt("PORT", 42069));
const INDEXER_PORT = String(readPositiveInt("INDEXER_PORT", 42070));
const RETRY_DELAY_MS = 5_000;
const KILL_GRACE_MS = 30_000;

function readPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    console.error(`[start-batched] ${name} must be a positive integer, got "${raw}"`);
    process.exit(1);
  }
  return value;
}

const log = (msg) => console.log(`[start-batched] ${msg}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let shuttingDown = false;
const children = new Set();

/**
 * Runs `ponder <args>` until it exits. `maxRuntimeMs` stops it gracefully.
 * The port goes through the PORT env var because Ponder lets it override --port.
 */
function run(args, port, maxRuntimeMs) {
  return new Promise((resolve) => {
    const child = spawn("ponder", args, {
      stdio: "inherit",
      env: { ...process.env, PORT: port },
    });
    children.add(child);

    let stoppedByTimer = false;
    let killTimer;
    const stopTimer =
      maxRuntimeMs === undefined
        ? undefined
        : setTimeout(() => {
            stoppedByTimer = true;
            child.kill("SIGTERM");
            // A hard kill leaves the schema locked until Ponder's heartbeat
            // expires, so it is the last resort.
            killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
          }, maxRuntimeMs);

    const finish = (code) => {
      clearTimeout(stopTimer);
      clearTimeout(killTimer);
      children.delete(child);
      resolve({ code, stoppedByTimer });
    };
    child.once("error", (error) => {
      console.error(`[start-batched] failed to launch ponder: ${error.message}`);
      finish(1);
    });
    child.once("exit", (code) => finish(code));
  });
}

async function indexerLoop() {
  while (!shuttingDown) {
    log("starting indexer");
    const { code, stoppedByTimer } = await run(
      ["start", "--hostname", "127.0.0.1"],
      INDEXER_PORT,
      RESTART_INTERVAL_MS,
    );
    if (shuttingDown) return;
    if (stoppedByTimer) {
      log("scheduled indexer restart");
    } else {
      log(`indexer exited unexpectedly (code ${code}), retrying`);
      await sleep(RETRY_DELAY_MS);
    }
  }
}

async function apiLoop() {
  while (!shuttingDown) {
    log(`starting API on port ${API_PORT}`);
    const { code } = await run(["serve"], API_PORT);
    if (shuttingDown) return;
    // Expected on a brand-new database, until the indexer has created the tables.
    log(`API exited (code ${code}), retrying`);
    await sleep(RETRY_DELAY_MS);
  }
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`received ${signal}, stopping`);
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, KILL_GRACE_MS).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

await Promise.all([indexerLoop(), apiLoop()]);
