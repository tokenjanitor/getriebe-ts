interface TokenAllocation {
  readonly accepted: boolean;
  readonly next: bigint;
}

export function planTokenAllocation(
  next: bigint,
  produced: bigint,
  limit: bigint,
): TokenAllocation {
  //@ verify
  //@ requires 0n <= next && next <= limit && 0n <= produced
  //@ ensures \result.accepted === (next + produced <= limit)
  //@ ensures !\result.accepted ==> \result.next === next
  //@ ensures \result.accepted ==> \result.next === next + produced
  //@ ensures next <= \result.next && \result.next <= limit
  if (produced > limit - next) return { accepted: false, next };
  return { accepted: true, next: next + produced };
}
