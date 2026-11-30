module message_timer_test {
  import message_timer.* from "./message_timer"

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
}
