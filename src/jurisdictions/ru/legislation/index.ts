/**
 * Legislation adapters for RU.
 *  - pravo-actual: actual.pravo.gov.ru, official consolidated editions (acts of the civil domains, see actual-catalog.ts);
 *  - pravo-gov: pravo.gov.ru official publication (first-publication texts, HTTP);
 *  - consultant / garant: import of К+ / Гарант exports (RTF/DOCX/HTML) from a folder (--dir);
 *  - files: same importer with format auto-detection (generic noise rules).
 * TODO: vsrf.ru (Plenum resolutions, reviews).
 * All format assumptions: format-mapping.ts (+ pravo-gov.ts endpoints).
 */
import type { LegislationSource } from "@/plugins/registry";
import { createActualPravoSource } from "./actual-pravo";
import { createFilesSource } from "./files";
import { createPravoGovSource } from "./pravo-gov";

export const legislationSources: LegislationSource[] = [
  createActualPravoSource(),
  createPravoGovSource(),
  createFilesSource("consultant", "КонсультантПлюс (импорт выгрузок)", "consultant"),
  createFilesSource("garant", "Гарант (импорт выгрузок)", "garant"),
  createFilesSource("files", "Файлы из папки (RTF/DOCX/HTML)", "generic"),
];
