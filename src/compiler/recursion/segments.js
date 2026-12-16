// Ref segments as OPA v1.23.0's recursion graph reads them (DESIGN.md "Compile stages"): a segment is
// ground (a scalar, or a collection of ground terms), a variable, or a dynamic term the compiler
// rewrites to a fresh local. A rule is named by its full head ref, a dynamic head segment by the
// local core/head-locals.js gives it; a dependency ref is written the same way, so a may-be-recursive
// explanation quotes both as OPA writes them.

import { catalogueEntry } from '../../core/catalogue.js';
import { keptSegment } from '../../core/head-locals.js';
import { KEYWORDS } from '../../core/syntax.js';
import { textOf } from '../../core/text.js';
import { arrayOf, isNumber, isString, keyOf, objectOf, setOf, typeName } from '../../core/value.js';

const NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const KEYWORD_SET = new Set(KEYWORDS);

/** A variable's name as OPA writes it in a message: a wildcard is `_`. */
export const shownName = (name) => (name === '_' || name.startsWith('_$') ? '_' : name);

/** Whether `name` is a wildcard, which no provenance tracks. */
export const isWildcard = (name) => name === '_' || name.startsWith('_$');

/** The value of a ground term, or undefined when the term is not ground. */
export function groundValue(term) {
  if (!term || typeof term !== 'object') return undefined;
  switch (term.kind) {
    case 'Scalar':
      return term.value;
    case 'ArrayTerm': {
      const items = term.items.map(groundValue);
      return items.includes(undefined) ? undefined : arrayOf(items);
    }
    case 'SetTerm': {
      const items = term.items.map(groundValue);
      return items.includes(undefined) ? undefined : setOf(items);
    }
    case 'ObjectTerm': {
      const pairs = term.entries.map(([k, v]) => [groundValue(k), groundValue(v)]);
      return pairs.flat().includes(undefined) ? undefined : objectOf(pairs);
    }
    default:
      return undefined;
  }
}

/** The written identity of a ground segment: a number by its text (`1` is not `1.0`), else by value. */
export const writtenKey = (value) => (isNumber(value) ? `n:${value.text}` : keyOf(value));

const dotted = (value) => isString(value) && NAME.test(value) && !KEYWORD_SET.has(value);

/** One ground segment as OPA writes it after the segment before it: `.name`, or `[value]`. */
export const groundSegText = (value) => (dotted(value) ? `.${value}` : `[${textOf(value)}]`);

/** The text of the ground path `path` under `root` (`data` by default). */
export const pathText = (path, root = 'data') => root + path.map(groundSegText).join('');

/** The result type a builtin's declaration names outright (`number`, `string`, ...), or null. */
function resultType(name) {
  const decl = catalogueEntry(name)?.declText ?? '';
  const m = /=> ([a-z]+)(\[.*\])?$/.exec(decl);
  return m === null || m[1] === 'any' ? null : m[1];
}

/** What a dynamic segment term is computed by, for its explanation: {fn, type} or null. */
export function computedBy(term) {
  if (term.kind === 'Template') return { fn: 'internal.template_string', type: 'string' };
  if (term.kind !== 'Call' || term.target?.kind !== 'builtin') return null;
  if (term.target.name === 'assign' || term.target.name === 'eq') return null;
  return { fn: term.target.name, type: resultType(term.target.name) };
}

/**
 * The text of a ref whose segments may be dynamic, as OPA's rewrites leave it: a ground segment
 * dotted or bracketed, a variable bracketed by name, a dynamic segment bracketed by the local
 * `localOf(term)` names for it. `segText(term)` writes one segment's inside.
 */
export function refText(ref, segText) {
  const head = ref.head.kind === 'Var' ? ref.head.name : segText(ref.head);
  return head + ref.path.map((seg) => {
    const value = groundValue(seg);
    return value !== undefined ? groundSegText(value) : `[${segText(seg)}]`;
  }).join('');
}

/** The inside text of a segment term: a variable's name, a ref's text, else its fresh local. */
export function segmentSubject(term, localOf) {
  if (term.kind === 'Var') return shownName(term.name);
  if (term.kind === 'Ref') return refText(term, (seg) => segmentSubject(seg, localOf));
  return localOf(term);
}

/**
 * A rule's name in a recursion message: `data` and its package, its name, then each head segment:
 * ground as written, a variable by name, a dynamic segment by the local `headNames` gives it.
 */
export function ruleLabel(pkgPath, rule, headNames) {
  let text = pathText([...pkgPath, rule.ref.head.name]);
  for (const seg of rule.ref.path) {
    const value = groundValue(seg);
    if (value !== undefined && keptSegment(seg)) text += groundSegText(value);
    else if (seg.kind === 'Var') text += `[${shownName(seg.name)}]`;
    else text += `[${headNames.get(seg) ?? segmentSubject(seg, () => '__local0__')}]`;
  }
  return text;
}

/** Whether a value of type `type` (a computed segment's) could be the ground segment `value`. */
export const typeFits = (type, value) => type === null || typeName(value) === type;
