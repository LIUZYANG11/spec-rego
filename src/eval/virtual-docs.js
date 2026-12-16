// L019-virtual-docs: Virtual documents: a ref that stops above rules (a package as an object), variables in refs over
// the rule tree, dynamic dispatch (DESIGN.md "Rules and documents").
//
// The evaluation core walks a `data` ref segment by segment, but its walk gives up on a variable segment wherever a
// child of the node it stands on has children of its own (a subpackage, a multi-segment head, a constant-key object
// rule) and wherever a base document stands at that node, so `data[x]`, `data.test[x]` over a nested package and
// `data.test.p[x]` over `p[1].q` all answer nothing. This leaf stands in front of that walk (core/eval.js intercept)
// and walks the rule tree itself:
//
// - a node with no rules where the ref ends is its extent: an object of its children's documents, the children read
//   in key order (so the first of several errors is OPA's), a child that is undefined or a function left out, and
//   two children whose keys are equal as values (the number spellings `1` and `1.0` are two tree children) merged
//   leaf by leaf when at most one of them is a rule document, the whole extent undefined when they overlap;
// - a variable segment there ranges over the base document's keys first and then the tree children's, each in key
//   order, each branch walked on its own, so a branch the consumer never asks for is never evaluated and a ground
//   segment after the variable descends into one branch without reading its siblings;
// - a ground or dynamic segment descends into the child it names and the base document under it together;
// - a node holding rules is read by the leaf that owns its kind: the ref is handed back to the walk below with its
//   ground prefix written out, which keeps a ref head's prefix filter and a complete rule's written value exactly
//   as those leaves answer them. A function read as a document is undefined, however it was named. An object rule
//   set is the partial virtual tree of itself and every rule under it (virtual-docs/partial.js), read whole, ranged
//   over, or descended into by a ground key alike.
//
// Base data merged under a virtual document at the node where the ref ends keeps the core's shallow merge: that
// merge, deepened, is L020-base-virtual's.

import { writtenKey } from '../compiler/modules.js';
import { afterStages } from '../core/compile.js';
import { evaluate, intercept } from '../core/eval.js';
import { num } from '../core/number.js';
import { defineHook, ruleOf } from '../core/registry.js';
import { sortTree } from '../core/rule-tree.js';
import { compare, equal, isArray, isObject, keyOf, objectOf } from '../core/value.js';
import { baseStep, valueStep, walkWithStep } from './eval/lookup.js';
import { partialValue } from './virtual-docs/partial.js';

const delegated = new WeakSet();
const scalar = (value) => ({ kind: 'Scalar', value, text: '' });
const sortedChildren = (node) => [...node.children.values()].sort((a, b) => compare(a.key, b.key));

// The pairs of `one` with `other`'s entries merged in by `combine(heldPair, key, value)`, which answers the
// pair to keep or undefined when the two cannot merge.
function mergePairs(one, other, combine) {
  const pairs = [...one.entries()];
  const at = new Map(pairs.map(([key], index) => [keyOf(key), index]));
  for (const [key, value] of other.entries()) {
    const index = at.get(keyOf(key));
    if (index === undefined) {
      at.set(keyOf(key), pairs.length);
      pairs.push([key, value]);
    } else {
      const merged = combine(pairs[index], key, value);
      if (merged === undefined) return undefined;
      pairs[index] = merged;
    }
  }
  return pairs;
}

// Two extent values under one key, merged leaf by leaf; undefined when a leaf is given twice.
function mergeLeaves(one, other) {
  if (!isObject(one) || !isObject(other)) return undefined;
  const pairs = mergePairs(one, other, ([key, held], _key, value) => {
    const merged = mergeLeaves(held, value);
    return merged === undefined ? undefined : [key, merged];
  });
  return pairs === undefined ? undefined : objectOf(pairs);
}

// The whole value of an object rule set: itself and every rule under it as one partial virtual tree.
function objectDocument(node, ctx) {
  const cached = ctx.cache.get(node.rules);
  if (cached !== undefined) return cached;
  const value = partialValue(node, ctx, []);
  ctx.cache.set(node.rules, value);
  return value;
}

// The document one tree node contributes to its parent's extent, or undefined.
function nodeDocument(node, ctx) {
  if (node.rules === null) return extent(node, ctx);
  if (node.rules.kind === 'function') return undefined;
  if (node.rules.kind === 'object') return objectDocument(node, ctx);
  if (ctx.cache.has(node.rules)) return ctx.cache.get(node.rules);
  const value = ruleOf(node.rules.kind).value(node.rules, ctx);
  ctx.cache.set(node.rules, value);
  return value;
}

