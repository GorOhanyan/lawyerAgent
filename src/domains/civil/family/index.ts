import type { DomainDefinition } from "@/plugins/registry";
import { cardSchema } from "./card-schema";
import { prompts } from "./prompts";

export const definition: DomainDefinition = {
  slug: "civil/family",
  name: "Семейные дела",
  jurisdictions: ["ru"],
  cardSchema,
  prompts,
};
