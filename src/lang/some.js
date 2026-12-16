// L022-some: `some x, y`: declared locals and their scope (DESIGN.md "Leaves").
// The declaration binds nothing and always holds; it declares its variables as
// locals of the body around it, shadowing any name outside. The scope and the
// declaration errors are the locals stage's (L012-assign); this leaf is the
// parse, the literal's evaluation, and `some input`/`some data` below.
//
// The parse reads the first term tighter than `in`, as OPA's parseSome reads it.
// When `in` follows the first term, or a comma and a second term, the literal is
// `some x in xs` / `some k, v in xs`, handed to that leaf through the `some in`
// entry, patterns and all. Otherwise it is a declaration: a comma-separated
// list of variables, and a term that is no variable there is a parse error.

import { afterStages, onStageError } from '../core/compile.js';
import { CODES, regoError } from '../core/errors.js';
import { evaluate, intercept } from '../core/eval.js';
import { compare } from '../core/value.js';
import { defineNode, defineSyntax, ruleOf, syntaxOf } from '../core/registry.js';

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

// A declaration is no expression of the query's result: OPA's result rows leave
// `some x` out, so the compiled query drops it before evaluation.
// A bare `input`/`data` ref after a declaration of that name is the local, not
// the document; the parser core reads it as a ref, so it is rewritten here,
// wherever it stands: call arguments, collections, a ref's path, a `with`
// value, a template, and bodies nested in the declaration's body (an `every`,
// a comprehension, a negated or grouped body), which inherit the name unless
// they declare it again. A comprehension's and a rule's head see the names
// their body declares; a `with` target and a call's function keep their names.
const ROOTS = new Set(['input', 'data']);
const SKIP = new Set(['kind', 'text', 'target', 'infix', 'negated', 'module', 'line', 'col',
  'start', 'source', 'default', 'assign', 'multiline', 'modifiers', 'explicitLeft',
  'explicitRight', 'explicitBody', 'liftedInside', 'inQuery']);

// The local is named apart (`input$some1`, source kept) while the stages run,
// as the every leaf names its loop variables: a stage reading a name alone
// would take the local for the document (safety holds `input` safe by name,
// types match `data` against the document). After the stages the written name
// stands again for bindings and evaluation; error messages are spelled so too.
let count = 0;
const freshName = (name) => `${name}$some${++count}`;
const asWritten = (text) => text.replace(/\$some\d+/g, '');

onStageError((_stage, error) => {
  if (!Array.isArray(error?.errors)) return false;
  const errors = error.errors.map(({ code, message }) => ({ code, message: asWritten(message) }));
  Object.assign(error, { errors, message: errors[0].message });
  return false;
});

// The root a variable names: its source, if another leaf named it apart already.
const rootOf = (v) => (ROOTS.has(v.source) ? v.source : ROOTS.has(v.name) ? v.name : undefined);

// A `some … in` pattern: a bare root reads the shadowing local, as a ref still.
function patternShadowed(term, names, inCompr) {
  if (term.kind === 'Ref' && term.path.length === 0 && rootOf(term.head) !== undefined
    && names.has(rootOf(term.head))) {
    Object.assign(term.head, { name: names.get(rootOf(term.head)), source: rootOf(term.head) });
    return term;
  }
  if (term.kind === 'ArrayTerm') term.items = term.items.map((item) => patternShadowed(item, names, inCompr));
  else if (term.kind === 'ObjectTerm') {
    term.entries = term.entries.map(([key, value]) => [shadowed(key, names, inCompr), patternShadowed(value, names, inCompr)]);
  } else return shadowed(term, names, inCompr);
  return term;
}

// A node holding a body of its own, rewritten; null when `node` is none.
function scopedNode(node, names, inCompr) {
  if (node.kind === 'ArrayCompr' || node.kind === 'SetCompr' || node.kind === 'ObjectCompr') {
    const inner = new Map([...names, ...declareRoots(node.body, names, true)]);
    for (const field of ['term', 'key', 'value']) {
      if (node[field] != null) node[field] = shadowed(node[field], inner, true);
    }
  } else if (node.kind === 'Every' || node.kind === 'SomeIn') {
    node.domain = shadowed(node.domain, names, inCompr);
    if (node.kind === 'Every') declareRoots(node.body, names, inCompr);
    else {
      node.key = node.key && patternShadowed(node.key, names, inCompr);
      node.value = patternShadowed(node.value, names, inCompr);
    }
    withValues(node, names, inCompr);
  } else if (node.kind === 'And' || node.kind === 'Or') {
    declareRoots(node.left, names, inCompr);
    declareRoots(node.right, names, inCompr);
    withValues(node, names, inCompr);
  } else return null;
  return node;
}

// A ref whose head a declaration shadows: the local itself, or a ref through it.
function refNode(node, names, inCompr) {
  const root = node.head.kind === 'Var' ? rootOf(node.head) : undefined;
  const apart = root === undefined ? undefined : names.get(root);
  if (apart !== undefined && node.path.length === 0) {
    return { kind: 'Var', name: apart, source: root, text: node.text };
  }
  if (apart !== undefined) Object.assign(node.head, { name: apart, source: root });
  else if (node.head.kind !== 'Var') node.head = shadowed(node.head, names, inCompr);
  node.path = node.path.map((segment) => shadowed(segment, names, inCompr));
  return node;
}

