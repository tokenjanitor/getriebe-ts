module dispatch {
  type Phase = Waiting | Running | Unknown | Completed

  type Dispatch = {
    currentAttempt: int,
    phase: Phase,
    firstUnknown: bool,
    acceptedAttempt: int,
    droppedFirst: bool,
  }

  var dispatchState: Dispatch

  action init = dispatchState' = {
    currentAttempt: 1,
    phase: Waiting,
    firstUnknown: false,
    acceptedAttempt: 0,
    droppedFirst: false,
  }

  action dispatchFirst = all {
    dispatchState.phase == Waiting,
    dispatchState' = { ...dispatchState, phase: Running },
  }

  action restart = all {
    dispatchState.currentAttempt == 1,
    dispatchState.phase == Running,
    dispatchState' = { ...dispatchState, phase: Unknown, firstUnknown: true },
  }

  // Abstract one explicit admin retry followed by dispatch of attempt 2.
  action adminRetry = all {
    dispatchState.phase == Unknown,
    dispatchState' = { ...dispatchState, currentAttempt: 2, phase: Running },
  }

  action acceptResult(attempt: int, checkIdentity: bool): bool = all {
    dispatchState.phase == Running,
    attempt <= dispatchState.currentAttempt,
    attempt != 1 or not(dispatchState.droppedFirst),
    checkIdentity implies attempt == dispatchState.currentAttempt,
    dispatchState' = { ...dispatchState, phase: Completed, acceptedAttempt: attempt },
  }

  action discardLateFirst = all {
    dispatchState.firstUnknown,
    dispatchState.currentAttempt == 2,
    dispatchState.phase == Running,
    not(dispatchState.droppedFirst),
    dispatchState' = { ...dispatchState, droppedFirst: true },
  }

  action advance(checkIdentity: bool): bool = {
    nondet attempt = Set(1, 2).oneOf()
    any {
      dispatchFirst,
      restart,
      adminRetry,
      discardLateFirst,
      acceptResult(attempt, checkIdentity),
    }
  }

  action step = advance(true)
  action faultyStep = advance(false)

  observation retryCompletesAfterLateFirst =
    dispatchState.droppedFirst and dispatchState.acceptedAttempt == 2

  invariant onlyCurrentResult =
    dispatchState.acceptedAttempt == 0 or
    (dispatchState.phase == Completed and
     dispatchState.acceptedAttempt == dispatchState.currentAttempt)
}
