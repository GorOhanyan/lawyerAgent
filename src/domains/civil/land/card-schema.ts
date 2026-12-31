import { z } from "zod";

/**
 * civil/land-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано". No percentages computed by the
 * model beyond what the decision itself states.
 */
export const cardSchema = z.object({
  /** Discrepancy between documented and actual area, percent (null if not stated). */
  area_discrepancy_pct: z.number().nullable(),
  /** Is there a dispute with an adjacent land user? */
  neighbor_dispute: z.boolean().nullable(),
  /** Was a forensic land survey ordered? */
  expert_examination: z.boolean().nullable(),
  /** Is a public body (municipality, state, Rosreestr, forest authority) a party? */
  public_body_party: z.boolean().nullable(),
  /** Did the court apply the statute of limitations (granted a limitation defence)? */
  limitation_applied: z.boolean().nullable(),
  /** Did the court find a threat to life or health (construction, negatory claims)? */
  threat_to_life_health: z.boolean().nullable(),
  /** Land category as stated in the decision (e.g. "земли населённых пунктов"), null if not stated. */
  land_category: z.string().nullable(),
  /** Permitted use (ВРИ) as stated in the decision, null if not stated. */
  permitted_use: z.string().nullable(),
});
