/**
 * HTTP sources for sudact.ru and the sudrf.ru (ГАС «Правосудие») skeleton.
 * They complement the folder imports with older/fresh decisions; all are OFF unless
 * PRACTICE_<ID>_ENABLED=true (see http.ts). sudact is mapped against the live markup (sudact-parse.ts);
 * sudrf is not implemented yet. kad has its own archive-aware source in kad-archive.ts.
 */
import { NotImplementedError } from "@/core/errors";
import { normalizeText } from "@/core/ingest/practice/text";
import type { PracticeRef, PracticeSource, PracticeSourceListOptions, RawDecision } from "@/plugins/registry";
import { assembleDecision } from "./folder-source";
import { createHttpClient, type HttpClient } from "./http";
import { sudactRawDecision } from "./sudact-archive";
import { parseDocPage, parseTopicPage } from "./sudact-parse";

interface HttpSourceHooks {
  baseUrl: string;
  /** One page of search results -> refs (empty array ends paging). */
  list(client: HttpClient, base: string, opts: PracticeSourceListOptions, page: number): Promise<PracticeRef[]>;
  /** Document page -> plain text (before normalization). */
  fetchText(client: HttpClient, ref: PracticeRef, signal?: AbortSignal): Promise<string>;
  /** Optional: build the whole decision (structured metadata) instead of header-parsing the text. */
  fetchDecision?(client: HttpClient, ref: PracticeRef, signal?: AbortSignal): Promise<RawDecision>;
}

export function createHttpSource(opts: {
  id: string;
  name: string;
  hooks?: HttpSourceHooks;
  client?: HttpClient;
}): PracticeSource {
  const client = opts.client ?? createHttpClient({ id: opts.id });
  const { hooks } = opts;
  const notReady = () => new NotImplementedError(`ru/practice/${opts.id}: live listing/markup mapping`);
  return {
    id: opts.id,
    name: opts.name,
    async *list(o: PracticeSourceListOptions = {}): AsyncIterable<PracticeRef> {
      // Gate first: a disabled source must fail loudly before anything else.
      client.assertEnabled();
      if (!hooks) throw notReady();
      const base = client.baseUrl(hooks.baseUrl);
      let n = 0;
      for (let page = 1; ; page++) {
        const refs = await hooks.list(client, base, o, page);
        if (refs.length === 0) return;
        for (const ref of refs) {
          if (o.limit !== undefined && n >= o.limit) return;
          n++;
          yield ref;
        }
      }
    },
    async fetch(ref: PracticeRef, fo?: { signal?: AbortSignal }): Promise<RawDecision> {
      client.assertEnabled();
      if (!hooks) throw notReady();
      if (hooks.fetchDecision) return hooks.fetchDecision(client, ref, fo?.signal);
      const text = normalizeText(await hooks.fetchText(client, ref, fo?.signal));
      return assembleDecision(text, { url: ref.url }, { externalId: ref.externalId, vendor: opts.id, url: ref.url });
    },
  };
}

/**
 * sudact.ru (live, env-gated): `query` is a topic slug (/practice/<slug>/, e.g. "po-tszh"); pages are listed with ?page=N.
 * The markup mapping is verified against live pages (sudact-parse.ts). For bulk downloads use the resumable crawler
 * (pnpm crawl:sudact) + the offline "sudact-archive" source instead.
 */
export const sudactHooks: HttpSourceHooks = {
  baseUrl: "https://sudact.ru",
  async list(client, base, o, page) {
    if (!o.query) throw new Error('sudact: pass the topic slug as the query (e.g. "po-tszh"), see /practice/ on the site');
    const url = new URL(`/practice/${o.query}/${page > 1 ? `?page=${page}` : ""}`, base);
    const res = await client.get(url.toString());
    const { refs } = parseTopicPage(new TextDecoder().decode(res.bytes));
    return refs.map((r) => ({ externalId: r.id, url: new URL(`/regular/doc/${r.id}/`, base).toString() }));
  },
  async fetchText(client, ref, signal) {
    if (!ref.url) throw new Error(`sudact ref ${ref.externalId} has no url`);
    const res = await client.get(ref.url, { signal });
    return (await parseDocPage(new TextDecoder().decode(res.bytes))).text;
  },
  async fetchDecision(client, ref, signal) {
    if (!ref.url) throw new Error(`sudact ref ${ref.externalId} has no url`);
    const res = await client.get(ref.url, { signal });
    return sudactRawDecision(await parseDocPage(new TextDecoder().decode(res.bytes)), ref);
  },
};
