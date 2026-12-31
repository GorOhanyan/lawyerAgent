/** Number formatting shared by claims, synthesis and the verifier: ONE rounding rule, so text and stats can be compared. */
export const pct = (share: number): string => `${Math.round(share * 100)}%`;
export const pctRange = (low: number, high: number): string => `${Math.round(low * 100)}–${Math.round(high * 100)}%`;
