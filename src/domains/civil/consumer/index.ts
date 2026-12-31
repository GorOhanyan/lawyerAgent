import type { DomainDefinition } from "@/plugins/registry";
import { cardSchema } from "./card-schema";
import { prompts } from "./prompts";

export const definition: DomainDefinition = {
  slug: "civil/consumer",
  name: "Защита прав потребителей",
  jurisdictions: ["ru"],
  cardSchema,
  prompts,
};
