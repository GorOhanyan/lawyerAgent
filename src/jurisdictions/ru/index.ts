import type { JurisdictionPlugin } from "@/plugins/registry";
import { legislationSources } from "./legislation";
import { manifest } from "./manifest";
import { practiceSources } from "./practice";

export const plugin: JurisdictionPlugin = {
  manifest,
  legislation: legislationSources,
  practice: practiceSources,
};
