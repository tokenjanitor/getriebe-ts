module message_timer {
  type Winner = Undecided | ReplyWon | TimerWon
  type Receipt = NoReceipt | Consumed | Late
  type CommitKnowledge = NoAttempt | Unknown | Confirmed
  type Wait = {
    due: bool,
    online: bool,
    winner: Winner,
    receipt: Receipt,
    continuations: List[Winner],
    replyCommit: CommitKnowledge,
  }

  var wait: Wait

  action init = wait' = {
    due: false,
    online: true,
    winner: Undecided,
    receipt: NoReceipt,
    continuations: List(),
    replyCommit: NoAttempt,
  }

  action reachDeadline = all {
    not(wait.due),
    wait' = { ...wait, due: true },
  }

  action offerTimer = all {
    wait.online,
    if (wait.due and wait.winner == Undecided)
      wait' = {
        ...wait,
        winner: TimerWon,
        continuations: wait.continuations.append(TimerWon),
      }
    else wait' = wait
  }

  pure def replyEffects(before: Wait): Wait =
    if (before.receipt != NoReceipt) before
    else if (before.winner == TimerWon) { ...before, receipt: Late }
    else {
      ...before,
      winner: ReplyWon,
      receipt: Consumed,
      continuations: before.continuations.append(ReplyWon),
    }

  // Every attempt uses the same valid delivery identity.
  action receiveReply = all {
    wait.online,
    wait' = { ...replyEffects(wait), replyCommit: Confirmed },
  }

  val firstReplyCanWin =
    wait.online and wait.winner == Undecided and wait.replyCommit == NoAttempt

  action loseReplyAcknowledgement = all {
    firstReplyCanWin,
    wait' = { ...replyEffects(wait), online: false, replyCommit: Unknown },
  }

  action loseReplyBeforeCommit = all {
    firstReplyCanWin,
    wait' = { ...wait, online: false, replyCommit: Unknown },
  }

  action restart = all {
    not(wait.online),
    wait' = { ...wait, online: true },
  }

  action step = any {
    reachDeadline,
    offerTimer,
    receiveReply,
    loseReplyAcknowledgement,
    loseReplyBeforeCommit,
    restart,
  }

  action replayWithoutReceiptCheck = all {
    wait.online and wait.replyCommit == Unknown and wait.receipt == Consumed,
    wait' = {
      ...wait,
      replyCommit: Confirmed,
      continuations: wait.continuations.append(ReplyWon),
    },
  }

  action faultyStep = any { step, replayWithoutReceiptCheck }

  invariant atMostOneContinuation = wait.continuations.length() <= 1
  invariant winnerMatchesContinuation =
    wait.continuations == (if (wait.winner == Undecided) List() else List(wait.winner))
  invariant receiptMatchesWinner = all {
    (wait.receipt == Consumed) iff (wait.winner == ReplyWon),
    (wait.receipt == Late) implies (wait.winner == TimerWon),
  }
  invariant timerRequiresDeadline = (wait.winner == TimerWon) implies wait.due
  invariant confirmedReplyHasReceipt =
    (wait.replyCommit == Confirmed) implies (wait.receipt != NoReceipt)
}
