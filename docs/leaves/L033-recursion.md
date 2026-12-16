# L033-recursion: Recursion

Rules and functions that depend on themselves, as OPA v1.23.0's recursion stage: after safety,
before types, the first rule (in file-name, then source order) that can reach itself in the rule
graph is refused with `rego_recursion_error`, whether or not the query reads it. A node is one
rule definition — an `else` of a chain its own node, a `default` too — named by its whole head
ref (`data.test.p[x]`, a dynamic head segment by its fresh local). An edge runs to every
definition of a document the rule may read: its head value and key, its body under `not`,
`every`, comprehensions and `with` (target and value), and the refs inside dynamic segments.
A ground segment matches only the same written segment (`1` is not `1.0`), so an object rule
read at another key is no cycle; a head variable matches anything definitely. A dynamic ref
segment makes the edge a may-be, explained as OPA explains it — the segment's subject, the
value it would need, and where that value comes from (`input`, a rule, a builtin call, a
function argument, a `some ... in` over constants, a head key) — unless a constant a local is
assigned settles the segment, or a wildcard in a body iterates the document, which is definite.
The core's own short-cycle check in its `modules` stage is deferred to this stage, so the
stages OPA runs before recursion refuse first and the refusals OPA makes after it (type errors,
unused declarations, the query's own errors) stand behind the cycle.
