// L033-recursion: Recursion: rules and functions that depend on themselves, rego_recursion_error
// (DESIGN.md "Compile stages"). The `recursion` stage, after safety and before types, reports the
// first rule that can reach itself in the rule graph (recursion/graph.js), whether or not the
// query reads it, with OPA v1.23.0's chain and may-be explanation.
//
// The core this leaf lands over checks a part of this inside its `modules` stage (short cycles,
// by ground paths) and the safety leaf a fallback of the same part. When the modules stage
// refuses a program with a recursion error, this leaf defers it: the stages OPA runs before
// recursion (locals, declarations, conflicts, functions, safety) run in their order and refuse
// first if they have cause, and this stage then reports the cycle whole. The same deferral holds
// for the modules stage's type errors OPA reports only after recursion, and this stage's error
// stands in place of the refusals OPA makes after it: type errors, unused declarations, the
// query's own declaration and undefined-function errors, and a `with` that would partially
// replace a virtual document.

import { afterStages, onStageError } from '../core/compile.js';
import { CODES, compileErrors } from '../core/errors.js';
import { defineStage } from '../core/registry.js';
import { checkDeclarations } from './declarations.js';
import { rewriteShadowedComprTerms } from './recursion/compr.js';
import { recursionFailure } from './recursion/graph.js';
import { checkRuleBodies, checkRuleHeads, orderedModules } from './safety/program.js';
import { checkFunctions } from './type-check.js';

/** checkRecursion(program): the `recursion` stage: the first cycle of the rule graph reported. */
export function checkRecursion(program) {
  const failure = recursionFailure(program);
  if (failure !== null) throw compileErrors([failure]);
}

defineStage('recursion', checkRecursion);
afterStages(rewriteShadowedComprTerms);

const UNUSED = /^declared var .+ unused$/;
const BEFORE = /^(conflicting rules|multiple default rules) /;
const ARITY = /arity mismatch|has arity \d+, got \d+ arguments/;
const firstMessage = (error) => error?.errors?.[0]?.message ?? '';

// Throws this stage's error over `program` when it has one; answers false when it has none, so
// the refusal under review stands.
function throwCycle(program) {
  checkRecursion(program);
  return false;
}

// Whether `check` finds nothing in the modules alone (an unused declaration aside, when
// `allowUnused`): the refusal under review is then the query's, which OPA reports after the
// modules compile whole, recursion included.
function modulesClean(check, program, allowUnused) {
  try {
    check({ ...program, query: [] });
    return true;
  } catch (error) {
    return allowUnused && (error?.errors ?? []).every((e) => UNUSED.test(e.message));
  }
}

// The modules stage's type error, deferred when OPA reports it only after recursion: an invalid
// argument, a match error, a function used as a reference, or the query's own undefined function
// or arity error. Conflicting rules and the modules' undefined functions stand before recursion.
function deferModulesType(error, program) {
  const message = firstMessage(error);
  if (BEFORE.test(message)) return false;
  const queryOnly = (message.startsWith('undefined function ') || ARITY.test(message))
    && modulesClean(checkFunctions, program, false);
  const after = !message.startsWith('undefined function ') && !ARITY.test(message);
  return (after || queryOnly) && recursionFailure(program) !== null;
}

const DECLARATION = /^(var .+ (declared|assigned|referenced) above|arg .+ redeclared)$/;

function reviewModules(error, program) {
  if (error?.code === CODES.recursion) return true;
  if (error?.code === CODES.type) return deferModulesType(error, program);
  if (error?.code === CODES.compile && DECLARATION.test(firstMessage(error))
    && modulesClean(checkDeclarations, program, true)) {
    return recursionFailure(program) !== null;
  }
  return false;
}

function reviewLater(stage, error, program) {
  if (stage === 'types') return throwCycle(program);
  if ((stage === 'locals' || stage === 'declarations') && UNUSED.test(firstMessage(error))) {
    return throwCycle(program);
  }
  if (stage === 'declarations' && modulesClean(checkDeclarations, program, true)) {
    return throwCycle(program);
  }
  if (stage === 'functions' && modulesClean(checkFunctions, program, false)) {
    return throwCycle(program);
  }
  if (stage === 'safety'
    && firstMessage(error) === 'with keyword cannot partially replace virtual document(s)') {
    const ordered = orderedModules(program.modules);
    checkRuleHeads(ordered, program.tree);
    checkRuleBodies(ordered, program.tree);
    return throwCycle(program);
  }
  return false;
}

onStageError((stage, error, program) => {
  if (program?.tree === null || program?.tree === undefined) return false;
  return stage === 'modules' ? reviewModules(error, program) : reviewLater(stage, error, program);
});
