import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseDocument, ScanDocumentError } from "@/core/ingest/practice/parse";
import type { InstanceLevel } from "@/core/types";
import type { PracticeRef, PracticeSource, PracticeSourceListOptions, RawDecision } from "@/plugins/registry";
import { matchCourt } from "./document-meta";
import { assembleDecision } from "./folder-source";
import { createHttpClient, type HttpClient } from "./http";
import { KAD_UNKNOWN_COURT, kadActRequisites, readKadManifest, type KadDocumentEntry, type KadCaseMeta } from "./kad-crawler";
import { domainForKad } from "./kad-domains";
import {
  KAD_BASE,
  KAD_MAX_PAGES,
  KAD_PAGE_SIZE,
  KadPageError,
  kadSearchBody,
  looksLikeKadBlock,
  parseKadCard,
  parseKadSearchResponse,
  type KadCard,
  type KadCardDocument,
} from "./kad-parse";

function instanceFor(court: string, docType?: string): InstanceLevel {
  const type = docType?.toLowerCase() ?? "";
  if (type.startsWith("апелляц")) return "appeal";
  if (type.startsWith("кассац")) return "cassation";
  if (type.startsWith("надзор")) return "supervisory";
  return matchCourt(court)?.instance ?? "other";
}

export function kadRawDecision(entry: KadDocumentEntry, text: string): RawDecision {
  const court = entry.court === KAD_UNKNOWN_COURT ? undefined : entry.court;
  return assembleDecision(
    text,
    {
      court,
      courtCode: court ? matchCourt(court)?.code : undefined,
      docType: entry.docType,
      decisionDate: entry.decisionDate,
      caseNumber: entry.meta.caseNumber,
      instance: court ? instanceFor(court, entry.docType) : undefined,
      url: entry.url,
      relatedCaseNumbers: entry.instanceNumber ? [entry.instanceNumber] : [],
    },
    {
      externalId: entry.id,
      vendor: "kad",
      url: entry.url,
      extra: {
        caseId: entry.caseId,
        caseUrl: new URL(`/Card/${entry.caseId}`, entry.url).toString(),
        caseType: entry.meta.caseType,
        caseName: entry.meta.caseName,
        category: entry.meta.category,
        registeredAt: entry.meta.registeredAt,
        judge: entry.meta.judge,
        plaintiffs: entry.meta.plaintiffs,
        respondents: entry.meta.respondents,
        kadInstanceNumber: entry.instanceNumber,
        title: entry.title,
        domain: entry.domain,
        textStatus: entry.textStatus,
        pdfSha256: entry.sha256,
      },
    },
  );
}

function liveEntry(
  ref: PracticeRef,
  doc: KadCardDocument,
  meta: KadCaseMeta,
  bytes: Uint8Array,
  text: string,
): KadDocumentEntry {
  return {
    id: `${ref.externalId}:${doc.id}`,
    caseId: ref.externalId,
    url: doc.url,
    file: "",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    fetchedAt: new Date().toISOString(),
    title: doc.title,
    docType: doc.docType,
    ...kadActRequisites(doc, text, meta.court),
    instanceNumber: doc.instanceNumber,
    textStatus: "text",
    domain: domainForKad({ caseName: meta.caseName, title: doc.title, text, caseType: meta.caseType }),
    meta,
  };
}

/**
 * Date and court of an archived document, read anew from the saved card and text, so that parser fixes apply without
 * downloading again (archives written earlier may hold the registration date of the case).
 */
function reread(card: KadCard, entry: KadDocumentEntry, text: string): KadDocumentEntry {
  const doc = card.documents.find((d) => `${entry.caseId}:${d.id}` === entry.id);
  if (!doc) throw new Error(`kad document ${entry.id} is not on the saved case card`);
  return { ...entry, ...kadActRequisites(doc, text, entry.meta.court) };
}

/**
 * "kad" reads a crawler archive when --dir is present (offline), otherwise it uses public Caseflow.
 * A live fetch returns the first document with a text layer; scanned PDFs are skipped without OCR.
 */
