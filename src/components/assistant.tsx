"use client";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { plural, ruDate } from "@/app/_lib/format";
import { RichText } from "@/components/rich-text";
import { Button } from "@/components/ui/button";
import { stripMarkers } from "@/core/chat/quotes";
import type { ChatEvent, ChatSource } from "@/core/chat/types";
import { linkClass } from "@/lib/utils";
import { ErrorNote } from "@/components/ui/error-note";

export interface AssistantOptions {
  jurisdiction: string;
  domains: { slug: string; name: string }[];
  examples: { domain: string; text: string }[];
  llmReady: boolean;
}

interface Message {
  id: number;
  role: "user" | "assistant";
  content: string;
  /** Assistant only. */
  state?: "streaming" | "done" | "error";
  stage?: string;
  sources?: ChatSource[];
  found?: number;
  domain?: string;
  seconds?: number;
  truncated?: boolean;
  wordsOnly?: boolean;
}

const STORE = "lawyerai.chat.v1";
/** The model reads the last few messages only; a long dialog must not outgrow the request limit. */
const HISTORY_MESSAGES = 12;

/** Past answers go back to the server as plain text (links are noise for the model). */
const plain = (md: string) =>
  md
    .replace(/\s?\[\d+\]\(\/cases\/[^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

async function* events(res: Response): AsyncGenerator<ChatEvent> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const data = frame.split("\n").find((l) => l.startsWith("data: "));
      if (data) yield JSON.parse(data.slice(6)) as ChatEvent;
    }
  }
}

