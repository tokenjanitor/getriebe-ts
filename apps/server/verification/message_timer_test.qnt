module message_timer_test {
  import message_timer.* from "./message_timer"

  run replyWinsBeforeDeadlineTest = init
    .then(receiveReply)
    .expect(not(wait.due) and wait.winner == ReplyWon and wait.receipt == Consumed)
    .then(reachDeadline)
    .then(offerTimer)
    .expect(wait.continuations == List(ReplyWon))

  run replyWinsOnceTimerIsDueTest = init
    .then(offerTimer)
    .expect(wait.winner == Undecided and wait.continuations == List())
    .then(reachDeadline)
    .then(receiveReply)
    .then(offerTimer)
    .expect(wait.winner == ReplyWon and wait.receipt == Consumed and
      wait.continuations == List(ReplyWon))

  run timerWinsAndLateReplyReplaysTest = init
    .then(reachDeadline)
    .then(offerTimer)
    .then(receiveReply)
    .expect(wait.winner == TimerWon and wait.receipt == Late and
      wait.continuations == List(TimerWon))
    .then(receiveReply)
    .expect(wait.winner == TimerWon and wait.receipt == Late and
      wait.continuations == List(TimerWon))

  run committedReplySurvivesUnknownOutcomeTest = init
    .then(reachDeadline)
    .then(loseReplyAcknowledgement)
    .expect(not(wait.online) and wait.replyCommit == Unknown and
      wait.winner == ReplyWon and wait.receipt == Consumed and
      wait.continuations == List(ReplyWon))
    .then(restart)
    .then(offerTimer)
    .then(receiveReply)
    .expect(wait.replyCommit == Confirmed and wait.winner == ReplyWon and
      wait.receipt == Consumed and wait.continuations == List(ReplyWon))

  run rolledBackReplyLeavesTimerEligibleTest = init
    .then(reachDeadline)
    .then(loseReplyBeforeCommit)
    .expect(not(wait.online) and wait.replyCommit == Unknown and
      wait.winner == Undecided and wait.receipt == NoReceipt and
      wait.continuations == List())
    .then(restart)
    .then(offerTimer)
    .then(receiveReply)
    .expect(wait.replyCommit == Confirmed and wait.winner == TimerWon and
      wait.receipt == Late and wait.continuations == List(TimerWon))
}
