module
public import Quint

open Veil

quint_module "dispatch.qnt" (main := dispatch) (invariants := [onlyCurrentResult])

#gen_steps

theorem onlyCurrentResult_holds : holds% onlyCurrentResult := by
  intro th state reachable
  apply reachable_induction (P := fun th st => dispatch.onlyCurrentResult th st) _ _ th state reachable
  · intro _ _ _ initial
    cases initial
    exact Or.inl rfl
  · intro _ _ _ _ preserved step
    clear reachable
    cases step <;>
      dsimp +instances only [dispatch.onlyCurrentResult, FieldRepresentation.get, getFrom] at preserved ⊢ <;>
      grind

end dispatch
