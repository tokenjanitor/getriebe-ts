module embedded_subprocess {
  type Branch = (int, str)
  type Execution = {
    round: int,
    pending: Set[Branch],
    finished: Set[Branch],
    accepted: Set[(int, Branch)],
    innerClosed: Set[int],
    outerContinuations: int -> int,
    online: bool,
    restarts: int,
    rejectedStale: bool,
    resumedPartial: bool,
    expiredAfterRestart: bool,
  }

  pure val rounds = Set(1, 2)
  pure def outer(round: int): int = 2 * round
  pure def inner(round: int): int = 2 * round + 1
  pure def internalWork(round: int): Set[Branch] =
    Set((inner(round), "budget"), (inner(round), "purchasing"))
  pure def outerWork(round: int): Branch = (outer(round), "evidence")
  pure def openWork(round: int): Set[Branch] = internalWork(round).union(Set(outerWork(round)))

  var execution: Execution

  action init = execution' = {
    round: 1,
    pending: openWork(1),
    finished: Set(),
    accepted: Set(),
    innerClosed: Set(),
    outerContinuations: rounds.mapBy(_ => 0),
    online: true,
    restarts: 0,
    rejectedStale: false,
    resumedPartial: false,
    expiredAfterRestart: false,
  }

  pure def finishWork(s: Execution, work: Branch): Execution = {
    ...s, pending: s.pending.exclude(Set(work)), finished: s.finished.union(Set(work)),
    accepted: s.accepted.union(Set((s.round, work)))
  }

  action complete(work: Branch): bool = all {
    execution.online,
    execution.pending.contains(work),
    execution' = finishWork(execution, work),
  }

  action closeInner = all {
    execution.online,
    internalWork(execution.round).subseteq(execution.finished),
    not(execution.innerClosed.contains(inner(execution.round))),
    execution' = { ...execution, innerClosed: execution.innerClosed.union(Set(inner(execution.round))) },
  }

  action continueParent = all {
    execution.online,
    execution.innerClosed.contains(inner(execution.round)),
    execution.finished.contains(outerWork(execution.round)),
    execution.outerContinuations.get(execution.round) == 0,
    execution' = { ...execution, outerContinuations: execution.outerContinuations.set(execution.round, 1) },
  }

  action reopen = all {
    execution.online,
    execution.round == 1,
    execution.outerContinuations.get(1) == 1,
    execution' = { ...execution, round: 2, pending: openWork(2) },
  }

  action stop = all {
    execution.online,
    execution.restarts == 0,
    execution' = { ...execution, online: false },
  }

  action restart = all {
    not(execution.online),
    execution' = {
      ...execution,
      online: true,
      restarts: execution.restarts + 1,
      resumedPartial: internalWork(execution.round).intersect(execution.finished).size() == 1,
    },
  }

  action ignoreStale(work: Branch): bool = all {
    execution.online,
    execution.round == 2,
    openWork(1).contains(work),
    not(execution.pending.contains(work)),
    not(execution.rejectedStale),
    execution' = { ...execution, rejectedStale: true },
  }

  action expireEvidence = all {
    execution.online,
    execution.pending.contains(outerWork(execution.round)),
    execution' = {
      ...finishWork(execution, outerWork(execution.round)),
      expiredAfterRestart: execution.restarts > 0,
    },
  }

  action step = {
    nondet work = openWork(execution.round).oneOf()
    nondet oldWork = openWork(1).oneOf()
    any { complete(work), closeInner, continueParent, reopen, stop, restart, ignoreStale(oldWork), expireEvidence }
  }

  observation bothInnerPathsFinish = internalWork(execution.round).subseteq(execution.finished)
  observation parentWaitsAfterInnerClose =
    execution.innerClosed.contains(inner(execution.round)) and execution.pending.contains(outerWork(execution.round))
  observation resumesPartialRound = execution.resumedPartial
  observation firstRoundContinued = execution.outerContinuations.get(1) == 1
  observation timedOutAfterRestart = execution.expiredAfterRestart
  observation staleCompletionAfterReentry = execution.rejectedStale
  observation bothRoundsContinued = rounds.forall(round => execution.outerContinuations.get(round) == 1)

  invariant finishedWorkIsConsumed = execution.pending.intersect(execution.finished).size() == 0
  invariant onlyActiveExecutionReceivesCompletions =
    execution.pending.subseteq(openWork(execution.round)) and
    execution.accepted.forall(entry => entry._1 <= execution.round and openWork(entry._1).contains(entry._2)) and
    execution.finished == execution.accepted.map(entry => entry._2)
  invariant allInnerWorkBeforeExit =
    rounds.forall(round => not(execution.innerClosed.contains(inner(round))) or internalWork(round).subseteq(execution.finished))
  invariant allOuterWorkBeforeContinuation =
    rounds.forall(round => execution.outerContinuations.get(round) == 0 or
      (execution.innerClosed.contains(inner(round)) and execution.finished.contains(outerWork(round))))
  invariant oneContinuationPerExecution =
    rounds.forall(round => execution.outerContinuations.get(round) <= 1)
}
