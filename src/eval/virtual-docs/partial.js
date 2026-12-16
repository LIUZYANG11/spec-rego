// The partial virtual tree under an object rule set (L019-virtual-docs): the object rules at the node and every
// rule under it reduce into one object, as OPA's evalVirtualPartial does. A descendant complete rule contributes
// its body's values alone there: its default and its else chain are no part of the partial document, and two
// definitions giving one leaf different values are `object keys must be unique`, not the complete rule's conflict
// message. A ground prefix asks for one branch of that tree and evaluates only the rules that can reach it, so a
// conflict on a sibling branch is not raised by a lookup that never goes there.

import { Env } from '../../core/env.js';
import { CODES, RegoError, regoError } from '../../core/errors.js';
import { evalBody } from '../../core/eval.js';
import { headValues, refText } from '../../core/rule-values.js';
import { compare, equal, isSet, keyOf, objectOf, setOf } from '../../core/value.js';

const UNIQUE = 'object keys must be unique';
const scalar = (value) => ({ kind: 'Scalar', value, text: '' });
const caches = new WeakMap();
const active = new WeakMap();

function guarded(ctx, run) {
  try {
    run();
  } catch (error) {
    const builtin = error instanceof RegoError
      && (error.code === CODES.evalType || error.code === CODES.evalBuiltin);
    if (!builtin) throw error;
    ctx.builtinErrors.push(error);
    if (ctx.strict) throw error;
  }
}

// The part of a rule head's path from its first segment that is no constant: an object rule's key, a ref head's
// variable segments. The constant segments before it are already in the tree path the rule was gathered at.
function dynamicTail(ref) {
  const cut = ref.path.findIndex((seg) => seg.kind !== 'Scalar');
  return cut === -1 ? [] : ref.path.slice(cut);
}

function fits(terms, prefix) {
  const n = Math.min(terms.length, prefix.length);
  for (let i = 0; i < n; i += 1) {
    if (terms[i].kind === 'Scalar' && !equal(terms[i].value, prefix[i])) return false;
  }
  return true;
}

// Every rule at or under `node` that can reach `prefix`, as its relative head terms and the rule itself.
function gather(node, extra, prefix, out) {
  if (node.rules !== null && node.rules.kind !== 'function') {
    for (const rule of node.rules.rules) {
      const rel = [...extra.map(scalar), ...dynamicTail(rule.ref)];
      if (rel.length > 0 && fits(rel, prefix)) out.push({ rule, rel });
    }
  }
  const children = [...node.children.values()].sort((a, b) => compare(a.key, b.key));
  for (const child of children) {
    if (extra.length < prefix.length && !equal(child.key, prefix[extra.length])) continue;
    gather(child, [...extra, child.key], prefix, out);
  }
}

// A cell of the tree being built: a leaf value, a set being collected, or an object of further cells.
function descend(cell, keys) {
  let at = cell;
  for (const key of keys) {
    const id = keyOf(key);
    let slot = at.map.get(id);
    if (slot === undefined) {
      slot = [key, { map: new Map() }];
      at.map.set(id, slot);
    } else if (slot[1].map === undefined) {
      throw regoError(CODES.evalConflict, UNIQUE);
    }
    at = slot[1];
  }
  return at;
}

function putLeaf(cell, key, value, asSet) {
  const id = keyOf(key);
  const slot = cell.map.get(id);
  if (slot === undefined) {
    cell.map.set(id, [key, asSet ? { set: [value] } : { value }]);
    return;
  }
  const held = slot[1];
  if (asSet && held.set !== undefined) held.set.push(value);
  else if (asSet && held.value !== undefined && isSet(held.value)) slot[1] = { set: [...held.value.values(), value] };
  else if (!asSet && held.value !== undefined && equal(held.value, value)) return;
  else throw regoError(CODES.evalConflict, UNIQUE);
}

function cellValue(cell) {
  if (cell.set !== undefined) return setOf(cell.set);
  if (cell.map === undefined) return cell.value;
  return objectOf([...cell.map.values()].map(([key, child]) => [key, cellValue(child)]));
}

function reduceEntry({ rule, rel }, prefix, ctx, root) {
  const asSet = rule.kind === 'set' || (rule.kind === 'ref' && rule.key !== null);
  const leaf = asSet ? rule.key : rule.value;
  const terms = leaf === null ? rel : [...rel, leaf];
  guarded(ctx, () => {
    for (const env of evalBody(rule.body, Env.of(ctx))) {
      guarded(ctx, () => {
        for (const values of headValues(terms, env)) {
          const keys = values.slice(0, rel.length);
          if (!keys.every((key, i) => i >= prefix.length || equal(key, prefix[i]))) continue;
          const cell = descend(root, keys.slice(0, -1));
          putLeaf(cell, keys[keys.length - 1], leaf === null ? true : values[rel.length], asSet);
        }
      });
    }
  });
}

function cacheOf(ctx, node) {
  let byNode = caches.get(ctx);
  if (byNode === undefined) {
    byNode = new Map();
    caches.set(ctx, byNode);
  }
  let byPrefix = byNode.get(node.rules);
  if (byPrefix === undefined) {
    byPrefix = new Map();
    byNode.set(node.rules, byPrefix);
  }
  return byPrefix;
}

/**
 * The value at the ground `prefix` of the partial virtual tree under the object node `node`, or undefined. The
 * empty prefix is the whole object document.
 */
export function partialValue(node, ctx, prefix) {
  const cache = cacheOf(ctx, node);
  const cacheKey = prefix.map(keyOf).join('\u0000');
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  const stack = active.get(ctx) ?? [];
  active.set(ctx, stack);
  const frame = `${refText(node.path)}|${cacheKey}`;
  if (stack.includes(frame)) {
    throw regoError(CODES.recursion, `rule ${refText(node.path)} is recursive: ${refText(node.path)}`);
  }
  stack.push(frame);
  try {
    const entries = [];
    gather(node, [], prefix, entries);
    const root = { map: new Map() };
    for (const entry of entries) reduceEntry(entry, prefix, ctx, root);
    let cell = root;
    for (const key of prefix) {
      const slot = cell.map?.get(keyOf(key));
      if (slot === undefined) {
        cache.set(cacheKey, undefined);
        return undefined;
      }
      cell = slot[1];
    }
    const value = cellValue(cell);
    cache.set(cacheKey, value);
    return value;
  } finally {
    stack.pop();
  }
}
