import {
  createTypedSpanStarter,
  defineTelemetrySchema,
  NOOP_TELEMETRY_CONTEXT,
  type TelemetryContext,
  type SpanStatus,
} from "@earendil-works/pi-telemetry";
import type { StartMcpSpan } from "../ports/telemetry";

const operation = {
  parents: { kind: "any" },
  startAttributes: {},
  endAttributes: {},
  status: { default: "ok", errorWhen: "Execution throws or returns a failure." },
} as const;
const schema = defineTelemetrySchema({
  version: 1,
  spans: {
    "pi.codemode": { ...operation, description: "Pi Code Mode sandbox execution" },
    "mcp.call": { ...operation, description: "One MCP proxy call including limiter wait" },
  },
});

// Only the two operations above cross the bridge. In particular, Pi exception messages,
// script sources, tool identifiers and arbitrary attributes never enter the exporter.
export function piSpanStarter(begin?: StartMcpSpan) {
  const context: TelemetryContext = {
    async startSpan({ name }, callback) {
      const close = name === "pi.codemode" || name === "mcp.call" ? begin?.(name) : undefined;
      if (!close) return callback(NOOP_TELEMETRY_CONTEXT);
      let status: SpanStatus["status"] = "ok";
      try {
        return await callback({
          ...NOOP_TELEMETRY_CONTEXT,
          setStatus(value) {
            status = value.status;
          },
        });
      } catch (error) {
        status = "error";
        throw error;
      } finally {
        close(status);
      }
    },
  };
  return createTypedSpanStarter(context, [schema]);
}
