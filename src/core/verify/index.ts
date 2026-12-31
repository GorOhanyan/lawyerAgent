/**
 * Verification: verbatim quote checks (string match against decisions.text), deterministic checks of the
 * synthesized text (sources, numbers, scenarios, quotes) and the critic (council.critique, models from
 * vendors other than synth when the setup has them).
 */
import { inArray } from "drizzle-orm";
import { dbOf, pct, pctRange } from "@/core/analytics";
import type { AnalyticsDeps } from "@/core/analytics";
import { schema } from "@/core/db";
import { council, getLlm, vendorOf, type LlmClient } from "@/core/llm";
import { OPINION_HEADING } from "@/core/synthesis/format";
import { OPINION_DISCLAIMER, type Report, type SourceRef } from "@/core/types";

export interface QuoteCheck {
  caseId: string;
  quote: string;
  offset: number;
  ok: boolean;
  /** Actual offset if the quote was found elsewhere in the text. */
  foundAt?: number;
}

export interface CriticIssue {
  check: string;
  severity: string;
  comment: string;
  model: string;
  /** Verbatim fragment of the text the issue refers to. */
  fragment?: string | null;
}

export interface VerificationResult {
  quotes: QuoteCheck[];
  /** Claims without sources, numbers that differ from computed stats, missed scenarios. */
  critic: { issues: CriticIssue[]; passed: boolean; costUsd?: number | null };
  passed: boolean;
}

export interface VerifyDeps extends AnalyticsDeps {
  /** Text of a decision by id (eval passes its own); default: decisions.text from the database. */
  decisionText?: (caseId: string) => Promise<string | undefined>;
}

/** Default critic checklist (PLAN §3a). */
export const CRITIC_CHECKLIST = [
  { id: "sources", text: "Нет утверждений без источника (case_id или provision_id): сноски [n] соответствуют разделу «Источники», сгенерированному кодом." },
  { id: "numbers", text: "Все проценты, n и интервалы совпадают с расчётом." },
  { id: "scenarios", text: "Не пропущены сценарии из карты сценариев." },
  { id: "limitations", text: "Раздел «Ограничения ответа» полон и корректен." },
  { id: "quotes", text: "Цитаты в тексте взяты из примеров расчёта без изменений; выводы не выходят за пределы расчёта." },
  { id: "opinion", text: "Правовое заключение подписано моделью и неизменным дисклеймером, не содержит фейковых case-ссылок и цитат из дел, не смешано со статистикой базы." },
];

const CODE = "code";

// ---------------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------------

interface QuoteRef {
  caseId: string;
  quote: string;
  offset: number;
}

function collectQuotes(report: Report): QuoteRef[] {
  const out = new Map<string, QuoteRef>();
  const add = (caseId: string, quote: string | undefined, offset: number | undefined) => {
    if (quote === undefined || offset === undefined) return;
    out.set(`${caseId}|${offset}|${quote}`, { caseId, quote, offset });
  };
  for (const s of report.scenarios) for (const e of s.examples) add(e.case_id, e.quote, e.offset);
  for (const c of report.claims) for (const src of c.sources) if (src.kind === "case") add(src.case_id, src.quote, src.offset);
  return [...out.values()];
}

/** Every quote must satisfy decisions.text.slice(offset, offset + quote.length) === quote. Plain string comparison. */
export async function verifyQuotes(report: Report, deps: VerifyDeps = {}): Promise<QuoteCheck[]> {
  const refs = collectQuotes(report);
  if (refs.length === 0) return [];
  const ids = [...new Set(refs.map((r) => r.caseId))];
  const texts = new Map<string, string>();
  if (deps.decisionText) {
    for (const id of ids) {
      const t = await deps.decisionText(id);
      if (t !== undefined) texts.set(id, t);
    }
  } else {
    const rows = await dbOf(deps)
      .select({ id: schema.decisions.id, text: schema.decisions.text })
      .from(schema.decisions)
      .where(inArray(schema.decisions.id, ids));
    for (const r of rows) texts.set(r.id, r.text);
  }
  return refs.map((r) => {
    const text = texts.get(r.caseId);
    const ok = text !== undefined && r.quote.length > 0 && text.slice(r.offset, r.offset + r.quote.length) === r.quote;
    const foundAt = !ok && text !== undefined && r.quote.length > 0 ? text.indexOf(r.quote) : -1;
    return { ...r, ok, ...(foundAt >= 0 ? { foundAt } : {}) };
  });
}

