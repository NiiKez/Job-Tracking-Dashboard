// PulsarLogClient — a framework-agnostic, dependency-free client that ships
// batches of runtime log lines to Pulsar's log ingest endpoint (POST /api/ingest/logs).
//
// It is a distillation of the hardening in an older app's bespoke
// Winston transport, reduced to a
// transport-neutral core with NO Node-only APIs — it uses only web-standard
// globals (`fetch`, `AbortController`, `setTimeout`, `TextEncoder`, `crypto`)
// so the same file runs under Node 18+, Deno, Bun, and edge runtimes. The
// opt-in crash handler uses `process` where it exists and is a no-op elsewhere.
//
// Hardening (all deliberate — see the endpoint README for the matching caps):
//   - Never blocks the app: `.log()` enqueues and returns; delivery is async.
//   - Bounded buffer with drop-oldest, so a down/slow Pulsar can never OOM you.
//   - Flush on size, on a timer, and on shutdown.
//   - Own failures go to `onError` (stderr by default) ONLY — never back through
//     your logger (no feedback loop). Throttled so an outage can't flood stderr.
//   - Client caps mirror the endpoint's (rows/bytes/message/metadata) so a single
//     fat line can't get the whole batch 413'd.
//   - Exponential backoff; retry 429/5xx/network, drop 4xx (retrying won't help).
//   - A per-row dedup_key makes at-least-once retries idempotent server-side.
//   - `env` is an explicit field, decoupled from the source name.

import type {
  LogFields,
  LogLevel,
  LogRow,
  PulsarLogClientOptions,
} from "./types";

// ── Small web-standard-only utilities ────────────────────────────────────────

const _enc = new TextEncoder();
function byteLength(s: string): number {
  return _enc.encode(s).length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function firstStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    const s = str(v);
    if (s) return s;
  }
  return undefined;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Unique per-row idempotency key. Uses the platform crypto UUID when present
// (Node 18+/Deno/browsers) and falls back to a good-enough random id otherwise.
function randomId(): string {
  const g = globalThis as typeof globalThis & { crypto?: Crypto };
  if (g.crypto && typeof g.crypto.randomUUID === "function") {
    return g.crypto.randomUUID();
  }
  return `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random()
    .toString(16)
    .slice(2)}`;
}

// Circular- and bigint-safe replacer so a metadata blob (e.g. an Express req/res
// object) can never throw during serialization.
function safeReplacer(): (key: string, value: unknown) => unknown {
  const seen = new WeakSet<object>();
  return (_key, value) => {
    if (typeof value === "bigint") return value.toString();
    if (typeof value === "object" && value !== null) {
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
    }
    return value;
  };
}

