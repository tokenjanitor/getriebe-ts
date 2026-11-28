module deadline {
  type Decision = Open | Completed | Interrupted
  type Commit = Acknowledged | RolledBack | UnconfirmedApplied | UnconfirmedAborted

  type Activation = {
    due: bool,
    normal: bool,
    withdrawn: bool,
    escalation: bool,
    audited: bool,
  }

  type Worker = Ready | Readback(int) | Stopped

  type State = {
    current: int,
    tasks: int -> Activation,
    worker: Worker,
    last: str,
  }

  var state: State

  pure val open: Activation = {
    due: false, normal: false, withdrawn: false, escalation: false, audited: false,
  }

  pure def decision(task: Activation): Decision =
    if (task.normal) Completed else if (task.withdrawn) Interrupted else Open

  pure def replace(s: State, id: int, task: Activation, last: str): State =
    { ...s, tasks: s.tasks.put(id, task), last: last }

  action init = state' = {
    current: 1, tasks: Map(1 -> open), worker: Ready, last: "init",
  }

  action reachDue = {
    val task = state.tasks.get(state.current)
    all {
      decision(task) == Open and not(task.due),
      state' = replace(state, state.current, { ...task, due: true }, "due"),
    }
  }

  action complete = {
    val task = state.tasks.get(state.current)
    all {
      decision(task) == Open,
      state' = replace(state, state.current, { ...task, normal: true }, "complete"),
    }
  }

  pure def eligible(s: State, id: int): bool =
    if (id == s.current) {
      val task = s.tasks.get(id)
      decision(task) == Open and task.due
    } else false

  action offer(id: int, outcome: Commit): bool = {
    val canFire = eligible(state, id)
    val applies = canFire and (outcome == Acknowledged or outcome == UnconfirmedApplied)
    val unknown = canFire and (outcome == UnconfirmedApplied or outcome == UnconfirmedAborted)
    val currentTask = state.tasks.get(state.current)
    val decided = if (applies)
      replace(state, id, { ...currentTask, withdrawn: true, escalation: true, audited: true }, "timer")
    else { ...state, last:
      if (id != state.current) "ignored-stale"
      else if (not(canFire)) "ignored-ineligible"
      else if (unknown) "unknown-aborted"
      else "rollback"
    }
    all {
      state.worker == Ready,
      state' = { ...decided, worker: if (unknown) Readback(id) else Ready },
    }
  }

  action readback = match state.worker {
    | Readback(id) => state' = { ...state, worker: Ready,
        last: if (eligible(state, id)) "retry" else "settled" }
    | _ => all { false, state' = state }
  }

  action stop = all {
    state.worker != Stopped,
    state' = { ...state, worker: Stopped, last: "stop" },
  }

  action restart = all {
    state.worker == Stopped,
    state' = { ...state, worker: Ready, last: "restart" },
  }

  action revisit = all {
    state.current == 1,
    decision(state.tasks.get(1)) != Open,
    state' = { ...state, current: 2, tasks: state.tasks.put(2, open), last: "revisit" },
  }

  action step = {
    nondet id = Set(1, 2).oneOf()
    nondet outcome = Set(Acknowledged, RolledBack, UnconfirmedApplied, UnconfirmedAborted).oneOf()
    any { reachDue, complete, offer(id, outcome), readback, stop, restart, revisit, state' = state }
  }

  invariant oneWinner = state.tasks.keys().forall(id => {
    val task = state.tasks.get(id)
    not(task.normal and task.withdrawn)
  })

  invariant noEarlyInterrupt = state.tasks.keys().forall(id => {
    val task = state.tasks.get(id)
    task.withdrawn implies task.due
  })

  invariant atomicEffects = state.tasks.keys().forall(id => {
    val task = state.tasks.get(id)
    (task.withdrawn iff task.escalation) and (task.withdrawn iff task.audited)
  })

  observation staleIgnored = state.current == 2 and state.last == "ignored-stale"
  observation readbackSettled = state.last == "settled"
  observation readbackForRetry = state.last == "retry"
}
