import { serve } from "@/app/_lib/access";
import { handleQuery } from "@/app/_lib/handlers";

export const dynamic = "force-dynamic";
/** Only stores the query and enqueues report.answer; the worker builds the report. */
export const maxDuration = 30;

export const POST = (req: Request) => serve(req, "POST /api/query", () => handleQuery(req));
