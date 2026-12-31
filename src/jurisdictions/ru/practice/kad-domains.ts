export const KAD_DOMAINS = [
  "civil/inheritance",
  "civil/family",
  "civil/labor",
  "civil/consumer",
  "civil/land",
  "civil/housing",
  "civil/contracts",
] as const;

export type KadDomain = (typeof KAD_DOMAINS)[number];

const RULES: { domain: KadDomain; pattern: RegExp }[] = [
  { domain: "civil/inheritance", pattern: /наследств|наследник|завещан/i },
  { domain: "civil/family", pattern: /алимент|расторжени[ия] брака|семейн(?:ый|ого|ому) спор/i },
  { domain: "civil/labor", pattern: /трудов(?:ого|ой) договор|заработн(?:ой|ая) плат|восстановлени[ия] на работ/i },
  { domain: "civil/consumer", pattern: /защит[аы] прав потребител|потребительск(?:ий|ого) (?:кредит|заем|займ)/i },
  { domain: "civil/land", pattern: /земельн(?:ый|ого|ому) участ|сервитут|кадастров(?:ая|ой) стоимост|границ[аы] земель/i },
  { domain: "civil/housing", pattern: /жил(?:ого|ом) помещени|жилищн(?:ый|ого) спор|многоквартирн(?:ого|ом) дом|товариществ[ао] собственников жилья|(?<!\p{L})ТСЖ(?!\p{L})|коммунальн(?:ые|ых) (?:услуги|платежи)/iu },
  { domain: "civil/contracts", pattern: /договор|неосновательн(?:ое|ого) обогащени|признани[ия] сделки|взыскани[ия] убытков|упущенн(?:ая|ой) выгод/i },
];

/** Conservative keyword mapping; unrecognised and bankruptcy/administrative cases stay unmapped. */
export function domainForKad(input: { caseName?: string; title?: string; text?: string; caseType?: string }): KadDomain | null {
  if (input.caseType && !/^(?:Г|G)$/i.test(input.caseType)) return null;
  const source = [input.caseName, input.title, input.text?.slice(0, 30_000)].filter(Boolean).join("\n");
  if (!source) return null;
  return RULES.find((rule) => rule.pattern.test(source))?.domain ?? null;
}