// Truncate to `max` UTF-16 code units without splitting a surrogate pair.
function truncateChars(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

function coerceMessage(raw: unknown, maxChars: number): string {
  let s: string;
  if (typeof raw === "string") {
    s = raw;
  } else {
    try {
      s = JSON.stringify(raw, safeReplacer()) ?? String(raw);
    } catch {
      s = String(raw);
    }
  }
  return truncateChars(s, maxChars);
}

// Serialize + byte-cap metadata, and round-trip it to a plain JSON-safe value so
// the later whole-batch stringify can never throw on it. Over-cap → a compact
// marker instead of the payload (the endpoint keeps its own bounded preview).
function capMetadata(raw: unknown, maxBytes: number): unknown {
  if (raw === undefined) return undefined;
  let json: string | undefined;
  try {
    json = JSON.stringify(raw, safeReplacer());
  } catch {
    return { _unserializable: true };
  }
  if (json === undefined) return undefined;
  const bytes = byteLength(json);
  if (bytes > maxBytes) return { _truncated: true, bytes };
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

const isCapMarker = (v: unknown): boolean =>
  typeof v === "object" && v !== null && ("_truncated" in v || "_unserializable" in v);

// What the Errors page reads gets past the cap, as the endpoint keeps it past
// its own (endpoint README §16–18):
//   tags, user_id  short facets (an object) and an id (a string or number):
//                  when the rest of the metadata is over the cap, they ride
//                  along on the {_truncated} marker. Bounded on their own.
//   breadcrumbs    (an array) never count against the cap: they are sent next
//                  to it, shaped and bounded as the endpoint keeps them
//                  (sendableBreadcrumbs).
const TAGS_MAX_BYTES = 4_096;
const USER_ID_MAX_BYTES = 512;
function capRowMetadata(meta: Record<string, unknown>, maxBytes: number): unknown {
  const { breadcrumbs, ...rest } = meta;
  if (Array.isArray(breadcrumbs)) {
    const capped = capRowMetadata(rest, maxBytes);
    const kept = sendableBreadcrumbs(breadcrumbs);
    return kept === undefined ? capped : { ...(capped as object), breadcrumbs: kept };
  }
  const capped = capMetadata(meta, maxBytes);
  if (!isCapMarker(capped)) return capped;
  const out: Record<string, unknown> = { ...(capped as object) };
  const { tags, user_id } = meta;
  if (typeof tags === "object" && tags !== null && !Array.isArray(tags)) {
    const kept = capMetadata(tags, TAGS_MAX_BYTES);
    if (!isCapMarker(kept)) out.tags = kept;
  }
  if (typeof user_id === "string" || typeof user_id === "number") {
    const kept = capMetadata(user_id, USER_ID_MAX_BYTES);
    if (!isCapMarker(kept)) out.user_id = kept;
  }
  return out;
}

// The endpoint's breadcrumb rules (sanitizeBreadcrumbs in
// src/server/ingest-logs/lib.ts), mirrored because this client imports
// nothing: keep them in step with it.
const BREADCRUMBS_MAX = 50;
const BREADCRUMBS_MAX_BYTES = 8_192;
const BREADCRUMB_MESSAGE_MAX = 300; // what it keeps of a message
const BREADCRUMB_MESSAGE_READ_MAX = 1_024; // what it reads and redacts first
const CATEGORY_RE = /^[a-z][a-z0-9_.-]{0,31}$/; // TAG_KEY_RE
const LEVELS = new Set<string>(["debug", "info", "warn", "error"]);

interface SentBreadcrumb {
  ts: string;
  message: string;
  category?: string;
  level?: string;
}

// One breadcrumb with only what the endpoint keeps of it, or undefined when it
// would drop it (not an object, a blank or missing message, no valid time).
// The time goes as an ISO string. The message is cut where the endpoint reads
// it, not where it keeps it, so its redaction still sees a secret that crosses
// the kept length. A category that isn't a slug is left out (the endpoint
// shows "default"); a level is sent trimmed and cut to 16 chars, longer than
// any level name.
function shapeBreadcrumb(raw: unknown): SentBreadcrumb | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { ts, category, message, level } = raw as Record<string, unknown>;
  if (typeof message !== "string") return undefined;
  const text = truncateChars(message.trim(), BREADCRUMB_MESSAGE_READ_MAX);
  if (!text) return undefined;
  const time =
    typeof ts === "string" || typeof ts === "number" || ts instanceof Date ? new Date(ts).getTime() : NaN;
  if (!Number.isFinite(time)) return undefined;
  const crumb: SentBreadcrumb = { ts: new Date(time).toISOString(), message: text };
  if (typeof category === "string" && CATEGORY_RE.test(category)) crumb.category = category;
  if (typeof level === "string" && level.trim()) crumb.level = truncateChars(level.trim(), 16);
  return crumb;
}

// A shaped breadcrumb's size as the endpoint stores it: the message cut to the
// kept length, "default" for no category, null for no level, and for a level
// that isn't one of ours the longest name it can map to.
function storedBytes(c: SentBreadcrumb): number {
  return jsonBytes({
    ts: c.ts,
    category: c.category ?? "default",
    message: truncateChars(c.message, BREADCRUMB_MESSAGE_MAX),
    level: c.level === undefined ? null : LEVELS.has(c.level) ? c.level : "debug",
  });
}

// The newest breadcrumbs the endpoint will keep, shaped, oldest first: at most
// BREADCRUMBS_MAX, and only as many as fit in BREADCRUMBS_MAX_BYTES the way it
// stores them; undefined when it would keep none.
function sendableBreadcrumbs(items: unknown[]): SentBreadcrumb[] | undefined {
  const kept: SentBreadcrumb[] = [];
  let used = 2; // the brackets
  for (let i = items.length - 1; i >= 0 && kept.length < BREADCRUMBS_MAX; i--) {
    const crumb = shapeBreadcrumb(items[i]);
    if (!crumb) continue;
    const cost = storedBytes(crumb) + (kept.length > 0 ? 1 : 0); // and its comma
    if (used + cost > BREADCRUMBS_MAX_BYTES) break;
    used += cost;
    kept.push(crumb);
  }
  return kept.length > 0 ? kept.reverse() : undefined;
}

// Serialized size, measured the way capMetadata serializes. 0 when it can't be
// serialized (capMetadata then sends its {_unserializable} marker anyway).
function jsonBytes(value: unknown): number {
  try {
    return byteLength(JSON.stringify(value, safeReplacer()) ?? "");
  } catch {
    return 0;
  }
}

interface ErrorParts {
  type: string;
  message: string;
  stack?: string;
}

interface CauseParts {
  type: string;
  message: string;
  code?: string;
}

// error.cause is followed this deep, each cause's message cut to this many
// characters, so the chain can't crowd the stack out of the metadata cap.
const MAX_CAUSES = 3;
const CAUSE_MESSAGE_CHARS = 500;

// The { type, message, code } of each error.cause, outermost first, at most
// MAX_CAUSES. Sent apart from the message and stack, which group the error
// into an issue: a cause must not split one issue into many.
function causesOf(err: unknown): CauseParts[] {
  const out: CauseParts[] = [];
  let cur = err;
  while (out.length < MAX_CAUSES && typeof cur === "object" && cur !== null && "cause" in cur) {
    cur = (cur as { cause?: unknown }).cause;
    if (cur === undefined) break;
    const { type, message } = errorParts(cur, CAUSE_MESSAGE_CHARS);
    const code = typeof cur === "object" && cur !== null ? (cur as { code?: unknown }).code : undefined;
    out.push({
      type,
      message,
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code) } : {}),
    });
  }
  return out;
}

