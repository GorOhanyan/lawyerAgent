/**
 * Quick chat: question (+history) -> [one cheap call: domain + search query] -> passages of decisions and articles
 * -> ONE strong-model call streamed to the client -> verbatim quote check and requisites from the DB, all by code.
 */
import { chatModel, getLlm, type LlmClient, type ReasoningEffort } from "@/core/llm";
import { listActTitles, MAX_QUERY_CHARS } from "@/core/retrieval";
import { getRegistry, type PluginRegistry } from "@/plugins/registry";
import { gatherEvidence, type Evidence, type EvidenceDeps } from "./context";
import { UserFacingError, userErrorMessage } from "./errors";
import { planSearch } from "./plan";
import { NO_CASES_PHRASE, SYSTEM_PROMPT, buildMessages } from "./prompt";
import { checkNorms, ensureExampleQuotes, fixMixedScripts } from "./postprocess";
import { caseHref, caseLabel, normLabel, stripMarkers, verifyAnswer } from "./quotes";
import type { ChatEvent, ChatSource, ChatTurn } from "./types";

export interface ChatRequest {
  question: string;
  history?: ChatTurn[];
  jurisdiction: string;
  /** Domain chosen by the user; undefined/"auto" = detect with the cheap model. */
  domain?: string;
}

export interface ChatDeps extends EvidenceDeps {
  llm?: LlmClient;
  registry?: Pick<PluginRegistry, "listDomains" | "domain">;
  /** Replaces the DB/search step (tests). */
  gather?: (query: string, jurisdiction: string, domain: string, refs: { act: string; article: string }[]) => Promise<Evidence>;
  acts?: string[];
  now?: () => number;
  signal?: AbortSignal;
  searchTimeoutMs?: number;
}

/**
 * The embedded PGlite server runs one query at a time and cannot cancel it: statement_timeout has no effect there and a
 * disconnected client's query runs to the end. So the wait is limited here, to answer instead of hanging.
 */
const SEARCH_TIMEOUT_MS = 45_000;
/** The list of acts only helps the planner to name articles: a busy database must not hold the answer up. */
const ACTS_TIMEOUT_MS = 3_000;

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new UserFacingError("Поиск по базе занял слишком много времени, попробуйте через минуту")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const EXCERPT = 320;

/** Reasoning budget of the chat answer: LLM_CHAT_REASONING (off|minimal|low|medium|high), default low. */
const answerReasoning = (): ReasoningEffort => {
  const v = process.env.LLM_CHAT_REASONING;
  return v === "off" || v === "minimal" || v === "low" || v === "medium" || v === "high" ? v : "low";
};

