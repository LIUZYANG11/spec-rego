// L021-not: negation, `not expr`, undefined as true (DESIGN.md "Leaves").
// Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const bindings = (query, extra = {}) => JSON.parse(rego({ query, ...extra }))
  .map((row) => JSON.stringify(row.bindings ?? {}));

test('undefined and false hold, defined and true fail', () => {
  assert.deepEqual(bindings('not true'), []);
  assert.deepEqual(bindings('not false'), ['{}']);
  assert.deepEqual(bindings('not input.x', { input: '{}' }), ['{}']);
  assert.deepEqual(bindings('not input.x', { input: '{"x":false}' }), ['{}']);
  assert.deepEqual(bindings('not input.x', { input: '{"x":0}' }), []);
  assert.deepEqual(bindings('not 1 == 2'), ['{}']);
  assert.deepEqual(bindings('not 1 == 1'), []);
  assert.deepEqual(bindings('not 1 in [2]'), ['{}']);
  assert.deepEqual(bindings('not 1 in [1]'), []);
  assert.deepEqual(bindings('not count([1]) == 2'), ['{}']);
});

test('bindings around the negation are seen, none escape it', () => {
  assert.deepEqual(bindings('x := 1; not x == 2'), ['{"x":1}']);
  assert.deepEqual(bindings('x := 1; not x == 1'), []);
  assert.deepEqual(bindings('some x; x = 2; not x == 1'), ['{"x":2}']);
  const modules = ['package test\n\np := y if {\n\ty := "v0"\n\tnot data.test.q[y]\n}\n\nq contains x if {\n\tdata.b[x] = v\n}\n'];
  assert.deepEqual(bindings('data.test.p = x', { modules, data: '{"b":{"v1":"hello"}}' }), ['{"x":"v0"}']);
});

test('a builtin failure inside is undefined, strict it stops the query', () => {
  assert.deepEqual(bindings('not div(1, 0) == 1'), []);
  assert.throws(
    () => rego({ query: 'not div(1, 0) == 1', strict: true }),
    (err) => err.code === 'eval_builtin_error' && err.message === 'div: divide by zero',
  );
});

test('with modifiers apply to the negated literal', () => {
  assert.deepEqual(bindings('not input.x with input as {}'), ['{}']);
  assert.deepEqual(bindings('not input.x with input as {"x":1}'), []);
});

test('explicit bodies and groups under the keyword import', () => {
  const body = ['package test\n\nimport future.keywords\n\np if {\n\tnot {\n\t\tinput.a\n\t\tinput.b\n\t}\n}\n\nq if {\n\tnot (input.a or input.b)\n}\n'];
  assert.deepEqual(bindings('data.test = x', { modules: body, input: '{"a":true}' }),
    ['{"x":{"p":true}}']);
  assert.deepEqual(bindings('data.test = x', { modules: body, input: '{}' }),
    ['{"x":{"p":true,"q":true}}']);
});

test('without the import a brace is a term, negated as an expression', () => {
  assert.deepEqual(bindings('not {1, 2}'), []);
  assert.deepEqual(bindings('not (1 == 2)'), ['{}']);
});

test('parse and compile errors', () => {
  for (const query of ['not some x', 'not every x in [1] { x == 1 }', 'not not true']) {
    assert.throws(() => rego({ query }), (err) => err.code === 'rego_parse_error', query);
  }
  assert.throws(
    () => rego({ query: 'not x := 1' }),
    (err) => err.code === 'rego_compile_error'
      && err.message === 'cannot assign vars inside negated expression',
  );
  assert.throws(
    () => rego({ query: 'not x == 1' }),
    (err) => err.code === 'rego_unsafe_var_error' && err.message === 'var x is unsafe',
  );
});
