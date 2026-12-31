export type DocumentFormat = "docx" | "pdf" | "rtf" | "html" | "txt";

export interface ChunkSpan {
  ord: number;
  startOffset: number;
  endOffset: number;
  text: string;
}
