// Public types for the framework-agnostic Pulsar log client.
//
// These mirror the log ingest endpoint's contract (POST /api/ingest/logs: row
// shape + batch envelope) so the client can be used against the live endpoint
// with no adaptation. See ../../../src/server/ingest-logs/README.md.

// Our 4-value severity scale. Any spelling is accepted server-side (the endpoint
// maps err/fatal/warning/http/verbose/… onto these), but these are the canonical
// values the client's typed API steers callers toward.
export type LogLevel = "debug" | "info" | "warn" | "error";

// Per-line fields passed to `.log(level, message, fields?)`. The KNOWN envelope
// keys below are lifted to first-class row columns; every OTHER key becomes part
// of the row's `metadata` object. Both snake_case and camelCase are accepted for
// the known keys so the client fits whatever an app already uses.
export interface LogFields {
  requestId?: string;
  request_id?: string;
  traceId?: string;
  trace_id?: string;
  deployId?: string;
  deploy_id?: string;
  commitSha?: string;
  commit_sha?: string;
  /** Explicit idempotency key. Omit and the client generates a unique one per line. */
  dedupKey?: string;
  dedup_key?: string;
  /** Overrides the client-level host for this one line. */
  host?: string;
  /** Event time; defaults to now. String/number/Date all accepted. */
  ts?: string | number | Date;
  timestamp?: string | number | Date;
  time?: string | number | Date;
  /**
   * The user this line happened to, sent as `metadata.user_id`: an opaque id
   * (an account id, never an email: the endpoint drops one that holds an email
   * address). The Errors page counts users per issue. Before 0.2.0 it was sent
   * as `metadata.userId`, as ordinary metadata.
   */
  userId?: string | number;
  user_id?: string | number;
  /** What happened just before this line, oldest first (`metadata.breadcrumbs`). */
  breadcrumbs?: Breadcrumb[];
  /** Your own grouping key for the Errors page (`metadata.fingerprint`, up to
   *  200 chars): lines with the same one are one issue, whatever their text. */
  fingerprint?: string;
  // Anything else is treated as metadata.
  [key: string]: unknown;
}

// One step on the way to an error, shown on the issue's page as "Before this
// error". The endpoint keeps the newest 50 that fit in 8 KB; the client sends
// only those, with only these four keys.
export interface Breadcrumb {
  /** When it happened. An item without a valid time is dropped. */
  ts: string | number | Date;
  /** A slug such as "navigation" or "http" (`^[a-z][a-z0-9_.-]{0,31}$`); anything else shows as "default". */
  category?: string;
  /** What happened; the first 300 chars are kept. */
  message: string;
  level?: LogLevel;
}

export interface PulsarLogClientOptions {
  /** Full `ingest-logs` endpoint URL. */
  url: string;
  /** Bearer key. On the per-source-key path it BINDS the source (body source is ignored). */
  key: string;
  /** Stable source slug (`^[a-z0-9][a-z0-9._-]{0,63}$`). */
  source: string;
  /**
   * Environment reported as the batch `env` (production / staging / local / …).
   * DECOUPLED from `source` on purpose: report `env=local` with the SAME stable
   * source instead of hacking a "-local" suffix onto the name. Default "development".
   */
  env?: string;

  // Stable per-process identity applied to every row (each overridable per line).
  /** Emitting host/instance label. */
  host?: string;
  /** Deploy lifecycle correlation id. */
  deployId?: string;
  /** Commit sha of the running code. */
  commitSha?: string;

  // ── Tuning (defaults mirror the endpoint's caps; you rarely need these) ──────
  /** Max rows per POST. Default 200 (< the endpoint's 500 cap). */
  batchRows?: number;
  /** Max serialized batch bytes. Default 200_000 (< the endpoint's 256 KB cap). */
  batchBytes?: number;
  /** Background flush cadence. Default 5000ms. */
  flushIntervalMs?: number;
  /** Hard buffer ceiling; oldest lines dropped past this. Default 10_000. */
  maxBufferRows?: number;
  /** Per-request timeout. Default 10_000ms. */
  requestTimeoutMs?: number;
  /** Best-effort drain budget for `.flush()` / `.shutdown()`. Default 4000ms. */
  flushTimeoutMs?: number;
  /** Message truncation cap. Default 8000 chars (<= the endpoint's 8192). */
  maxMessageChars?: number;
  /** Metadata byte cap. Default 8000 (<= the endpoint's 8192). */
  maxMetadataBytes?: number;
  /** First retry backoff. Default 5000ms. */
  backoffBaseMs?: number;
  /** Backoff ceiling. Default 60_000ms. */
  backoffMaxMs?: number;
  /** Minimum gap between self-diagnostics. Default 60_000ms. */
  warnThrottleMs?: number;

  /** fetch implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Sink for the client's OWN diagnostics (delivery failures, dropped lines).
   * Defaults to `console.error` (stderr in Node). NEVER route this back through
   * your app logger — that would feed the client its own failures.
   */
  onError?: (message: string, error?: unknown) => void;
}

// The wire shape of one row, matching the endpoint. Undefined fields are dropped
// by JSON.stringify, so an absent column simply isn't sent.
export interface LogRow {
  level: LogLevel;
  message: string;
  ts: string;
  dedup_key: string;
  host?: string;
  request_id?: string;
  trace_id?: string;
  deploy_id?: string;
  commit_sha?: string;
  metadata?: unknown;
}
