// The rule graph OPA v1.23.0's recursion stage checks (DESIGN.md "Compile stages"): a node for
// every rule definition (an `else` of a chain its own node, a `default` too), an edge to every
// definition of a document the rule may read (its head value and key, its body, comprehensions,
// `with` targets and values, the refs inside dynamic segments). A ref segment that is ground
// matches only the same written segment (`1` is not `1.0`); a head variable or dynamic segment
// matches anything definitely; a dynamic ref segment, or a variable whose origin provenance.js
// tracks, makes the edge a may-be edge OPA explains. The first rule, in file-name then source
// order, that can reach itself is reported with the cycle the search found.

import { CODES } from '../../core/errors.js';
import { headLocals } from '../../core/head-locals.js';
import { textOf } from '../../core/text.js';
import { compareStrings, equal } from '../../core/value.js';
import { originSuffix, originsOf, patternVars } from './provenance.js';
import {
  computedBy, groundSegText, groundValue, isWildcard, ruleLabel, segmentSubject, shownName,
  typeFits, writtenKey,
} from './segments.js';

const COMPREHENSIONS = new Set(['ArrayCompr', 'SetCompr', 'ObjectCompr']);
const rootName = (term) => (term.kind === 'Ref' && term.head.kind === 'Var' ? term.head.name : null);
const isAssignOrEq = (term) => term.kind === 'Call' && term.target?.kind === 'builtin'
  && (term.target.name === 'assign' || term.target.name === 'eq');

// The names a comprehension body declares, which shadow rule names in its head term and body: the
// modules stage resolves the head term without them, so a bare ref of such a name is the local.
// A declared variable may have been renamed apart, its written name kept as its text.
function declaredPattern(term, out) {
  if (!term || typeof term !== 'object') return;
  if (term.kind === 'Var') {
    out.add(term.name);
    if (term.text) out.add(term.text);
  } else if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm') {
    term.items.forEach((t) => declaredPattern(t, out));
  } else if (term.kind === 'ObjectTerm') term.entries.forEach(([, v]) => declaredPattern(v, out));
}

function declaredInBody(body, out = new Set()) {
  for (const lit of body) {
    if (lit.kind === 'Some') lit.vars.forEach((v) => declaredPattern(v, out));
    else if (lit.kind === 'SomeIn') {
      if (lit.key) declaredPattern(lit.key, out);
      declaredPattern(lit.value, out);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      declaredInBody(lit.left, out);
      declaredInBody(lit.right, out);
    } else if (lit.kind === 'Expr' && isAssignOrEq(lit.term)) {
      lit.term.args.forEach((a) => declaredPattern(a, out));
    }
  }
  return out;
}

function shadowedBare(ref, shadow) {
  const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(ref.text ?? '');
  return m !== null && m[0] !== 'data' && shadow.has(m[0]);
}

function walkTerm(term, scope, out) {
  if (!term || typeof term !== 'object') return;
  if (COMPREHENSIONS.has(term.kind)) {
    const declared = declaredInBody(term.body);
    const origins = new Map(scope.origins);
    declared.forEach((n) => origins.delete(n));
    const inner = { origins, shadow: new Set([...scope.shadow, ...declared]), head: false };
    if (term.kind === 'ObjectCompr') {
      walkTerm(term.key, inner, out);
      walkTerm(term.value, inner, out);
    } else walkTerm(term.term, inner, out);
    walkBody(term.body, inner, out);
    return;
  }
  switch (term.kind) {
    case 'Ref':
      if (rootName(term) === 'data' && !shadowedBare(term, scope.shadow)) {
        out.push({ ref: term, origins: scope.origins, head: scope.head === true });
      }
      if (term.head.kind !== 'Var') walkTerm(term.head, scope, out);
      term.path.forEach((seg) => walkTerm(seg, scope, out));
      break;
    case 'Call':
      walkTerm(term.fn, scope, out);
      term.args.forEach((a) => walkTerm(a, scope, out));
      break;
    case 'ArrayTerm':
    case 'SetTerm':
      term.items.forEach((t) => walkTerm(t, scope, out));
      break;
    case 'ObjectTerm':
      term.entries.forEach(([k, v]) => { walkTerm(k, scope, out); walkTerm(v, scope, out); });
      break;
    case 'Template':
      term.parts.forEach((p) => { if (typeof p !== 'string') walkTerm(p, scope, out); });
      break;
    default:
      break;
  }
}

