module deadline_test {
  import deadline.* from "./deadline"

  run completionAtDueTest = init
    .then(offer(1, Acknowledged))
    .expect(state.last == "ignored-ineligible")
    .then(reachDue)
    .then(complete)
    .then(offer(1, Acknowledged))
    .expect(decision(state.tasks.get(1)) == Completed)

  run staleAfterRevisitTest = init
    .then(reachDue)
    .then(offer(1, Acknowledged))
    .then(revisit)
    .then(reachDue)
    .then(offer(1, Acknowledged))
    .expect(state.last == "ignored-stale" and decision(state.tasks.get(2)) == Open)
    .then(offer(2, Acknowledged))
    .expect(decision(state.tasks.get(2)) == Interrupted)

  run recoveryAfterCommitTest = init
    .then(reachDue)
    .then(offer(1, UnconfirmedApplied))
    .then(readback)
    .expect(state.last == "settled" and atomicEffects and decision(state.tasks.get(1)) == Interrupted)
    .then(stop)
    .then(restart)
    .then(offer(1, Acknowledged))
    .expect(state.last == "ignored-ineligible" and decision(state.tasks.get(1)) == Interrupted)

  run recoveryAfterRollbackTest = init
    .then(reachDue)
    .then(offer(1, RolledBack))
    .expect(decision(state.tasks.get(1)) == Open and atomicEffects)
    .then(offer(1, UnconfirmedAborted))
    .then(readback)
    .expect(state.last == "retry" and decision(state.tasks.get(1)) == Open)
    .then(stop)
    .then(restart)
    .then(offer(1, Acknowledged))
    .expect(atomicEffects and decision(state.tasks.get(1)) == Interrupted)
}
