/** What the user sees when the chat fails: never SQL, parameters or a stack trace. */

/** An error whose message is written for the user and may be shown as is. */
export class UserFacingError extends Error {
  override name = "UserFacingError";
}

const DB_DOWN_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "57P01", "57P03", "08006", "08001", "08003", "08004"]);

/** True for connection-level DB failures (walks the `cause` chain; drizzle wraps driver errors in "Failed query"). */
export function isDbUnavailable(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 6; i++, e = (e as { cause?: unknown }).cause) {
    const x = e as { code?: unknown; message?: unknown; errors?: unknown[] };
    if (typeof x.code === "string" && DB_DOWN_CODES.has(x.code)) return true;
    if (Array.isArray(x.errors) && x.errors.some(isDbUnavailable)) return true;
    if (typeof x.message === "string" && /ECONNREFUSED|connection terminated|server closed the connection|the database system is (starting up|shutting down)/i.test(x.message)) return true;
  }
  return false;
}

/** The only error text a user ever sees. */
export function userErrorMessage(err: unknown): string {
  if (err instanceof UserFacingError) return err.message;
  return isDbUnavailable(err) ? "База данных недоступна, попробуйте через минуту" : "Не удалось получить ответ, попробуйте ещё раз";
}
