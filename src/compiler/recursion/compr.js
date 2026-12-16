// A comprehension's head term is resolved by the modules stage without the locals its body
// declares, so `[q | q := 1]` holds a ref to the rule `q` where OPA reads the local. The rule
// graph (graph.js) already reads it so; this rewrite, after every stage, makes evaluation read
// it so too: a bare ref in a comprehension's head whose name the body declares becomes that
// local (a ref past the name, `q.foo`, a ref of the local), the declared variable's renamed
// name kept.

const COMPREHENSIONS = new Set(['ArrayCompr', 'SetCompr', 'ObjectCompr']);
const rootName = (term) => (term.kind === 'Ref' && term.head.kind === 'Var' ? term.head.name : null);
const isAssignOrEq = (term) => term.kind === 'Call' && term.target?.kind === 'builtin'
  && (term.target.name === 'assign' || term.target.name === 'eq');

function declaredNames(body) {
  const out = new Map();
  const pattern = (term) => {
    if (!term || typeof term !== 'object') return;
    if (term.kind === 'Var') {
      if (term.text && !out.has(term.text)) out.set(term.text, term.name);
    } else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') term.items.forEach(pattern);
    else if (term.kind === 'ObjectTerm') term.entries.forEach(([, v]) => pattern(v));
  };
  for (const lit of body) {
    if (lit.kind === 'Some') lit.vars.forEach(pattern);
    else if (lit.kind === 'SomeIn') {
      if (lit.key) pattern(lit.key);
      pattern(lit.value);
    } else if (lit.kind === 'Expr' && isAssignOrEq(lit.term)) lit.term.args.forEach(pattern);
  }
  return out;
}

function rewriteTerm(term, declared) {
  if (!term || typeof term !== 'object') return;
  if (COMPREHENSIONS.has(term.kind)) {
    const inner = declaredNames(term.body);
    if (term.kind === 'ObjectCompr') {
      rewriteTerm(term.key, inner);
      rewriteTerm(term.value, inner);
    } else rewriteTerm(term.term, inner);
    rewriteBody(term.body, new Map());
    return;
  }
  if (term.kind === 'Ref' && rootName(term) === 'data') {
    const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(term.text ?? '');
    const local = m !== null && m[0] !== 'data' ? declared.get(m[0]) : undefined;
    if (local !== undefined) {
      const at = term.path.findIndex((seg) => seg.kind === 'Scalar' && seg.value === m[0]);
      const rest = at === -1 ? [] : term.path.slice(at + 1);
      if (rest.length === 0) {
        delete term.head;
        delete term.path;
        term.kind = 'Var';
        term.name = local;
      } else {
        term.head = { kind: 'Var', name: local, text: m[0] };
        term.path = rest;
      }
      return;
    }
  }
  for (const value of Object.values(term)) {
    if (Array.isArray(value)) value.flat().forEach((v) => rewriteTerm(v, declared));
    else if (value && typeof value === 'object' && typeof value.kind === 'string') rewriteTerm(value, declared);
  }
}

function rewriteBody(body, declared) {
  for (const lit of body) {
    for (const mod of lit.with ?? []) {
      rewriteTerm(mod.target, declared);
      rewriteTerm(mod.value, declared);
    }
    if (lit.kind === 'Expr') rewriteTerm(lit.term, declared);
    else if (lit.kind === 'SomeIn') rewriteTerm(lit.domain, declared);
    else if (lit.kind === 'Every') {
      rewriteTerm(lit.domain, declared);
      rewriteBody(lit.body, new Map());
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      rewriteBody(lit.left, declared);
      rewriteBody(lit.right, declared);
    }
  }
}

/** Rewrites comprehension head terms that name a local the body declares (see above). */
export function rewriteShadowedComprTerms(program) {
  for (const mod of program.modules) {
    for (const rule of mod.rules) {
      for (let r = rule; r !== null && r !== undefined; r = r.else) {
        r.ref.path.forEach((seg) => rewriteTerm(seg, new Map()));
        if (r.key) rewriteTerm(r.key, new Map());
        if (r.value) rewriteTerm(r.value, new Map());
        rewriteBody(r.body, new Map());
      }
    }
  }
  rewriteBody(program.query, new Map());
}
