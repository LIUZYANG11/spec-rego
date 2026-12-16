// Where a variable's value comes from, as OPA v1.23.0's recursion graph explains a may-be edge
// (DESIGN.md "Compile stages"): a constant a local is assigned makes a dynamic ref segment ground;
// a value from `input`, from a rule, from a builtin call, from a function's argument or from a
// `some ... in` over constants is explained in the message. A variable with no origin here (bound
// by iterating a ref, an `every` variable, a comprehension local) makes the edge definite, as OPA
// has it; a variable bound by a pattern or a call OPA does not explain is a plain may-be.

import { textOf } from '../../core/text.js';
import { arrayOf } from '../../core/value.js';
import { computedBy, groundValue, isWildcard, refText, segmentSubject, shownName } from './segments.js';

/** An origin OPA gives no explanation for: the edge is a plain may-be. */
export const UNKNOWN = Object.freeze({ kind: 'unknown' });

const isCall = (term, name) => term?.kind === 'Call' && term.target?.kind === 'builtin' && term.target.name === name;
const rootName = (term) => (term.kind === 'Ref' && term.head.kind === 'Var' ? term.head.name : null);
const plainRefText = (term) => refText(term, (seg) => segmentSubject(seg, () => '__local0__'));

/** The variables a pattern binds, in order. */
export function patternVars(term, out = []) {
  if (!term || typeof term !== 'object') return out;
  if (term.kind === 'Var') out.push(term.name);
  else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') term.items.forEach((t) => patternVars(t, out));
  else if (term.kind === 'ObjectTerm') term.entries.forEach(([, v]) => patternVars(v, out));
  else if (term.kind === 'Ref' && term.path.length === 0 && term.head.kind === 'Var') out.push(term.head.name);
  return out;
}

/** The origin of the value of `term`, given the origins `origins` of the variables it may read. */
export function originOfTerm(term, origins) {
  const value = groundValue(term);
  if (value !== undefined) return { kind: 'const', value };
  if (term.kind === 'Var') return origins.get(term.name) ?? UNKNOWN;
  const root = rootName(term);
  if (root === 'input') return { kind: 'input', text: plainRefText(term) };
  if (root === 'data') return { kind: 'rule', text: plainRefText(term) };
  const computed = computedBy(term);
  if (computed !== null) return { kind: 'computed', ...computed };
  return UNKNOWN;
}

function bindPattern(term, origin, origins) {
  for (const name of patternVars(term)) if (!isWildcard(name)) origins.set(name, origin);
}

function bindAssign(lhs, rhs, origins) {
  if (lhs.kind === 'Var') {
    if (!isWildcard(lhs.name)) origins.set(lhs.name, originOfTerm(rhs, origins));
  } else bindPattern(lhs, UNKNOWN, origins);
}

function bindEq(a, b, origins) {
  if (a.kind === 'Var' && !isWildcard(a.name) && !origins.has(a.name)) origins.set(a.name, originOfTerm(b, origins));
  if (b.kind === 'Var' && !isWildcard(b.name) && !origins.has(b.name)) origins.set(b.name, originOfTerm(a, origins));
  if (a.kind !== 'Var') bindPattern(a, UNKNOWN, origins);
  if (b.kind !== 'Var') bindPattern(b, UNKNOWN, origins);
}

function bindSomeIn(lit, origins) {
  const domain = groundValue(lit.domain);
  let valueOrigin = UNKNOWN;
  if (Array.isArray(domain)) {
    valueOrigin = domain.length === 1 ? { kind: 'const', value: domain[0] } : { kind: 'oneOf', values: domain };
  } else if (rootName(lit.domain) === 'input') valueOrigin = { kind: 'input', text: plainRefText(lit.domain) };
  else if (rootName(lit.domain) === 'data') valueOrigin = { kind: 'rule', text: plainRefText(lit.domain) };
  if (lit.key) bindPattern(lit.key, UNKNOWN, origins);
  if (lit.value.kind === 'Var') bindPattern(lit.value, valueOrigin, origins);
  else bindPattern(lit.value, UNKNOWN, origins);
}

function scanBody(body, origins) {
  for (const lit of body) {
    if (lit.kind === 'SomeIn') bindSomeIn(lit, origins);
    else if (lit.kind === 'And' || lit.kind === 'Or') {
      scanBody(lit.left, origins);
      scanBody(lit.right, origins);
    } else if (lit.kind === 'Expr' && !lit.negated) {
      const term = lit.term;
      if (isCall(term, 'assign')) bindAssign(term.args[0], term.args[1], origins);
      else if (isCall(term, 'eq')) bindEq(term.args[0], term.args[1], origins);
      else if (isCall(term, 'internal.member_2')) bindPattern(term.args[0], UNKNOWN, origins);
      else if (isCall(term, 'internal.member_3')) {
        bindPattern(term.args[0], UNKNOWN, origins);
        bindPattern(term.args[1], UNKNOWN, origins);
      }
    }
  }
}

/**
 * The origins of `rule`'s variables: its function's arguments (`args`, the head's when `rule` is an
 * `else`), then its body's bindings in the order safety left them, then a head segment variable
 * nothing else binds, which is a key of the rule `label` names.
 */
export function originsOf(rule, args, label) {
  const origins = new Map();
  for (const arg of args ?? []) {
    if (arg.kind === 'Var') {
      if (!isWildcard(arg.name)) origins.set(arg.name, { kind: 'arg', label });
    } else bindPattern(arg, UNKNOWN, origins);
  }
  scanBody(rule.body, origins);
  for (const seg of rule.ref.path) {
    if (seg.kind === 'Var' && !isWildcard(seg.name) && !origins.has(seg.name)) {
      origins.set(seg.name, { kind: 'key', label });
    }
  }
  return origins;
}

/** The explanation of `name`'s origin, as OPA appends it to a binding, or ''. */
export function originSuffix(name, origin) {
  const shown = shownName(name);
  switch (origin?.kind) {
    case 'input':
      return ` (${shown} comes from ${origin.text})`;
    case 'rule':
      return ` (${shown} comes from rule ${origin.text}, whose value isn't known at compile time)`;
    case 'computed':
      return ` (${shown} is computed by ${origin.fn})`;
    case 'arg':
      return ` (${shown} is an argument of ${origin.label})`;
    case 'key':
      return ` (${shown} is a key of ${origin.label})`;
    case 'oneOf':
      return ` (${shown} is one of ${textOf(arrayOf(origin.values))})`;
    default:
      return '';
  }
}
