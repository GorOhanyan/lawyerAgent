/** A feature that exists in the contract but has no implementation yet (e.g. a live source without markup mapping). */
export class NotImplementedError extends Error {
  constructor(what: string, owner?: string) {
    super(`Not implemented: ${what}${owner ? ` (owner: ${owner})` : ""}`);
    this.name = "NotImplementedError";
  }
}
