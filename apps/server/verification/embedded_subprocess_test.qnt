module embedded_subprocess_test {
  import embedded_subprocess.* from "./embedded_subprocess"

  run purchasingFirstWithRecoveryTest = init
    .then(complete((inner(1), "purchasing")))
    .then(stop)
    .then(restart)
    .expect(resumesPartialRound and execution.pending.contains((inner(1), "budget")))
    .then(complete((inner(1), "budget")))
    .then(closeInner)
    .expect(parentWaitsAfterInnerClose and execution.outerContinuations.get(1) == 0)
    .then(expireEvidence)
    .then(continueParent)
    .expect(timedOutAfterRestart and oneContinuationPerExecution)
    .then(reopen)
    .then(ignoreStale((inner(1), "purchasing")))
    .expect(staleCompletionAfterReentry and execution.pending == openWork(2))

  run budgetFirstAndRestartAfterContinuationTest = init
    .then(complete((inner(1), "budget")))
    .then(complete((inner(1), "purchasing")))
    .then(closeInner)
    .then(complete(outerWork(1)))
    .then(continueParent)
    .then(stop)
    .then(restart)
    .expect(execution.outerContinuations.get(1) == 1 and allOuterWorkBeforeContinuation)
    .then(reopen)
    .then(complete((inner(2), "budget")))
    .then(complete((inner(2), "purchasing")))
    .then(closeInner)
    .then(complete(outerWork(2)))
    .then(continueParent)
    .expect(bothRoundsContinued and onlyActiveExecutionReceivesCompletions)
}
