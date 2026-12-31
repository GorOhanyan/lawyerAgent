import { docParagraphs } from "@/app/_lib/format";

/** Decision text as paragraphs, characters untouched; the cited range is highlighted (first piece gets #quote). */
export function DecisionText({ text, markFrom, markTo }: { text: string; markFrom?: number; markTo?: number }) {
  let anchored = false;
  return (
    <>
      {docParagraphs(text, markFrom, markTo).map((p) => (
        <p key={p.start}>
          {p.parts.map((s, i) => {
            if (!s.mark) return s.text;
            const id = anchored ? undefined : "quote";
            anchored = true;
            return (
              <mark key={i} id={id} className="scroll-mt-24 px-0.5">
                {s.text}
              </mark>
            );
          })}
        </p>
      ))}
    </>
  );
}
