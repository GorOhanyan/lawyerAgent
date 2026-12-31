/**
 * sudact.ru "Судебная практика по гражданским делам": the five sections and the mapping of topics
 * (/practice/<slug>/) to project domains. Only topics that clearly belong to a project domain are mapped;
 * the rest (moral damage, copyright, business reputation, traffic, guardianship, securities, social security)
 * is downloaded to disk with its topic metadata but not imported (no suitable domain yet).
 */
export const SUDACT_BASE = "https://sudact.ru";

export interface SudactSection {
  /** Short alias for --topics. */
  key: string;
  /** Path slug: /practice/<slug>/ */
  slug: string;
  title: string;
}

export const SUDACT_SECTIONS: SudactSection[] = [
  { key: "labor", slug: "sudebnaya-praktika-po-trudovym-sporam", title: "Трудовые споры" },
  { key: "family", slug: "sudebnaya-praktika-po-semejnym-delam", title: "Семейные дела" },
  { key: "civil-code", slug: "sudebnaya-praktika-po-grazhdanskomu-kodeksu", title: "Гражданский кодекс" },
  { key: "housing", slug: "sudebnaya-praktika-po-zhilishnym-sporam", title: "Жилищные споры и ЖКХ" },
  { key: "social", slug: "sudebnaya-praktika-po-socialnomu-obespecheniyu", title: "Социальное обеспечение" },
];

/**
 * Topics that exist on the site but are not linked from the five section pages (found by hand).
 * They are crawled under the pseudo-section "extra".
 */
export const SUDACT_EXTRA_TOPICS: { slug: string; title: string }[] = [
  { slug: "po-zashite-prav-potrebitelej", title: "Судебная практика по защите прав потребителей" },
];
export const EXTRA_SECTION_KEY = "extra";

export type SudactDomain =
  | "civil/housing"
  | "civil/land"
  | "civil/consumer"
  | "civil/labor"
  | "civil/family"
  | "civil/contracts"
  | "civil/inheritance";

/**
 * Topic slug -> domain. One decision = one domain: when it sits in topics of several domains the first domain in
 * DOMAIN_PRIORITY wins (see there).
 */
