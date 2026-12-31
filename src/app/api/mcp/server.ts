/** MCP server over `mcpTools` (stateless Streamable HTTP: one server + transport per request). */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { UserError, readJson } from "@/app/_lib/http";
import { admitPaid } from "@/app/_lib/limits";
import { PAID_TOOLS, mcpTools, newReportCalls, type McpDeps } from "./tools";

const MAX_MCP_BODY_BYTES = 100 * 1024;

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export function createMcpServer(deps: McpDeps = {}): McpServer {
  const server = new McpServer({ name: "lawyerai", version: "0.1.0" });
  for (const [name, tool] of Object.entries(mcpTools)) {
    server.registerTool(name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
      try {
        // The SDK has already validated `args` against tool.input (zod).
        return text(await (tool.handler as (i: unknown, d: McpDeps) => Promise<unknown>)(args, deps));
      } catch (e) {
        console.error(`mcp tool ${name} failed`, e);
        return { isError: true, content: [{ type: "text" as const, text: e instanceof UserError ? e.message : "Не удалось выполнить запрос. Повторите позже." }] };
      }
    });
  }
  return server;
}

/** Paid tool calls in the request: a JSON-RPC batch may carry several. */
function paidCalls(body: unknown): { name: string; arguments?: unknown }[] {
  return (Array.isArray(body) ? body : [body]).filter((m) => m?.method === "tools/call" && PAID_TOOLS.has(m.params?.name)).map((m) => m.params);
}

export async function handleMcp(req: Request, deps: McpDeps = {}): Promise<Response> {
  let parsedBody: unknown;
  let release = () => {};
  if (req.method === "POST") {
    const read = await readJson(req, MAX_MCP_BODY_BYTES);
    if ("response" in read) return read.response;
    parsedBody = read.body;
    const calls = paidCalls(parsedBody);
    if (calls.length > 0) {
      const reports = await newReportCalls(calls.filter((c) => c.name === "practice_stats").map((c) => c.arguments), deps);
      const admission = admitPaid(req.headers, { cost: calls.length, reports });
      if ("response" in admission) return admission.response;
      release = admission.release;
    }
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createMcpServer(deps);
  try {
    await server.connect(transport);
    return await transport.handleRequest(req, { parsedBody });
  } finally {
    release();
    // The response is fully built for JSON responses; release the per-request server.
    void server.close();
  }
}
