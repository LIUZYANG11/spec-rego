// L019-virtual-docs: virtual documents (DESIGN.md "Rules and documents"). Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const rows = (modules, query, extra = {}) => JSON.parse(rego({ modules, query, ...extra }))
  .map((row) => row.bindings ?? {});
const one = (modules, query, extra) => rows(modules, query, extra)[0]?.x;

test('a variable segment ranges over a package, a nested package and the root', () => {
  const modules = ['package test.sub\na := 1\n', 'package test\nb := 2\nc.d := 3\n'];
  assert.deepEqual(rows(modules, 'data.test[k] = v'), [
    { k: 'b', v: 2 },
    { k: 'c', v: { d: 3 } },
    { k: 'sub', v: { a: 1 } },
  ]);
  assert.deepEqual(rows(modules, 'data[k] = v'), [
    { k: 'test', v: { b: 2, c: { d: 3 }, sub: { a: 1 } } },
  ]);
  assert.deepEqual(rows(modules, 'data[k][j] = v'), [
    { j: 'b', k: 'test', v: 2 },
    { j: 'c', k: 'test', v: { d: 3 } },
    { j: 'sub', k: 'test', v: { a: 1 } },
  ]);
  assert.deepEqual(rows(modules, 'x := [k | data.test[k]]'), [{ x: ['b', 'c', 'sub'] }]);
});

test('the extent of a package: undefined and functions left out, empty documents kept', () => {
  const modules = ['package test\na := 1\nb := 2 if false\nf(x) := x\ns contains 1 if false\no[k] := 1 if k := "q"\nsub.c := 3 if false\n'];
  assert.deepEqual(one(modules, 'data.test = x'), { a: 1, o: { q: 1 }, s: [], sub: {} });
  assert.deepEqual(rows(modules, 'data.test[k] = v').map((row) => row.k), ['a', 'o', 's', 'sub']);
  assert.deepEqual(rows(['package test\n'], 'data.test = x'), [{ x: {} }]);
  assert.deepEqual(rows(['package test\nf(x) := x\n'], 'k := "f"; data.test[k] = x'), []);
});

test('dynamic dispatch by a bound key, into a subpackage and a rule', () => {
  const modules = ['package test\na := 1\nsub.b := 2\n'];
  assert.deepEqual(rows(modules, 'k := "sub"; data.test[k] = x'), [{ k: 'sub', x: { b: 2 } }]);
  assert.deepEqual(rows(modules, 'data[input.k] = x', { input: '{"k":"test"}' }), [{ x: { a: 1, sub: { b: 2 } } }]);
  assert.deepEqual(rows(modules, 'k := "zz"; data.test[k] = x'), []);
});

test('children are read in key order, so the first error is OPA\'s', () => {
  const modules = ['package test\nz := 1\nz := 2\na := 1\na := 2\n'];
  assert.throws(() => rego({ modules, query: 'data.test = x' }),
    (err) => err.code === 'eval_conflict_error'
      && err.message === 'rule data.test.a produced conflicting values:\n  1 at module-0.rego:4\n  2 at module-0.rego:5');
  assert.deepEqual(one(['package test\nz.b := 1\na.b := 2\n'], 'x := [k | data.test[k]]'), ['a', 'z']);
});

test('equal number keys are two children, merged leaf by leaf in the extent', () => {
  const merged = ['package test\np[1].q := "one"\np[1.0].r := "uno"\n'];
  assert.deepEqual(one(merged, 'data.test.p = x'), { 1: { q: 'one', r: 'uno' } });
  assert.equal(rows(merged, 'data.test.p[k] = v').length, 2);
  const overlap = ['package test\np[1].q := "one"\np[1.0].q := "uno"\n'];
  assert.deepEqual(rows(overlap, 'data.test.p = x'), []);
  const ruled = ['package test\np[1] := { "q": 1 }\np[1.0] := { "r": 2 }\n'];
  assert.deepEqual(rows(ruled, 'data.test.p = x'), []);
});

test('an object rule set with rules under it is one partial virtual tree', () => {
  const modules = ['package test\np[k] := 9 if k := "z"\np[1].q := 1\np[1.0].r := 2\ndefault p.a := 1\np.a := 2 if false\np.c := 3\n'];
  assert.deepEqual(one(modules, 'data.test.p = x'), { 1: { q: 1, r: 2 }, c: 3, z: 9 });
  assert.deepEqual(rows(modules, 'data.test.p.a = x'), []);
  assert.deepEqual(one(modules, 'data.test.p.c = x'), 3);
  const conflict = ['package test\np[k] := 9 if k := "z"\np.b.q := 1\np.b.q := 2\n'];
  assert.throws(() => rego({ modules: conflict, query: 'data.test.p.b = x' }),
    (err) => err.code === 'eval_conflict_error' && err.message === 'object keys must be unique');
});

test('a variable segment ranges over base keys first, then virtual keys', () => {
  const modules = ['package test\na := 1\n'];
  assert.deepEqual(one(modules, 'x := [k | data[k]]', { data: '{"z":1,"a":2}' }), ['a', 'z', 'test']);
  assert.deepEqual(rows(modules, 'data[k] = v', { data: '{"other":5}' }), [
    { k: 'other', v: 5 },
    { k: 'test', v: { a: 1 } },
  ]);
});

test('extent under with, not, comprehension and every', () => {
  const modules = ['package test\na := 1\nsub.b := 2\n'];
  assert.deepEqual(one(modules, 'data.test = x with data.test.a as 9'), { a: 9, sub: { b: 2 } });
  assert.deepEqual(rows(modules, 'data.test[k] = v with data.test.sub as {"b": 9}'), [
    { k: 'a', v: 1 },
    { k: 'sub', v: { b: 9 } },
  ]);
  assert.deepEqual(one(modules, 'x := {k: v | v := data.test[k]}'), { a: 1, sub: { b: 2 } });
  assert.equal(rows(modules, 'every k, v in data.test { k != "zz"; v != 99 }').length, 1);
  assert.equal(rows(modules, 'not data.test.zz').length, 1);
});
