// L021-not: Negation: `not expr`, undefined as true (DESIGN.md "Leaves"). The literal
// holds, once and binding nothing of its own, exactly when the expression has no
// solution under the bindings around it: an undefined or false expression makes it
// hold, a defined one that is not false makes it fail, and a builtin's failure inside
// it leaves it undefined (strict, it stops the query). What OPA takes out of the
// expression is evaluated first, outside, binding the variables of its refs there;
// in a module that imports the keyword (`future.keywords.not`, all of
// `future.keywords`, `rego.v2`) all of it is evaluated inside instead. That reading
// is core/negation.js, imported here so a negated literal is answered by it rather
// than by the seed core's approximation, which answers a negated call as never
// holding.
//
// The parse reads one plain expression literal after `not` and marks it negated, as
// OPA's parseLiteral does. `not { … }` and `not (…)` are a body and a group only in
// a module that imports the keyword; those forms are the logic-ops leaf's, handed
// over through the `logic` table's `not` entry. Without the import a `{` is a set,
// object or comprehension term and a `(` a parenthesised term, negated as any other
// expression. `not` before `some` or `every` is OPA's parse error, and an
// assignment inside the negation is the locals stage's compile error.

import '../core/negation.js';
import { defineNode, defineSyntax, syntaxOf } from '../core/registry.js';
import { ASSIGN, UNIFY } from '../core/syntax.js';
import { makeBuiltinRef, tryCommaIn } from '../parser/expr.js';

// Whether this module imports the keyword, read from the parser's tokens: the
// dotted path after each `import`.
function keywordImported(p) {
  const toks = p.tokens ?? [];
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].type !== 'keyword' || toks[i].value !== 'import') continue;
    const parts = [];
    let j = i + 1;
    while (j < toks.length && (toks[j].type === 'ident' || toks[j].type === 'keyword')) {
      parts.push(toks[j].value);
      if (toks[j + 1]?.value !== '.') break;
      j += 2;
    }
    const path = parts.join('.');
    if (path === 'future.keywords.not' || path === 'future.keywords' || path === 'rego.v2') return true;
  }
  return false;
}

// One plain expression literal, as the parser core reads one: a term (a `k, v in xs`
// membership included), then `=` or `:=` and a second term.
function parseNegated(p, token) {
  if ((p.at('{') || p.at('(')) && keywordImported(p)) {
    const logicNot = syntaxOf('logic', 'not');
    if (logicNot !== undefined) return logicNot(p, null, token);
  }
  if (p.at('some') || p.at('every')) p.fail(`unexpected token ${JSON.stringify(p.peek().value)}`);
  let term = tryCommaIn(p, p.parseTerm(0));
  if (p.at('=') || p.at(':=')) {
    const op = p.next();
    const right = p.parseTerm(0);
    term = {
      kind: 'Call',
      text: p.text(token),
      fn: makeBuiltinRef(op.value === ':=' ? ASSIGN : UNIFY),
      args: [term, right],
      target: null,
      infix: op.value,
    };
  }
  return { kind: 'Expr', text: p.text(token), term, negated: true, with: [] };
}

defineSyntax('literal', 'not', parseNegated);

// A negated literal is answered through the `Not` intercept core/negation.js
// registers; the node entry is the same reading for a literal asked for by kind.
defineNode('Not', () => []);