/** The extent of a rule-tree node: an object of every child's document, or undefined (DESIGN.md "Documents"). */
function extent(node, ctx) {
  const pairs = [];
  const seen = new Map();
  for (const child of sortedChildren(node)) {
    const value = nodeDocument(child, ctx);
    if (value === undefined) continue;
    const id = keyOf(child.key);
    const held = seen.get(id);
    if (held === undefined) {
      seen.set(id, { index: pairs.length, ruled: child.rules !== null });
      pairs.push([child.key, value]);
      continue;
    }
    if (held.ruled && child.rules !== null) return undefined;
    const merged = mergeLeaves(pairs[held.index][1], value);
    if (merged === undefined) return undefined;
    held.ruled = held.ruled || child.rules !== null;
    pairs[held.index] = [pairs[held.index][0], merged];
  }
  return objectOf(pairs);
}

// The core's shallow merge of a base document under an extent, kept as it stands (L020 deepens it).
function mergeBase(base, ext) {
  if (ext === undefined) return undefined;
  if (!isObject(base) || !isObject(ext)) return isObject(ext) && ext.size === 0 ? base : ext;
  return objectOf(mergePairs(base, ext, ([key, held], extKey, value) => (
    isObject(value) && value.size === 0 && !isObject(held) ? [key, held] : [extKey, value])));
}

// The branches a variable segment ranges over at a node with no rules: the base document's entries first, then
// the tree's children, each in key order; a key both hold is walked as one branch, at its base place.
function branches(node, base) {
  const entries = isObject(base) ? base.entries() : isArray(base) ? base.map((value, i) => [num(i), value]) : [];
  const out = entries.map(([key, value]) => ({ key, child: undefined, base: value, hasBase: true }));
  for (const child of sortedChildren(node)) {
    const held = out.find((branch) => branch.child === undefined && equal(branch.key, child.key));
    if (held === undefined) out.push({ key: child.key, child, base: undefined, hasBase: false });
    else held.child = child;
  }
  return out;
}

// A ref into the rule node at the ground `prefix`, with the rest of the path as written, for the walk below.
function ruleRef(prefix, path, idx) {
  const ref = {
    kind: 'Ref',
    head: { kind: 'Var', name: 'data', text: 'data' },
    path: [...prefix.map(scalar), ...path.slice(idx)],
    text: '',
  };
  delegated.add(ref);
  return ref;
}

function* walkRule(node, base, path, idx, prefix, env) {
  if (node.rules.kind === 'function') return;
  if (node.rules.kind === 'object' && idx === path.length) {
    const doc = objectDocument(node, env.ctx);
    yield [base === undefined ? doc : mergeBase(base, doc), env];
    return;
  }
  if (node.rules.kind === 'object' && path[idx].kind === 'Var' && !env.isBound(path[idx].name)) {
    yield* walkWithStep(objectDocument(node, env.ctx), path, idx, env, valueStep);
    return;
  }
  if (node.rules.kind === 'object') {
    for (const [key, bound] of evaluate(path[idx], env)) {
      const doc = partialValue(node, env.ctx, [key]);
      const baseChild = base === undefined ? undefined : baseStep(base, key);
      const value = doc === undefined ? baseChild
        : baseChild === undefined ? doc : mergeBase(baseChild, doc);
      if (value !== undefined) yield* walkWithStep(value, path, idx + 1, bound, valueStep);
    }
    return;
  }
  yield* evaluate(ruleRef(prefix, path, idx), env);
}

function* walk(path, idx, node, base, prefix, env) {
  if (node === undefined) {
    yield* walkWithStep(base, path, idx, env, baseStep);
    return;
  }
  if (node.rules !== null) {
    yield* walkRule(node, base, path, idx, prefix, env);
    return;
  }
  if (idx === path.length) {
    const ext = extent(node, env.ctx);
    if (ext !== undefined) yield [base === undefined ? ext : mergeBase(base, ext), env];
    return;
  }
  const seg = path[idx];
  if (seg.kind === 'Var' && !env.isBound(seg.name)) {
    for (const branch of branches(node, base)) {
      const bound = env.bind(seg.name, branch.key);
      yield* walk(path, idx + 1, branch.child, branch.hasBase ? branch.base : undefined,
        [...prefix, branch.key], bound);
    }
    return;
  }
  for (const [key, bound] of evaluate(seg, env)) {
    const child = node.children.get(writtenKey(key));
    const baseChild = base === undefined ? undefined : baseStep(base, key);
    yield* walk(path, idx + 1, child, baseChild, [...prefix, key], bound);
  }
}

function* evalVirtualRef(ref, env, next) {
  if (delegated.has(ref) || ref.head.kind !== 'Var' || ref.head.name !== 'data' || env.isBound('data')) {
    yield* next();
    return;
  }
  yield* walk(ref.path, 0, env.ctx.program.tree, env.ctx.data, [], env);
}

// The tree's children in key order everywhere, as OPA reads a package's documents: the walk below this leaf (a
// `with` replacement's surviving virtual document) reads them in that order too.
afterStages(({ tree }) => {
  if (tree !== null) sortTree(tree);
});

defineHook('extent', extent);
intercept('node', 'Ref', evalVirtualRef);
