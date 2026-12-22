import { Server, type Tool } from "@modelcontextprotocol/server";
import { z } from "zod";
import { compactDiagnosis } from "../adapters/operations-summary";
import type { OperationsDiagnosis } from "../shared/operations";

export const OPS_SERVER = "tele_bot_ops";
export const OPS_GUIDANCE =
  "仅在用户要求巡检设备或服务时，优先调用 tele_ops_check({}) 读取监控缓存。查具体节点或资源用量时用 {detail:true} 并核对目标和采样时间。" +
  "工具不可用、数据过期或不足时，再按授权做针对性的只读检查。权限被拒时不要绕过，遵从用户指定的检查方式。";

const check: Tool = {
  name: "tele_ops_check",
  description:
    "设备巡检、服务器负载、内存、磁盘、服务状态首选。Check cached host health, CPU, memory, disk, gateway, Agent, services, TLS and databases. Start with {} for issues, detail:true for readings and spend, previous for the last fingerprint.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      minutes: { type: "integer", minimum: 1, maximum: 60, default: 15 },
      detail: { type: "boolean", default: false },
      previous: { type: "string", pattern: "^[a-f0-9]{16}$" },
    },
    additionalProperties: false,
  },
};
const args = z
  .object({
    minutes: z.number().int().min(1).max(60).default(15),
    detail: z.boolean().default(false),
    previous: z
      .string()
      .regex(/^[a-f0-9]{16}$/)
      .optional(),
  })
  .strict();
const failure = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

export function createOperationsServer(
  read: (minutes: number) => OperationsDiagnosis | null,
  canList: () => boolean = () => true,
) {
  const server = new Server({ name: OPS_SERVER, version: "1.0.0" }, {
    capabilities: { tools: {} }, instructions: OPS_GUIDANCE,
  });
  server.setRequestHandler("tools/list", async () => ({ tools: canList() ? [check] : [] }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    const parsed = args.safeParse(params.arguments ?? {});
    if (params.name !== check.name || !parsed.success)
      return failure(
        "Expected tele_ops_check with optional minutes (1-60) detail (boolean) and previous (fingerprint).",
      );
    try {
      const result = read(parsed.data.minutes);
      if (!result) return failure("Operations access denied.");
      const data = parsed.data.detail ? result : compactDiagnosis(result, parsed.data.previous);
      return { content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch {
      return failure("Operations data unavailable.");
    }
  });
  return server;
}
