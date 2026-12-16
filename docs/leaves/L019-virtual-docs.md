# L019-virtual-docs: Virtual documents

A ref that stops above rules reads the package as an object, and a variable segment ranges over the documents
under it: `data.test[k]`, `data[k]`, `data.test[k][j]`, dynamic dispatch by a bound key. The extent of a node is
an object of its children's documents, read in key order so the first of several errors is OPA's; a child that is
undefined or a function is left out, an empty package or an empty partial rule is kept, and two children whose
keys are equal as values (the number spellings `1` and `1.0` are two tree children) merge leaf by leaf when at
most one of them is a rule document, the whole extent undefined when they overlap. A variable segment ranges
over the base document's keys first and then the tree children's, each in key order, and each branch is walked on
its own: a ground segment after the variable descends into one branch without reading its siblings. An object
rule set with rules under it is one partial virtual tree, read whole, ranged over, or descended into by a ground
key alike; a descendant rule's default and else chain are no part of that tree, and its conflicts are
`object keys must be unique`. Registered as the `extent` hook, and as an intercept in front of the evaluation
core's ref walk, which answers nothing for a variable segment over a nested package or beside a base document.
Base data merged under a virtual document keeps the core's shallow merge; deepening it is L020-base-virtual's.
