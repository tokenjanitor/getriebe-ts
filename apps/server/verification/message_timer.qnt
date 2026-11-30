module message_timer {
  type Winner = Undecided | ReplyWon | TimerWon
  type Receipt = NoReceipt | Consumed | Late
  type Wait = {
    due: bool,
    winner: Winner,
    receipt: Receipt,
    continuations: List[Winner],
  }

  var wait: Wait

  action init = wait' = {
    due: false,
    winner: Undecided,
    receipt: NoReceipt,
    continuations: List(),
  }

  action reachDeadline = all {
    not(wait.due),
    wait' = { ...wait, due: true },
  }

  action offerTimer =
    if (wait.due and wait.winner == Undecided)
      wait' = {
        ...wait,
        winner: TimerWon,
        continuations: wait.continuations.append(TimerWon),
      }
    else wait' = wait

  // Each delivery represents the same valid reply to this activation.
  action receiveReply =
    if (wait.receipt != NoReceipt) wait' = wait
    else if (wait.winner == TimerWon) wait' = { ...wait, receipt: Late }
    else wait' = {
      ...wait,
      winner: ReplyWon,
      receipt: Consumed,
      continuations: wait.continuations.append(ReplyWon),
    }

  action step = any { reachDeadline, offerTimer, receiveReply }

  invariant atMostOneContinuation = wait.continuations.length() <= 1
  invariant winnerMatchesContinuation =
    wait.continuations == (if (wait.winner == Undecided) List() else List(wait.winner))
  invariant receiptMatchesWinner = all {
    (wait.receipt == Consumed) iff (wait.winner == ReplyWon),
    (wait.receipt == Late) implies (wait.winner == TimerWon),
  }
  invariant timerRequiresDeadline = (wait.winner == TimerWon) implies wait.due
}
