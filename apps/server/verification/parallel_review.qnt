module parallel_review {
  type Vote = Pending | Approve | Reject
  type Commit = Acknowledged | RolledBack | UnconfirmedApplied | UnconfirmedAborted

  type Round = {
    items: List[int],
    votes: int -> Vote,
    recorded: int,
    publications: int,
    published: List[Vote],
  }

  type State = {
    current: int,
    rounds: int -> Round,
    running: bool,
    last: str,
  }

  var state: State

  pure val configurations = Set(
    List(1, 2), List(2, 1), List(1, 3), List(3, 1), List(2, 3), List(3, 2),
    List(1, 2, 3), List(1, 3, 2), List(2, 1, 3),
    List(2, 3, 1), List(3, 1, 2), List(3, 2, 1),
  )

  pure def initialRound(items: List[int]): Round = {
    items: items,
    votes: items.indices().mapBy(_ => Pending),
    recorded: 0,
    publications: 0,
    published: List(),
  }

  action start(items: List[int]): bool = all {
    configurations.contains(items),
    state' = { current: 1, rounds: Map(1 -> initialRound(items)), running: true, last: "init" },
  }

  action init = {
    nondet items = configurations.oneOf()
    start(items)
  }

  pure def hasVote(round: Round, index: int): bool =
    if (round.votes.keys().contains(index)) round.votes.get(index) != Pending else false

  pure def hasAllVotes(round: Round): bool =
    round.votes.keys().forall(index => hasVote(round, index))

  pure def publish(round: Round): List[Vote] =
    round.items.foldl(List(), (votes, _) => votes.append(round.votes.get(votes.length())))

  pure def accept(round: Round, index: int, vote: Vote): Round = {
    val nextRound = { ...round, votes: round.votes.put(index, vote), recorded: round.recorded + 1 }
    if (hasAllVotes(nextRound))
      { ...nextRound, publications: round.publications + 1, published: publish(nextRound) }
    else nextRound
  }

  action offer(id: int, index: int, vote: Vote, outcome: Commit): bool = {
    val round = state.rounds.get(state.current)
    val eligible = id == state.current and round.votes.keys().contains(index)
      and not(hasVote(round, index)) and vote != Pending
    val applied = eligible and (outcome == Acknowledged or outcome == UnconfirmedApplied)
    val result = if (not(eligible)) "ignored"
      else if (outcome == Acknowledged) "committed"
      else if (outcome == RolledBack) "rollback"
      else "unknown"
    all {
      state.running,
      state' = { ...state,
        rounds: if (applied) state.rounds.put(id, accept(round, index, vote)) else state.rounds,
        last: result,
      },
    }
  }

  action readback(id: int, index: int): bool = all {
    state.running and state.rounds.keys().contains(id),
    state' = { ...state, last: if (hasVote(state.rounds.get(id), index)) "stored" else "open" },
  }

  action stop = all {
    state.running,
    state' = { ...state, running: false, last: "stop" },
  }

  action restart = all {
    not(state.running),
    state' = { ...state, running: true, last: "restart" },
  }

  action resubmit = {
    val round = state.rounds.get(state.current)
    all {
      state.running and state.current == 1,
      round.publications == 1 and round.votes.keys().exists(i => round.votes.get(i) == Reject),
      state' = { ...state, current: 2, rounds: state.rounds.put(2, initialRound(round.items)), last: "resubmit" },
    }
  }

  action step = {
    nondet id = Set(1, 2).oneOf()
    nondet index = Set(0, 1, 2).oneOf()
    nondet vote = Set(Approve, Reject).oneOf()
    nondet outcome = Set(Acknowledged, RolledBack, UnconfirmedApplied, UnconfirmedAborted).oneOf()
    any { offer(id, index, vote, outcome), readback(id, index), stop, restart, resubmit, state' = state }
  }

  invariant voteOnce = state.rounds.keys().forall(id => {
    val round = state.rounds.get(id)
    round.recorded == round.votes.keys().filter(index => hasVote(round, index)).size()
  })

  invariant roundProgress = state.rounds.keys().forall(id => {
    val round = state.rounds.get(id)
    round.publications == (if (hasAllVotes(round)) 1 else 0)
  })

  invariant orderedPublication = state.rounds.keys().forall(id => {
    val round = state.rounds.get(id)
    if (hasAllVotes(round))
      round.published.length() == round.items.length()
        and round.items.indices().forall(index => round.published.nth(index) == round.votes.get(index))
    else round.published == List()
  })

  invariant priorRoundFinished = state.current == 1 or state.rounds.get(1).publications == 1
}
