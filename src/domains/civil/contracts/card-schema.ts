import { z } from "zod";

const partyType = z.enum([
  "individual",
  "entrepreneur",
  "company",
  "bank",
  "microfinance",
  "collector",
  "authority",
  "prosecutor",
  "other",
]);

/**
 * civil/contracts-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано" (or not applicable). Amounts are
 * copied from the decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Contract the dispute is about; "no_contract" for unjust enrichment / torts without a contract. */
  contract_type: z
    .enum([
      "loan",
      "credit",
      "surety",
      "pledge",
      "sale",
      "gift",
      "supply",
      "work",
      "construction_work",
      "lease",
      "free_use",
      "annuity",
      "preliminary",
      "services",
      "agency",
      "assignment",
      "no_contract",
      "other",
    ])
    .nullable(),
  /** Who sued (a prosecutor acting for a citizen counts as "prosecutor"). */
  claimant_type: partyType.nullable(),
  /** Main defendant. */
  defendant_type: partyType.nullable(),
  /** Ground the court examined for invalidity of a transaction; null if validity was not disputed. */
  invalidity_ground: z
    .enum([
      "sham_170_1",
      "disguised_170_2",
      "illegal_168",
      "antisocial_169",
      "no_consent_173_1",
      "authority_exceeded_174",
      "incapacity_177",
      "delusion_178",
      "fraud_duress_179",
      "forged_signature",
      "abuse_of_right_10",
      "other",
    ])
    .nullable(),
  /** Is there a written contract, receipt (расписка) or deposit agreement? */
  written_contract: z.boolean().nullable(),
  /** Did the court find the transfer of money / payment of the price proven? */
  payment_proven: z.boolean().nullable(),
  /** Was a forensic examination ordered (psychiatric, handwriting, construction, valuation)? */
  expert_examination: z.boolean().nullable(),
  /** Did the court apply the statute of limitations to all or part of the claim? */
  limitation_applied: z.boolean().nullable(),
  /** Was a penalty reduced under art. 333 of the Civil Code? */
  penalty_reduced_art_333: z.boolean().nullable(),
  /** Were loan interest rates reduced as usurious under p. 5 art. 809 of the Civil Code? */
  interest_reduced_art_809: z.boolean().nullable(),
  /** Did the court find an abuse of right (art. 10 of the Civil Code) by either party? */
  abuse_of_right_found: z.boolean().nullable(),
  /** Did the court find the acquirer (or pledged property buyer) to be in good faith? */
  bona_fide_acquirer: z.boolean().nullable(),
  /** Claimed amount in RUB as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
