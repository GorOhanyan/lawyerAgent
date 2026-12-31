/** Small HTTP helpers shared by the API handlers and the middleware. */

export const json = (body: unknown, status = 200, headers?: HeadersInit): Response => Response.json(body, { status, headers });

/** `error` is a stable code for programs, `message` is the text the UI shows. */
export const jsonError = (status: number, error: string, message: string, headers?: HeadersInit): Response => json({ error, message }, status, headers);

/** An error whose message is written for the user; the text of any other error never leaves the server. */
export class UserError extends Error {}

/** Reads the body as text, giving up as soon as it exceeds `max` bytes (Content-Length may be absent or wrong). */
async function readLimited(req: Request, max: number): Promise<string | null> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Parsed JSON body, or the ready 413 / 400 answer. */
export async function readJson(req: Request, maxBytes: number): Promise<{ body: unknown } | { response: Response }> {
  const raw = await readLimited(req, maxBytes);
  if (raw === null) {
    return { response: json({ error: "payload_too_large", message: `Запрос слишком большой: допустимо до ${Math.floor(maxBytes / 1024)} КБ.`, max_bytes: maxBytes }, 413) };
  }
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { response: jsonError(400, "invalid_json", "Тело запроса — не JSON.") };
  }
}
