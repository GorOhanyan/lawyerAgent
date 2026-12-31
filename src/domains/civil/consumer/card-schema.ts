import { z } from "zod";

/**
 * civil/consumer-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано". Amounts are copied from the
 * decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Who the consumer sued, as the decision describes them. */
  defendant_type: z
    .enum(["seller", "manufacturer", "marketplace", "service_provider", "bank", "insurer", "tour_operator", "other"])
    .nullable(),
  /** Is the claimant an assignee (цессионарий) rather than the consumer? */
  claimant_is_assignee: z.boolean().nullable(),
  /** Was a forensic examination ordered? */
  expert_examination: z.boolean().nullable(),
  /** Did the consumer send a pre-trial claim (and the financial ombudsman where required)? */
  pretrial_claim_sent: z.boolean().nullable(),
  /** Was a penalty/fine reduced under art. 333 of the Civil Code? */
  penalty_reduced_art_333: z.boolean().nullable(),
  /** Did the court exclude the 2022 moratorium (or another) period? */
  moratorium_applied: z.boolean().nullable(),
  /** Was the fine under p. 6 art. 13 of the Consumer Protection Law awarded? */
  fine_awarded: z.boolean().nullable(),
  /** Was moral damages awarded? */
  moral_damages_awarded: z.boolean().nullable(),
  /** Claimed amount in RUB as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
