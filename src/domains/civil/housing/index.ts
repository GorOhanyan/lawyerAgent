import type { DomainDefinition } from "@/plugins/registry";
import { cardSchema } from "./card-schema";
import { prompts } from "./prompts";

export const definition: DomainDefinition = {
  slug: "civil/housing",
  name: "Жилищные споры",
  jurisdictions: ["ru"],
  cardSchema,
  prompts,
};
