import { createHash } from "node:crypto";
import type { OperationsDiagnosis } from "../shared/operations";

// Each caller supplies its own last observation. No cross-session suppression or state writes.
export function compactDiagnosis({ status, issues, windowMinutes }: OperationsDiagnosis, previous?: string) {
  if (!issues.length) return { status };
  // Retain state changes and worsening counters. Ignore sample timing, free bytes and small load fluctuations.
  const signatures = issues
    .map((i) =>
      JSON.stringify([
        i.node,
        i.kind,
        i.code,
        i.state,
        i.httpStatus,
        i.count,
        i.restarts,
        i.threshold,
        i.hoursLeft === undefined ? null : Math.ceil(i.hoursLeft / 24),
        i.percent == null ? null : Math.floor(i.percent / 5),
      ]),
    )
    .sort();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([status, windowMinutes, signatures]))
    .digest("hex")
    .slice(0, 16);
  if (previous === fingerprint) return { status, fingerprint, unchanged: true };
  return { status, fingerprint, windowMinutes, issues };
}