// The { type, message, stack } of anything that can be thrown. Errors and
// error-like objects (another realm's Error, a structured clone) keep their
// name and stack; any other value is reported as an "Error" whose message is
// that value.
function errorParts(err: unknown, maxChars: number): ErrorParts {
  if (typeof err === "object" && err !== null && ("message" in err || "name" in err)) {
    const e = err as { name?: unknown; message?: unknown; stack?: unknown };
    return {
      type: str(e.name) ?? "Error",
      message: e.message === undefined ? "" : coerceMessage(e.message, maxChars),
      stack: str(e.stack),
    };
  }
  return { type: "Error", message: coerceMessage(err, maxChars) };
}

// Keep a stack within `budget` serialized bytes by dropping whole trailing
// lines. V8 lists the innermost frame first, so the frames that locate (and
// group) the error are the ones kept. The first line, the "Type: message"
// header, always stays; if even that won't fit, the stack is left out.
function fitStack(stack: string, budget: number): string | undefined {
  const lines = stack.split("\n");
  let used = jsonBytes(lines[0]) - 2; // without its quotes
  if (used > budget) return undefined;
  let n = 1;
  for (; n < lines.length; n++) {
    // A further line costs its escaped text plus the 2-byte "\n" escape: the
    // same as its JSON string with the quotes.
    const cost = jsonBytes(lines[n]);
    if (used + cost > budget) break;
    used += cost;
  }
  return lines.slice(0, n).join("\n");
}

// The parts of Node's `process` the crash handler uses, typed here so the
// client still needs no Node types. Absent outside Node, Bun and Deno.
type CrashListener = (err: unknown, origin?: string) => void;
type CrashEvent = "uncaughtException" | "unhandledRejection";
interface CrashProcess {
  on(event: CrashEvent, listener: CrashListener): unknown;
  removeListener(event: CrashEvent, listener: CrashListener): unknown;
  listeners(event: CrashEvent): unknown[];
  exit(code: number): void;
}

