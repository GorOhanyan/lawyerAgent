/**
 * MCP tools exposed at /api/mcp (Streamable HTTP, @modelcontextprotocol/sdk).
 * Signatures are the contract; handlers delegate to the core.
 */
import { z } from "zod";
import { getCaseRecord, searchCaseHits, type CaseDeps } from "@/app/_lib/cases";
import { llmConfigured } from "@/app/_lib/corpus";
import { LLM_UNAVAILABLE_MESSAGE } from "@/app/_lib/handlers";
import { UserError } from "@/app/_lib/http";
import { MAX_FILTER_ITEMS, MAX_REGION_CHARS, assertKnownScope, countNewReports, runQuery, type QueryRequest, type ReportDeps } from "@/app/_lib/reports";
import { InstanceLevel, type Report } from "@/core/types";

export const practiceStatsInput = z.object({
  query: z.string().trim().min(3).max(4000).describe("Вопрос юриста, например «границы ЗУ при увеличении площади более 10%»"),
  jurisdiction: z.string().describe('Код юрисдикции, например "ru"'),
  domain: z.string().describe('Направление, например "civil/land"'),
  period_from: z.string().date().optional(),
  period_to: z.string().date().optional(),
  instances: z.array(InstanceLevel).max(MAX_FILTER_ITEMS).optional(),
  regions: z.array(z.string().max(MAX_REGION_CHARS)).max(MAX_FILTER_ITEMS).optional(),
});
export type PracticeStatsInput = z.infer<typeof practiceStatsInput>;

export const searchCasesInput = z.object({
  query: z.string().trim().min(1).max(1000),
  jurisdiction: z.string().max(20),
  domain: z.string().max(60),
  limit: z.number().int().min(1).max(100).default(20),
});
export type SearchCasesInput = z.infer<typeof searchCasesInput>;

export const getCaseInput = z.object({ case_id: z.string().uuid() });
export type GetCaseInput = z.infer<typeof getCaseInput>;

/** Test seam: every handler takes optional deps (db / llm / registry / retrieval), defaults are the app's instances. */
export type McpDeps = ReportDeps & CaseDeps;

const reportsAvailable = (deps: McpDeps): boolean => Boolean(deps.llm || deps.answer || llmConfigured());
const toQuery = ({ query, ...rest }: PracticeStatsInput): QueryRequest => ({ text: query, ...rest });

/** Full pipeline (answerQuery): the report is stored in `reports` with channel "mcp". */
export async function practiceStats(input: PracticeStatsInput, deps: McpDeps = {}): Promise<Report> {
  if (!reportsAvailable(deps)) throw new UserError(LLM_UNAVAILABLE_MESSAGE);
  return (await runQuery(toQuery(input), "mcp", deps)).report;
}

/** How many practice_stats calls (raw arguments) start a new paid report; calls that will be rejected start none. */
export async function newReportCalls(calls: unknown[], deps: McpDeps = {}): Promise<number> {
  if (!reportsAvailable(deps)) return 0;
  const queries = calls.flatMap((args) => {
    const parsed = practiceStatsInput.safeParse(args);
    if (!parsed.success) return [];
    try {
      assertKnownScope(parsed.data.jurisdiction, parsed.data.domain, deps);
    } catch {
      return [];
    }
    return [toQuery(parsed.data)];
  });
  try {
    return await countNewReports(queries, deps);
  } catch (e) {
    // The calls themselves will report the database error; until then every one of them counts.
    console.error("mcp: could not look up existing reports", e);
    return queries.length;
  }
}

export async function searchCases(
  input: SearchCasesInput,
  deps: McpDeps = {},
): Promise<{ case_id: string; court: string; case_number: string; decision_date: string; score: number }[]> {
  assertKnownScope(input.jurisdiction, input.domain, deps);
  return searchCaseHits(input, deps);
}

export async function getCase(input: GetCaseInput, deps: McpDeps = {}): Promise<Record<string, unknown>> {
  return getCaseRecord(input.case_id, deps);
}

/** Tools that call paid models (report pipeline, embeddings of the query) and so count towards the limits. */
export const PAID_TOOLS: ReadonlySet<string> = new Set(["practice_stats", "search_cases"]);

export const mcpTools = {
  practice_stats: {
    description: "Аналитическая справка: сценарии, доли исходов (считаются кодом), факторы, примеры с цитатами и отдельное правовое заключение модели с дисклеймером.",
    input: practiceStatsInput,
    handler: practiceStats,
  },
  search_cases: { description: "Гибридный поиск решений.", input: searchCasesInput, handler: searchCases },
  get_case: { description: "Карточка дела и текст решения.", input: getCaseInput, handler: getCase },
} as const;
