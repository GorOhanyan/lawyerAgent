/**
 * Practice adapters for RU.
 *  - files / consultant / garant: import from a local folder (--dir); К+ and Гарант are never scraped;
 *  - sudact-archive: offline import of what `pnpm crawl:sudact` saved to data/sudact;
 *  - sudact / sudrf: env-gated HTTP sources (see http-sources.ts);
 *  - kad: Caseflow online or the offline crawler archive when --dir is present.
 */
import type { PracticeSource } from "@/plugins/registry";
import { consultantProfile, garantProfile } from "./export-format";
import { createFolderSource } from "./folder-source";
import { createHttpSource, sudactHooks } from "./http-sources";
import { createKadSource } from "./kad-archive";
import { createSudactArchiveSource } from "./sudact-archive";

export const practiceSources: PracticeSource[] = [
  createFolderSource({ id: "files", name: "Импорт файлов (PDF/DOCX/RTF/HTML)" }),
  createFolderSource({ id: consultantProfile.id, name: consultantProfile.name, profile: consultantProfile }),
  createFolderSource({ id: garantProfile.id, name: garantProfile.name, profile: garantProfile }),
  createHttpSource({ id: "sudact", name: "sudact.ru", hooks: sudactHooks }),
  createSudactArchiveSource(),
  createHttpSource({ id: "sudrf", name: "ГАС «Правосудие» (sudrf.ru)" }),
  createKadSource(),
];