/** Removes quotes that failed the string check (examples and claim sources) and says so in limitations. */
export function applyQuoteChecks(report: Report, checks: QuoteCheck[]): Report {
  const bad = new Set(checks.filter((c) => !c.ok).map((c) => `${c.caseId}|${c.offset}|${c.quote}`));
  if (bad.size === 0) return report;
  const isBad = (caseId: string, quote?: string, offset?: number) => quote !== undefined && offset !== undefined && bad.has(`${caseId}|${offset}|${quote}`);
  const claims = report.claims.flatMap((c) => {
    const sources = c.sources.filter((s: SourceRef) => !(s.kind === "case" && isBad(s.case_id, s.quote, s.offset)));
    return sources.length ? [{ ...c, sources }] : [];
  });
  return {
    ...report,
    scenarios: report.scenarios.map((s) => ({ ...s, examples: s.examples.filter((e) => !isBad(e.case_id, e.quote, e.offset)) })),
    claims,
    limitations: {
      ...report.limitations,
      notes: [...report.limitations.notes, `${bad.size} цитат исключены из справки: не прошли дословную сверку с текстом решения.`],
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic checks of the synthesized text
// ---------------------------------------------------------------------------

const normText = (s: string) => s.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
const num = (s: string) => String(Number(s.replace(",", ".")));

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
// \b knows Latin letters only, so the edges of words that may touch Cyrillic are spelled out with \p{L}.
const CASE_REFERENCE_RE =
  /(?<![\p{L}\p{N}_])(?:case(?:_id)?(?![\p{L}\p{N}_])|дел(?:о|а|у|е|ом)\s*(?:№|n\s*\.?)|[АA]\d{2}-\d+\/\d{2,4}(?![\p{L}\p{N}_]))|\[C\d+\]/iu;
/** "n=12", the notation of the computed counts. */
const COUNT_RE = /(?<![\p{L}\p{N}_])n\s*=\s*(\d+)/giu;

function opinionIssues(text: string, report: Report): CriticIssue[] {
  const issues: CriticIssue[] = [];
  const add = (comment: string, fragment?: string) =>
    issues.push({ check: "opinion", severity: "blocker", comment, model: CODE, ...(fragment ? { fragment } : {}) });
  const opinion = report.opinion;
  if (!opinion) {
    if (text.includes(OPINION_HEADING)) add("Раздел правового заключения не подписан структурированным Report.opinion.");
    return issues;
  }

  const headingAt = text.indexOf(OPINION_HEADING);
  if (headingAt < 0) add("Нет отдельного раздела «Правовое заключение (мнение модели)».");
  const after = headingAt < 0 ? "" : text.slice(headingAt + OPINION_HEADING.length);
  const endMark = after.search(/^## Ограничения ответа/m);
  const section = endMark < 0 ? after : after.slice(0, endMark);
  if (!opinion.text.trim()) add("Правовое заключение пусто.");
  if (!opinion.model.trim()) add("Правовое заключение не подписано моделью.");
  else if (!section.includes(`Модель: ${opinion.model}`)) add("Подпись модели отсутствует в разделе правового заключения.");
  if (opinion.disclaimer !== OPINION_DISCLAIMER) add("Дисклеймер правового заключения изменён или отсутствует.");
  else if (!section.includes(opinion.disclaimer)) add("Дисклеймер не показан в разделе правового заключения.");
  if (opinion.provisions.some((s) => s.kind !== "provision")) add("Источниками правового заключения могут быть только нормы, не дела и не статистика.");

  if (UUID_RE.test(opinion.text) || CASE_REFERENCE_RE.test(opinion.text)) {
    add("Правовое заключение содержит ссылку на судебное дело или case_id; разрешены только нормы.", opinion.text.slice(0, 200));
  }
  if (/^\s*>/m.test(opinion.text)) add("Правовое заключение не должно содержать цитаты в формате судебных примеров.");
  const caseQuote = report.scenarios.flatMap((s) => s.examples).find((e) => opinion.text.includes(e.quote));
  if (caseQuote) add("Правовое заключение содержит дословную цитату из судебного дела.", caseQuote.quote.slice(0, 200));
  if (opinion.text.match(COUNT_RE)) add("Правовое заключение смешано со статистикой базы (n=...).");
  return issues;
}

/** Numbers that may legitimately occur in the text: the computed ones, and those the question/titles themselves contain. */
function allowedNumbers(report: Report) {
  const percents = new Set<string>(["95"]); // the confidence level of the Wilson interval
  const counts = new Set<string>();
  const addPct = (x: number) => percents.add(String(Math.round(x * 100)));
  for (const s of report.scenarios) {
    counts.add(String(s.n));
    for (const o of [...s.outcomes, ...s.factors.flatMap((f) => f.outcomes)]) {
      addPct(o.share);
      addPct(o.ci_low);
      addPct(o.ci_high);
      counts.add(String(o.n));
    }
    for (const f of s.factors) {
      addPct(f.share);
      counts.add(String(f.n));
    }
  }
  const lim = report.limitations;
  for (const n of [lim.checked, lim.relevant]) counts.add(String(n));
  const own = [
    report.query,
    ...report.scenarios.flatMap((s) => [s.title, s.description ?? ""]),
    ...report.uncovered_scenarios.flatMap((u) => [u.title, u.basis ?? ""]),
  ].join("\n");
  for (const m of own.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:%|процент)/giu)) percents.add(num(m[1]!));
  return { percents, counts };
}

function staticIssues(text: string, report: Report): CriticIssue[] {
  const issues: CriticIssue[] = [];
  const add = (check: string, severity: "blocker" | "major", comment: string, fragment?: string) =>
    issues.push({ check, severity, comment, model: CODE, ...(fragment ? { fragment } : {}) });
  issues.push(...opinionIssues(text, report));

  for (const c of report.claims) {
    if (!c.sources || c.sources.length === 0) add("sources", "blocker", "Утверждение без источника (case_id / provision_id / stat).", c.text.slice(0, 200));
  }
  for (const m of text.matchAll(/\[C\d+\]|\[\[[^\]]*\]\]/g)) {
    add("format", "blocker", "В пользовательском тексте остался внутренний служебный маркер.", m[0]);
  }

  const { percents, counts } = allowedNumbers(report);
  for (const m of text.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:[–—-]\s*(\d+(?:[.,]\d+)?)\s*)?%/g)) {
    for (const v of [m[1], m[2]]) {
      if (v !== undefined && !percents.has(num(v))) add("numbers", "blocker", `Процент ${v}% не совпадает с расчётом.`, m[0]);
    }
  }
  for (const m of text.matchAll(COUNT_RE)) {
    if (!counts.has(m[1]!)) add("numbers", "blocker", `n=${m[1]} не совпадает с расчётом.`, m[0]);
  }

  const lower = normText(text);
  for (const s of report.scenarios) {
    if (!lower.includes(normText(s.title))) add("scenarios", "major", `Сценарий «${s.title}» не упомянут в тексте.`, s.title);
  }
  if (!/ограничени[яй] ответа/i.test(text)) add("limitations", "major", "Нет раздела «Ограничения ответа».");

  // Quotes in the text (blockquote lines) must be quotes taken from the report examples, unchanged.
  const pool = report.scenarios.flatMap((s) => s.examples.map((e) => e.quote));
  for (const line of text.split("\n").filter((l) => l.trimStart().startsWith(">"))) {
    for (const m of line.matchAll(/«([^»]+)»/g)) {
      const q = m[1]!;
      if (!pool.some((p) => p.includes(q))) add("quotes", "blocker", "Цитата в тексте отсутствует среди проверенных цитат расчёта.", q.slice(0, 200));
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Critic
// ---------------------------------------------------------------------------

const sourceLabel = (s: SourceRef) =>
  s.kind === "case" ? `case:${s.case_id}` : s.kind === "provision" ? `provision:${s.provision_id}` : `stat:${s.path}`;

/** What the critic sees: the text, the computed numbers (the only source of truth) and every claim with its sources. */
export function buildCriticDraft(text: string, report: Report): string {
  const calc = report.scenarios.map((s, i) => ({
    path: `scenarios[${i}]`,
    title: s.title,
    n: s.n,
    outcomes: s.outcomes.map((o) => `${o.label}: ${pct(o.share)} (${o.n} из ${s.n}; ДИ ${pctRange(o.ci_low, o.ci_high)})`),
    factors: s.factors.map((f) => `${f.label}: ${f.n} из ${s.n}`),
    low_data: !!s.low_data,
    rare: !!s.rare,
  }));
  return [
    "=== ТЕКСТ СПРАВКИ ===",
    text,
    "",
    "=== РАСЧЁТ (единственный источник цифр) ===",
    JSON.stringify({ scenarios: calc, uncovered_scenarios: report.uncovered_scenarios.map((u) => u.title), limitations: report.limitations, opinion: report.opinion ?? null }, null, 1),
    "",
    "=== УТВЕРЖДЕНИЯ И ИХ ИСТОЧНИКИ ([C#] — номер по порядку) ===",
    ...report.claims.map((c, i) => `[C${i + 1}] ${c.text} — источники: ${c.sources?.length ? c.sources.map(sourceLabel).join(", ") : "НЕТ ИСТОЧНИКА"}`),
  ].join("\n");
}

/**
 * Critic models: the critic from env first, then council members, without the vendor that wrote the text.
 * If the setup has no other vendor, the configured critic reviews anyway and `warning` says so: a remark
 * about the setup must not change the status of a report.
 */
function criticModels(llm: LlmClient): { models: string[]; warning?: CriticIssue } {
  const synthVendor = vendorOf(llm.models.synth);
  const others = [llm.models.critic, ...llm.models.council].filter((m) => vendorOf(m) !== synthVendor);
  if (others.length > 0) return { models: [...new Set(others)] };
  const comment = "Критик того же поставщика, что и автор текста: независимой перепроверки не было. Задайте в LLM_CRITIC_MODEL модель другого поставщика.";
  return { models: [llm.models.critic], warning: { check: "config", severity: "minor", comment, model: CODE } };
}

/** Checklist review by the critic models + deterministic checks. A critic outage is a failure, never a silent pass. */
export async function runCritic(text: string, report: Report, deps: VerifyDeps = {}): Promise<VerificationResult["critic"]> {
  const issues: CriticIssue[] = staticIssues(text, report);
  let costUsd: number | null = null;
  let modelsOk = true;
  try {
    const llm = deps.llm ?? (await getLlm());
    const critics = criticModels(llm);
    if (critics.warning) issues.push(critics.warning);
    const res = await council.critique(llm, buildCriticDraft(text, report), CRITIC_CHECKLIST, {
      models: critics.models,
      purpose: "verify.critic",
      timeoutMs: 300_000,
      jurisdiction: report.jurisdiction,
      domain: report.domain,
    });
    costUsd = res.costUsd;
    modelsOk = res.members.every((m) => m.ok);
    issues.push(...res.issues.map((i) => ({ check: i.check, severity: i.severity, comment: i.comment, model: i.model, fragment: i.fragment })));
  } catch (err) {
    modelsOk = false;
    issues.push({ check: "other", severity: "blocker", comment: `Критик недоступен: ${(err as Error).message}`, model: CODE });
  }
  const passed = modelsOk && !issues.some((i) => i.severity !== "minor");
  return { issues, passed, costUsd };
}

export async function verifyReport(text: string, report: Report, deps: VerifyDeps = {}): Promise<VerificationResult> {
  const [quotes, critic] = await Promise.all([verifyQuotes(report, deps), runCritic(text, report, deps)]);
  return { quotes, critic, passed: quotes.every((q) => q.ok) && critic.passed };
}
