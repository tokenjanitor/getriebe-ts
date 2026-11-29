module confirmation_deadline {
  type Outcome = Open | Confirmed | Escalated
  type Reminder = Waiting | Running | Sent | Cancelled
  type Scope = {
    outcome: Outcome,
    reminder: Reminder,
    activations: int,
    normal: int,
    senior: int,
    wroteResult: bool,
  }

  type Execution = {
    scope: Scope,
    now: int,
    scopeId: int,
    online: bool,
  }

  pure val reminderDue = 1
  pure val deadlineDue = 2
  pure val initialScope: Scope = {
    outcome: Open, reminder: Waiting, activations: 0,
    normal: 0, senior: 0, wroteResult: false,
  }

  var execution: Execution

  action init = execution' = {scope: initialScope, now: 0, scopeId: 1, online: true}

  action tick = all {
    execution.now < deadlineDue,
    execution' = {...execution, now: execution.now + 1},
  }

  action confirm = all {
    execution.online,
    execution.scope.outcome == Open,
    execution' = {...execution, scope: {
      ...execution.scope, outcome: Confirmed,
      reminder: if (execution.scope.reminder == Sent) Sent else Cancelled,
      normal: execution.scope.normal + 1,
    }},
  }

  // Both candidate kinds recheck the deadline of the active scope before publishing.
  action offer(candidateScope: int, reminderCandidate: bool): bool = all {
    execution.online,
    if (candidateScope != execution.scopeId or execution.scope.outcome != Open)
      execution' = execution
    else if (execution.now >= deadlineDue)
      execution' = {...execution, scope: {
        ...execution.scope, outcome: Escalated,
        reminder: if (execution.scope.reminder == Sent) Sent else Cancelled,
        senior: execution.scope.senior + 1,
      }}
    else if (reminderCandidate and execution.now >= reminderDue and execution.scope.reminder == Waiting)
      execution' = {...execution, scope: {
        ...execution.scope, reminder: Running,
        activations: execution.scope.activations + 1,
      }}
    else execution' = execution,
  }

  action serviceResult(candidateScope: int, attempt: int): bool = all {
    execution.online,
    if (candidateScope == execution.scopeId and attempt == 1 and
      execution.scope.outcome == Open and execution.scope.reminder == Running)
      execution' = {...execution, scope: {
        ...execution.scope, reminder: Sent, wroteResult: true,
      }}
    else execution' = execution,
  }

  action stop = all {
    execution.online,
    execution' = {...execution, online: false},
  }

  action restart = all {
    not(execution.online),
    execution' = {...execution, online: true},
  }

  action revisit = all {
    execution.online,
    execution.scopeId == 1,
    execution.scope.outcome != Open,
    execution' = {...execution, scope: initialScope, scopeId: 2, now: 0},
  }

  action step = {
    nondet candidateScope = Set(1, 2).oneOf()
    nondet reminderCandidate = Set(true, false).oneOf()
    nondet attempt = Set(1, 2).oneOf()
    any {
      tick,
      confirm,
      offer(candidateScope, reminderCandidate),
      serviceResult(candidateScope, attempt),
      stop,
      restart,
      revisit,
    }
  }

  val oneExit = all {
    execution.scope.normal + execution.scope.senior <= 1,
    (execution.scope.outcome == Confirmed) iff (execution.scope.normal == 1),
    (execution.scope.outcome == Escalated) iff (execution.scope.senior == 1),
  }
  val oneActivation = execution.scope.activations <= 1
  val closedWork = execution.scope.outcome != Open implies
    (execution.scope.reminder == Cancelled or execution.scope.reminder == Sent)
  val resultRequiresService = execution.scope.wroteResult iff
    (execution.scope.reminder == Sent and execution.scope.activations == 1)
}
