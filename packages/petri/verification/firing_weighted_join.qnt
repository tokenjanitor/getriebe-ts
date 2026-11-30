module firing_weighted_join {
  type Marking = { left: Set[int], right: Set[int], joined: Set[int], nextId: int }
  type Binding = { left: List[int], right: List[int] }
  type BindingGroup = { place: str, tokens: List[int] }
  type State = { marking: Marking, before: Marking, attempt: str, binding: List[BindingGroup], enabled: bool, accepted: bool }
  var s: State

  pure val initial: Marking = { left: Set(2, 4, 6), right: Set(7), joined: Set(), nextId: 8 }
  pure val firstBinding: Binding = { left: List(6, 2), right: List(7) }
  pure val secondBinding: Binding = { left: List(4, 6), right: List(7) }
  pure val duplicateBinding: Binding = { left: List(2, 2), right: List(7) }

  pure def asSet(ids: List[int]): Set[int] =
    ids.foldl(Set(), (seen, id) => seen.union(Set(id)))

  pure def groups(binding: Binding): List[BindingGroup] =
    List({ place: "right", tokens: binding.right }, { place: "left", tokens: binding.left })

  pure def canFire(m: Marking): bool = m.left.size() >= 2 and m.right.size() >= 1
  pure def validBinding(m: Marking, binding: Binding): bool = all {
    binding.left.length() == 2,
    asSet(binding.left).size() == 2,
    asSet(binding.left).forall(id => m.left.contains(id)),
    binding.right.length() == 1,
    asSet(binding.right).forall(id => m.right.contains(id)),
  }

  pure def withJoin(m: Marking, binding: Binding): Marking = {
    left: m.left.exclude(asSet(binding.left)),
    right: m.right.exclude(asSet(binding.right)),
    joined: m.joined.union(Set(m.nextId, m.nextId + 1)),
    nextId: m.nextId + 2,
  }

  action init = s' = {
    marking: initial, before: initial, attempt: "init", binding: List(), enabled: false, accepted: false,
  }

  action join(binding: Binding): bool = all {
    canFire(s.marking),
    validBinding(s.marking, binding),
    s' = {
      marking: withJoin(s.marking, binding), before: s.marking,
      attempt: "join", binding: groups(binding), enabled: true, accepted: true,
    },
  }

  action rejectInvalid(binding: Binding): bool = all {
    canFire(s.marking),
    not(validBinding(s.marking, binding)),
    s' = {
      marking: s.marking, before: s.marking,
      attempt: "join", binding: groups(binding), enabled: true, accepted: false,
    },
  }

  action rejectDisabled(binding: Binding): bool = all {
    not(canFire(s.marking)),
    s' = {
      marking: s.marking, before: s.marking,
      attempt: "join", binding: groups(binding), enabled: false, accepted: false,
    },
  }

  action step = {
    nondet binding = Set(firstBinding, secondBinding, duplicateBinding).oneOf()
    any { join(binding), rejectInvalid(binding), rejectDisabled(binding) }
  }

  observation keepsFour = s.accepted and s.marking.left == Set(4)
  observation keepsTwo = s.accepted and s.marking.left == Set(2)
  observation invalidBinding = s.attempt == "join" and s.enabled and not(s.accepted)
  observation disabled = s.attempt == "join" and not(s.enabled)

  invariant successfulJoinRespectsWeights = s.accepted implies all {
    s.marking.left.size() == s.before.left.size() - 2,
    s.marking.right.size() == s.before.right.size() - 1,
    s.marking.joined.size() == s.before.joined.size() + 2,
    s.marking.nextId == s.before.nextId + 2,
    s.marking.joined.exclude(s.before.joined) == Set(s.before.nextId, s.before.nextId + 1),
  }
  invariant rejectionPreservesMarking = s.accepted or s.marking == s.before
}
