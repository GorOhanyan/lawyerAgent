import { serve } from "@/app/_lib/access";
import { handleChat } from "@/app/_lib/chat";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

export const POST = (req: Request) => serve(req, "POST /api/chat", () => handleChat(req));
