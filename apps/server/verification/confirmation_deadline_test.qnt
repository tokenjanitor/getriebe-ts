module confirmation_deadline_test {
  import confirmation_deadline.* from "./confirmation_deadline"

  run reminderCandidateEscalatesAfterRestartTest = init
    .then(stop).then(tick).then(tick).then(restart)
    .then(offer(1, true))
    .expect(execution.scope.outcome == Escalated and execution.scope.activations == 0)

  run confirmationWinsAtDueTimeTest = init
    .then(tick).then(tick).then(confirm)
    .then(offer(1, true)).then(offer(1, false))
    .expect(execution.scope.outcome == Confirmed and execution.scope.activations == 0)

  run runningServiceIsWithdrawnTest = init
    .then(tick).then(offer(1, true)).then(offer(1, true))
    .then(tick).then(offer(1, false)).then(serviceResult(1, 1))
    .expect(execution.scope.outcome == Escalated and
      execution.scope.activations == 1 and not(execution.scope.wroteResult))

  run serviceCommitCanWinBeforeEscalationTest = init
    .then(tick).then(offer(1, true)).then(serviceResult(1, 1))
    .then(tick).then(offer(1, false))
    .expect(execution.scope.outcome == Escalated and execution.scope.wroteResult)

  run staleTimerAndResultCannotAdvanceNewScopeTest = init
    .then(tick).then(offer(1, true)).then(confirm)
    .then(revisit).then(tick).then(offer(1, true)).then(offer(2, true))
    .then(serviceResult(1, 1)).then(serviceResult(2, 2))
    .expect(execution.scope.outcome == Open and
      execution.scope.reminder == Running and not(execution.scope.wroteResult))
}
