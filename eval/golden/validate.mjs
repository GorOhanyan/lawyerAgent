#!/usr/bin/env node
// Проверка золотого набора: eval/golden/*.yaml против schema.json + смысловые проверки.
// Без зависимостей: свой парсер подмножества YAML и подмножества JSON Schema (2020-12).
//
//   node eval/golden/validate.mjs                  # проверить все файлы
//   node eval/golden/validate.mjs --need-check     # плюс список пунктов с need_check
//   node eval/golden/validate.mjs --self-test      # тесты парсера и валидатора
//   node eval/golden/validate.mjs path/to/file.yaml ...

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// YAML (подмножество): блочные mapping/sequence, скаляры plain / "..." / '...',
// блочные скаляры | |- > >-, комментарии, пустые [] и {}.
// Всё, что вне подмножества (якоря, теги, flow-коллекции, табы), — ошибка,
// чтобы файл одинаково читался любым полноценным YAML-парсером.
// ---------------------------------------------------------------------------

class YamlError extends Error {
  constructor(msg, line) {
    super(`строка ${line}: ${msg}`);
    this.line = line;
  }
}

function tokenizeLines(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    if (/^[ ]*\t/.test(raw) && raw.trim() !== '') throw new YamlError('табуляция в отступе запрещена', lineNo);
    out.push({ raw, lineNo, indent: raw.length - raw.trimStart().length });
  });
  return out;
}

function isBlank(l) {
  const t = l.raw.trim();
  return t === '' || t.startsWith('#');
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}([Tt ].*)?$/;

function stripInlineComment(s) {
  // в plain-скаляре комментарий начинается с " #"
  const m = s.match(/\s#/);
  return m ? s.slice(0, m.index).trimEnd() : s;
}

function parseQuoted(s, lineNo) {
  if (s[0] === '"') {
    let i = 1;
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '\\') {
        const n = s[i + 1];
        const map = { n: '\n', t: '\t', '"': '"', '\\': '\\', '/': '/', r: '\r', '0': '\0' };
        if (n in map) {
          out += map[n];
          i += 2;
        } else if (n === 'u') {
          out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16));
          i += 6;
        } else throw new YamlError(`неизвестная escape-последовательность \\${n}`, lineNo);
        continue;
      }
      if (c === '"') return { value: out, rest: s.slice(i + 1) };
      out += c;
      i++;
    }
    throw new YamlError('незакрытая двойная кавычка (многострочные строки в кавычках не поддерживаются — используйте >- )', lineNo);
  }
  let i = 1;
  let out = '';
  while (i < s.length) {
    if (s[i] === "'") {
      if (s[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, rest: s.slice(i + 1) };
    }
    out += s[i++];
  }
  throw new YamlError('незакрытая одинарная кавычка', lineNo);
}

// Плоский flow-список скаляров: [a, "b, c", 'd']. Вложенные коллекции не поддерживаются.
function parseFlowSeq(s, lineNo) {
  const items = [];
  let i = 1;
  let cur = '';
  const push = () => {
    const t = cur.trim();
    if (t !== '') items.push(parseScalar(t, lineNo));
    else if (items.length || s.slice(i).trim() !== ']') throw new YamlError('пустой элемент во flow-списке', lineNo);
    cur = '';
  };
  while (i < s.length) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const q = parseQuoted(s.slice(i), lineNo);
      cur += s.slice(i, s.length - q.rest.length);
      i = s.length - q.rest.length;
      continue;
    }
    if (c === '[' || c === '{') throw new YamlError('вложенные flow-коллекции не поддерживаются', lineNo);
    if (c === ',') {
      push();
      i++;
      continue;
    }
    if (c === ']') {
      if (cur.trim() !== '' || items.length) push();
      const rest = s.slice(i + 1).trim();
      if (rest !== '' && !rest.startsWith('#')) throw new YamlError(`лишний текст после flow-списка: ${rest}`, lineNo);
      return items;
    }
    cur += c;
    i++;
  }
  throw new YamlError('незакрытый flow-список (весь список должен быть в одной строке)', lineNo);
}

