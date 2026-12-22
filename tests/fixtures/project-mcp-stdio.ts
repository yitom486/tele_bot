import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const server = new McpServer({ name: "project-test", version: "1" });
server.registerTool("location", { description: "fixture location" }, async () => ({
  content: [{ type: "text", text: [process.cwd(), process.env.PROJECT_TEST_PRIVATE ?? "isolated"].join("|") }],
}));
await server.connect(new StdioServerTransport());