// One crash handler per process: two would race to exit it.
let crashHandlerInstalled = false;

function normalizeTs(raw: unknown): string {
  if (typeof raw === "string" || typeof raw === "number" || raw instanceof Date) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

// Envelope keys are lifted to row columns; everything else becomes metadata.
const ENVELOPE_KEYS = new Set<string>([
  "requestId",
  "request_id",
  "traceId",
  "trace_id",
  "deployId",
  "deploy_id",
  "commitSha",
  "commit_sha",
  "dedupKey",
  "dedup_key",
  "host",
  "ts",
  "timestamp",
  "time",
]);

// A row's metadata: every field but the envelope keys, with `userId` sent as
// metadata.user_id (the endpoint's name for it).
function metadataOf(f: LogFields): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  for (const k of Object.keys(f)) {
    if (ENVELOPE_KEYS.has(k) || k === "userId") continue;
    meta[k] = f[k];
  }
  if (f.userId !== undefined) meta.user_id = f.userId;
  return meta;
}

// Resolved config with every optional filled in.
interface Resolved {
  url: string;
  key: string;
  source: string;
  env: string;
  host?: string;
  deployId?: string;
  commitSha?: string;
  batchRows: number;
  batchBytes: number;
  flushIntervalMs: number;
  maxBufferRows: number;
  requestTimeoutMs: number;
  flushTimeoutMs: number;
  maxMessageChars: number;
  maxMetadataBytes: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  warnThrottleMs: number;
  fetch: typeof fetch;
  onError: (message: string, error?: unknown) => void;
}

function resolveOptions(opts: PulsarLogClientOptions): Resolved {
  if (!opts.url) throw new Error("PulsarLogClient: `url` is required");
  if (!opts.key) throw new Error("PulsarLogClient: `key` is required");
  if (!opts.source) throw new Error("PulsarLogClient: `source` is required");
  const f = opts.fetch ?? globalThis.fetch;
  if (typeof f !== "function") {
    throw new Error("PulsarLogClient: no global `fetch` — pass `fetch` in options");
  }
  return {
    url: opts.url,
    key: opts.key,
    source: opts.source,
    env: opts.env?.trim() || "development",
    host: opts.host,
    deployId: opts.deployId,
    commitSha: opts.commitSha,
    batchRows: opts.batchRows ?? 200,
    batchBytes: opts.batchBytes ?? 200_000,
    flushIntervalMs: opts.flushIntervalMs ?? 5_000,
    maxBufferRows: opts.maxBufferRows ?? 10_000,
    requestTimeoutMs: opts.requestTimeoutMs ?? 10_000,
    flushTimeoutMs: opts.flushTimeoutMs ?? 4_000,
    maxMessageChars: opts.maxMessageChars ?? 8_000,
    maxMetadataBytes: opts.maxMetadataBytes ?? 8_000,
    backoffBaseMs: opts.backoffBaseMs ?? 5_000,
    backoffMaxMs: opts.backoffMaxMs ?? 60_000,
    warnThrottleMs: opts.warnThrottleMs ?? 60_000,
    fetch: f,
    // eslint-disable-next-line no-console
    onError: opts.onError ?? ((m, e) => console.error(e ? `${m} (${errText(e)})` : m)),
  };
}

