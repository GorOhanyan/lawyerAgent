import { serve } from "@/app/_lib/access";
import { handleMcp } from "./server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const handler = (req: Request) => serve(req, `${req.method} /api/mcp`, () => handleMcp(req));
export { handler as GET, handler as POST, handler as DELETE };
