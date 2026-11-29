# Bounded behavior checking

`@getriebe/model-check` implements the behavioral half of the shared **CHECK-001** and **CHECK-002** contracts. Give `checkModelBehavior` a model accepted by `importBpmn`. Keep the structural verdict and behavioral report separate. `deploymentDecision` rejects unconfirmed or unsupported structure and demonstrated concrete behavior violations. Unchecked or undecided behavior produces warnings in this default policy. Store the checker version, individual findings, assumptions and bounds with the deployment result.

The checker explores the reachable graph of token counts at sequence flows. A non-completed marking with no enabled action indicates a deadlock. Reaching an empty marking without firing an End Event violates clean completion. To check whether completion is possible, it walks the closed graph backwards from successful completion. The report also checks that executable elements have witnesses, and records reachable XOR decisions for which no flow can be selected. This sink-free interpretation works with alternative and parallel End Events. It draws on the distinctions between completion, proper completion and executable transitions in [Soundness of workflow nets](https://doi.org/10.1007/s00165-010-0161-4). Its properties apply to the Getriebe control-flow abstraction.

Literal Boolean guards use first-match order and the declared default. Other guard outcomes are overapproximated, including a possible missing route where no default guarantees one. A witness that depends on an abstract choice stays `unknown`, and that witness cannot itself block deployment. An element that cannot be executed even in a closed overapproximation is unreachable under the stated assumptions, a global result with an element ID rather than a single execution trace.

The model assumes activities can complete successfully and guards can be evaluated. It omits concrete data, token identity, timing and persistent state. Activity loops with finite or data-dependent outcomes are collapsed to control-flow choices. A literal true unbounded loop can repeat without moving on. The report distinguishes an ability to complete from a guarantee that every schedule will terminate. Run-time data errors and task failures require separate evidence.

For a timed User Task, the checker models activation and one waiting token.
Task completion and the interrupting timer each consume that token and produce
their own output. The timer transition is abstract. A trace that depends on
it is insufficient to show a concrete runtime violation, and a completion
path that requires it does not establish concrete completion. The marking
search has no clock, deadlines, or recovery behavior.

For a parallel Multi-Instance User Task, the checker explores every admitted
list size up to 32 items and the live-token limit. Every waiting member
contributes one approval or rejection token. The publication transition needs
the complete count. The local items only select roles, so under the assumption
that eligible people can act, permuting the same number of distinct mapped
keys leaves the control-flow choices unchanged. An immediately following XOR's
`all(outputCollection)` condition uses the actual unanimous or non-unanimous
outcome of the abstract round. Other data-dependent expressions remain
overapproximated. The checker omits positional output order, specific
memberships, task identities and database behavior. If the round-size limit
excludes a possible size, the search remains open.

A Business Rule Task is one automatic transition under the successful
evaluation assumption. The checker evaluates the resulting control flow
using the existing review-count abstraction. Table coverage and concrete
outputs are established by the BPMN importer and execution tests.

A Script Task is one successful automatic transition. The checker
reports this assumption. Script evaluation, concrete output values and
runtime failures are outside the abstraction.

An embedded Sub-Process has separate entry and completion actions. A
waiting token holds the parent while any place in the internal scope is
marked. An internal End Event consumes its branch token, and successful
completion of the whole process still requires a process-level End Event.
The waiting token counts towards the live-token limit.

The default budget is 1,000 discovered states, 10,000 examined firing attempts and 64 live tokens per marking. If the reachable graph closes within the budget, the checker can prove a property at the stated abstraction; reaching a limit alone does not prove it. A concrete violation found inside the budget is retained. The limits can be overridden for local analysis, and `maxStates: 0` explicitly disables behavior checking. Run `pnpm check` from the repository to reproduce examples that establish properties, demonstrate concrete and abstract XOR findings, and exercise budget handling and deployment decisions.
