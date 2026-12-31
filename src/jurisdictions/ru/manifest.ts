import { caseNumber } from "./case-number";
import { proceedings } from "./proceedings";
import { provisionRef } from "./provision-ref";
import type { JurisdictionManifest } from "@/plugins/registry";

/** Russian Federation. Court hierarchy is used for decision weight and the final outcome. */
export const manifest: JurisdictionManifest = {
  code: "ru",
  name: "Российская Федерация",
  language: "ru",
  ftsConfig: "russian",
  courts: [
    { code: "magistrate", name: "Мировой судья", instance: "first", rank: 1, namePatterns: ["мировой судья", "судебный участок"] },
    { code: "district", name: "Районный (городской) суд", instance: "first", rank: 1, namePatterns: ["районный суд", "городской суд"] },
    { code: "arbitration_first", name: "Арбитражный суд субъекта", instance: "first", rank: 1, namePatterns: ["арбитражный суд .* (области|края|республики|города)"] },
    { code: "appeal_general", name: "Суд субъекта (апелляция)", instance: "appeal", rank: 2, namePatterns: ["областной суд", "краевой суд", "верховный суд республики", "городской суд (москвы|санкт-петербурга|севастополя)"] },
    { code: "appeal_arbitration", name: "Арбитражный апелляционный суд", instance: "appeal", rank: 2, namePatterns: ["арбитражный апелляционный суд"] },
    { code: "cassation_general", name: "Кассационный суд общей юрисдикции", instance: "cassation", rank: 3, namePatterns: ["кассационный суд общей юрисдикции"] },
    { code: "cassation_arbitration", name: "Арбитражный суд округа", instance: "cassation", rank: 3, namePatterns: ["арбитражный суд .* округа"] },
    { code: "supreme", name: "Верховный Суд РФ", instance: "supreme", rank: 4, namePatterns: ["верховный суд российской федерации"] },
  ],
  caseNumber,
  proceedings,
  provisionRef,
};
