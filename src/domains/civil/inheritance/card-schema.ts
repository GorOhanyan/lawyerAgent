import { z } from "zod";

/**
 * civil/inheritance-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано" (or not applicable). Amounts are
 * copied from the decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Basis of inheritance in dispute. */
  inheritance_basis: z.enum(["will", "law", "will_and_law", "inheritance_contract"]).nullable(),
  /** Claimant's relation to the deceased ("testamentary_heir" = heir by will who is not a relative). */
  claimant_relation: z
    .enum([
      "spouse",
      "child",
      "parent",
      "sibling",
      "grandchild",
      "nephew_niece",
      "other_relative",
      "dependent",
      "testamentary_heir",
      "creditor",
      "authority",
      "other",
    ])
    .nullable(),
  /** Ground the court examined for invalidity of a will; null if no will was contested. */
  will_invalidity_ground: z
    .enum(["incapacity_177", "delusion_178", "fraud_duress_179", "form_violation", "forged_signature", "other"])
    .nullable(),
  /** Was a posthumous psychiatric (psychological-psychiatric) examination ordered? */
  posthumous_psychiatric_exam: z.boolean().nullable(),
  /** Did the experts conclude that the testator could not understand their actions? null if no exam. */
  exam_found_incapacity: z.boolean().nullable(),
  /** Was a handwriting examination ordered? */
  handwriting_exam: z.boolean().nullable(),
  /** Is there a criminal sentence or court decision confirming the heir's misconduct (art. 1117)? */
  criminal_sentence: z.boolean().nullable(),
  /** Did the court find the reasons for missing the acceptance term valid (art. 1155)? */
  valid_reason_for_delay: z.boolean().nullable(),
  /** Did the court find that the heir accepted the inheritance in fact (p. 2 art. 1153)? */
  actual_acceptance_found: z.boolean().nullable(),
  /** Did the court apply the statute of limitations to all or part of the claim? */
  limitation_applied: z.boolean().nullable(),
  /** Value of the estate (or the disputed part) in RUB as stated in the decision. */
  estate_value_rub: z.number().nullable(),
  /** Claimed amount in RUB as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
