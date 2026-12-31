/**
 * Local stand-in for OpenRouter: chat completions (JSON by schema, SSE with usage.cost) and embeddings. Costs nothing.
 *
 *   FAKE_OPENROUTER_PORT=5311 tsx e2e/fake-openrouter.ts
 *
 * Words in the question switch the answer: see MODES. GET /__calls returns the counters.
 * Only models named fake/… are served, so a real model id in the settings fails loudly.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export const MODES = { truncated: "тест-обрыв", slow: "тест-медленно", error: "тест-ошибка", embeddings: "тест-векторы" } as const;
type Mode = keyof typeof MODES | "normal";

const DIM = 1024;
const COST_USD = 0.0001;

export interface Calls {
  embeddings: number;
  /** Texts sent for embedding. */
  embedded: number;
  json: number;
  stream: number;
  byMode: Record<Mode, number>;
  /** Slow answers being written now. */
  slowActive: number;
  /** Requests to anything this server does not imitate, or with a model that is not fake/… */
  unexpected: string[];
}

interface Message {
  role: string;
  content: string;
}
interface Schema {
  type?: string;
  enum?: unknown[];
  properties?: Record<string, Schema>;
  minimum?: number;
}
interface RequestBody {
  model?: string;
  messages?: Message[];
  stream?: boolean;
  response_format?: { json_schema?: { schema: Schema } };
  input?: string | string[];
  dimensions?: number;
}

/**
 * Bag of word stems hashed into DIM buckets plus a constant component. The constant raises every similarity, because
 * word overlap alone puts a short query farther from a passage than the app's relevance threshold (distance 0.5).
 */
export function fakeVector(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  const stems = new Set((text.toLowerCase().replace(/ё/g, "е").match(/[а-яa-z]{4,}/g) ?? []).map((w) => w.slice(0, 5)));
  for (const s of stems) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
    v[1 + (h % (DIM - 1))]! += 1;
  }
  const norm = Math.hypot(...v) || 1;
  const out = v.map((x) => x / norm);
  out[0] = Math.sqrt(0.7);
  const full = Math.hypot(...out);
  return out.map((x) => x / full);
}

const modeOf = (question: string): Mode => (Object.keys(MODES) as (keyof typeof MODES)[]).find((m) => question.toLowerCase().includes(MODES[m])) ?? "normal";

const DOMAIN_WORDS: [RegExp, string][] = [
  [/участ|земел|границ|межев|сервитут/i, "civil/land"],
  [/жил|квартир|кровл|высел/i, "civil/housing"],
  [/товар|потребител|неустойк|услуг/i, "civil/consumer"],
];

/** Any value that fits the schema; the search plan of the chat gets meaningful ones. */
function objectFor(schema: Schema, prompt: string): unknown {
  const question = /Последний вопрос юриста: ([\s\S]*)$/.exec(prompt)?.[1] ?? prompt;
  const fill = (s: Schema, name: string): unknown => {
    if (name === "domain" && s.enum) {
      const wanted = DOMAIN_WORDS.find(([re]) => re.test(question))?.[1] ?? "civil/land";
      return s.enum.includes(wanted) ? wanted : s.enum[0];
    }
    if (name === "search_query") {
      const words = question.replace(/тест-[а-я]+/gi, "").replace(/[^а-яёa-z0-9]+/gi, " ").trim().slice(0, 300) || "земельный участок";
      // the embedding request carries only the search query, so its failure is ordered through it
      return modeOf(question) === "embeddings" ? `${words} ${MODES.embeddings}` : words;
    }
    if (name === "norms") {
      const act = /Список актов: (.*)/.exec(prompt)?.[1]?.split("; ")[0]?.trim();
      return act ? [{ act, article: "26" }] : [];
    }
    if (s.enum) return s.enum[0];
    if (s.type === "object") return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, p]) => [k, fill(p, k)]));
    if (s.type === "array") return [];
    if (s.type === "number" || s.type === "integer") return s.minimum ?? 0;
    if (s.type === "boolean") return false;
    return "тест";
  };
  return fill(schema, "");
}

interface Passage {
  n: number;
  requisites: string;
  text: string;
}

function passagesOf(prompt: string): { cases: Passage[]; norms: number[] } {
  const [caseBlock = "", normBlock = ""] = (prompt.split("Фрагменты решений судов:\n")[1] ?? "").split("\nСтатьи законов (действующие редакции):\n");
  const heads = [...caseBlock.matchAll(/^\[C(\d+)\] (.+)$/gm)];
  const cases = heads.map((h, i) => ({ n: Number(h[1]), requisites: h[2]!, text: caseBlock.slice(h.index + h[0].length + 1, heads[i + 1]?.index ?? caseBlock.length).trim() }));
  return { cases, norms: [...normBlock.matchAll(/^\[N(\d+)\] /gm)].map((m) => Number(m[1])) };
}