// `node` with each bare mention of a name in `names` (root name to the local's
// apart name) read as the local variable.
function shadowed(node, names, inCompr = false) {
  if (Array.isArray(node)) return node.map((item) => shadowed(item, names, inCompr));
  if (node === null || typeof node !== 'object' || typeof node.kind !== 'string') return node;
  if (node.kind === 'Some') return node;
  const scoped = scopedNode(node, names, inCompr);
  if (scoped !== null) return scoped;
  if (node.kind === 'Ref') return refNode(node, names, inCompr);
  if (node.kind === 'Call') {
    node.args = node.args.map((arg) => shadowed(arg, names, inCompr));
    if (node.fn?.kind === 'Ref') node.fn.path = node.fn.path.map((seg) => shadowed(seg, names, inCompr));
    return node;
  }
  for (const field of Object.keys(node)) {
    if (SKIP.has(field) || field === 'with') continue;
    const body = field === 'body' || field === 'left' || field === 'right';
    if (body && Array.isArray(node[field])) declareRoots(node[field], names, inCompr);
    else node[field] = shadowed(node[field], names, inCompr);
  }
  return withValues(node, names, inCompr);
}

// A literal's `with` values read the locals; its targets name documents.
function withValues(node, names, inCompr = false) {
  if (Array.isArray(node.with)) {
    for (const modifier of node.with) {
      modifier.value = shadowed(modifier.value, names, inCompr);
      // A `with data` target under a `some data` names the local, no document:
      // named apart, the stages refuse it as OPA does. `with input` still
      // replaces the input document, shadowed or not.
      const { target } = modifier;
      if (!inCompr && target?.head?.name === 'data' && names.has('data')) {
        Object.assign(target.head, { name: names.get('data'), source: 'data' });
      }
    }
  }
  return node;
}

// One body, in order: `some input`/`some data` declares the local for the
// literals after it, never before. Answers the names it declares, for its head.
function declareRoots(body, inherited, inCompr = false) {
  const names = new Map(inherited);
  const declared = new Map();
  for (const literal of body) {
    if (literal.kind === 'Some') {
      withValues(literal, names, inCompr);
      for (const v of literal.vars) {
        const root = rootOf(v);
        if (root !== undefined) {
          const apart = freshName(root);
          Object.assign(v, { name: apart, source: root });
          names.set(root, apart);
          declared.set(root, apart);
        }
      }
    } else shadowed(literal, names, inCompr);
  }
  return declared;
}

function rewriteRoots({ modules, query }) {
  declareRoots(query, new Map());
  for (const module of modules) {
    for (const rule of module.rules ?? []) {
      for (let link = rule; link !== null && link !== undefined; link = link.else) {
        if (link.args) link.args = shadowed(link.args, new Map());
        const declared = Array.isArray(link.body) ? declareRoots(link.body, new Map()) : new Map();
        if (link.ref?.path) link.ref.path = link.ref.path.map((segment) => shadowed(segment, declared));
        for (const field of ['key', 'value']) {
          if (link[field] !== undefined && link[field] !== null) link[field] = shadowed(link[field], declared);
        }
      }
    }
  }
}

// The name a local is written by, standing again once the stages have passed.
function asWrittenNames(node, seen = new WeakSet()) {
  if (node === null || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  if (node.kind === 'Var' && typeof node.name === 'string') node.name = asWritten(node.name);
  for (const value of Object.values(node)) asWrittenNames(value, seen);
}

// The rewrite stands before the compile stages, as OPA's rewrite of locals
// does: safety, recursion and types judge the local, not the document. It
// rides the complete leaf's prepare step, as the every leaf's naming does.
const complete = ruleOf('complete');
if (complete !== null && typeof complete === 'object') {
  const { prepare } = complete;
  complete.prepare = (program) => {
    rewriteRoots(program);
    prepare?.(program);
  };
}

afterStages((program) => {
  // The stages validate a module's `with` targets, not the query's: a query
  // `with data` under a `some data` is refused here, as OPA refuses it.
  const seen = new WeakSet();
  const checkWith = (node) => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    for (const modifier of Array.isArray(node.with) ? node.with : []) {
      if (/^data\$some\d+$/.test(modifier.target?.head?.name ?? '')) {
        throw regoError(CODES.type, 'with keyword target must reference existing input, data, or a function');
      }
    }
    for (const value of Object.values(node)) checkWith(value);
  };
  checkWith(program.query);
  asWrittenNames([program.modules, program.query]);
  const { query } = program;
  for (let i = query.length - 1; i >= 0; i--) if (query[i].kind === 'Some') query.splice(i, 1);
});

// The declaration holds once, binding nothing; later literals bind its locals.
function* evalSome(_literal, env) { yield env; }
defineNode('Some', evalSome);
intercept('literal', 'Some', (literal, env) => evalSome(literal, env));

// A declared variable may be bound by the ref it indexes in the comparison that
// reads it (`some foo; foo == input.foos[foo]`): OPA's planner scans the ref
// first and compares after. That one shape is answered here; every other
// comparison is the compare leaf's, untouched.
const COMPARES = {
  equal: (c) => c === 0, neq: (c) => c !== 0, lt: (c) => c < 0,
  lte: (c) => c <= 0, gt: (c) => c > 0, gte: (c) => c >= 0,
};

// Whether `term` holds a ref whose path mentions `name`, binding it by iteration.
function bindsInRef(term, name) {
  if (term.kind === 'Ref') {
    return term.path.some((seg) => seg.kind === 'Var' && seg.name === name)
      || bindsInRef(term.head, name) || term.path.some((seg) => bindsInRef(seg, name));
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

// The envs of a comparison of that shape, or null when it is none under `env`.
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

// A query reads a value through the node table, so that shape answers there too.
intercept('node', 'Call', function* fixpointCall(term, env, next) {
  const envs = fixpointEnvs(term, env);
  if (envs === null) yield* next();
  else for (const e of envs) yield [true, e];
});
