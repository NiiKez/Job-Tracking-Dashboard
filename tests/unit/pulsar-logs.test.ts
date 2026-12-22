import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startPulsarLogs } from "@/lib/server/pulsar-logs";

const URL = "http://127.0.0.1:3001/api/ingest/logs";
const KEY = "test-key-not-real";
const METHODS = ["log", "info", "warn", "error", "debug"] as const;

interface Row {
  level: string;
  message: string;
  deploy_id?: string;
  commit_sha?: string;
  metadata?: { error?: { type: string; message: string; stack: string } };
}

const original = Object.fromEntries(METHODS.map((m) => [m, console[m]]));
/** What the console printed, as [method, ...arguments]. */
let printed: unknown[][];
let stderr: string;
let send: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  vi.useFakeTimers();
  printed = [];
  for (const m of METHODS) console[m] = (...args: unknown[]) => void printed.push([m, ...args]);
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    stderr += String(text);
    return true;
  });
  send = vi.fn<typeof fetch>(async () => new Response("{}"));
  vi.stubGlobal("fetch", send);
});

afterEach(() => {
  Object.assign(console, original);
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("job-tracker.pulsarLogs")];
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The rows sent so far, once the timer has run, without the start line. */
async function sentRows(): Promise<Row[]> {
  await vi.advanceTimersByTimeAsync(1000);
  const rows = send.mock.calls.flatMap(([, init]) => JSON.parse(String(init?.body)).logs as Row[]);
  return rows.filter((r) => !r.message.startsWith("logs: sending a copy"));
}

describe("startPulsarLogs", () => {
  it("does nothing without a config", async () => {
    const before = console.error;
    expect(startPulsarLogs(null)).toBe(false);
    expect(console.error).toBe(before);
    expect(await sentRows()).toEqual([]);
    expect(printed).toEqual([]);
  });

  it("prints every line unchanged and sends all but debug, with its level", async () => {
    expect(startPulsarLogs({ url: `${URL}?token=hidden`, key: KEY })).toBe(true);
    expect(printed).toEqual([["info", `logs: sending a copy to ${URL} (source job-tracker)`]]);
    printed = [];

    const object = { a: 1 };
    console.log("synced %d of %s", 3, "five");
    console.info("info", object);
    console.warn("warn");
    console.error("error");
    console.debug("debug");
    expect(printed).toEqual([
      ["log", "synced %d of %s", 3, "five"],
      ["info", "info", object],
      ["warn", "warn"],
      ["error", "error"],
      ["debug", "debug"],
    ]);

    expect((await sentRows()).map((r) => [r.level, r.message])).toEqual([
      ["info", "synced 3 of five"],
      ["info", "info [object]"],
      ["warn", "warn"],
      ["error", "error"],
    ]);
    const init = send.mock.calls[0][1];
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(JSON.parse(String(init?.body))).toMatchObject({ source: "job-tracker", env: "local" });
  });

  it("wraps once, also for a second copy of the module", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    vi.resetModules();
    const copy = await import("@/lib/server/pulsar-logs");
    expect(copy.startPulsarLogs({ url: URL, key: KEY })).toBe(false);
    console.warn("once");
    expect(await sentRows()).toHaveLength(1);
  });

  it("sends an error's name, message and stack, and none of its other fields", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    const leaky = () =>
      Object.assign(new Error("100%s duplicate key", { cause: new Error("SECRET cause") }), {
        name: "PostgresError",
        detail: "SECRET detail",
        query: "SECRET query",
        parameters: ["SECRET parameter"],
      });
    console.error(leaky());
    console.error("sync failed:", leaky());
    console.error(leaky(), "while saving");
    console.error("nested", { err: leaky() }, [leaky()]);
    console.error(new AggregateError([leaky()], "all failed"));

    const rows = await sentRows();
    expect(rows.map((r) => r.message)).toEqual([
      "PostgresError: 100%s duplicate key",
      "sync failed: PostgresError: 100%s duplicate key",
      "PostgresError: 100%s duplicate key while saving",
      "nested [object] [object]",
      "AggregateError: all failed",
    ]);
    expect(rows[0].metadata).toEqual({
      error: { type: "PostgresError", message: "100%s duplicate key", stack: expect.stringContaining("pulsar-logs.test.ts") },
    });
    expect(rows[1].metadata?.error?.type).toBe("PostgresError");
    expect(rows[3].metadata).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain("SECRET");
  });

  it("names a database error whose class name the build has shortened", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    console.error(Object.assign(new Error("no such table"), { name: "l", severity: "ERROR" }));
    expect(await sentRows()).toMatchObject([
      { message: "PostgresError: no such table", metadata: { error: { type: "PostgresError" } } },
    ]);
  });

  it("cuts a long error instead of losing its metadata", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    const err = new Error("m".repeat(20_000));
    err.stack = `Error: deep\n${"    at frame (/app/file.js:1:1)\n".repeat(500)}`;
    console.error(err);
    const [{ metadata }] = await sentRows();
    expect(metadata?.error?.message).toHaveLength(1000);
    expect(metadata?.error?.stack).toMatch(/^Error: deep\n {4}at frame/);
  });

  it("queues a line outside the request that logged it", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    const request = new AsyncLocalStorage<string>();
    const uuid = vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      expect(request.getStore()).toBeUndefined();
      return "00000000-0000-4000-8000-000000000000";
    });
    request.run("request", () => console.warn("inside"));
    expect(uuid).toHaveBeenCalled();
    expect(await sentRows()).toHaveLength(1);
  });

  it("drops a line it cannot read, without throwing", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    const err = Object.defineProperty(new Error(), "message", {
      get() {
        throw new Error("unreadable");
      },
    });
    expect(() => console.error(err)).not.toThrow();
    expect(printed.at(-1)).toEqual(["error", err]);
    expect(stderr).toContain("dropped a console.error line (unreadable)");
    expect(await sentRows()).toEqual([]);
  });

  it("sends routine warnings as info, but not a line that only looks like one", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    // Next.js 16.4's texts (server/app-render/manifests-singleton.js), logged with console.warn(err).
    const more = "\nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action";
    const deployment = "This request might be from an older or newer deployment.";
    console.warn("[parse] link not read: jobs.example.com timeout");
    console.warn(new Error(`Failed to find Server Action "x". ${deployment}${more}`));
    console.warn(new Error(`Failed to find Server Action. ${deployment}${more}`));
    console.error(new Error(`The Server Reference ID did not match the expected format. Received "x".${more}`));
    console.error(new Error("sync: Failed to find Server Action. No."));
    console.error("could not save: [parse] link not read: jobs.example.com timeout");
    console.error(new TypeError("Failed to find Server Action. No."));

    const rows = await sentRows();
    expect(rows.map((r) => r.level)).toEqual(["info", "info", "info", "info", "error", "error", "error"]);
    expect(rows.slice(0, 4).every((r) => r.metadata === undefined)).toBe(true);
    expect(rows[4].metadata?.error?.type).toBe("Error");
  });

  it("reports a failed send on stderr only, without the key", async () => {
    startPulsarLogs({ url: URL, key: KEY });
    printed = [];
    // fetch names the header value when it refuses it.
    send.mockRejectedValue(new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`));
    expect(() => console.error("boom")).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalled();
    expect(printed).toEqual([["error", "boom"]]);
    expect(stderr).toContain("[pulsar-logs] Pulsar ingest request failed");
    expect(stderr).not.toContain(KEY);
  });

  it("names the release it runs from, and production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const dir = mkdtempSync(path.join(tmpdir(), "pulsar-logs-"));
    try {
      const release = "20261222-101500-0123456789ab";
      mkdirSync(path.join(dir, release));
      vi.spyOn(process, "cwd").mockReturnValue(path.join(dir, release));
      startPulsarLogs({ url: URL, key: KEY });
      console.info("up");
      expect(await sentRows()).toMatchObject([{ deploy_id: release, commit_sha: "0123456789ab" }]);
      expect(JSON.parse(String(send.mock.calls[0][1]?.body)).env).toBe("production");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