/** A whole sentence of the passage, exactly as it stands there. */
function quoteFrom(text: string): string | undefined {
  const fits = text
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 40 && s.length <= 250 && !/[«»„“”"]/.test(s));
  return fits.find((s) => s.startsWith("Суд пришёл")) ?? fits[0];
}

export function answerFor(prompt: string): string {
  const { cases, norms } = passagesOf(prompt);
  const examples = cases
    .filter((c, i) => cases.findIndex((x) => x.requisites === c.requisites) === i)
    .flatMap((c) => {
      const quote = quoteFrom(c.text);
      return quote ? [{ n: c.n, quote }] : [];
    })
    .slice(0, 3);
  const [a, b = a] = examples;
  const practice =
    a && b
      ? [`- Если истец подтвердил свои доводы документами, суды обычно встают на его сторону [C${a.n}].`, `- Если доказательств мало, встречается и обратная позиция [C${b.n}].`]
      : ["По базе установить это нельзя."];
  return [
    "## Суть",
    `Исход зависит от того, какие доказательства представлены суду.${a ? ` Письменные доказательства суды исследуют в первую очередь [C${a.n}].` : ""}`,
    "",
    "## Как решают суды",
    ...practice,
    "",
    "## Примеры решений",
    ...(examples.length ? examples.map((e) => `- [C${e.n}] — суд оценил собранные доказательства. «${e.quote}»`) : ["В базе похожих дел не нашлось."]),
    "",
    "## Нормы",
    ...(norms.length ? norms.slice(0, 2).map((n) => `- [N${n}] — основание, на которое стоит опереться в этом споре.`) : ["Подходящих статей в базе не нашлось."]),
    "",
    "## Мнение и что делать",
    "Соберите письменные доказательства, проверьте сроки и заранее подготовьте ответ на возражения другой стороны.",
  ].join("\n");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens = (s: string) => Math.ceil(s.length / 3);
const usageOf = (prompt: string, reply: string) => ({
  prompt_tokens: tokens(prompt),
  completion_tokens: tokens(reply),
  total_tokens: tokens(prompt) + tokens(reply),
  cost: COST_USD,
});

/** `slowMs`: how long a slow answer takes. */
export function createFakeOpenRouter({ slowMs = 20_000 }: { slowMs?: number } = {}): Server {
  const calls: Calls = { embeddings: 0, embedded: 0, json: 0, stream: 0, byMode: { normal: 0, truncated: 0, slow: 0, error: 0, embeddings: 0 }, slowActive: 0, unexpected: [] };
  let seq = 0;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: ServerResponse, status: number, what: string) => {
    calls.unexpected.push(what);
    send(res, status, { error: { code: status, message: `fake-openrouter: ${what}` } });
  };

  async function stream(res: ServerResponse, model: string, prompt: string, mode: Mode): Promise<void> {
    let answer = answerFor(prompt);
    // cut in the middle of a word of the last section
    if (mode === "truncated") answer = answer.slice(0, answer.lastIndexOf("доказательства") + 6);
    const head = { id: `gen-fake-${++seq}`, object: "chat.completion.chunk", created: 0, model };
    const event = (rest: object) => res.write(`data: ${JSON.stringify({ ...head, ...rest })}\n\n`);
    const delta = (content: string, finish: string | null) => event({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: finish }] });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(": OPENROUTER PROCESSING\n\n");
    const pieces = answer.match(/[\s\S]{1,40}/g) ?? [];
    for (const piece of pieces) {
      delta(piece, null);
      await sleep(mode === "slow" ? slowMs / pieces.length : 5);
      if (res.destroyed) return; // the app stopped the answer
    }
    delta("", mode === "truncated" ? "length" : "stop");
    event({ choices: [], usage: usageOf(prompt, answer) });
    res.end("data: [DONE]\n\n");
  }

  async function chat(body: RequestBody, model: string, res: ServerResponse): Promise<void> {
    const prompt = body.messages?.findLast((m) => m.role === "user")?.content ?? "";
    if (!body.stream) {
      calls.json++;
      const schema = body.response_format?.json_schema?.schema;
      const content = schema ? JSON.stringify(objectFor(schema, prompt)) : answerFor(prompt);
      return send(res, 200, {
        id: `gen-fake-${++seq}`,
        object: "chat.completion",
        created: 0,
        model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: usageOf(prompt, content),
      });
    }
    calls.stream++;
    const mode = modeOf(/^Вопрос: (.*)/.exec(prompt)?.[1] ?? "");
    calls.byMode[mode]++;
    // 402 is final for the client; 5xx would be retried
    if (mode === "error") return send(res, 402, { error: { code: 402, message: "Insufficient credits (fake)" } });
    if (mode === "slow") calls.slowActive++;
    try {
      await stream(res, model, prompt, mode);
    } finally {
      if (mode === "slow") calls.slowActive--;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0]!;
    if (req.method === "GET" && path === "/__calls") return send(res, 200, calls);
    let raw = "";
    req.setEncoding("utf8");
    for await (const part of req) raw += part;
    const isChat = path.endsWith("/chat/completions");
    if (req.method !== "POST" || !(isChat || path.endsWith("/embeddings"))) return refuse(res, 404, `${req.method} ${path}`);
    const body = JSON.parse(raw) as RequestBody;
    if (!body.model?.startsWith("fake/")) return refuse(res, 400, `model ${body.model}`);
    if (isChat) return chat(body, body.model, res);
    if (body.dimensions !== undefined && body.dimensions !== DIM) return refuse(res, 400, `dimensions ${body.dimensions}`);
    const input = [body.input ?? []].flat();
    calls.embeddings++;
    calls.embedded += input.length;
    // 400 is final for the client, so the test does not wait for retries
    if (input.some((text) => text.includes(MODES.embeddings))) return send(res, 400, { error: { code: 400, message: "Embeddings are unavailable (fake)" } });
    send(res, 200, {
      object: "list",
      model: body.model,
      data: input.map((text, index) => ({ object: "embedding", index, embedding: fakeVector(text) })),
      usage: usageOf(input.join(" "), ""),
    });
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error("fake-openrouter:", err);
      if (res.headersSent) res.destroy();
      else refuse(res, 500, String(err));
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.FAKE_OPENROUTER_PORT);
  if (!Number.isInteger(port) || port <= 0) throw new Error("FAKE_OPENROUTER_PORT is not set");
  createFakeOpenRouter({ slowMs: Number(process.env.FAKE_SLOW_MS) || undefined }).listen(port, "127.0.0.1", () => console.log(`fake-openrouter: http://127.0.0.1:${port}`));
}
