export type ProjectResourceKind = "rule" | "skill" | "agent" | "plugin" | "hook" | "manifest" | "workflow";

export interface ProjectResourceDto {
  kind: ProjectResourceKind;
  name: string;
  source: string;
  id?: string;
  command?: string;
  nativeAgent?: boolean;
  status: "discovered" | "native" | "blocked" | "conflict" | "available" | "approved" | "stale"
    | "ready" | "sent" | "listed" | "read" | "requested";
  reason?: string;
}

export interface ProjectServerDto {
  id: string;
  name: string;
  source: string;
  status: "native" | "conflict" | "blocked" | "available" | "approved" | "connected" | "failed" | "stale";
  target?: string;
  tools?: string[];
  listed?: boolean;
  reason?: string;
}

export interface ProjectConfigDto {
  resources: ProjectResourceDto[];
  servers: ProjectServerDto[];
  warnings: string[];
  busy: boolean;
}

export interface ProjectConfigChange {
  id: string;
  enabled: boolean;
}

export type ProjectConfigResult = { ok: true; report: ProjectConfigDto } | { ok: false; error: string };

// Keep the project namespace separate from the runtime's cached slash commands.
export function projectInvocation(text: string) {
  const match = /^\s*(\/p-(?:agent|flow)-\S*)(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? { command: match[1]!.toLowerCase(), task: match[2]?.trim() ?? "" } : undefined;
}
