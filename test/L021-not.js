// L021-not: negation, `not expr`, undefined as true (DESIGN.md "Leaves").
// Expected outcomes are OPA v1.23.0's.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

const rowsOf = (arg) => JSON.parse(rego(arg)).map((row) => row.bindings ?? {});

test('undefined and false hold, defined and true fail', () => {
  const cases = [
    [{ query: 'not true' }, []],
    [{ query: 'not false' }, [{}]],
    [{ query: 'not input.x', input: '{}' }, [{}]],
    [{ query: 'not input.x', input: '{"x":false}' }, [{}]],
    [{ query: 'not input.x', input: '{"x":0}' }, []],
    [{ query: 'not 1 == 2' }, [{}]],
    [{ query: 'not 1 == 1' }, []],
    [{ query: 'not 1 in [2]' }, [{}]],
    [{ query: 'not 1 in [1]' }, []],
    [{ query: 'not count([1]) == 2' }, [{}]],
    [{ query: 'x := 1; not x == 2' }, [{ x: 1 }]],
    [{ query: 'x := 1; not x == 1' }, []],
    [{ query: 'some x; x = 2; not x == 1' }, [{ x: 2 }]],
    [{ query: 'not input.x with input as {}' }, [{}]],
    [{ query: 'not input.x with input as {"x":1}' }, []],
    [{ query: 'not {1, 2}' }, []],
    [{ query: 'not (1 == 2)' }, [{}]],
    [{ query: 'not div(1, 0) == 1' }, []],
  ];
  for (const [arg, expected] of cases) assert.deepEqual(rowsOf(arg), expected, arg.query);
});

test('a ref variable is bound outside the negation', () => {
  const modules = ['package test\n\np := y if {\n\ty := "v0"\n\tnot data.test.q[y]\n}\n\nq contains x if {\n\tdata.b[x] = v\n}\n'];
  assert.deepEqual(rowsOf({ query: 'data.test.p = x', modules, data: '{"b":{"v1":"hello"}}' }), [{ x: 'v0' }]);
});

test('a builtin failure inside is undefined, strict it stops the query', () => {
  assert.throws(
    () => rego({ query: 'not div(1, 0) == 1', strict: true }),
    (err) => err.code === 'eval_builtin_error' && err.message === 'div: divide by zero',
  );
});

test('explicit bodies and groups under the keyword import', () => {
  const modules = ['package test\n\nimport future.keywords\n\np if {\n\tnot {\n\t\tinput.a\n\t\tinput.b\n\t}\n}\n\nq if {\n\tnot (input.a or input.b)\n}\n'];
  assert.deepEqual(rowsOf({ query: 'data.test = x', modules, input: '{"a":true}' }), [{ x: { p: true } }]);
  assert.deepEqual(rowsOf({ query: 'data.test = x', modules, input: '{}' }), [{ x: { p: true, q: true } }]);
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
