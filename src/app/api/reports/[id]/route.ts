import { serve } from "@/app/_lib/access";
import { handleGetReport } from "@/app/_lib/handlers";

export const dynamic = "force-dynamic";

export const GET = (req: Request, ctx: { params: Promise<{ id: string }> }) =>
  serve(req, "GET /api/reports/[id]", async () => handleGetReport((await ctx.params).id));
