/** Thin HTTP handlers (parse -> core call -> map response/errors). route.ts files only add access control. */
import { llmConfigured } from "./corpus";
import { json, jsonError, readJson } from "./http";
import { admitPaid } from "./limits";
import { reportToMarkdown } from "./markdown";
import { MAX_BODY_BYTES, QueryRequest, UnknownScopeError, assertKnownScope, countNewReports, enqueueQuery, loadQueryStatus, loadReport, type ReportDeps } from "./reports";

export const LLM_UNAVAILABLE_MESSAGE = "Справка недоступна: не подключена языковая модель (не задан OPENROUTER_API_KEY). База решений работает.";

export async function handleQuery(req: Request, deps: ReportDeps = {}): Promise<Response> {
  const read = await readJson(req, MAX_BODY_BYTES);
  if ("response" in read) return read.response;
  const parsed = QueryRequest.safeParse(read.body);
  if (!parsed.success) return json({ error: "invalid_request", issues: parsed.error.issues }, 400);
  // The worker needs the key; tests inject a client or a queue producer.
  if (!deps.llm && !deps.enqueue && !llmConfigured()) return jsonError(503, "llm_unavailable", LLM_UNAVAILABLE_MESSAGE);
  try {
    assertKnownScope(parsed.data.jurisdiction, parsed.data.domain, deps);
    const reports = await countNewReports([parsed.data], deps);
    // The answer is built by the worker, so only the rate is limited here.
    const admission = admitPaid(req.headers, { reports, holds: false });
    if ("response" in admission) return admission.response;
    return json(await enqueueQuery(parsed.data, "web", deps), 202);
  } catch (e) {
    if (e instanceof UnknownScopeError) return jsonError(400, "unknown_scope", e.message);
    console.error("POST /api/query failed", e);
    return jsonError(500, "internal", "Не удалось поставить справку в очередь. Проверьте воркер и повторите запрос.");
  }
}

export async function handleGetQueryStatus(id: string, deps: ReportDeps = {}): Promise<Response> {
  const status = await loadQueryStatus(id, deps);
  return status ? json(status) : jsonError(404, "not_found", "Справка не найдена.");
}

export async function handleGetReport(id: string, deps: ReportDeps = {}): Promise<Response> {
  const stored = await loadReport(id, deps);
  return stored ? json(stored) : jsonError(404, "not_found", "Справка не найдена.");
}

export async function handleExportReport(id: string, deps: ReportDeps = {}): Promise<Response> {
  const stored = await loadReport(id, deps);
  if (!stored) return jsonError(404, "not_found", "Справка не найдена.");
  if (stored.status === "draft" || stored.status === "failed") return jsonError(409, "not_ready", "Справка ещё не готова к экспорту.");
  return new Response(reportToMarkdown(stored), {
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "content-disposition": `attachment; filename="spravka-${stored.report_id}.md"`,
    },
  });
}