const TOPIC_DOMAIN: Record<string, SudactDomain> = {
  // civil/consumer
  "po-zashite-prav-potrebitelej": "civil/consumer",
  "po-dogovoram-strahovaniya": "civil/consumer",
  // civil/land
  servitut: "civil/land",
  "priobretatelnaya-davnost": "civil/land",
  "nedvizhimoe-imushestvo-samovolnye-postrojki": "civil/land",
  // civil/housing (housing section minus non-residential premises and social protection payments)
  "kapitalnyj-remont": "civil/housing",
  "po-kommunalnym-platezham": "civil/housing",
  "po-tszh": "civil/housing",
  "poryadok-polzovaniya-zhilym-pomesheniem": "civil/housing",
  "priznanie-pomesheniya-zhilym-pomesheniem": "civil/housing",
  "priznanie-prava-polzovaniya-zhilym-pomesheniem": "civil/housing",
  "sudebnaya-praktika-s-upravlyayushimi-kompaniyami": "civil/housing",
  "utrativshij-pravo-polzovaniya-zhilym-pomesheniem": "civil/housing",
  "vyselenie-iz-kvartiry": "civil/housing",
  privatizaciya: "civil/housing",
  "predostavlenie-zhilya": "civil/housing",
  "otvetstvennost-za-prichinenie-vreda-zaliv-kvartiry": "civil/housing",
  // civil/labor (labor section)
  "trudovoj-dogovor": "civil/labor",
  "po-vosstanovleniyu-na-rabote": "civil/labor",
  "uvolnenie-nezakonnoe-uvolnenie": "civil/labor",
  "grazhdansko-pravovoj-dogovor": "civil/labor",
  "po-otpuskam": "civil/labor",
  "prostoj-oplata-vremeni-prostoya": "civil/labor",
  "rastorzhenie-trudovogo-dogovora-po-iniciative-rabo": "civil/labor",
  "po-trudovomu-stazhu": "civil/labor",
  "materialnaya-otvetstvennost": "civil/labor",
  "sudebnaya-praktika-po-zarabotnoj-plate": "civil/labor",
  "po-posobiyam": "civil/labor",
  // civil/family (family section)
  "alimenty-v-tverdoj-denezhnoj-summe": "civil/family",
  "razdel-imushestva-pri-razvode": "civil/family",
  "lishenie-roditelskih-prav-otca": "civil/family",
  "po-alimentam-neustojka-po-alimentam-umenshenie-ali": "civil/family",
  "poryadok-obsheniya-s-rebenkom": "civil/family",
  "opredelenie-mesta-zhitelstva-rebenka": "civil/family",
  "po-usynovleniyu": "civil/family",
  "ustanovlenie-otcovstva": "civil/family",
  "po-pravam-rebenka": "civil/family",
  "po-razvodu": "civil/family",
  // civil/inheritance
  "nedostojnyj-naslednik": "civil/inheritance",
  "osparivanie-zaveshaniya-priznanie-zaveshaniya-nede": "civil/inheritance",
  "vosstanovlenie-sroka-prinyatiya-nasledstva": "civil/inheritance",
  "obshaya-sobstvennost-opredelenie-dolej-v-obshej-so": "civil/inheritance",
  // civil/contracts (civil-code section; generic topics, hence the lowest priority)
  "zloupotreblenie-pravom": "civil/contracts",
  "upushennaya-vygoda": "civil/contracts",
  "priznanie-dogovora-nezaklyuchennym": "civil/contracts",
  "po-kreditam-po-kreditnym-dogovoram-banki-bankovski": "civil/contracts",
  "priznanie-sdelki-nedejstvitelnoj": "civil/contracts",
  "priznanie-dogovora-kupli-prodazhi-nedejstvitelnym": "civil/contracts",
  "po-dogovoru-podryada": "civil/contracts",
  "neosnovatelnoe-obogashenie-vzyskanie-neosnovatelno": "civil/contracts",
  "iskovaya-davnost-po-srokam-davnosti": "civil/contracts",
  "predvaritelnyj-dogovor": "civil/contracts",
  "priznanie-dogovora-dareniya-nedejstvitelnym": "civil/contracts",
  "po-dogovoru-postavki": "civil/contracts",
  "po-dogovoru-arendy": "civil/contracts",
  "dogovor-renty": "civil/contracts",
  "po-stroitelnomu-podryadu": "civil/contracts",
  "dolg-po-raspiske-po-dogovoru-zajma": "civil/contracts",
  "vzyskanie-ubytkov": "civil/contracts",
  poruchitelstvo: "civil/contracts",
  "po-dogovoru-kupli-prodazhi-dogovor-kupli-prodazhi-": "civil/contracts",
  "po-dogovoru-dareniya": "civil/contracts",
  "mnimye-sdelki": "civil/contracts",
  zadatok: "civil/contracts",
  "po-zalogu-po-dogovoru-zaloga": "civil/contracts",
  "umenshenie-neustojki": "civil/contracts",
  "pritvornaya-sdelka": "civil/contracts",
  "priznanie-dogovora-nedejstvitelnym": "civil/contracts",
  "po-doverennosti": "civil/contracts",
  "dobrosovestnyj-priobretatel": "civil/contracts",
  "vozmeshenie-ubytkov": "civil/contracts",
};

/**
 * Topics whose label is too broad to decide alone (a common-property topic holds housing, land and inheritance
 * disputes alike): they count only when no other, non-weak topic of the decision maps to a domain.
 */
const WEAK_TOPICS = new Set(["obshaya-sobstvennost-opredelenie-dolej-v-obshej-so"]);

/**
 * Priority when a decision is listed under topics of several domains (specific before generic):
 * inheritance > family > labor > consumer > land > housing > contracts.
 * Inheritance first: bank claims against heirs (estate debts) carry credit/contract topics too, and belong to
 * inheritance. Contracts last: its topics (abuse of right, lost profit, invalid transactions) are generic and
 * co-occur with every other domain.
 */
const DOMAIN_PRIORITY: SudactDomain[] = [
  "civil/inheritance",
  "civil/family",
  "civil/labor",
  "civil/consumer",
  "civil/land",
  "civil/housing",
  "civil/contracts",
];

export function topicDomain(slug: string): SudactDomain | undefined {
  return TOPIC_DOMAIN[slug];
}

/** Domain of a decision listed under these topics, or null when none maps to a project domain. */
export function domainForTopics(slugs: Iterable<string>): SudactDomain | null {
  const strong = new Set<SudactDomain>();
  const weak = new Set<SudactDomain>();
  for (const s of slugs) {
    const d = TOPIC_DOMAIN[s];
    if (d) (WEAK_TOPICS.has(s) ? weak : strong).add(d);
  }
  const found = strong.size > 0 ? strong : weak;
  return DOMAIN_PRIORITY.find((d) => found.has(d)) ?? null;
}

export const SUDACT_DOMAINS: SudactDomain[] = [...DOMAIN_PRIORITY];
