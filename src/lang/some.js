// L022-some: `some x, y`: declared locals and their scope (DESIGN.md "Leaves").
// The declaration itself binds nothing and always holds; what it does is declare
// its variables as locals of the body around it, shadowing any name outside, so a
// later `x = …` unifies the declared variable instead of capturing an outer one.
// The renaming, the scope and the declaration errors (`var x declared above`,
// `declared var x unused`, a reference before the declaration) are the locals
// stage's (L012-assign), which already reads `Some` literals; this leaf is the
// parse and the literal's own evaluation.
//
// The parse reads the first term tighter than `in`, as OPA's parseSome reads it.
// When `in` follows the first term, or a comma and a second term, the literal is
// `some x in xs` / `some k, v in xs` and is handed to that leaf through the
// `some in` entry, patterns and all (`some [a, b] in xs`, `some "foo", v in obj`).
// Otherwise it is a declaration: a comma-separated list of variables, and a term
// that is no variable there is OPA's parse error. A third term before `in` is no
// declaration either (`some x, y, z in xs` fails at the `in`).

import { evaluate, intercept } from '../core/eval.js';
import { compare } from '../core/value.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';

// Operands bind tighter than `in`: the landed parseTerm(min) keeps operators of
// power >= min, and `in` itself is power 10.
const POWER = 11;

function parseSome(p, token) {
  const first = p.parseTerm(POWER);
  if (p.at('in')) return syntaxOf('literal', 'some in')(p, token, [first]);
  const terms = [first];
  while (p.accept(',')) {
    terms.push(p.parseTerm(POWER));
    if (terms.length === 2 && p.at('in')) return syntaxOf('literal', 'some in')(p, token, terms);
  }
  for (const term of terms) {
    if (term.kind !== 'Var') p.fail('expected variable');
  }
  return { kind: 'Some', text: p.text(token), vars: terms, negated: false, with: [] };
}

defineSyntax('literal', 'some', parseSome);

// The declaration holds once, binding nothing: the variables are the locals
// stage's to rename, and later literals bind them.
function* evalSome(_literal, env) {
  yield env;
}

defineNode('Some', evalSome);

// The seed core answers a `Some` literal itself; this stands in front of it.
intercept('literal', 'Some', (literal, env) => evalSome(literal, env));

// A declared variable may be bound by the ref it indexes in the very comparison
// that reads it (`some foo; foo == input.foos[foo]`): OPA's planner scans the
// ref first and compares after, where reading the arguments left to right would
// find the variable unbound and the comparison undefined. That one shape is
// answered here; every other comparison is the compare leaf's, untouched.
const COMPARES = {
  equal: (c) => c === 0,
  neq: (c) => c !== 0,
  lt: (c) => c < 0,
  lte: (c) => c <= 0,
  gt: (c) => c > 0,
  gte: (c) => c >= 0,
};

// Whether `term` holds a ref whose path mentions the variable `name`, the place
// evaluating it binds that variable by iteration.
function bindsInRef(term, name) {
  if (term.kind === 'Ref') {
    return term.path.some((seg) => seg.kind === 'Var' && seg.name === name)
      || bindsInRef(term.head, name)
      || term.path.some((seg) => bindsInRef(seg, name));
  }
  if (term.kind === 'Call') return term.args.some((arg) => bindsInRef(arg, name));
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    return term.items.some((item) => bindsInRef(item, name));
  }
  if (term.kind === 'ObjectTerm') {
    return term.entries.some(([k, v]) => bindsInRef(k, name) || bindsInRef(v, name));
  }
  return false;
}

// The envs of a comparison of that shape, or null when `term` is no such
// comparison under `env`.
function fixpointEnvs(term, env) {
  const decide = term.kind === 'Call' && term.target?.kind === 'builtin'
    ? COMPARES[term.target.name] : undefined;
  const [left, right] = term.args ?? [];
  if (decide === undefined || term.args.length !== 2
    || left.kind !== 'Var' || env.isBound(left.name) || !bindsInRef(right, left.name)) return null;
  return (function* bound() {
    for (const [value, e] of evaluate(right, env)) {
      const boundValue = e.lookup(left.name);
      if (boundValue !== undefined && decide(compare(boundValue, value))) yield e;
    }
  })();
}

intercept('literal', 'Expr', function* fixpointLiteral(literal, env, next) {
  const envs = fixpointEnvs(literal.term, env);
  if (envs === null) yield* next();
  else yield* envs;
});

// A query reads an expression's value through the node table, not the literal
// one, so the same shape is answered there too, as the boolean it is.
intercept('node', 'Call', function* fixpointCall(term, env, next) {
  const envs = fixpointEnvs(term, env);
  if (envs === null) yield* next();
  else for (const e of envs) yield [true, e];
});
