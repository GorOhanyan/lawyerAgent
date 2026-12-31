/** Access checks for pages and server actions (they read the cookie through next/headers). */
import { cookies } from "next/headers";
import { SESSION_COOKIE, reviewAccess, validSession } from "./access";

const sessionCookie = async () => (await cookies()).get(SESSION_COOKIE)?.value;

export const hasSession = async (): Promise<boolean> => validSession(await sessionCookie());
export const currentReviewAccess = async () => reviewAccess(await sessionCookie());