export async function runChat(req: ChatRequest, emit: (e: ChatEvent) => void, deps: ChatDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const t0 = now();
  const registry = deps.registry ?? getRegistry();
  try {
    const llm = deps.llm ?? (await getLlm());
    const domains = registry
      .listDomains()
      .filter((d) => !d.jurisdictions?.length || d.jurisdictions.includes(req.jurisdiction))
      .map((d) => ({ slug: d.slug, name: d.name }));
    const chosen = req.domain && req.domain !== "auto" && domains.some((d) => d.slug === req.domain) ? req.domain : undefined;
    const history = req.history ?? [];

    emit({ type: "stage", stage: "plan", text: chosen ? "Готовлю поиск" : "Определяю направление и готовлю поиск" });
    const acts = deps.acts ?? (await withDeadline(listActTitles(req.jurisdiction), ACTS_TIMEOUT_MS).catch(() => []));
    let plan: Awaited<ReturnType<typeof planSearch>> | null = null;
    try {
      plan = await planSearch({ llm, question: req.question, history, jurisdiction: req.jurisdiction, domain: chosen, domains, acts, signal: deps.signal });
    } catch (err) {
      deps.signal?.throwIfAborted();
      if (!chosen) throw new UserFacingError("Не удалось определить направление вопроса. Выберите направление вручную и повторите.", { cause: err });
      console.warn("chat plan failed, searching by the raw question:", (err as Error).message);
    }
    const domain = chosen ?? plan?.domain ?? domains[0]?.slug;
    if (!domain) throw new UserFacingError("Нет доступных направлений");
    emit({ type: "domain", domain, name: domains.find((d) => d.slug === domain)?.name ?? domain, auto: !chosen });

    emit({ type: "stage", stage: "search", text: "Ищу решения и нормы" });
    const query = plan?.query ?? req.question.slice(0, MAX_QUERY_CHARS);
    const gather = deps.gather ?? ((q, j, d, r) => gatherEvidence(q, j, d, r, deps));
    const evidence = await withDeadline(gather(query, req.jurisdiction, domain, plan?.refs ?? []), deps.searchTimeoutMs ?? SEARCH_TIMEOUT_MS);
    emit({
      type: "stage",
      stage: "read",
      text: evidence.decisions ? `Читаю ${evidence.decisions} ${plural(evidence.decisions, "решение", "решения", "решений")} и ${evidence.norms.length} ${plural(evidence.norms.length, "статью", "статьи", "статей")}` : "Похожих решений не нашлось, читаю нормы",
    });

    emit({ type: "stage", stage: "write", text: "Пишу ответ" });
    let firstTokenMs: number | null = null;
    const answer = await llm.streamText(
      {
        role: "synth",
        model: chatModel(llm.models),
        purpose: "chat.answer",
        jurisdiction: req.jurisdiction,
        domain,
        system: SYSTEM_PROMPT,
        prompt: buildMessages(req.question, history, evidence.cases, evidence.norms),
        temperature: 0.2,
        maxTokens: 4500,
        reasoning: answerReasoning(),
        timeoutMs: 85_000,
        retry: { attempts: 2 },
        signal: deps.signal,
      },
      (delta) => {
        if (firstTokenMs === null) firstTokenMs = now() - t0;
        emit({ type: "delta", text: delta });
      },
    );

    const warnings: string[] = [];
    if (answer.truncated) warnings.push("ответ обрезан по лимиту длины");
    if (evidence.wordsOnly) warnings.push("поиск по смыслу недоступен, решения подобраны только по словам запроса");
    const examples = ensureExampleQuotes({ text: answer.text, cases: evidence.cases, decisionTexts: evidence.decisionTexts });
    if (examples.substituted) warnings.push(`цитат подставлено кодом: ${examples.substituted}`);
    if (examples.removed) warnings.push(`примеров без подтверждённой цитаты убрано: ${examples.removed}`);
    const verified = verifyAnswer({
      text: examples.text,
      cases: evidence.cases,
      norms: evidence.norms,
      decisionTexts: evidence.decisionTexts,
      normTexts: evidence.normTexts,
    });
    if (verified.quotes.rejected) console.warn(`chat: ${verified.quotes.rejected} unverified quotation(s) removed from the answer`);
    const noCases = evidence.decisions === 0 || answer.text.toLowerCase().includes(NO_CASES_PHRASE);
    // The model itself found nothing relevant: any decision links it still left are not evidence, drop them.
    let finalText = noCases ? dropCaseLinks(verified.text) : verified.text;
    const norms = checkNorms(finalText, evidence.norms, evidence.cases);
    finalText = norms.text;
    if (norms.unverified.length) warnings.push(`нормы вне найденного (ст. ${norms.unverified.join(", ст. ")}) помечены или убраны`);
    const scripts = fixMixedScripts(finalText);
    finalText = scripts.text;
    if (scripts.fixed.length) warnings.push(`исправлены смешанные алфавиты: ${scripts.fixed.map((f) => `${f.from} → ${f.to}`).join(", ")}`);
    for (const w of scripts.unfixed) warnings.push(`слово со смешанными алфавитами: «${w}»`);
    if (scripts.latin.length) warnings.push(`латинские слова в русском тексте: ${[...new Set(scripts.latin)].join(", ")}`);
    for (const w of warnings) console.warn(`chat: ${w}`);
    const decisionIds = noCases ? [] : verified.decisionIds;
    const sources = sourcesOf(evidence, decisionIds, noCases ? new Set() : verified.citedCases, verified.citedNorms);
    emit({
      type: "final",
      text: finalText,
      sources: noCases ? sources.filter((s) => s.kind === "norm") : sources,
      found: noCases ? 0 : evidence.decisions,
      quotes: verified.quotes,
      domain,
      timings: { firstTokenMs, totalMs: now() - t0 },
      costUsd: (answer.costUsd ?? 0) + (plan?.costUsd ?? 0),
      truncated: answer.truncated || undefined,
      wordsOnly: evidence.wordsOnly || undefined,
      warnings: warnings.length ? warnings : undefined,
    });
  } catch (err) {
    console.error("chat failed:", err);
    emit({ type: "error", message: userErrorMessage(err) });
  }
}

/** Removes decision footnotes "[1](/cases/…)" (and "([1](/cases/…))"), keeping the sentence text. */
export function dropCaseLinks(text: string): string {
  return text
    .replace(/\*\*[^*\n]*\*\*\s*(?=\[\d+\]\(\/cases\/)/g, "")
    .replace(/(?:\s*,)?\s*\((?:\[[^\]]*\]\(\/cases\/[^)]*\)\s*,?\s*)+\)/g, "")
    .replace(/\s*\[[^\]]*\]\(\/cases\/[^)]*\)/g, "")
    .replace(/[ \t]+([,.;:])/g, "$1");
}

function sourcesOf(ev: Evidence, decisionIds: string[], citedCases: Set<number>, citedNorms: Set<number>): ChatSource[] {
  const footnote = new Map(decisionIds.map((id, i) => [id, i + 1]));
  const byDecision = new Map<string, ChatSource>();
  for (const c of ev.cases) {
    const prev = byDecision.get(c.decisionId);
    if (prev) continue;
    byDecision.set(c.decisionId, {
      kind: "case",
      n: c.n,
      id: c.decisionId,
      title: caseLabel(c),
      href: caseHref(c, c.start, c.end - c.start),
      court: c.court,
      caseNumber: c.caseNumber,
      date: c.date,
      excerpt: c.text.replace(/\s+/g, " ").slice(0, EXCERPT),
      cited: false,
      footnote: footnote.get(c.decisionId),
    });
  }
  for (const c of ev.cases) if (citedCases.has(c.n) || footnote.has(c.decisionId)) byDecision.get(c.decisionId)!.cited = true;
  // footnote order first, then the decisions that were only read
  const cases = [...byDecision.values()].sort((a, b) => (a.footnote ?? 1e6) - (b.footnote ?? 1e6));
  // only articles the answer actually relies on (the rest of the search results is noise for the reader)
  const norms: ChatSource[] = ev.norms.filter((n) => citedNorms.has(n.n)).map((n) => ({
    kind: "norm",
    n: n.n,
    id: n.provisionId,
    title: normLabel(n) + (n.heading ? ` — ${n.heading}` : ""),
    excerpt: n.text.replace(/\s+/g, " ").slice(0, EXCERPT),
    cited: citedNorms.has(n.n),
  }));
  return [...cases, ...norms];
}

const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};

export { stripMarkers };
