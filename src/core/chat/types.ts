/** Contracts of the quick chat assistant (question -> found decisions and norms -> one model answer). */

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

/** A passage of a decision shown to the model as [C<n>]. All requisites come from the database. */
export interface CaseFragment {
  n: number;
  decisionId: string;
  court: string;
  caseNumber: string;
  /** ISO date. */
  date: string;
  instance: string;
  /** Offsets in decisions.text of the shown text. */
  start: number;
  end: number;
  text: string;
}

/** An article shown to the model as [N<n>]. */
export interface NormFragment {
  n: number;
  provisionId: string;
  act: string;
  label: string;
  heading: string | null;
  /** Text shown to the model (may be a selection of the article's paragraphs). */
  text: string;
}

export interface ChatSource {
  kind: "case" | "norm";
  n: number;
  id: string;
  title: string;
  /** Link inside the app (cases only). */
  href?: string;
  /** Cases: requisites from the database. */
  court?: string;
  caseNumber?: string;
  /** ISO date. */
  date?: string;
  /** Cases the answer cites: the footnote number [n] in the text (one per decision); absent for uncited ones. */
  footnote?: number;
  /** What the model saw: a short excerpt. */
  excerpt: string;
  /** Whether the final answer refers to this source. */
  cited: boolean;
}

export interface QuoteCheck {
  verified: number;
  /** Quotes that were not found verbatim and were removed or unquoted. */
  rejected: number;
}

export type ChatStage = "plan" | "search" | "read" | "write";

export type ChatEvent =
  | { type: "stage"; stage: ChatStage; text: string }
  | { type: "domain"; domain: string; name: string; auto: boolean }
  | { type: "delta"; text: string }
  | {
      type: "final";
      text: string;
      sources: ChatSource[];
      /** Decisions given to the model (0 when nothing similar was found). */
      found: number;
      quotes: QuoteCheck;
      domain: string;
      timings: { firstTokenMs: number | null; totalMs: number };
      costUsd: number | null;
      /** The model hit its length limit: the end of the answer is missing. */
      truncated?: boolean;
      /** The search by meaning was unavailable: the decisions were found by the words of the question only. */
      wordsOnly?: boolean;
      /** Code-side findings about the answer: unchecked norms, unfixable mixed-alphabet words, substituted quotes. */
      warnings?: string[];
    }
  | { type: "error"; message: string };