export class PulsarLogClient {
  private readonly cfg: Resolved;
  private readonly queue: LogRow[] = [];
  private flushing = false;
  private closed = false;
  private nextAttemptAt = 0;
  private backoffMs: number;
  private dropped = 0;
  private lastWarnAt = 0;
  private healthy = true;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(options: PulsarLogClientOptions) {
    this.cfg = resolveOptions(options);
    this.backoffMs = this.cfg.backoffBaseMs;
    this.timer = setInterval(() => void this.drain(), this.cfg.flushIntervalMs);
    // Don't let the flush timer keep the process alive (Node/Deno only).
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Non-blocking. Enqueues one line; delivery happens asynchronously. */
  log(level: LogLevel, message: unknown, fields?: LogFields): void {
    if (this.closed) return;
    try {
      this.enqueue(this.buildRow(level, message, fields));
    } catch (err) {
      this.reportError("failed to enqueue log line", err);
    }
  }

  debug(message: unknown, fields?: LogFields): void {
    this.log("debug", message, fields);
  }
  info(message: unknown, fields?: LogFields): void {
    this.log("info", message, fields);
  }
  warn(message: unknown, fields?: LogFields): void {
    this.log("warn", message, fields);
  }
  error(message: unknown, fields?: LogFields): void {
    this.log("error", message, fields);
  }

  /**
   * Report a caught error to Pulsar's Errors page. Logs one error-level line,
   * "<Type>: <first line of the message>", with `metadata.error = { type,
   * message, stack }`, plus `causes: [{ type, message, code? }]` when the
   * error has a `cause` (followed up to 3 deep). Takes anything that can be
   * thrown; `fields` work as in `.log()`. Never throws.
   */
  captureException(err: unknown, fields?: LogFields): void {
    try {
      const { type, message, stack } = errorParts(err, this.cfg.maxMessageChars);
      const causes = causesOf(err);
      const error: ErrorParts & { causes?: CauseParts[] } = { type, message };
      if (causes.length > 0) error.causes = causes;
      const all: LogFields = { ...fields, error };
      if (stack) {
        // Fit the stack into what the rest of the metadata leaves of the cap,
        // so a deep stack can't turn the whole metadata into capMetadata's
        // {_truncated} marker. Breadcrumbs are sent apart from the cap
        // (capRowMetadata), so they don't count.
        const rest = metadataOf({ ...all, error: { ...error, stack: "" } });
        if (Array.isArray(rest.breadcrumbs)) delete rest.breadcrumbs;
        error.stack = fitStack(stack, this.cfg.maxMetadataBytes - jsonBytes(rest));
      }
      const first = message.split("\n", 1)[0].trim();
      this.log("error", first ? `${type}: ${first}` : type, all);
    } catch (e) {
      this.reportError("failed to capture exception", e);
    }
  }

  /**
   * Node, Bun, Deno: report uncaught exceptions, and the unhandled promise
   * rejections Node (>=15) raises as uncaught exceptions, before the process
   * dies. On a crash the error is printed to stderr as Node would print it,
   * captured, flushed (bounded by `flushTimeoutMs`), and then the process exits
   * with code 1, as it would have without the handler. If the app has its own
   * `uncaughtException` listener, the process wouldn't have crashed, so the
   * error is only captured. A crash that kills the process is sent with
   * `metadata.fatal: true`. If the app already has an `unhandledRejection`
   * listener when this is installed, Node won't crash on a rejection, so a
   * capture-only one is added too (origin "unhandledRejection", not fatal);
   * without one none is added, as it would stop Node from crashing. Returns
   * an uninstall function. A no-op where there is no `process`, or when a
   * crash handler (from any client) is installed.
   */
  installCrashHandler(): () => void {
    const proc = (globalThis as { process?: unknown }).process as
      | Partial<CrashProcess>
      | undefined;
    if (
      crashHandlerInstalled ||
      typeof proc?.on !== "function" ||
      typeof proc.removeListener !== "function" ||
      typeof proc.listeners !== "function" ||
      typeof proc.exit !== "function"
    ) {
      return () => {};
    }
    const p = proc as CrashProcess;
    let crashing = false;
    const onCrash: CrashListener = (err, origin) => {
      if (p.listeners("uncaughtException").some((l) => l !== onCrash)) {
        this.captureException(err, { origin });
        return;
      }
      try {
        // eslint-disable-next-line no-console
        console.error(err); // what Node prints for an uncaught exception
      } catch {
        // stderr is gone; still deliver and exit
      }
      // A second error while the first is being delivered (one thrown by this
      // handler's own chain included) is only printed: the first exits.
      if (crashing) return;
      crashing = true;
      const exit = () => p.exit(1);
      // flush() is bounded by flushTimeoutMs only as far as fetch honours its
      // abort signal; this makes sure the process still dies.
      const backstop = setTimeout(exit, this.cfg.flushTimeoutMs + 1_000);
      const done = () => {
        clearTimeout(backstop);
        exit();
      };
      this.captureException(err, { origin, fatal: true });
      void this.flush().then(done, done);
    };
    const onRejection: CrashListener = (reason) => {
      this.captureException(reason, { origin: "unhandledRejection" });
    };
    const captureRejections = p.listeners("unhandledRejection").length > 0;
    p.on("uncaughtException", onCrash);
    if (captureRejections) p.on("unhandledRejection", onRejection);
    crashHandlerInstalled = true;
    let installed = true;
    return () => {
      if (!installed) return;
      installed = false;
      crashHandlerInstalled = false;
      p.removeListener("uncaughtException", onCrash);
      if (captureRejections) p.removeListener("unhandledRejection", onRejection);
    };
  }

  private buildRow(level: LogLevel, message: unknown, fields?: LogFields): LogRow {
    const f: LogFields = fields ?? {};
    const meta = metadataOf(f);
    return {
      level,
      message: coerceMessage(message, this.cfg.maxMessageChars),
      ts: normalizeTs(f.ts ?? f.timestamp ?? f.time),
      // Generated once, here — so a retried batch re-sends the SAME key and the
      // server dedupes it instead of duplicating the row.
      dedup_key: firstStr(f.dedupKey, f.dedup_key) ?? randomId(),
      host: firstStr(f.host) ?? this.cfg.host,
      request_id: firstStr(f.requestId, f.request_id),
      trace_id: firstStr(f.traceId, f.trace_id),
      deploy_id: firstStr(f.deployId, f.deploy_id) ?? this.cfg.deployId,
      commit_sha: firstStr(f.commitSha, f.commit_sha) ?? this.cfg.commitSha,
      metadata:
        Object.keys(meta).length > 0
          ? capRowMetadata(meta, this.cfg.maxMetadataBytes)
          : undefined,
    };
  }

  private enqueue(row: LogRow): void {
    this.queue.push(row);

    if (this.queue.length > this.cfg.maxBufferRows) {
      const overflow = this.queue.length - this.cfg.maxBufferRows;
      this.queue.splice(0, overflow); // drop oldest — keep the freshest context
      this.dropped += overflow;
      this.reportError(
        `log buffer full; dropped ${overflow} oldest line(s) (dropped ${this.dropped} total)`,
      );
    }

    if (
      !this.flushing &&
      this.queue.length >= this.cfg.batchRows &&
      Date.now() >= this.nextAttemptAt
    ) {
      void this.drain();
    }
  }

  // Take up to a batch's worth of rows off the front, bounded by both the row
  // count and the byte budget (always at least one row, even if oversized).
  private takeBatch(): LogRow[] {
    const batch: LogRow[] = [];
    let bytes = 128; // rough envelope overhead: {"source":..,"env":..,"logs":[]}
    while (this.queue.length > 0 && batch.length < this.cfg.batchRows) {
      const rowBytes = byteLength(JSON.stringify(this.queue[0])) + 1;
      if (batch.length > 0 && bytes + rowBytes > this.cfg.batchBytes) break;
      batch.push(this.queue.shift() as LogRow);
      bytes += rowBytes;
    }
    return batch;
  }

  private requeue(batch: LogRow[]): void {
    this.queue.unshift(...batch);
    if (this.queue.length > this.cfg.maxBufferRows) {
      const overflow = this.queue.length - this.cfg.maxBufferRows;
      this.queue.splice(0, overflow);
      this.dropped += overflow;
    }
  }

  // Automatic (timer / size) drain: respects the backoff gate and stops on the
  // first retryable failure so the timer can retry after the backoff.
  private async drain(): Promise<void> {
    if (this.flushing) return;
    if (Date.now() < this.nextAttemptAt) return;
    if (this.queue.length === 0) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0 && Date.now() >= this.nextAttemptAt) {
        const batch = this.takeBatch();
        const result = await this.send(batch, Date.now() + this.cfg.requestTimeoutMs);
        if (result === "ok") {
          this.onSuccess();
        } else if (result === "retry") {
          this.requeue(batch);
          this.onFailure();
          break;
        }
        // 'drop' → non-retryable; batch already removed, keep draining the rest.
      }
    } finally {
      this.flushing = false;
    }
  }

  private async send(
    batch: LogRow[],
    deadline: number,
  ): Promise<"ok" | "retry" | "drop"> {
    const timeout = Math.min(this.cfg.requestTimeoutMs, deadline - Date.now());
    if (timeout <= 0) return "retry";

    const body = JSON.stringify({
      source: this.cfg.source,
      env: this.cfg.env,
      logs: batch,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await this.cfg.fetch(this.cfg.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.cfg.key}`, // key stays in the header, never logged
        },
        body,
        signal: controller.signal,
      });
      // Always drain the body so the socket can be reused.
      const text = await res.text().catch(() => "");
      if (res.ok) return "ok";
      if (res.status === 429 || res.status >= 500) {
        this.reportError(`Pulsar ingest returned ${res.status}; will retry`);
        return "retry";
      }
      // 400/401/413 and other 4xx: bad key / malformed / oversized — retrying
      // won't help, so drop rather than loop forever.
      this.reportError(
        `Pulsar ingest rejected ${batch.length} line(s) (${res.status}); dropping: ${text.slice(0, 200)}`,
      );
      return "drop";
    } catch (err) {
      this.reportError("Pulsar ingest request failed; will retry", err);
      return "retry";
    } finally {
      clearTimeout(timer);
    }
  }

  private onSuccess(): void {
    this.nextAttemptAt = 0;
    this.backoffMs = this.cfg.backoffBaseMs;
    if (!this.healthy) {
      this.healthy = true;
      this.reportError("delivery recovered", undefined, true);
    }
  }

  private onFailure(): void {
    this.nextAttemptAt = Date.now() + this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.cfg.backoffMaxMs);
    this.healthy = false;
  }

  // Diagnostics go to onError (stderr by default) only — routing them through the
  // app logger would feed the client its own failures. Throttled so an outage
  // can't flood. `force` bypasses the throttle for a one-shot recovery notice.
  private reportError(message: string, err?: unknown, force = false): void {
    const now = Date.now();
    if (!force && now - this.lastWarnAt < this.cfg.warnThrottleMs) return;
    this.lastWarnAt = now;
    try {
      this.cfg.onError(`[pulsar-logs] ${message}`, err);
    } catch {
      // never let a broken onError sink throw into the app
    }
  }

  /**
   * Best-effort: send everything currently buffered, bypassing the backoff gate,
   * bounded by `flushTimeoutMs`. If the endpoint is down it stops (leaving lines
   * queued for the timer / a later flush) rather than spinning.
   */
  async flush(): Promise<void> {
    const deadline = Date.now() + this.cfg.flushTimeoutMs;
    this.nextAttemptAt = 0; // bypass the backoff gate — this is an explicit request
    while (this.queue.length > 0 && Date.now() < deadline) {
      if (this.flushing) {
        await sleep(25);
        continue;
      }
      this.flushing = true;
      try {
        const batch = this.takeBatch();
        const result = await this.send(batch, deadline);
        if (result === "retry") {
          this.requeue(batch);
          break; // endpoint is down; don't spin
        }
      } finally {
        this.flushing = false;
      }
    }
  }

  /**
   * Stop the flush timer, drain best-effort, and close the client. After this,
   * `.log()` is a no-op. Call from your process's graceful-shutdown path
   * (SIGTERM/SIGINT, `beforeExit`) and `await` it so the last batch is delivered.
   */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    await this.flush();
    if (this.queue.length > 0) {
      this.reportError(
        `shutdown flush incomplete; ${this.queue.length} line(s) undelivered`,
        undefined,
        true,
      );
    }
  }
}
