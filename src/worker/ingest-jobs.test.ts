/** Import jobs: the legislation source is named, partial errors are visible, a total failure fails the job. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AnyDb } from "@/core/ingest/practice/store";
import { createTestDb } from "@/core/ingest/practice/testing";
import { generatedDomains } from "@/plugins/generated";
import { createRegistry, getRegistry, type LegislationSource, type PluginRegistry, type PracticeSource } from "@/plugins/registry";
import { createHandlers, enqueue, registerJobs, type BossRegistrar } from "./jobs";

const J = "ru";
const D = "civil/land";
const real = getRegistry();

let db: AnyDb;
let close: () => Promise<void>;
beforeAll(async () => {
  ({ db, close } = await createTestDb());
});
afterAll(() => close());
afterEach(() => vi.restoreAllMocks());

/** Ids of the documents the fake practice source lists; an id starting with "bad" cannot be fetched. */
let listed: string[] = [];
const practice: PracticeSource = {
  id: "fake",
  name: "fake practice",
  async *list() {
    yield* listed.map((externalId) => ({ externalId }));
  },
  fetch: async ({ externalId }) => {
    if (externalId.startsWith("bad")) throw new Error(`unreadable ${externalId}`);
    return { externalId, instance: "first", decisionDate: "2023-01-10", court: "Тверской районный суд", caseNumber: `2-${externalId}/2023`, text: `Решение ${externalId}` };
  },
};
/** Ids of the acts the fake legislation source yields; an act starting with "bad" cannot be read. */
let acts: string[] = [];
const fetched = vi.fn();
const legislation = (id: string): LegislationSource => ({
  id,
  name: id,
  async *fetchActs() {
    fetched(id);
    yield* acts.map((externalId) => ({ externalId, kind: "code", title: externalId }));
  },
  async *fetchRevisions(act) {
    if (act.externalId.startsWith("bad")) throw new Error(`unreadable ${act.externalId}`);
    yield { path: "art:1", label: "Статья 1", text: "Текст статьи.", validFrom: "2020-01-01" };
  },
});
const registry: PluginRegistry = createRegistry(
  [{ code: J, plugin: { ...real.jurisdiction(J), practice: [practice], legislation: [legislation("net"), legislation("folder")] } }],
  generatedDomains,
);
const handlers = () => createHandlers({ db, registry });
const importPractice = (ids: string[]) => {
  listed = ids;
  return handlers()["ingest.practice"]({ jurisdiction: J, domain: D, sourceId: "fake" });
};
const importLegislation = (ids: string[]) => {
  acts = ids;
  return handlers()["ingest.legislation"]({ jurisdiction: J, sourceId: "folder" });
};

describe("ingest.legislation names its source", () => {
  it.each([
    ["without sourceId", undefined],
    ["with an unknown sourceId", "nope"],
  ])("%s: refused when enqueued and when run, naming the available ones", async (_name, sourceId) => {
    const send = vi.fn(async () => "job-1");
    const payload = { jurisdiction: J, sourceId } as { jurisdiction: string; sourceId: string };
    await expect(enqueue({ send } as never, "ingest.legislation", payload, registry)).rejects.toThrow(/sourceId.*net, folder/);
    expect(send).not.toHaveBeenCalled();
    await expect(handlers()["ingest.legislation"](payload)).rejects.toThrow(/sourceId.*net, folder/);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("a payload with a known source is queued", async () => {
    const send = vi.fn(async () => "job-1");
    expect(await enqueue({ send } as never, "ingest.legislation", { jurisdiction: J, sourceId: "folder" }, registry)).toBe("job-1");
  });
});

describe("import jobs with errors", () => {
  it("practice: one bad document stays in the result and the log, the job is done", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(importPractice(["1", "bad-1"])).resolves.toMatchObject({ inserted: 1, errors: [{ ref: "bad-1" }] });
    expect(warn.mock.calls.join("\n")).toMatch(/ingest\.practice.*bad-1: unreadable bad-1/s);
    // a repeated run: what is already stored counts as imported
    await expect(importPractice(["1", "bad-1"])).resolves.toMatchObject({ duplicates: 1, errors: [{ ref: "bad-1" }] });
  });

  it("practice: nothing imported fails the job; an empty source does not", async () => {
    await expect(importPractice(["bad-2", "bad-3"])).rejects.toThrow(/ingest\.practice.*2 error.*unreadable bad-2/s);
    await expect(importPractice([])).resolves.toMatchObject({ fetched: 0, errors: [] });
  });

  it("legislation: partial errors are reported, a total failure fails the job", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(importLegislation(["act-1", "bad-act"])).resolves.toMatchObject({ acts: 1, errors: [{ ref: "folder:bad-act" }] });
    expect(warn.mock.calls.join("\n")).toContain("folder:bad-act");
    await expect(importLegislation(["bad-act"])).rejects.toThrow(/ingest\.legislation.*folder:bad-act/s);
  });

  it("the handler result reaches pg-boss, which stores it as the job output", async () => {
    let work!: (jobs: { data: unknown }[]) => Promise<unknown>;
    const boss: BossRegistrar = {
      createQueue: async () => {},
      work: (async (name: string, h: never) => void (name === "ingest.practice" && (work = h))) as never,
    };
    await registerJobs(boss, handlers());
    listed = ["4"];
    await expect(work([{ data: { jurisdiction: J, domain: D, sourceId: "fake" } }])).resolves.toMatchObject({ inserted: 1, errors: [] });
  });
});
