// The owner's monitoring app's log client (`pulsar-logs-client` 0.2.0), copied from that repo's
// clients/pulsar-logs/src/ (client.ts, types.ts and this index), one comment made generic. It has no dependencies.
// Update it by copying those files again, not by editing them here. Used through ../index.ts.
export { PulsarLogClient } from "./client";
export type {
  Breadcrumb,
  LogLevel,
  LogFields,
  LogRow,
  PulsarLogClientOptions,
} from "./types";