function Sources({ sources }: { sources: ChatSource[] }) {
  const cases = sources.filter((s) => s.kind === "case");
  const cited = cases.filter((s) => s.footnote);
  const other = cases.filter((s) => !s.footnote);
  const norms = sources.filter((s) => s.kind === "norm");
  if (sources.length === 0) return null;
  const requisites = (s: ChatSource) => (s.court ? `${s.court}, дело № ${s.caseNumber}${s.date ? ` от ${ruDate(s.date)}` : ""}` : s.title);
  const caseRow = (s: ChatSource) => (
    <li key={s.id} className="space-y-0.5" data-source={s.footnote ?? undefined}>
      <div className="flex gap-2 text-[14px]">
        <span className="w-6 shrink-0 text-right font-sans text-muted-foreground">{s.footnote ? `[${s.footnote}]` : "·"}</span>
        <a href={s.href} target="_blank" rel="noopener noreferrer" className={linkClass}>{requisites(s)}</a>
      </div>
      <p className="line-clamp-2 pl-8 text-[13px] leading-5 text-muted-foreground">{s.excerpt}</p>
    </li>
  );
  return (
    <details className="group rounded-lg border border-border bg-surface/60 px-4 py-3" data-testid="sources">
      <summary className="cursor-pointer select-none text-[14px] text-secondary hover:text-foreground">
        Источники: {cases.length} {plural(cases.length, ["решение", "решения", "решений"])}, {norms.length} {plural(norms.length, ["норма", "нормы", "норм"])}
      </summary>
      <div className="mt-3 space-y-4">
        {cited.length > 0 && <ul className="space-y-3">{cited.map(caseRow)}</ul>}
        {other.length > 0 && (
          <div className="space-y-2 border-t border-border pt-3">
            <p className="text-[13px] font-medium text-foreground">Прочитаны, но в ответе не упомянуты</p>
            <ul className="space-y-3">{other.map(caseRow)}</ul>
          </div>
        )}
        {norms.length > 0 && (
          <div className="space-y-2 border-t border-border pt-3">
            <p className="text-[13px] font-medium text-foreground">Нормы</p>
            <ul className="space-y-3">
              {norms.map((s) => (
                <li key={s.id} className="space-y-0.5">
                  <span className="text-[14px] text-foreground">{s.title}</span>
                  {s.cited && <span className="ml-2 text-[12px] text-muted-foreground">в ответе</span>}
                  <p className="line-clamp-2 text-[13px] leading-5 text-muted-foreground">{s.excerpt}</p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

export function Assistant({ options }: { options: AssistantOptions }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [domain, setDomain] = useState("auto");
  const [detected, setDetected] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const seq = useRef(1);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const busy = messages.some((m) => m.state === "streaming");

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) ?? "null") as { messages: Message[]; domain: string; detected: string | null } | null;
      if (saved) {
        const msgs = saved.messages.map((m) => (m.state === "streaming" ? { ...m, state: "error" as const, content: m.content || "Ответ прерван" } : m));
        setMessages(msgs);
        setDomain(saved.domain ?? "auto");
        setDetected(saved.detected ?? null);
        seq.current = msgs.reduce((a, m) => Math.max(a, m.id), 0) + 1;
      }
    } catch {
      /* corrupted storage: start empty */
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!loaded || busy) return;
    try {
      localStorage.setItem(STORE, JSON.stringify({ messages, domain, detected }));
    } catch {
      /* quota */
    }
  }, [messages, domain, detected, loaded, busy]);

  const lastStage = messages.at(-1)?.stage;
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end", behavior: "smooth" });
  }, [messages.length, lastStage]);

  const patch = (id: number, p: Partial<Message>) => setMessages((ms) => ms.map((m) => (m.id === id ? { ...m, ...p } : m)));

  async function send(question: string, forcedDomain?: string) {
    const q = question.trim();
    if (q.length < 3 || busy || !options.llmReady) return;
    const history = messages
      .filter((m) => m.state !== "error" && m.content)
      .slice(-HISTORY_MESSAGES)
      .map((m) => ({ role: m.role, content: m.role === "assistant" ? plain(m.content) : m.content }));
    const uid = seq.current++;
    const aid = seq.current++;
    setMessages((ms) => [...ms, { id: uid, role: "user", content: q }, { id: aid, role: "assistant", content: "", state: "streaming", stage: "Отправляю вопрос" }]);
    setText("");
    const ctrl = new AbortController();
    abort.current = ctrl;
    const started = Date.now();
    const chosen = forcedDomain ?? domain;
    let raw = "";
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: q, jurisdiction: options.jurisdiction, domain: chosen === "auto" ? (detected ?? "auto") : chosen, history }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.message ?? "Не удалось получить ответ, попробуйте ещё раз");
      }
      for await (const e of events(res)) {
        if (e.type === "stage") patch(aid, { stage: e.text });
        else if (e.type === "domain") setDetected(e.domain);
        else if (e.type === "delta") {
          raw += e.text;
          patch(aid, { content: stripMarkers(raw), stage: undefined });
        } else if (e.type === "final") {
          patch(aid, { state: "done", content: e.text, sources: e.sources, found: e.found, domain: e.domain, seconds: Math.round((Date.now() - started) / 100) / 10, truncated: e.truncated, wordsOnly: e.wordsOnly, stage: undefined });
        } else if (e.type === "error") {
          patch(aid, { state: "error", content: e.message, stage: undefined });
        }
      }
      setMessages((ms) => ms.map((m) => (m.id === aid && m.state === "streaming" ? { ...m, state: "error", content: m.content || "Ответ оборвался. Повторите вопрос." } : m)));
    } catch (err) {
      const stopped = ctrl.signal.aborted;
      patch(aid, { state: "error", content: stopped ? (raw ? stripMarkers(raw) : "Остановлено") : err instanceof Error ? err.message : "Не удалось получить ответ, попробуйте ещё раз", stage: undefined });
    } finally {
      abort.current = null;
    }
  }

  const reset = () => {
    abort.current?.abort();
    setMessages([]);
    setDetected(null);
    setDomain("auto");
    try {
      localStorage.removeItem(STORE);
    } catch {
      /* ignore */
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(text);
  };
  const domainName = (slug: string | null) => options.domains.find((d) => d.slug === slug)?.name;

  return (
    <div className="mx-auto flex min-h-[calc(100vh-3.5rem)] max-w-[820px] flex-col px-4 sm:px-6">
      <div className="flex-1 space-y-8 pb-6 pt-8 sm:pt-12" aria-live="polite">
        {messages.length === 0 && (
          <div className="space-y-6">
            <header className="space-y-3">
              <h1 className="font-serif text-[30px] leading-[1.15] text-foreground sm:text-[38px]">Что говорят суды</h1>
              <p className="text-[16px] leading-[1.6] text-secondary">
                Опишите ситуацию или вопрос. Ассистент найдёт в базе решения судов и нормы закона, прочитает их и ответит как практикующий юрист — с примерами дел и дословными цитатами. Обычно за минуту.
              </p>
            </header>
            {options.examples.length > 0 && (
              <ul className="divide-y divide-border border-y border-border">
                {options.examples.map((ex) => (
                  <li key={ex.text}>
                    <button
                      type="button"
                      className="group flex w-full flex-col gap-0.5 px-1 py-3 text-left transition-colors hover:bg-raised/60 sm:flex-row sm:items-baseline sm:gap-6"
                      onClick={() => {
                        setDomain(ex.domain);
                        void send(ex.text, ex.domain);
                      }}
                    >
                      <span className="w-44 shrink-0 text-[13px] text-muted-foreground">{domainName(ex.domain)}</span>
                      <span className="font-serif text-[16px] leading-6 text-foreground group-hover:text-primary">{ex.text}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {messages.map((m) =>
          m.role === "user" ? (
            <div key={m.id} className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-raised px-4 py-2.5 text-[16px] leading-[1.55] text-foreground">{m.content}</p>
            </div>
          ) : (
            <article key={m.id} className="space-y-4">
              {m.stage && (
                <p className="flex items-center gap-2 text-[14px] text-muted-foreground" role="status">
                  <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary/70" aria-hidden />
                  {m.stage}…
                </p>
              )}
              {m.state === "error" ? (
                <ErrorNote>{m.content}</ErrorNote>
              ) : (
                m.content && (
                  <div className="text-[16px] leading-[1.65] text-foreground">
                    <RichText text={m.content} claimCount={0} />
                  </div>
                )
              )}
              {m.state === "done" && (
                <>
                  {(m.truncated || m.wordsOnly) && (
                    <div className="space-y-1 border-l-2 border-border-strong pl-3 text-[14px] leading-[1.55] text-secondary" role="note">
                      {m.truncated && <p>Ответ обрезан по лимиту длины и может быть неполным.</p>}
                      {m.wordsOnly && <p>Поиск по смыслу сейчас недоступен: решения подобраны только по словам запроса.</p>}
                    </div>
                  )}
                  {m.sources && <Sources sources={m.sources} />}
                  <p className="text-[12px] leading-5 text-muted-foreground">
                    Найдено {m.found ?? 0} {plural(m.found ?? 0, ["решение", "решения", "решений"])}; ответ — анализ модели, проверяйте по первоисточникам.
                    {m.domain && <> Направление: {domainName(m.domain) ?? m.domain}.</>}
                    {m.seconds !== undefined && <> {m.seconds} с.</>}
                  </p>
                </>
              )}
            </article>
          ),
        )}
        <div ref={bottom} />
      </div>

      <div className="sticky bottom-0 -mx-4 border-t border-border bg-background/95 px-4 pb-4 pt-3 backdrop-blur-[2px] sm:-mx-6 sm:px-6">
        {!options.llmReady && <p className="mb-2 text-[13px] text-danger">Чат недоступен: не подключена языковая модель (OPENROUTER_API_KEY).</p>}
        <form onSubmit={submit} className="rounded-xl border border-border-strong bg-surface shadow-[0_1px_2px_rgb(29_28_25/0.05)]">
          <label htmlFor="question" className="sr-only">Вопрос</label>
          <textarea
            id="question"
            rows={2}
            maxLength={4000}
            className="block max-h-48 min-h-[3.5rem] w-full resize-y rounded-t-xl bg-transparent px-4 pb-2 pt-3 text-[16px] leading-[1.55] placeholder:text-muted-foreground/80 focus-visible:outline-none"
            placeholder={messages.length ? "Уточняющий вопрос…" : "Например: можно ли уточнить границы участка, если площадь увеличивается более чем на 10%?"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(text);
              }
            }}
          />
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2">
            <label className="flex items-center gap-2 text-[13px] text-secondary">
              Направление
              <select
                className="h-8 rounded-md border border-border-strong bg-surface px-2 text-[13px] text-foreground"
                value={domain}
                disabled={busy}
                onChange={(e) => setDomain(e.target.value)}
              >
                <option value="auto">{detected ? `авто (сейчас: ${domainName(detected) ?? detected})` : "определить автоматически"}</option>
                {options.domains.map((d) => (
                  <option key={d.slug} value={d.slug}>{d.name}</option>
                ))}
              </select>
            </label>
            {messages.length > 0 && (
              <button type="button" className="text-[13px] text-muted-foreground hover:text-foreground" onClick={reset}>Новый чат</button>
            )}
            <div className="ml-auto flex items-center gap-3">
              <Link href="/detailed" className="hidden text-[13px] text-muted-foreground hover:text-foreground sm:inline">Подробная справка с долями исходов</Link>
              {busy ? (
                <Button type="button" variant="outline" size="sm" onClick={() => abort.current?.abort()}>Остановить</Button>
              ) : (
                <Button type="submit" size="sm" disabled={!options.llmReady || text.trim().length < 3}>Спросить</Button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
