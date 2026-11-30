module firing_self_loop {
  type Marking = { loop: Set[int], nextId: int }
  type State = { marking: Marking, before: Marking, attempt: str, binding: int, enabled: bool, accepted: bool }
  var s: State

  pure val initial: Marking = { loop: Set(3, 7), nextId: 8 }

  pure def canFire(m: Marking): bool = m.loop.size() >= 1
  pure def withReplacement(m: Marking, bound: int): Marking = {
    loop: m.loop.exclude(Set(bound)).union(Set(m.nextId)),
    nextId: m.nextId + 1,
  }

  action init = s' = {
    marking: initial, before: initial, attempt: "init", binding: 0, enabled: false, accepted: false,
  }

  action replace(bound: int): bool = all {
    canFire(s.marking),
    s.marking.loop.contains(bound),
    s' = {
      marking: withReplacement(s.marking, bound), before: s.marking,
      attempt: "replace", binding: bound, enabled: true, accepted: true,
    },
  }

  action rejectBinding(bound: int): bool = all {
    canFire(s.marking),
    not(s.marking.loop.contains(bound)),
    s' = {
      marking: s.marking, before: s.marking,
      attempt: "replace", binding: bound, enabled: true, accepted: false,
    },
  }

  action step = {
    nondet bound = s.marking.loop.union(Set(6)).oneOf()
    any { replace(bound), rejectBinding(bound) }
  }

  observation originalReplacement = s.accepted and s.before == initial and s.binding == 7
  observation invalidBinding = s.attempt == "replace" and not(s.accepted)

  invariant preservesLiveCount = s.marking.loop.size() == initial.loop.size()
  invariant consumesAndAllocatesExactly = s.accepted implies all {
    s.before.loop.contains(s.binding),
    not(s.marking.loop.contains(s.binding)),
    s.marking.loop.contains(s.before.nextId),
    s.marking.nextId == s.before.nextId + 1,
    s.before.loop.exclude(Set(s.binding)).forall(id => s.marking.loop.contains(id)),
  }
  invariant invalidBindingPreservesMarking = s.accepted or s.marking == s.before
}
