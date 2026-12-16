// L033-recursion: rules and functions that depend on themselves (DESIGN.md "Compile stages").
// Every expectation below was cross-checked directly against OPA v1.23.0.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rego } from '../src/index.js';

function expectErr(modules, query, code, message, opts = {}) {
  assert.throws(
    () => rego({ modules, query, ...opts }),
    (err) => {
      assert.equal(err.name, 'RegoError');
      assert.equal(err.code, code);
      assert.equal(err.message, message);
      return true;
    },
  );
}

const recursive = (modules, message, query = '1') => (
  expectErr(modules, query, 'rego_recursion_error', message)
);

const value = (modules, query, opts = {}) => JSON.parse(rego({ modules, query, ...opts }))
  .map((row) => row.expressions[0].value);

test('a rule that depends on itself, however the query reads it', () => {
  recursive(['package test\np := p'], 'rule data.test.p is recursive: data.test.p -> data.test.p');
  recursive(['package test\np := data.test.p'], 'rule data.test.p is recursive: data.test.p -> data.test.p');
  recursive(['package test\np := p if { false }'], 'rule data.test.p is recursive: data.test.p -> data.test.p');
  recursive(['package test\np := data.test'], 'rule data.test.p is recursive: data.test.p -> data.test.p');
  recursive(['package test\np.q := data.test.p'], 'rule data.test.p.q is recursive: data.test.p.q -> data.test.p.q');
  // A cycle the query never reads is still refused: compilation, not evaluation.
  recursive(
    ['package test\na := b\nb := c\nc := a\nq := 1'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
    'data.test.q',
  );
});

test('cycles of every length, through every construct', () => {
  recursive(
    ['package test\na := b\nb := c\nc := d\nd := a'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.d -> data.test.a',
  );
  recursive(
    ['package test\nf(x) := g(x)\ng(x) := h(x)\nh(x) := f(x)'],
    'rule data.test.f is recursive: data.test.f -> data.test.g -> data.test.h -> data.test.f',
  );
  recursive(
    ['package test\nf(x) := q + x\nq := r\nr := f(1)'],
    'rule data.test.f is recursive: data.test.f -> data.test.q -> data.test.r -> data.test.f',
  );
  recursive(
    ['package test\na := [x | x := b][0]\nb := c\nc := a'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  recursive(
    ['package test\na if { not b }\nb if { c }\nc if { a }'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  recursive(
    ['package test\na := 1 if { false } else := b\nb := c\nc := a'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  recursive(
    ['package test\na contains x if { some x in b }\nb contains x if { some x in c }\nc contains x if { some x in a }'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  recursive(
    ['package test\np := 1 if { true with data.test.q as 1 }\nq := p'],
    'rule data.test.p is recursive: data.test.p -> data.test.q -> data.test.p',
  );
  // The first rule of a cycle in source order is the one named, not the first rule of the module.
  recursive(
    ['package test\nz := a\na := b\nb := a'],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.a',
  );
});

test('a rule is named by its whole head ref', () => {
  recursive(
    ['package test\np[x] := p[y] if { x := 1; y := 2 }'],
    'rule data.test.p[x] is recursive: data.test.p[x] -> data.test.p[x]',
  );
  recursive(
    ['package test\np[x].q := p[y].q if { x := 1; y := 2 }'],
    'rule data.test.p[x].q is recursive: data.test.p[x].q -> data.test.p[x].q',
  );
  recursive(
    ['package test\np[count([1])] := p[1]'],
    'rule data.test.p[__local0__] is recursive: data.test.p[__local0__] -> data.test.p[__local0__]',
  );
  recursive(
    ['package test\na := b[1]\nb[1] := 1 if { count(c) > 0 }\nc contains a'],
    'rule data.test.a is recursive: data.test.a -> data.test.b[1] -> data.test.c -> data.test.a',
  );
});

test('incremental rules are read at the key they define', () => {
  assert.deepEqual(value(['package test\np[1] := q\np[2] := 1\nq := p[2]'], 'data.test.q'), [1]);
  recursive(
    ['package test\np[1] := q\nq := p[1]'],
    'rule data.test.p[1] is recursive: data.test.p[1] -> data.test.q -> data.test.p[1]',
  );
  assert.deepEqual(
    value(['package test\np["a"] := 1\np["b"] := p["a"] + 1'], 'data.test.p'),
    [{ a: 1, b: 2 }],
  );
  assert.deepEqual(value(['package test\np[1] := data.test.p[1.0]'], 'data.test.p'), [{}]);
});

test('a dynamic segment is a may-be, explained as OPA explains it', () => {
  recursive(
    ['package test\np := data.test[input.x]'],
    'rule data.test.p may be recursive: data.test.p -> data.test.p '
      + '(data.test[input.x] refers to data.test.p if input.x is "p")',
  );
  recursive(
    ['package test\np := data.test[x] if { x := input.y }'],
    'rule data.test.p may be recursive: data.test.p -> data.test.p '
      + '(data.test[x] refers to data.test.p if x is "p" (x comes from input.y))',
  );
  recursive(
    ['package test\np := data.test[x] if { x := q }\nq := "r"'],
    'rule data.test.p may be recursive: data.test.p -> data.test.p '
      + '(data.test[x] refers to data.test.p if x is "p" '
      + "(x comes from rule data.test.q, whose value isn't known at compile time))",
  );
  recursive(
    ['package test\nf(x) := data.test[x]'],
    'rule data.test.f may be recursive: data.test.f -> data.test.f '
      + '(data.test[x] refers to data.test.f if x is "f" (x is an argument of data.test.f))',
  );
  recursive(
    ['package test\np[1] := data.test.p[x] if { x := count(input.y) }'],
    'rule data.test.p[1] may be recursive: data.test.p[1] -> data.test.p[1] '
      + '(data.test.p[x] refers to data.test.p[1] if x is 1 (x is computed by count))',
  );
  recursive(
    ['package test\np := data.test[x] if { x := count(input.y) }'],
    'rule data.test.p may be recursive: data.test.p -> data.test.p '
      + '(data.test[x] could refer to data.test.p)',
  );
  recursive(
    ['package test\np := data.test[_]'],
    'rule data.test.p may be recursive: data.test.p -> data.test.p '
      + '(data.test[_] refers to data.test.p if _ is "p")',
  );
  // A constant a local is assigned settles the segment either way.
  recursive(
    ['package test\np := data.test[x] if { x := "p" }'],
    'rule data.test.p is recursive: data.test.p -> data.test.p',
  );
  assert.deepEqual(
    value(['package test\np := data.test[x] if { x := "q" }\nq := 1'], 'data.test.p'),
    [1],
  );
  // In a body a wildcard iterates the document, and the edge is definite.
  recursive(
    ['package test\np := 1 if { data.test[_] == 1 }'],
    'rule data.test.p is recursive: data.test.p -> data.test.p',
  );
});

test('recursion in OPA stage order', () => {
  const cycle = 'package test\na := b\nb := c\nc := a\n';
  expectErr([`${cycle}q := z`], '1', 'rego_unsafe_var_error', 'var z is unsafe');
  expectErr([`${cycle}q := no_such(1)`], '1', 'rego_type_error', 'undefined function no_such');
  expectErr([`${cycle}a contains 1`], '1', 'rego_type_error', 'conflicting rules data.test.a found');
  expectErr(
    [`${cycle}q := 1 if { x := 1; x := 2 }`],
    '1',
    'rego_compile_error',
    'var x assigned above',
  );
  recursive(
    [`${cycle}q := 1 + "x"`],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  recursive(
    [`${cycle}q := 1 if { some x }`],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
  );
  // The modules compile whole before the query is judged.
  recursive(
    [cycle],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
    'z := x',
  );
  recursive(
    [cycle],
    'rule data.test.a is recursive: data.test.a -> data.test.b -> data.test.c -> data.test.a',
    'no_such(1)',
  );
});

test('near twins that compile', () => {
  assert.deepEqual(
    value(['package test\na := b + c\nb := d\nc := d\nd := 1'], 'data.test.a'),
    [2],
  );
  assert.deepEqual(
    value(['package test\np := [q | q := 1][0]\nq := p'], 'data.test.p'),
    [1],
  );
  assert.deepEqual(
    value(['package test\nf(p) := p\np := f(1)'], 'data.test.p'),
    [1],
  );
  assert.deepEqual(
    value(['package test\np := input.p'], 'data.test.p', { input: '{"p": 3}' }),
    [3],
  );
});
