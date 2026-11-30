export function allocateTokenIds(
  first: number,
  count: number,
): readonly number[] {
  //@ verify
  //@ requires 0 <= count
  //@ ensures \result.length === count
  //@ ensures forall(i, 0 <= i && i < count ==> \result[i] === first + i)
  const tokens: number[] = [];
  for (let index = 0; index < count; index++) {
    //@ invariant 0 <= index && index <= count
    //@ invariant tokens.length === index
    //@ invariant forall(i, 0 <= i && i < index ==> tokens[i] === first + i)
    //@ decreases count - index
    tokens.push(first + index);
  }
  return tokens;
}

export function updatePlaceTokens(
  tokens: readonly number[],
  consumed: ReadonlySet<number>,
  produced: readonly number[],
): readonly number[] {
  //@ verify
  //@ type consumed Set<number>
  //@ ensures forall(id, \result.includes(id) === ((tokens.includes(id) && !consumed.has(id)) || produced.includes(id)))
  const remaining: number[] = [];
  for (const token of tokens) {
    //@ invariant forall(id, remaining.includes(id) === (tokens.slice(0, _token_idx).includes(id) && !consumed.has(id)))
    if (!consumed.has(token)) remaining.push(token);
  }
  return [...remaining, ...produced];
}
