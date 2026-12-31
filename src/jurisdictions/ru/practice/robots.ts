/** Minimal robots.txt matcher (the `User-agent: *` groups; Disallow/Allow with `*` and `$`), longest rule wins. */

export interface RobotsRules {
  isAllowed(pathAndQuery: string): boolean;
}

export function parseRobots(txt: string): RobotsRules {
  const rules: { allow: boolean; re: RegExp; len: number }[] = [];
  let applies = false;
  let seenRule = false; // a group = consecutive User-agent lines followed by rules
  for (const raw of txt.split(/\r?\n/)) {
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(raw.replace(/#.*/, "").trim());
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (key === "user-agent") {
      if (seenRule) {
        applies = false;
        seenRule = false;
      }
      if (val === "*") applies = true;
    } else if (key === "disallow" || key === "allow") {
      seenRule = true;
      if (!applies || !val) continue;
      // requests carry percent-encoded paths, so a rule written in Cyrillic is compared in the same form (RFC 9309)
      const rule = val.replace(/\P{ASCII}+/gu, (s) => encodeURI(s));
      const anchored = rule.endsWith("$");
      const body = (anchored ? rule.slice(0, -1) : rule).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      rules.push({ allow: key === "allow", re: new RegExp(`^${body}${anchored ? "$" : ""}`), len: rule.length });
    }
  }
  return {
    isAllowed(path) {
      let best: (typeof rules)[number] | undefined;
      for (const r of rules) if (r.re.test(path) && (!best || r.len > best.len || (r.len === best.len && r.allow))) best = r;
      return best ? best.allow : true;
    },
  };
}
