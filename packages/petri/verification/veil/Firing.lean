module
public import Veil

set_option veil.smt.trust false

veil module Firing

type token
relation input : token → Bool
relation output : token → Bool
relation issued : token → Bool
relation retired : token → Bool
individual reused : Bool
#gen_state

after_init {
  input T := *
  output T := false
  issued T := input T
  retired T := false
  reused := false
}

action fire (old fresh : token) {
  require input old
  require ¬ issued fresh
  if issued fresh then
    reused := true
  input old := false
  retired old := true
  output fresh := true
  issued fresh := true
}

action drain (old : token) {
  require output old
  output old := false
  retired old := true
}

action reject (old : token) {
  require ¬ input old
  input T := input T
}

safety [never_reused] ¬ reused
safety [separate_places] input T → ¬ output T
safety [retired_not_live] retired T → ¬ input T ∧ ¬ output T
invariant [input_was_issued] input T → issued T
invariant [output_was_issued] output T → issued T
invariant [retired_was_issued] retired T → issued T
invariant [issued_has_status] issued T → input T ∨ output T ∨ retired T
#gen_spec
#model_check { token := Fin 4 } { }
#check_invariants

end Firing
