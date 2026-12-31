import { z } from "zod";

/**
 * civil/family-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано". Amounts and shares are copied
 * from the decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Who brought the claim (or filed the application in special proceedings). */
  claimant_role: z
    .enum(["mother", "father", "spouse", "grandparent", "guardian", "guardianship_authority", "prosecutor", "child", "other"])
    .nullable(),
  /** Number of minor children the dispute concerns. */
  children_count: z.number().int().nonnegative().nullable(),
  /** Position of the guardianship authority (орган опеки и попечительства), if it gave an opinion. */
  guardianship_opinion: z.enum(["supports_claim", "opposes_claim", "neutral"]).nullable(),
  /** Did the court take into account the opinion of a child aged 10+ (art. 57 of the Family Code)? */
  child_opinion_considered: z.boolean().nullable(),
  /** Was a (molecular-genetic) DNA examination ordered or its results used? */
  dna_examination: z.boolean().nullable(),
  /** Form of alimony awarded or disputed: share of income (art. 81), fixed sum (art. 83) or both. */
  alimony_form: z.enum(["share_of_income", "fixed_sum", "mixed"]).nullable(),
  /** Share of income as written, e.g. "1/4". */
  alimony_share: z.string().nullable(),
  /** Fixed sum as a multiple of the subsistence minimum, as stated in the decision (e.g. 0.5). */
  alimony_subsistence_multiple: z.number().nonnegative().nullable(),
  /** Monthly fixed alimony in RUB as stated in the decision. */
  alimony_monthly_rub: z.number().nullable(),
  /** Did the court depart from equal shares of joint property (art. 39 p. 2)? */
  unequal_shares: z.boolean().nullable(),
  /** Does the dispute involve a mortgage or other joint debts? */
  mortgage_or_debts_involved: z.boolean().nullable(),
  /** Was maternity (family) capital used for the property in dispute? */
  maternity_capital_involved: z.boolean().nullable(),
  /** Was an alimony penalty (art. 115) reduced under art. 333 of the Civil Code? */
  penalty_reduced_art_333: z.boolean().nullable(),
  /** Did a prosecutor give an opinion or bring the claim? */
  prosecutor_participated: z.boolean().nullable(),
  /** Was the decision issued in absentia (заочное решение)? */
  default_judgment: z.boolean().nullable(),
  /** Claimed amount in RUB (alimony debt, penalty, property value or compensation) as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