export function createKadSource(client: HttpClient = createHttpClient({ id: "kad" })): PracticeSource {
  // Documents of one case are listed in a row and share its card. Every listing forgets it: the archive may have changed.
  let lastCard: { key: string; card: KadCard } | undefined;
  const savedCard = async (textPath: string, entry: KadDocumentEntry): Promise<KadCard> => {
    const path = join(dirname(textPath), "..", "..", "cases", `${entry.caseId}.html`);
    const { origin } = new URL(entry.url);
    const key = `${origin} ${path}`;
    if (lastCard?.key === key) return lastCard.card;
    const card = parseKadCard(await readFile(path, "utf8"), origin);
    lastCard = { key, card };
    return card;
  };

  return {
    id: "kad",
    name: "kad.arbitr.ru (Картотека арбитражных дел)",
    async *list(opts: PracticeSourceListOptions = {}): AsyncIterable<PracticeRef> {
      if (opts.dir) {
        lastCard = undefined;
        const manifest = await readKadManifest(opts.dir);
        let n = 0;
        for (const entry of [...manifest.values()].sort((a, b) => a.id.localeCompare(b.id))) {
          if (entry.textStatus !== "text" || !entry.textFile) continue;
          if (opts.domain && entry.domain !== opts.domain) continue;
          if (opts.since && new Date(entry.fetchedAt) < opts.since) continue;
          if (opts.limit !== undefined && n >= opts.limit) return;
          n++;
          yield { externalId: entry.id, url: entry.url, path: join(opts.dir, entry.textFile) };
        }
        return;
      }

      client.assertEnabled();
      const base = client.baseUrl(KAD_BASE);
      let n = 0;
      for (let page = 1; page <= KAD_MAX_PAGES; page++) {
        const body = kadSearchBody({
          page,
          query: opts.query,
          caseType: "G",
          dateFrom: opts.since?.toISOString().slice(0, 10),
        });
        const response = await client.request(new URL("/Kad/SearchInstances", base).toString(), {
          method: "POST",
          body,
          headers: { "content-type": "application/json", "x-date-format": "iso", "x-requested-with": "XMLHttpRequest" },
          signal: opts.signal,
        });
        const listing = parseKadSearchResponse(new TextDecoder().decode(response.bytes));
        for (const item of listing.items) {
          if (opts.limit !== undefined && n >= opts.limit) return;
          n++;
          yield { externalId: item.caseId, url: new URL(`/Card/${item.caseId}`, base).toString() };
        }
        if (listing.items.length === 0 || listing.items.length < KAD_PAGE_SIZE || page >= listing.pagesCount) return;
      }
    },
    async fetch(ref: PracticeRef, fetchOpts?: { signal?: AbortSignal }): Promise<RawDecision> {
      if (ref.path) {
        const entry = JSON.parse(await readFile(ref.path.replace(/\.txt$/, ".pdf.json"), "utf8")) as KadDocumentEntry;
        if (entry.textStatus !== "text") throw new ScanDocumentError(entry.textError ?? "kad document has no text layer");
        const text = await readFile(ref.path, "utf8");
        return kadRawDecision(reread(await savedCard(ref.path, entry), entry, text), text);
      }

      client.assertEnabled();
      if (!ref.url) throw new Error(`kad ref ${ref.externalId} has no url`);
      const base = client.baseUrl(KAD_BASE);
      const cardResponse = await client.get(ref.url, { signal: fetchOpts?.signal });
      const card = parseKadCard(new TextDecoder().decode(cardResponse.bytes), base);
      const searchResponse = await client.request(new URL("/Kad/SearchInstances", base).toString(), {
        method: "POST",
        body: kadSearchBody({ page: 1, query: card.caseNumber ?? ref.externalId, caseType: "G" }),
        headers: { "content-type": "application/json", "x-date-format": "iso", "x-requested-with": "XMLHttpRequest" },
        signal: fetchOpts?.signal,
      });
      const found = parseKadSearchResponse(new TextDecoder().decode(searchResponse.bytes)).items.find(
        (item) => item.caseId === ref.externalId,
      );
      if (!found) throw new Error(`kad case ${ref.externalId} was not returned by search`);
      const meta: KadCaseMeta = {
        caseNumber: card.caseNumber ?? found.caseNumber,
        caseType: found.caseType,
        caseName: card.caseName ?? found.caseName,
        category: card.category,
        court: found.court,
        judge: found.judge,
        registeredAt: found.registeredAt,
        plaintiffs: found.plaintiffs,
        respondents: found.respondents,
      };
      let scanError: string | undefined;
      for (const doc of card.documents) {
        const response = await client.get(doc.url, { signal: fetchOpts?.signal });
        const beginning = new TextDecoder().decode(response.bytes.subarray(0, 4096));
        if (looksLikeKadBlock(beginning)) {
          throw new KadPageError("kad.arbitr.ru returned an anti-bot page instead of a PDF", "blocked");
        }
        try {
          const text = await parseDocument({ bytes: response.bytes, format: "pdf" });
          return kadRawDecision(liveEntry(ref, doc, meta, response.bytes, text), text);
        } catch (err) {
          if (!(err instanceof ScanDocumentError)) throw err;
          scanError = err.message;
        }
      }
      throw new ScanDocumentError(scanError ?? `kad case ${ref.externalId} has no PDF documents with a text layer`);
    },
  };
}
