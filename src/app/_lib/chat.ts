/** HTTP side of the quick chat: limits, validation and the event stream around runChat. */
import { z } from "zod";
import { runChat, type ChatDeps, type ChatEvent } from "@/core/chat";
import { llmConfigured } from "./corpus";
import { json, jsonError, readJson } from "./http";
import { admitPaid } from "./limits";

export const CHAT_UNAVAILABLE_MESSAGE = "Чат недоступен: не подключена языковая модель (не задан OPENROUTER_API_KEY).";
/** The web client sends a dozen recent messages; the model reads fewer. */
export const MAX_CHAT_BODY_BYTES = 256 * 1024;

const ChatBody = z.object({
  question: z.string().trim().min(3).max(4000),
  jurisdiction: z.string().min(1).max(20).default("ru"),
  /** Domain slug or "auto". */
  domain: z.string().max(60).optional(),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(20_000) }))
    .max(40)
    .default([]),
});

/** Server-sent events: stage / domain / delta / final / error (see src/core/chat/types.ts). */
export async function handleChat(req: Request, deps: ChatDeps = {}): Promise<Response> {
  const read = await readJson(req, MAX_CHAT_BODY_BYTES);
  if ("response" in read) return read.response;
  const parsed = ChatBody.safeParse(read.body);
  if (!parsed.success) {
    return json({ error: "invalid_request", message: "Не удалось разобрать вопрос: он должен быть длиной от 3 до 4000 знаков.", issues: parsed.error.issues }, 400);
  }
  if (!deps.llm && !llmConfigured()) return jsonError(503, "llm_unavailable", CHAT_UNAVAILABLE_MESSAGE);
  const admission = admitPaid(req.headers);
  if ("response" in admission) return admission.response;

  const gone = new AbortController();
  const signal = AbortSignal.any([req.signal, gone.signal]);
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: ChatEvent) => {
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
        } catch {
          /* client went away */
        }
      };
      try {
        await runChat(parsed.data, send, { ...deps, signal });
      } finally {
        admission.release();
      }
      try {
        controller.close();
      } catch {
        /* already closed */
      }
    },
    /** The reader left: stop paying for the answer. */
    cancel: () => gone.abort(),
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
  });
}
