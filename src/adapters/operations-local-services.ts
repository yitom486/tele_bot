import { execFile } from "node:child_process";
import type { ServiceTarget } from "../config/schema";
import type { LocalServiceState, ServiceReading } from "../shared/operations";

type Target = Extract<ServiceTarget, { kind: "docker" | "systemd" }>;
type Result = { stdout: string; stderr: string; failure?: "denied" | "timeout" | "unavailable" | "invalid" };
export type ProbeCommand = (
  file: "systemctl" | "docker",
  args: string[],
  signal: AbortSignal,
) => Promise<Result>;
type Observation = { state: LocalServiceState; restarts: number | null };

// Fixed binaries and argument lists. Keep gateway credentials and remote Docker contexts out of probes.
const execute: ProbeCommand = (file, args, signal) =>
  new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
    if (file === "systemctl" && args.includes("--user") && process.env.XDG_RUNTIME_DIR)
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    execFile(
      "/usr/bin/" + file,
      args,
      {
        env,
        cwd: "/",
        encoding: "utf8",
        signal,
        timeout: 3500,
        killSignal: "SIGKILL",
        maxBuffer: 16384,
      },
      (error, stdout, stderr) => {
        if (error?.killed || signal.aborted) return resolve({ stdout: "", stderr: "", failure: "timeout" });
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
          return resolve({ stdout: "", stderr: "", failure: "invalid" });
        // A missing unit or container can set a nonzero code alongside valid results for its siblings.
        resolve({
          stdout,
          stderr,
          failure: !error ? undefined : error.code === "EACCES" ? "denied" : "unavailable",
        });
      },
    );
  });

function observation(state: LocalServiceState, restarts?: string): Observation {
  const count = restarts && /^\d+$/.test(restarts) ? Number(restarts) : null;
  return { state, restarts: count !== null && Number.isSafeInteger(count) ? count : null };
}

function unitState(fields: Map<string, string>): LocalServiceState {
  const load = fields.get("LoadState");
  if (load === "not-found") return "missing";
  if (load === "masked" || load === "error" || load === "bad-setting") return "failed";
  if (load !== "loaded") return "invalid";
  switch (fields.get("ActiveState")) {
    case "active":
    case "reloading":
    case "refreshing":
      return "running";
    case "activating":
      return fields.get("SubState") === "auto-restart" ? "restarting" : "starting";
    case "deactivating":
      return "stopping";
    case "failed":
      return "failed";
    case "inactive":
      return "inactive";
    default:
      return "invalid";
  }
}

function systemdRows(stdout: string) {
  const rows = new Map<string, Observation>();
  for (const block of stdout.trim().split(/\n\s*\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) fields.set(line.slice(0, i), line.slice(i + 1));
    }
    const id = fields.get("Id");
    if (id) rows.set(id, observation(unitState(fields), fields.get("NRestarts")));
  }
  return rows;
}

const dockerFormat =
  "{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}";
function containerState(status: string, health: string): LocalServiceState {
  switch (status) {
    case "running":
      if (health === "none" || health === "healthy") return "running";
      if (health === "starting" || health === "unhealthy") return health;
      return "invalid";
    case "restarting":
    case "paused":
      return status;
    case "dead":
      return "failed";
    case "created":
    case "exited":
    case "removing":
      return "inactive";
    default:
      return "invalid";
  }
}
function dockerRows({ stdout, stderr }: Result) {
  const rows = new Map<string, Observation>();
  for (const line of stdout.split("\n")) {
    const match = /^\/([a-zA-Z0-9_.-]+) (\w+) (\w+) (\d+)$/.exec(line.trim());
    if (match) rows.set(match[1], observation(containerState(match[2], match[3]), match[4]));
  }
  for (const line of stderr.split("\n")) {
    const match = /No such (?:container|object): ([a-zA-Z0-9_.-]+)$/i.exec(line.trim());
    if (match) rows.set(match[1], observation("missing"));
  }
  return rows;
}

export async function probeLocalServices(
  targets: Target[],
  signal: AbortSignal,
  run: ProbeCommand = execute,
): Promise<ServiceReading[]> {
  const batches = await Promise.all(
    (["user", "system", "docker"] as const).map(async (scope) => {
      const group = targets.filter((t) => (t.kind === "systemd" ? t.scope : "docker") === scope);
      if (!group.length || signal.aborted) return [];
      const names = group.map((t) => (t.kind === "systemd" ? t.unit : t.container));
      const at = Date.now();
      const start = performance.now();
      let result: Result;
      try {
        result =
          scope === "docker"
            ? await run(
                "docker",
                [
                  "--host",
                  "unix:///var/run/docker.sock",
                  "container",
                  "inspect",
                  "--format",
                  dockerFormat,
                  "--",
                  ...names,
                ],
                signal,
              )
            : await run(
                "systemctl",
                [
                  "--" + scope,
                  "--no-pager",
                  "--property=Id,LoadState,ActiveState,SubState,NRestarts",
                  "show",
                  "--",
                  ...names,
                ],
                signal,
              );
      } catch {
        result = { stdout: "", stderr: "", failure: "unavailable" };
      }
      const durationMs = Math.round(performance.now() - start);
      const rows = scope === "docker" ? dockerRows(result) : systemdRows(result.stdout);
      const fallback = observation(
        /permission denied|access denied|operation not permitted/i.test(result.stderr)
          ? "denied"
          : (result.failure ?? "invalid"),
      );
      return group.map(({ name, kind }, index) => ({
        name,
        kind,
        at,
        durationMs,
        ...(rows.get(names[index]) ?? fallback),
      }));
    }),
  );
  return batches.flat();
}
