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

import { walk } from '../core/ast-walk.js';
import { afterStages } from '../core/compile.js';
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
  const vars = terms.map((term) => {
    if (term.kind === 'Var') return term;
    // `some input` / `some data` declare a local of that name, as OPA reads them;
    // the parser core hands those names back as bare refs.
    if (term.kind === 'Ref' && term.path.length === 0) return term.head;
    return p.fail('expected variable');
  });
  return { kind: 'Some', text: p.text(token), vars, negated: false, with: [] };
}

defineSyntax('literal', 'some', parseSome);

// A declaration is no expression of the query's result: OPA's result rows list
// every other literal and leave `some x` out. The stages have read it by now
// (scope, errors, safety), so the compiled query drops it before evaluation.
// A bare `input`/`data` ref after a declaration of that name is the local, not
// the document; the parser core reads it as a ref, so it is rewritten here.
// A `with` target keeps naming the document.
function shadowed(node, names) {
  if (node === null || typeof node !== 'object' || typeof node.kind !== 'string') return node;
  if (Array.isArray(node)) return node.map((item) => shadowed(item, names));
  if (node.kind === 'Ref' && node.path.length === 0 && names.has(node.head.name)) return node.head;
  for (const field of Object.keys(node)) {
    if (field === 'with') {
      for (const mod of node.with) mod.value = shadowed(mod.value, names);
    } else if (field !== 'target' && field !== 'body') node[field] = shadowed(node[field], names);
  }
  return node;
}

function declareRoots(body) {
  const names = new Set();
  for (const lit of body) {
    if (lit.kind === 'Some') {
      for (const v of lit.vars) if (v.name === 'input' || v.name === 'data') names.add(v.name);
    } else if (names.size > 0) shadowed(lit, names);
  }
  return names;
}

afterStages(({ modules, query }) => {
  declareRoots(query);
  walk(modules.flatMap((m) => m.rules ?? []), (node) => {
    if (Array.isArray(node.body)) {
      const names = declareRoots(node.body);
      if (names.size > 0) {
        for (const field of ['args', 'key', 'value']) {
          if (node[field] !== undefined) node[field] = shadowed(node[field], names);
        }
      }
    }
  });
  for (let i = query.length - 1; i >= 0; i--) {
    if (query[i].kind === 'Some') query.splice(i, 1);
  }
});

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