function walkBody(body, scope, out) {
  for (const lit of body) {
    for (const mod of lit.with ?? []) {
      walkTerm(mod.target, scope, out);
      walkTerm(mod.value, scope, out);
    }
    if (lit.kind === 'Expr') walkTerm(lit.term, scope, out);
    else if (lit.kind === 'SomeIn') walkTerm(lit.domain, scope, out);
    else if (lit.kind === 'Every') {
      walkTerm(lit.domain, scope, out);
      const origins = new Map(scope.origins);
      if (lit.key) patternVars(lit.key).forEach((n) => origins.delete(n));
      patternVars(lit.value).forEach((n) => origins.delete(n));
      walkBody(lit.body, { origins, shadow: scope.shadow, head: false }, out);
    } else if (lit.kind === 'And' || lit.kind === 'Or') {
      walkBody(lit.left, scope, out);
      walkBody(lit.right, scope, out);
    }
  }
}

// One dependency ref segment: {ground} | {definite} | {may: {subject, suffix, type, oneOf}}.
// A wildcard in a head value or key is a may-be; in a body it iterates, and the edge is definite.
function refSegment(term, origins, localOf, head = false) {
  const value = groundValue(term);
  if (value !== undefined) return { ground: value };
  if (term.kind === 'Var') {
    if (isWildcard(term.name)) {
      return head
        ? { may: { subject: '_', suffix: '', type: null, oneOf: null } }
        : { definite: true };
    }
    const origin = origins.get(term.name);
    if (origin === undefined) return { definite: true };
    if (origin.kind === 'const') return { ground: origin.value };
    return {
      may: {
        subject: shownName(term.name),
        suffix: originSuffix(term.name, origin),
        type: origin.kind === 'computed' ? origin.type : null,
        oneOf: origin.kind === 'oneOf' ? origin.values : null,
      },
    };
  }
  if (term.kind === 'ArrayTerm' || term.kind === 'SetTerm' || term.kind === 'ObjectTerm') {
    return { definite: true };
  }
  const computed = computedBy(term);
  const subject = segmentSubject(term, localOf);
  const suffix = computed !== null
    ? ` (${subject} is computed by ${computed.fn})`
    : rootName(term) === 'data' ? " (rule values aren't known at compile time)" : '';
  return { may: { subject, suffix, type: computed?.type ?? null, oneOf: null } };
}

const headSegment = (term) => {
  const value = groundValue(term);
  return value !== undefined ? { ground: value } : { open: true };
};

// Whether the dependency segments `segs` may read the head segments `head`: the may-be bindings
// (possibly none, a definite edge), or null for no edge.
function matchSegments(segs, head) {
  const bindings = [];
  const n = Math.min(segs.length, head.length);
  for (let i = 0; i < n; i += 1) {
    const seg = segs[i];
    const h = head[i];
    if (seg.ground !== undefined && h.ground !== undefined) {
      if (writtenKey(seg.ground) !== writtenKey(h.ground)) return null;
    } else if (seg.may !== undefined && h.ground !== undefined) {
      if (seg.may.oneOf !== null && !seg.may.oneOf.some((v) => equal(v, h.ground))) return null;
      bindings.push({ ...seg.may, value: h.ground });
    }
  }
  return bindings;
}

function dependencyText(record, localOf) {
  const { ref, origins } = record;
  return 'data' + ref.path.map((seg) => {
    const info = refSegment(seg, origins, localOf, record.head);
    return info.ground !== undefined ? groundSegText(info.ground) : `[${segmentSubject(seg, localOf)}]`;
  }).join('');
}

