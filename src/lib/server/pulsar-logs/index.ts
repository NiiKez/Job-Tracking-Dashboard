import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { PulsarLogClient, type LogLevel } from "./client";

/**
 * Sends a copy of the server's console output to Pulsar, the owner's monitoring app. The app has
 * no logger and Next.js prints uncaught errors with console.error, so the console methods are
 * wrapped: each call prints as before, then its line is queued. ./client sends the queue in
 * batches in the background, keeps it bounded, and retries when Pulsar is down.
 *
 * Of an error only the name, message and stack are sent. Its other fields stay here: a
 * PostgresError's detail, query and parameters can hold mail content.
 */

const LEVELS = { log: "info", info: "info", warn: "warn", error: "error" } as const;

/**
 * Sent as info whatever the console method, since every warning or error opens an issue in Pulsar
 * and can alert the owner's phone. These need no action: a pasted link that could not be read
 * (../parse/link.ts), and Next.js's two errors for a request to an unknown Server Action. This
 * app has no Server Actions, so those requests are bots.
 */
const ROUTINE =
  /^(?:\[parse\] link not read: |Error: Failed to find Server Action(?: "|\. )|Error: The Server Reference ID did not match the expected format\. )/;

// On globalThis: Next.js bundles this module more than once, and a second wrap would send twice.
const STARTED = Symbol.for("job-tracker.pulsarLogs");
const g = globalThis as typeof globalThis & { [STARTED]?: true };

/** Wraps the console once per process and returns whether this call did it. Null means off. */
export function startPulsarLogs(config: { url: string; key: string } | null): boolean {
  if (!config || g[STARTED]) return false;

  // Never the console: that would send the client its own failures. fetch quotes a header value it
  // refuses, so the key is taken out.
  const note = (message: string, err?: unknown) => {
    const reason = err === undefined ? "" : ` (${err instanceof Error ? err.message : String(err)})`;
    process.stderr.write(`${message}${reason}\n`.replaceAll(config.key, "[key]"));
  };
  // Next.js ties fetch, new Date() and randomUUID() to the request being rendered: a line queued
  // there could change its caching or stop its prerender. So lines are queued in this call's context.
  const outsideRequests = AsyncLocalStorage.snapshot();
  const { origin, pathname } = new URL(config.url);
  const client = new PulsarLogClient({
    url: config.url,
    key: config.key,
    source: "job-tracker",
    env: process.env.NODE_ENV === "production" ? "production" : "local",
    host: os.hostname(),
    ...currentRelease(),
    flushIntervalMs: 1000,
    onError: note,
  });

  g[STARTED] = true;
  for (const [method, level] of Object.entries(LEVELS) as [keyof typeof LEVELS, LogLevel][]) {
    const original = console[method];
    console[method] = (...args: unknown[]) => {
      original.apply(console, args);
      try {
        const message = render(args);
        const routine = ROUTINE.test(message);
        outsideRequests(() => client.log(routine ? "info" : level, message, routine ? undefined : errorFields(args)));
      } catch (err) {
        note(`[pulsar-logs] dropped a console.${method} line`, err);
      }
    };
  }

  // shortcut: lines of the last second before a stop are not sent (Next.js exits within
  // milliseconds), hold the exit for a flush if they are ever missed.
  console.info(`logs: sending a copy to ${origin}${pathname} (source job-tracker)`);
  return true;
}

/**
 * The line as the console prints it, except that an error is only "Name: message" and any other
 * object only "[object]": printed in full, either could show an error's other fields or its cause.
 */
function render(args: unknown[]): string {
  const parts = args.map((a) => (a instanceof Error ? `${nameOf(a)}: ${a.message}` : Object(a) === a ? "[object]" : a));
  // A leading error is now a string, which format() would read as a format string.
  return args[0] instanceof Error ? format("%s", ...parts) : format(...parts);
}

/** postgres.js names its errors after their class, which the build shortens to a letter. */
const nameOf = (err: Error) => ("severity" in err ? "PostgresError" : err.name);

/** The first error among the arguments, as Pulsar groups errors by: metadata.error. */
function errorFields(args: unknown[]) {
  const err = args.find((a) => a instanceof Error);
  // Cut to stay below ./client's cap of 8000 bytes, over which all of the metadata is dropped.
  return err && { error: { type: nameOf(err), message: err.message.slice(0, 1000), stack: err.stack?.slice(0, 5000) } };
}

/** A deploy runs from a folder named <date>-<time>-<commit>; a local run has no release. */
function currentRelease() {
  try {
    // A runtime path, not source: keep it out of Turbopack's file tracing.
    const name = path.basename(fs.realpathSync(/*turbopackIgnore: true*/ process.cwd()));
    const sha = /^\d{8}-\d{6}-([0-9a-f]{12})$/.exec(name)?.[1];
    return sha ? { deployId: name, commitSha: sha } : undefined;
  } catch {
    return undefined;
  }
}
