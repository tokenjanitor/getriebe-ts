module firing {
  type Marking = { input: Set[int], left: Set[int], right: Set[int], joined: Set[int], nextId: int }
  type State = { marking: Marking, before: Marking, attempt: str, accepted: bool }
  var s: State

  pure val initial: Marking = { input: Set(0, 1), left: Set(), right: Set(), joined: Set(), nextId: 2 }
  pure val transitions = Set("split", "join", "end-left", "end-right", "end-joined")

  pure def canFire(m: Marking, attempt: str): bool =
    if (attempt == "split") m.input.size() == 2
    else if (attempt == "join") m.left.size() == 1 and m.right.size() == 1
    else if (attempt == "end-left") m.left.size() == 1
    else if (attempt == "end-right") m.right.size() == 1
    else m.joined.size() == 1

  pure def fire(m: Marking, attempt: str): Marking =
    if (attempt == "split") {
      input: Set(), left: Set(m.nextId), right: Set(m.nextId + 1), joined: Set(), nextId: m.nextId + 2,
    }
    else if (attempt == "join") { ...m, left: Set(), right: Set(), joined: Set(m.nextId), nextId: m.nextId + 1 }
    else if (attempt == "end-left") { ...m, left: Set() }
    else if (attempt == "end-right") { ...m, right: Set() }
    else { ...m, joined: Set() }

  action init = s' = { marking: initial, before: initial, attempt: "init", accepted: false }
  action step = {
    nondet attempt = transitions.oneOf()
    val accepted = canFire(s.marking, attempt)
    s' = { marking: if (accepted) fire(s.marking, attempt) else s.marking, before: s.marking, attempt: attempt, accepted: accepted }
  }

  pure def live(m: Marking): Set[int] = m.input.union(m.left).union(m.right).union(m.joined)
  invariant distinctLiveTokens = {
    val m = s.marking
    live(m).size() == m.input.size() + m.left.size() + m.right.size() + m.joined.size()
  }
  invariant allocatedTokensAreFresh = all {
    s.marking.nextId >= s.before.nextId,
    live(s.marking).forall(id => id >= 0 and id < s.marking.nextId),
    live(s.marking).exclude(live(s.before)).forall(id => id >= s.before.nextId),
  }
  invariant disabledAttemptsPreserveMarking = s.accepted or s.marking == s.before

  observation splitFired = s.accepted and s.attempt == "split"
  observation joinFired = s.accepted and s.attempt == "join"
  observation disabled = s.attempt != "init" and not(s.accepted)
  observation leftEndsWhileRightWaits = s.accepted and s.attempt == "end-left" and s.marking.right.size() == 1
}