function buildNodes(program) {
  const { names, fresh } = headLocals(program.modules);
  const locals = new Map();
  const localOf = (term) => {
    if (!locals.has(term)) locals.set(term, fresh());
    return locals.get(term);
  };
  const order = program.modules.map((_, i) => i)
    .sort((a, b) => compareStrings(`module-${a}.rego`, `module-${b}.rego`) || a - b);
  const nodes = [];
  for (const i of order) {
    const mod = program.modules[i];
    const pkgPath = mod.package.path.map((s) => s.value);
    for (const rule of mod.rules) {
      for (let r = rule; r !== null && r !== undefined; r = r.else) {
        nodes.push({
          rule: r,
          args: rule.args,
          label: ruleLabel(pkgPath, r, names),
          head: [...pkgPath, rule.ref.head.name].map((v) => ({ ground: v }))
            .concat(r.ref.path.map(headSegment)),
          edges: [],
        });
      }
    }
  }
  for (const node of nodes) {
    const origins = originsOf(node.rule, node.args, node.label);
    const scope = { origins, shadow: new Set(), head: true };
    const refs = [];
    node.rule.ref.path.forEach((seg) => walkTerm(seg, scope, refs));
    if (node.rule.key) walkTerm(node.rule.key, scope, refs);
    if (node.rule.value) walkTerm(node.rule.value, scope, refs);
    walkBody(node.rule.body, { ...scope, head: false }, refs);
    const byTarget = new Map();
    for (const record of refs) {
      const segs = record.ref.path.map((seg) => refSegment(seg, record.origins, localOf, record.head));
      for (const target of nodes) {
        const bindings = matchSegments(segs, target.head);
        if (bindings === null) continue;
        const edge = { to: target, may: bindings.length > 0, bindings, record };
        const prev = byTarget.get(target);
        if (prev === undefined || (prev.may && !edge.may)) byTarget.set(target, edge);
      }
    }
    node.edges = [...byTarget.values()];
    for (const edge of node.edges) {
      if (edge.may) edge.text = dependencyText(edge.record, localOf);
    }
  }
  return nodes;
}

function cycleFrom(start) {
  const onPath = new Set([start]);
  const dead = new Set();
  const edges = [];
  const visit = (node) => {
    for (const edge of node.edges) {
      if (edge.to === start) return [...edges, edge];
      if (onPath.has(edge.to) || dead.has(edge.to)) continue;
      onPath.add(edge.to);
      edges.push(edge);
      const found = visit(edge.to);
      if (found !== null) return found;
      edges.pop();
      onPath.delete(edge.to);
    }
    dead.add(node);
    return null;
  };
  return visit(start);
}

function explanation(start, cycle) {
  const i = cycle.findIndex((e) => e.may);
  if (i === -1) return '';
  const edge = cycle[i];
  const source = i === 0 ? start : cycle[i - 1].to;
  const where = source === start ? '' : ` in ${source.label}`;
  if (edge.bindings.some((b) => !typeFits(b.type, b.value))) {
    return ` (${edge.text}${where} could refer to ${edge.to.label})`;
  }
  const binds = edge.bindings.map((b) => `${b.subject} is ${textOf(b.value)}${b.suffix}`).join(' and ');
  return ` (${edge.text}${where} refers to ${edge.to.label} if ${binds})`;
}

/** The recursion error of `program` as OPA reports it ({code, message}), or null when acyclic. */
export function recursionFailure(program) {
  if (!program?.modules?.length) return null;
  const nodes = buildNodes(program);
  for (const start of nodes) {
    const cycle = cycleFrom(start);
    if (cycle === null) continue;
    const may = cycle.some((e) => e.may);
    const chain = [start, ...cycle.map((e) => e.to)].map((n) => n.label).join(' -> ');
    return {
      code: CODES.recursion,
      message: `rule ${start.label} ${may ? 'may be recursive' : 'is recursive'}: ${chain}${explanation(start, cycle)}`,
    };
  }
  return null;
}
