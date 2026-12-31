import { sql } from "drizzle-orm";
import { getDb } from "@/core/db";

export const dynamic = "force-dynamic";

export async function GET() {
  let db: "ok" | "down" | "unconfigured" = "unconfigured";
  if (process.env.DATABASE_URL) {
    try {
      await getDb().execute(sql`select 1`);
      db = "ok";
    } catch (err) {
      console.error("health: db check failed:", err);
      db = "down";
    }
  }
  return Response.json({ status: "ok", db });
}