function parseScalar(text, lineNo) {
  let s = text.trim();
  if (s === '') return null;
  if (s[0] === '"' || s[0] === "'") {
    const { value, rest } = parseQuoted(s, lineNo);
    const r = rest.trim();
    if (r !== '' && !r.startsWith('#')) throw new YamlError(`лишний текст после строки в кавычках: ${r}`, lineNo);
    return value;
  }
  if (s[0] === '[') return parseFlowSeq(s, lineNo);
  s = stripInlineComment(s);
  if (s === '{}') return {};
  if (/^[\]{}&*!|>%@`]/.test(s)) {
    throw new YamlError(`значение начинается со служебного символа YAML — возьмите в кавычки: ${s}`, lineNo);
  }
  if (/:\s/.test(s) || s.endsWith(':')) {
    throw new YamlError(`двоеточие с пробелом внутри значения без кавычек — возьмите в кавычки: ${s}`, lineNo);
  }
  if (s === 'null' || s === '~' || s === 'Null' || s === 'NULL') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;
  if (/^[-+]?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^[-+]?(\d+\.\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return Number.parseFloat(s);
  if (DATE_RE.test(s)) {
    throw new YamlError(`дату нужно брать в кавычки ("${s}"), иначе YAML-парсеры прочитают её как timestamp`, lineNo);
  }
  if (/^(yes|no|on|off|y|n)$/i.test(s)) {
    throw new YamlError(`значение ${s} неоднозначно (YAML 1.1 читает как bool) — возьмите в кавычки`, lineNo);
  }
  return s;
}

function parseYaml(text) {
  const lines = tokenizeLines(text);
  let pos = 0;

  const skipBlank = () => {
    while (pos < lines.length && isBlank(lines[pos])) pos++;
  };

  skipBlank();
  if (pos < lines.length && lines[pos].raw.trim() === '---') {
    pos++;
    skipBlank();
  }
  if (pos >= lines.length) return null;

  function blockScalar(header, parentIndent, lineNo) {
    const m = header.match(/^([|>])([-+]?)\s*(#.*)?$/);
    if (!m) throw new YamlError(`неподдерживаемый заголовок блочного скаляра: ${header}`, lineNo);
    const [, style, chomp] = m;
    const body = [];
    let indent = null;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.raw.trim() === '') {
        body.push('');
        pos++;
        continue;
      }
      if (l.indent <= parentIndent) break;
      if (indent === null) indent = l.indent;
      if (l.indent < indent) throw new YamlError('неверный отступ в блочном скаляре', l.lineNo);
      body.push(l.raw.slice(indent));
      pos++;
    }
    while (body.length && body[body.length - 1] === '') {
      body.pop();
    }
    let value;
    if (style === '|') value = body.join('\n');
    else {
      value = '';
      body.forEach((ln, i) => {
        if (i === 0) value = ln;
        else if (ln === '') value += '\n';
        else value += value.endsWith('\n') || value === '' ? ln : ' ' + ln;
      });
    }
    if (chomp !== '-' && value !== '') value += '\n';
    return value;
  }

  // Значение после "key:" или "- ": либо скаляр в той же строке, либо вложенный блок.
  function valueAfter(rest, ownerIndent, lineNo) {
    const r = rest.trim();
    if (r !== '' && !r.startsWith('#')) {
      if (r[0] === '|' || r[0] === '>') return blockScalar(r, ownerIndent, lineNo);
      return parseScalar(r, lineNo);
    }
    skipBlank();
    if (pos >= lines.length) return null;
    const next = lines[pos];
    if (next.indent > ownerIndent) return parseNode(next.indent);
    // "key:" и сразу за ним "- item" с тем же отступом — допустимо в YAML
    if (next.indent === ownerIndent && next.raw.trimStart().startsWith('- ')) return parseSeq(ownerIndent);
    return null;
  }

  function parseNode(indent) {
    skipBlank();
    const l = lines[pos];
    const t = l.raw.trimStart();
    if (t === '-' || t.startsWith('- ')) return parseSeq(indent);
    return parseMap(indent);
  }

  function splitKey(t, lineNo) {
    let key;
    let rest;
    if (t[0] === '"' || t[0] === "'") {
      const q = parseQuoted(t, lineNo);
      if (!q.rest.startsWith(':')) throw new YamlError('ожидалось двоеточие после ключа', lineNo);
      key = q.value;
      rest = q.rest.slice(1);
    } else {
      const m = t.match(/^([^\s:#][^:#]*?):(\s|$)/);
      if (!m) throw new YamlError(`ожидалась пара "ключ: значение", получено: ${t}`, lineNo);
      key = m[1];
      rest = t.slice(m[0].length - (m[2] === '' ? 0 : 1));
    }
    if (rest !== '' && !/^\s/.test(rest)) throw new YamlError('после двоеточия нужен пробел', lineNo);
    return { key, rest };
  }

  function parseMap(indent, firstInline = null) {
    const obj = {};
    const addPair = (t, lineNo, ownIndent) => {
      const { key, rest } = splitKey(t, lineNo);
      if (Object.prototype.hasOwnProperty.call(obj, key)) throw new YamlError(`повтор ключа "${key}"`, lineNo);
      obj[key] = valueAfter(rest, ownIndent, lineNo);
    };
    if (firstInline) addPair(firstInline.text, firstInline.lineNo, indent);
    for (;;) {
      skipBlank();
      if (pos >= lines.length) break;
      const l = lines[pos];
      if (l.indent < indent) break;
      if (l.indent > indent) throw new YamlError('неожиданный отступ', l.lineNo);
      const t = l.raw.trimStart();
      if (t.startsWith('- ') || t === '-') break; // последовательность того же уровня у родителя
      if (t === '---' || t === '...') throw new YamlError('несколько документов в одном файле не поддерживаются', l.lineNo);
      pos++;
      addPair(t, l.lineNo, indent);
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    for (;;) {
      skipBlank();
      if (pos >= lines.length) break;
      const l = lines[pos];
      if (l.indent < indent) break;
      if (l.indent > indent) throw new YamlError('неожиданный отступ в списке', l.lineNo);
      const t = l.raw.trimStart();
      if (!(t === '-' || t.startsWith('- '))) break;
      pos++;
      const after = t === '-' ? '' : t.slice(2);
      const a = after.trim();
      if (a === '' || a.startsWith('#')) {
        arr.push(valueAfter('', indent, l.lineNo));
        continue;
      }
      const itemIndent = indent + (t.length - t.slice(1).trimStart().length);
      const looksLikeKey = /^("[^"]*"|'[^']*'|[^\s"'#\-\[{][^:#]*?):(\s|$)/.test(a);
      if (looksLikeKey) {
        arr.push(parseMap(itemIndent, { text: a, lineNo: l.lineNo }));
      } else if (a.startsWith('- ')) {
        throw new YamlError('вложенный список в одной строке не поддерживается', l.lineNo);
      } else if (a[0] === '|' || a[0] === '>') {
        arr.push(blockScalar(a, indent, l.lineNo));
      } else {
        arr.push(parseScalar(a, l.lineNo));
      }
    }
    return arr;
  }

  const root = parseNode(lines[pos].indent);
  skipBlank();
  if (pos < lines.length) throw new YamlError('неожиданное содержимое (проверьте отступы)', lines[pos].lineNo);
  return root;
}

// ---------------------------------------------------------------------------
// JSON Schema (подмножество 2020-12): type, enum, const, required, properties,
// additionalProperties:false, items, minItems, maxItems, minLength, minimum,
// pattern, oneOf, if/then, $ref (#/$defs/...).
// ---------------------------------------------------------------------------

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function validateSchema(rootSchema, value) {
  const errors = [];
  const resolve = (ref) => {
    if (!ref.startsWith('#/')) throw new Error(`внешние $ref не поддерживаются: ${ref}`);
    return ref
      .slice(2)
      .split('/')
      .reduce((node, k) => {
        if (!node || !(k in node)) throw new Error(`не найден $ref ${ref}`);
        return node[k];
      }, rootSchema);
  };

  function check(schema, v, path, out) {
    if (schema.$ref) return check(resolve(schema.$ref), v, path, out);
    const t = typeOf(v);
    if (schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      const ok = types.some((ty) => ty === t || (ty === 'number' && t === 'integer'));
      if (!ok) {
        out.push(`${path}: ожидался тип ${types.join('|')}, получено ${t}`);
        return;
      }
    }
    if ('const' in schema && v !== schema.const) out.push(`${path}: ожидалось значение ${JSON.stringify(schema.const)}`);
    if (schema.enum && !schema.enum.includes(v)) {
      out.push(`${path}: значение ${JSON.stringify(v)} не из списка [${schema.enum.join(', ')}]`);
    }
    if (t === 'string') {
      if (schema.minLength != null && v.trim().length < schema.minLength) out.push(`${path}: пустая строка`);
      if (schema.pattern && !new RegExp(schema.pattern, 'u').test(v)) {
        out.push(`${path}: "${v}" не соответствует шаблону ${schema.pattern}`);
      }
    }
    if ((t === 'integer' || t === 'number') && schema.minimum != null && v < schema.minimum) {
      out.push(`${path}: меньше ${schema.minimum}`);
    }
    if (t === 'array') {
      if (schema.minItems != null && v.length < schema.minItems) out.push(`${path}: минимум ${schema.minItems} элемент(ов), есть ${v.length}`);
      if (schema.maxItems != null && v.length > schema.maxItems) out.push(`${path}: максимум ${schema.maxItems} элемент(ов), есть ${v.length}`);
      if (schema.items) v.forEach((item, i) => check(schema.items, item, `${path}[${i}]`, out));
    }
    if (t === 'object') {
      for (const req of schema.required || []) {
        if (!(req in v)) out.push(`${path}: нет обязательного поля "${req}"`);
      }
      const props = schema.properties || {};
      for (const [k, sub] of Object.entries(props)) {
        if (k in v) check(sub, v[k], `${path}.${k}`, out);
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(v)) if (!(k in props)) out.push(`${path}: неизвестное поле "${k}"`);
      }
    }
    if (schema.oneOf) {
      const results = schema.oneOf.map((s) => {
        const sub = [];
        check(s, v, path, sub);
        return sub;
      });
      const passed = results.filter((r) => r.length === 0).length;
      if (passed !== 1) {
        if (passed === 0) out.push(...results.reduce((a, b) => (a.length <= b.length ? a : b)));
        else out.push(`${path}: значение подходит под несколько вариантов oneOf`);
      }
    }
    if (schema.if) {
      const sub = [];
      check(schema.if, v, path, sub);
      if (sub.length === 0 && schema.then) check(schema.then, v, path, out);
    }
  }

  check(rootSchema, value, '$', errors);
  return errors;
}

// ---------------------------------------------------------------------------
// Смысловые проверки поверх схемы
// ---------------------------------------------------------------------------

const ID_PREFIX = { 'civil/land': 'land', 'civil/housing': 'housing', 'civil/consumer': 'consumer' };

function collectNeedCheck(q) {
  const items = [];
  (q.applicable_provisions || []).forEach((p, i) => {
    if (p.need_check) items.push({ where: `applicable_provisions[${i}]`, what: `${p.act}${p.article ? `, ст. ${p.article}` : ''}${p.part ? `, ${p.part}` : ''}`, confidence: p.confidence, note: p.note });
  });
  (q.supreme_court_positions || []).forEach((p, i) => {
    if (p.need_check) items.push({ where: `supreme_court_positions[${i}]`, what: `${p.title}${p.number ? ` № ${p.number}` : ''}${p.date ? ` от ${p.date}` : ''}${p.point ? `, ${p.point}` : ''}`, confidence: p.confidence, note: p.note });
  });
  (q.expected_scenarios || []).forEach((s, i) => {
    if (s.need_check) items.push({ where: `expected_scenarios[${i}]`, what: s.title, confidence: null, note: s.note });
  });
  return items;
}

function semanticChecks(doc, file, seenIds) {
  const errors = [];
  if (!doc || !Array.isArray(doc.questions)) return errors;
  const prefix = ID_PREFIX[doc.domain];
  doc.questions.forEach((q, qi) => {
    const at = `${file}: questions[${qi}]${q && q.id ? ` (${q.id})` : ''}`;
    if (!q || typeof q !== 'object') return;
    if (q.domain !== doc.domain) errors.push(`${at}: domain "${q.domain}" не совпадает с domain файла "${doc.domain}"`);
    if (prefix && typeof q.id === 'string' && !q.id.startsWith(`${prefix}-`)) {
      errors.push(`${at}: id должен начинаться с "${prefix}-"`);
    }
    if (seenIds.has(q.id)) errors.push(`${at}: id "${q.id}" уже есть в ${seenIds.get(q.id)}`);
    else seenIds.set(q.id, file);

    const withConfidence = [...(q.applicable_provisions || []), ...(q.supreme_court_positions || [])];
    withConfidence.forEach((p) => {
      if (p && p.confidence === 'low' && p.need_check !== true) {
        errors.push(`${at}: confidence: low требует need_check: true (${p.act || p.title})`);
      }
    });
    (q.applicable_provisions || []).forEach((p, i) => {
      if (p && p.valid_from && p.valid_to && p.valid_from > p.valid_to) {
        errors.push(`${at}: applicable_provisions[${i}] valid_from позже valid_to`);
      }
    });
    const scenarioIds = new Set();
    (q.expected_scenarios || []).forEach((s, i) => {
      if (!s) return;
      if (scenarioIds.has(s.id)) errors.push(`${at}: повтор id сценария "${s.id}"`);
      scenarioIds.add(s.id);
      if (s.id !== `s${i + 1}`) errors.push(`${at}: сценарии нумеруются по порядку, ожидался id s${i + 1}, есть ${s.id}`);
    });
    if (q.status === 'draft' && q.reference_stats != null) {
      errors.push(`${at}: reference_stats заполняется по корпусу, в черновике должно быть null или отсутствовать`);
    }
    if (q.status === 'lawyer_reviewed') {
      const open = collectNeedCheck(q);
      if (open.length) {
        errors.push(`${at}: status lawyer_reviewed, но остались need_check: ${open.map((o) => o.where).join(', ')}`);
      }
    }
  });
  return errors;
}

// ---------------------------------------------------------------------------
// Запуск
// ---------------------------------------------------------------------------

function loadSchema() {
  return JSON.parse(readFileSync(join(HERE, 'schema.json'), 'utf8'));
}

function defaultFiles() {
  return readdirSync(HERE)
    .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
    .sort()
    .map((f) => join(HERE, f));
}

function run(files, { listNeedCheck }) {
  const schema = loadSchema();
  const seenIds = new Map();
  let errorCount = 0;
  const stats = [];
  const needCheck = [];
  for (const path of files) {
    const file = basename(path);
    let doc;
    try {
      doc = parseYaml(readFileSync(path, 'utf8'));
    } catch (e) {
      console.error(`✗ ${file}: ошибка YAML — ${e.message}`);
      errorCount++;
      continue;
    }
    const errs = [...validateSchema(schema, doc).map((e) => `${file}: ${e}`), ...semanticChecks(doc, file, seenIds)];
    if (errs.length) {
      errs.forEach((e) => console.error(`✗ ${e}`));
      errorCount += errs.length;
    }
    const qs = Array.isArray(doc?.questions) ? doc.questions : [];
    const byStatus = {};
    let scenarios = 0;
    qs.forEach((q) => {
      byStatus[q.status] = (byStatus[q.status] || 0) + 1;
      scenarios += (q.expected_scenarios || []).length;
      collectNeedCheck(q).forEach((n) => needCheck.push({ file, id: q.id, ...n }));
    });
    stats.push({ file, domain: doc?.domain, questions: qs.length, scenarios, byStatus, errors: errs.length });
  }

  for (const s of stats) {
    const st = Object.entries(s.byStatus).map(([k, v]) => `${k}=${v}`).join(', ');
    console.log(`${s.errors ? '✗' : '✓'} ${s.file} [${s.domain}]: вопросов ${s.questions}, сценариев ${s.scenarios}${st ? ` (${st})` : ''}`);
  }
  const total = stats.reduce((a, s) => a + s.questions, 0);
  console.log(`Итого вопросов: ${total}; пунктов need_check: ${needCheck.length}`);

  if (listNeedCheck && needCheck.length) {
    console.log('\nПункты need_check:');
    for (const n of needCheck) {
      console.log(`- ${n.id} ${n.where}${n.confidence ? ` [${n.confidence}]` : ''}: ${n.what}${n.note ? ` — ${n.note}` : ''}`);
    }
  }
  if (errorCount) {
    console.error(`\nОшибок: ${errorCount}`);
    return 1;
  }
  return 0;
}

function selfTest() {
  const cases = [];
  const t = (name, fn) => cases.push({ name, fn });
  const eq = (a, b) => {
    const sa = JSON.stringify(a);
    const sb = JSON.stringify(b);
    if (sa !== sb) throw new Error(`ожидалось ${sb}, получено ${sa}`);
  };
  const throws = (fn, re) => {
    try {
      fn();
    } catch (e) {
      if (re && !re.test(e.message)) throw new Error(`не та ошибка: ${e.message}`);
      return;
    }
    throw new Error('ожидалась ошибка');
  };

  t('mapping и вложенный список', () =>
    eq(parseYaml('a: 1\nb:\n  - x\n  - "y: z"\nc:\n  d: null\n'), { a: 1, b: ['x', 'y: z'], c: { d: null } }));
  t('список словарей и список на том же отступе', () =>
    eq(parseYaml('items:\n- id: s1\n  tags:\n    - a\n- id: s2\n  tags: []\n'), {
      items: [{ id: 's1', tags: ['a'] }, { id: 's2', tags: [] }],
    }));
  t('комментарии и блочный скаляр', () =>
    eq(parseYaml('# c\na: >-\n  first\n  second\nb: text # tail\n'), { a: 'first second', b: 'text' }));
  t('flow-список', () => eq(parseYaml('a: [x, "y, z", 3]\nb: []\n'), { a: ['x', 'y, z', 3], b: [] }));
  t('flow-список с двоеточием — ошибка', () => throws(() => parseYaml('a: [x: y]\n'), /двоеточие/));
  t('одинарные кавычки', () => eq(parseYaml("a: 'it''s'\n"), { a: "it's" }));
  t('дата без кавычек — ошибка', () => throws(() => parseYaml('d: 2017-01-01\n'), /кавычки/));
  t('двоеточие в plain — ошибка', () => throws(() => parseYaml('a: ст. 26: п. 32\n'), /двоеточие/));
  t('повтор ключа — ошибка', () => throws(() => parseYaml('a: 1\na: 2\n'), /повтор/));
  t('плохой отступ — ошибка', () => throws(() => parseYaml('a: 1\n   b: 2\n'), /отступ/));
  t('схема: неизвестное поле и confidence', () => {
    const schema = loadSchema();
    const doc = {
      version: 1,
      jurisdiction: 'ru',
      domain: 'civil/land',
      questions: [{ id: 'land-001', foo: 1 }],
    };
    const errs = validateSchema(schema, doc);
    if (!errs.some((e) => e.includes('неизвестное поле "foo"'))) throw new Error(errs.join('\n'));
    if (!errs.some((e) => e.includes('"query"'))) throw new Error('нет ошибки про query');
  });
  t('семантика: low без need_check, lawyer_reviewed с need_check', () => {
    const q = {
      id: 'land-001',
      domain: 'civil/land',
      status: 'lawyer_reviewed',
      applicable_provisions: [{ act: 'ЗК РФ', confidence: 'low' }],
      supreme_court_positions: [{ title: 'X', confidence: 'medium', need_check: true }],
      expected_scenarios: [],
    };
    const errs = semanticChecks({ domain: 'civil/land', questions: [q] }, 'f', new Map());
    if (!errs.some((e) => e.includes('need_check: true'))) throw new Error(errs.join('\n'));
    if (!errs.some((e) => e.includes('остались need_check'))) throw new Error(errs.join('\n'));
  });

  let failed = 0;
  for (const c of cases) {
    try {
      c.fn();
      console.log(`✓ ${c.name}`);
    } catch (e) {
      failed++;
      console.error(`✗ ${c.name}: ${e.message}`);
    }
  }
  console.log(`${cases.length - failed}/${cases.length} тестов прошло`);
  return failed ? 1 : 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) process.exit(selfTest());
  const files = args.filter((a) => !a.startsWith('--')).map((f) => resolve(f));
  process.exit(run(files.length ? files : defaultFiles(), { listNeedCheck: args.includes('--need-check') }));
}

export { parseYaml, validateSchema, semanticChecks };
