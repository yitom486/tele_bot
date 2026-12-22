import { Database } from "bun:sqlite";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { diagnoseOperations } from "../application/operations";
import { loadConfig } from "../config/loader";
import { compactDiagnosis } from "../adapters/operations-summary";
import { diagnosisMinutes } from "../shared/operations";
import { OperationsStore } from "../storage/operations";

function fail(error: string) {
  console.error(JSON.stringify({ error }));
  return 2;
}

export function doctor(args: string[]) {
  let minutes: number | null;
  let issuesOnly: boolean;
  let previous: string | undefined;
  try {
    const { values } = parseArgs({
      args,
      options: {
        minutes: { type: "string" },
        "issues-only": { type: "boolean" },
        previous: { type: "string" },
      },
    });
    minutes = diagnosisMinutes(values.minutes);
    previous = values.previous;
    if (previous !== undefined && !/^[a-f0-9]{16}$/.test(previous))
      return fail("expected previous fingerprint");
    issuesOnly = Boolean(values["issues-only"] || previous);
  } catch {
    return fail("usage: ops:doctor [--minutes 1..60] [--issues-only] [--previous fingerprint]");
  }
  if (minutes === null) return fail("minutes must be an integer from 1 to 60");
  try {
    const result = readLocalDiagnosis(minutes);
    if (!result) return fail("operations disabled");
    console.log(JSON.stringify(issuesOnly ? compactDiagnosis(result, previous) : result));
    return result.status === "ok" ? 0 : 1;
  } catch {
    return fail("unable to read operations config or database");
  }
}

export function readLocalDiagnosis(minutes: number) {
  const config = loadConfig();
  if (!config.operations?.principals.length) return null;
  const db = new Database(join(config.session.dataDir, "tele_bot.sqlite"), { readonly: true });
  try {
    return diagnoseOperations(config.operations, new OperationsStore(db), minutes);
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exitCode = doctor(process.argv.slice(2));
