import { z } from "zod";

/**
 * civil/housing-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано". Amounts are copied from the
 * decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Who the defendant is, as the decision describes them. */
  defendant_type: z
    .enum(["individual_owner", "management_company", "developer", "authority", "insurer", "other"])
    .nullable(),
  /** Was a forensic examination ordered (building, valuation, flooding cause)? */
  expert_examination: z.boolean().nullable(),
  /** Did the court apply the statute of limitations to all or part of the claim? */
  limitation_applied: z.boolean().nullable(),
  /** Was a penalty/fine reduced under art. 333 of the Civil Code? */
  penalty_reduced_art_333: z.boolean().nullable(),
  /** Did the court exclude a moratorium period from a penalty calculation? */
  moratorium_applied: z.boolean().nullable(),
  /** Is a minor child involved in the dispute? */
  minor_involved: z.boolean().nullable(),
  /** Claimed amount in RUB as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
