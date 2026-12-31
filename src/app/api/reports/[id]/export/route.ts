import { serve } from "@/app/_lib/access";
import { handleExportReport } from "@/app/_lib/handlers";

export const dynamic = "force-dynamic";

export const GET = (req: Request, ctx: { params: Promise<{ id: string }> }) =>
  serve(req, "GET /api/reports/[id]/export", async () => handleExportReport((await ctx.params).id));
