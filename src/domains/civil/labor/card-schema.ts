import { z } from "zod";

/**
 * civil/labor-specific card fields (merged with BaseCaseCard by the extractor).
 * Every field is required but nullable: null = "в тексте не указано". Amounts are copied from the
 * decision, never computed by the model.
 */
export const cardSchema = z.object({
  /** Who brought the claim: the worker, the employer (damage, overpayment) or a prosecutor for the worker. */
  claimant_type: z.enum(["employee", "employer", "prosecutor", "labor_inspectorate", "other"]).nullable(),
  /** Employer as the decision describes it. */
  employer_type: z
    .enum(["commercial_org", "individual_entrepreneur", "state_municipal_institution", "state_authority", "individual", "other"])
    .nullable(),
  /** Ground of dismissal being disputed (null when the case is not about a dismissal). */
  dismissal_ground: z
    .enum([
      "redundancy",
      "liquidation",
      "absenteeism",
      "repeated_misconduct",
      "loss_of_trust",
      "own_will",
      "agreement",
      "probation",
      "fixed_term_expiry",
      "other",
    ])
    .nullable(),
  /** Was the worker reinstated by this decision? */
  reinstated: z.boolean().nullable(),
  /** Did the court recognise the relationship as employment (art. 15, 16, 19.1 of the Labour Code)? */
  employment_relationship_established: z.boolean().nullable(),
  /** Is the worker a trade-union member whose union's opinion mattered (art. 82, 373)? */
  trade_union_involved: z.boolean().nullable(),
  /** Did a prosecutor bring the claim or give an opinion? */
  prosecutor_participated: z.boolean().nullable(),
  /** Did the court refuse all or part of the claim for missing the art. 392 deadline? */
  limitation_applied: z.boolean().nullable(),
  /** Was the defendant absent and the decision issued in absentia (заочное решение)? */
  default_judgment: z.boolean().nullable(),
  /** Was moral damages awarded (art. 237, 394)? */
  moral_damages_awarded: z.boolean().nullable(),
  /** Average earnings for forced absence in RUB as stated in the decision. */
  forced_absence_pay_rub: z.number().nullable(),
  /** Claimed amount in RUB as stated in the decision. */
  claim_amount_rub: z.number().nullable(),
  /** Amount awarded in RUB as stated in the decision. */
  awarded_amount_rub: z.number().nullable(),
});
