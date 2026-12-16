// L022-some: `some x, y`, declared locals and their scope (DESIGN.md "Leaves").
// Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const bindings = (query, extra = {}) => JSON.parse(rego({ query, ...extra }))
  .map((row) => JSON.stringify(row.bindings ?? {}));

test('a declaration binds nothing; later literals bind the locals', () => {
  assert.deepEqual(bindings('some x; x = 1'), ['{"x":1}']);
  assert.deepEqual(bindings('some x, y; x = 1; y = 2'), ['{"x":1,"y":2}']);
  assert.deepEqual(bindings('some x; x = input.y', { input: '{"y":5}' }), ['{"x":5}']);
  assert.deepEqual(bindings('some x; some y; x = 1; y = 2'), ['{"x":1,"y":2}']);
});

test('the declared local shadows an outer name', () => {
  const modules = ['package test\n\nx := 1\n\np := x if {\n\tsome x\n\tx = 2\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules }), ['{"x":2}']);
  assert.deepEqual(bindings('data.test.x = x', { modules }), ['{"x":1}']);
});

test('a declared variable bound by the ref it indexes', () => {
  assert.deepEqual(bindings('some foo; foo == input.foos[foo]', { input: '{"foos":[2,1,0]}' }),
    ['{"foo":1}']);
  assert.deepEqual(bindings('some foo; foo == input.foos[foo]', { input: '{"foos":["foo"]}' }), []);
  const modules = ['package test\n\np := foo if {\n\tsome foo\n\tfoo == input.foos[foo]\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules, input: '{"foos":[2,1,0]}' }), ['{"x":1}']);
});

test('some-in is handed over, patterns and all', () => {
  assert.deepEqual(bindings('some x in [1, 2]'), ['{"x":1}', '{"x":2}']);
  assert.deepEqual(bindings('some k, v in {"a": 1}'), ['{"k":"a","v":1}']);
  assert.deepEqual(bindings('some [a, b] in [[1, 2]]'), ['{"a":1,"b":2}']);
  assert.deepEqual(bindings('some {"a": a} in [{"a": 1}]'), ['{"a":1}']);
  assert.deepEqual(bindings('some "foo" in ["foo", "bar"]'), ['{}']);
  assert.deepEqual(bindings('some x, [a, b] in {"k": [1, 2]}'), ['{"a":1,"b":2,"x":"k"}']);
});

test('declaration errors are the locals stage\'s', () => {
  const errors = [
    ['some x', 'declared var x unused'],
    ['some x, x; x = 1', 'var x declared above'],
    ['some x; some x; x = 1', 'var x declared above'],
    ['some x; x := 1', 'var x declared above'],
    ['x := 1; some x; x = 2', 'var x assigned above'],
  ];
  for (const [query, message] of errors) {
    assert.throws(
      () => rego({ query }),
      (err) => err.code === 'rego_compile_error' && err.message === message,
      query,
    );
  }
});

test('parse errors', () => {
  for (const query of ['some 1', 'some x,', 'some [a, b], x; x = 1', 'some x, y, z in [1]']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error', query);
  }
});

test('a declaration is no expression of the query result', () => {
  assert.equal(rego({ query: 'some x; x = 1' }),
    '[{"bindings":{"x":1},"expressions":[{"text":"x = 1","value":true}]}]');
  assert.equal(rego({ query: 'some x, y; x = 1; y = 2' }),
    '[{"bindings":{"x":1,"y":2},"expressions":[{"text":"x = 1","value":true},{"text":"y = 2","value":true}]}]');
});

test('some input / some data declare locals of that name', () => {
  assert.deepEqual(bindings('some input; input = 1; x = input'), ['{"input":1,"x":1}']);
  assert.deepEqual(bindings('some data; data = 1; x = data'), ['{"data":1,"x":1}']);
  assert.deepEqual(bindings('some input; [input] = [1]; x := [input]'), ['{"input":1,"x":[1]}']);
  assert.deepEqual(bindings('some input; input = {"a": 5}; x = input.a'), ['{"input":{"a":5},"x":5}']);
  assert.deepEqual(bindings('some input, data; input = 1; data = 2; x = input + data'),
    ['{"data":2,"input":1,"x":3}']);
  assert.throws(() => rego({ query: 'some input; x = input', input: '{}' }),
    (err) => err.code === 'rego_unsafe_var_error');
});

test('a shadowed root is read in nested bodies and rule heads', () => {
  assert.deepEqual(bindings('some input; input = 1; x := [v | v := input]'),
    ['{"input":1,"x":[1]}']);
  assert.deepEqual(bindings('x := [v | some input; input = 3; v := input]'), ['{"x":[3]}']);
  assert.deepEqual(bindings('some input; input = 1; every y in [1] { y == input }'),
    ['{"input":1}']);
  assert.deepEqual(bindings('every y in [1] { some input; input = y }'), ['{}']);
  const modules = ['package test\n\np := input if {\n\tsome input\n\tinput = 3\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules }), ['{"x":3}']);
});

test('a some-in pattern of a root name reads the document, or the local', () => {
  assert.deepEqual(bindings('some input in [1, 2]', { input: '1' }), ['{}']);
  assert.deepEqual(bindings('some input; input = 1; some input in [1, 2]'), ['{"input":1}']);
});
