import { serve } from "@/app/_lib/access";
import { handleGetQueryStatus } from "@/app/_lib/handlers";

export const dynamic = "force-dynamic";

export const GET = (req: Request, ctx: { params: Promise<{ id: string }> }) =>
  serve(req, "GET /api/queries/[id]/status", async () => handleGetQueryStatus((await ctx.params).id));
