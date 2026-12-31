import type { DomainDefinition } from "@/plugins/registry";
import { cardSchema } from "./card-schema";
import { prompts } from "./prompts";

export const definition: DomainDefinition = {
  slug: "civil/contracts",
  name: "Договоры, сделки и обязательства",
  jurisdictions: ["ru"],
  cardSchema,
  prompts,
};
