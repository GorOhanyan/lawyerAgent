import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { reportToMarkdown, structuredMarkdown } from "@/app/_lib/markdown";
import { ReportView } from "@/components/report-view";
import { OPINION_DISCLAIMER, type Report } from "@/core/types";

const report: Report = {
  query: "q",
  jurisdiction: "ru",
  domain: "civil/land",
  scenarios: [],
  uncovered_scenarios: [{ title: "U", sources: [] }],
  limitations: { checked: 0, relevant: 0, period: { from: null, to: null }, regions: [], instances: [], missing_sources: [], low_data: [], notes: [] },
  claims: [],
  opinion: {
    text: "Модельное заключение по непокрытому сценарию.",
    model: "vendor-a/synth",
    provisions: [{ kind: "provision", provision_id: crypto.randomUUID() }],
    disclaimer: OPINION_DISCLAIMER,
  },
};

describe("opinion presentation", () => {
  it("structured and stored-text Markdown exports contain the separated signed block", () => {
    for (const md of [structuredMarkdown(report), reportToMarkdown({ report, text: "Основной текст.", status: "verified" })]) {
      expect(md).toContain("## Правовое заключение (мнение модели)");
      expect(md).toContain("Модельное заключение по непокрытому сценарию.");
      expect(md).toContain(`Модель: ${report.opinion!.model}`);
      expect(md).toContain(OPINION_DISCLAIMER);
      expect(md).toContain(report.opinion!.provisions[0]!.kind === "provision" ? report.opinion!.provisions[0]!.provision_id : "");
    }
  });

  it("the report UI renders a separate labelled block with a visible disclaimer and model", () => {
    const html = renderToStaticMarkup(createElement(ReportView, { data: { report, text: null, status: "verified" } }));
    expect(html).toContain('aria-labelledby="opinion"');
    expect(html).toContain("Правовое заключение (мнение модели)");
    expect(html).toContain("Модельное заключение по непокрытому сценарию.");
    expect(html).toContain(OPINION_DISCLAIMER);
    expect(html).toContain("vendor-a/synth");
  });
});
