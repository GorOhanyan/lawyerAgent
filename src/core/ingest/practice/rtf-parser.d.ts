declare module "rtf-parser" {
  export interface RtfSpan {
    value: string;
  }
  export interface RtfNode {
    content: Array<RtfNode | RtfSpan>;
  }
  /** Paragraph node — rtf-parser has no distinct paragraph type; kept for call-site clarity. */
  export type RtfParagraph = RtfNode;
  export interface RtfDocument {
    content: Array<RtfNode | RtfSpan>;
  }
  type Callback = (err: Error | null, doc: RtfDocument) => void;
  const parse: {
    string(rtf: string, cb: Callback): void;
  };
  export type { Callback };
  export default parse;
}
