# Getriebe expressions

Compile an expression at model validation and evaluate it against typed
process data during execution. The independent package exposes
`compileExpression` and `EXPRESSION_LANGUAGE`. A condition can require a
boolean result when it is compiled.

The v1 language URI is
`https://tokenjanitor.github.io/getriebe/languages/expression/v1`. It identifies
a small dialect with FEEL-shaped syntax and an explicit Getriebe value contract.
The adapter rejects implicit and unsupported languages, parser recovery nodes,
undeclared fields, and statically incompatible operands. Missing values on an
evaluated branch, overflow, and division errors are visible at execution time.

See the shared specification for the language profile. The shipped package
tests the parser boundary, result types, numeric limits and rounding,
short-circuiting, and dynamic errors. They do not check BPMN XML import or prove
the evaluator. The pinned Lezer grammar and exact arithmetic dependency are
part of the trust base.
