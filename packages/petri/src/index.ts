import { planTokenAllocation } from "./token-allocation.js";

export type PlaceId = string;
export type TransitionId = string;
export type TokenId = number;

export interface Arc {
  readonly place: PlaceId;
  readonly weight?: number;
}

export interface TransitionDefinition {
  readonly id: TransitionId;
  readonly inputs: readonly Arc[];
  readonly outputs: readonly Arc[];
}

export interface NetDefinition {
  readonly places: readonly PlaceId[];
  readonly transitions: readonly TransitionDefinition[];
}

export interface PlaceCount {
  readonly place: PlaceId;
  readonly count: number;
}

export interface PlaceTokens {
  readonly place: PlaceId;
  readonly tokens: readonly TokenId[];
}

export interface MarkingSnapshot {
  readonly nextTokenId: TokenId;
  readonly places: readonly PlaceTokens[];
}

export type FiringResult =
  | {
      readonly status: "fired";
      readonly marking: Marking;
      readonly consumed: readonly PlaceTokens[];
      readonly produced: readonly PlaceTokens[];
    }
  | {
      readonly status: "rejected";
      readonly reason:
        | "unknown-transition"
        | "disabled"
        | "invalid-binding"
        | "capacity";
    };

type WeightedArc = Required<Arc>;
interface Transition {
  readonly inputs: readonly WeightedArc[];
  readonly outputs: readonly WeightedArc[];
  readonly inputCount: number;
  readonly outputCount: number;
}

export const maxLiveTokens = 100_000;
const noTokens: readonly TokenId[] = Object.freeze([]);
const ownerOf = new WeakMap<Marking, PetriNet>();

class Marking {
  readonly #places: ReadonlyMap<PlaceId, readonly TokenId[]>;
  readonly #nextTokenId: TokenId;
  readonly #size: number;

  constructor(owner: PetriNet, snapshot: MarkingSnapshot) {
    this.#places = new Map(
      snapshot.places.map(({ place, tokens }) => [
        place,
        Object.freeze([...tokens]),
      ]),
    );
    this.#nextTokenId = snapshot.nextTokenId;
    this.#size = snapshot.places.reduce(
      (size, { tokens }) => size + tokens.length,
      0,
    );
    ownerOf.set(this, owner);
    Object.freeze(this);
  }

  get size(): number {
    return this.#size;
  }

  get nextTokenId(): TokenId {
    return this.#nextTokenId;
  }

  tokens(place: PlaceId): readonly TokenId[] {
    const tokens = this.#places.get(place);
    if (tokens === undefined) throw new TypeError(`Unknown place ${place}`);
    return tokens;
  }

  count(place: PlaceId): number {
    return this.tokens(place).length;
  }

  snapshot(): MarkingSnapshot {
    return {
      nextTokenId: this.#nextTokenId,
      places: Array.from(this.#places, ([place, tokens]) => ({
        place,
        tokens,
      })),
    };
  }
}

export type { Marking };

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectArcs(
  arcs: readonly Arc[],
  places: ReadonlySet<PlaceId>,
): { readonly arcs: readonly WeightedArc[]; readonly count: number } {
  const referenced = new Set<PlaceId>();
  let count = 0;
  const weightedArcs = arcs.map(({ place, weight = 1 }) => {
    if (!places.has(place)) throw new TypeError(`Unknown arc place ${place}`);
    if (referenced.has(place))
      throw new TypeError(`Duplicate arc for place ${place}`);
    if (!isCount(weight) || weight === 0)
      throw new RangeError(`Invalid arc weight for ${place}`);
    referenced.add(place);
    count += weight;
    if (count > maxLiveTokens)
      throw new RangeError("Arc weights exceed live token capacity");
    return { place, weight };
  });
  return { arcs: weightedArcs, count };
}

function allocate(first: TokenId, count: number): readonly TokenId[] {
  return Array.from({ length: count }, (_, index) => first + index);
}

function enabled(marking: Marking, transition: Transition): boolean {
  return transition.inputs.every(
    ({ place, weight }) => marking.count(place) >= weight,
  );
}

function resolveBinding(
  marking: Marking,
  inputs: readonly WeightedArc[],
  binding: readonly PlaceTokens[] | undefined,
): readonly PlaceTokens[] | undefined {
  if (binding === undefined) {
    return inputs.map(({ place, weight }) => ({
      place,
      tokens: marking.tokens(place).slice(0, weight),
    }));
  }
  const selected = new Map(binding.map(({ place, tokens }) => [place, tokens]));
  if (selected.size !== inputs.length || selected.size !== binding.length)
    return undefined;

  const result: PlaceTokens[] = [];
  for (const { place, weight } of inputs) {
    const tokens = selected.get(place);
    if (
      tokens === undefined ||
      tokens.length !== weight ||
      new Set(tokens).size !== weight
    ) {
      return undefined;
    }
    const available = new Set(marking.tokens(place));
    if (tokens.some((token) => !available.has(token))) return undefined;
    result.push({ place, tokens: [...tokens].sort((a, b) => a - b) });
  }
  return result;
}

export class PetriNet {
  readonly #places: ReadonlySet<PlaceId>;
  readonly #transitions: ReadonlyMap<TransitionId, Transition>;

  constructor(definition: NetDefinition) {
    this.#places = new Set(definition.places);
    if (this.#places.size !== definition.places.length)
      throw new TypeError("Duplicate place ID");
    for (const id of this.#places) {
      if (typeof id !== "string" || id.length === 0)
        throw new TypeError("Empty or invalid place ID");
    }
    const transitions = new Map<TransitionId, Transition>();
    for (const { id, inputs, outputs } of definition.transitions) {
      if (typeof id !== "string" || id.length === 0)
        throw new TypeError("Empty or invalid transition ID");
      if (transitions.has(id))
        throw new TypeError(`Duplicate transition ID ${id}`);
      const input = collectArcs(inputs, this.#places);
      const output = collectArcs(outputs, this.#places);
      transitions.set(id, {
        inputs: input.arcs,
        outputs: output.arcs,
        inputCount: input.count,
        outputCount: output.count,
      });
    }
    this.#transitions = transitions;
  }

  initialMarking(counts: readonly PlaceCount[] = []): Marking {
    const byPlace = new Map<PlaceId, number>();
    let size = 0;
    for (const { place, count } of counts) {
      if (!this.#places.has(place))
        throw new TypeError(`Unknown place ${place}`);
      if (byPlace.has(place))
        throw new TypeError(`Duplicate marking entry for ${place}`);
      if (!isCount(count))
        throw new RangeError(`Invalid initial token count for ${place}`);
      size += count;
      if (size > maxLiveTokens)
        throw new RangeError("Initial marking exceeds live token capacity");
      byPlace.set(place, count);
    }
    let nextTokenId = 0;
    const places = Array.from(this.#places, (place) => {
      const count = byPlace.get(place) ?? 0;
      const tokens = allocate(nextTokenId, count);
      nextTokenId += count;
      return { place, tokens };
    });
    return new Marking(this, { places, nextTokenId });
  }

  restoreMarking(snapshot: unknown): Marking {
    if (
      !isRecord(snapshot) ||
      !isCount(snapshot.nextTokenId) ||
      !Array.isArray(snapshot.places)
    ) {
      throw new TypeError("Invalid marking snapshot");
    }
    const { nextTokenId } = snapshot;
    const entries: readonly unknown[] = snapshot.places;
    if (entries.length !== this.#places.size)
      throw new TypeError("Snapshot place set does not match net");

    const usedIds = new Set<TokenId>();
    const byPlace = new Map<PlaceId, readonly TokenId[]>();
    for (const entry of entries) {
      if (
        !isRecord(entry) ||
        typeof entry.place !== "string" ||
        !Array.isArray(entry.tokens)
      ) {
        throw new TypeError("Invalid snapshot place entry");
      }
      if (!this.#places.has(entry.place) || byPlace.has(entry.place)) {
        throw new TypeError(`Unexpected snapshot place ${entry.place}`);
      }
      const ids: readonly unknown[] = entry.tokens;
      if (usedIds.size + ids.length > maxLiveTokens)
        throw new RangeError("Snapshot exceeds live token capacity");
      const tokens: TokenId[] = [];
      for (const id of ids) {
        if (!isCount(id) || id >= nextTokenId || usedIds.has(id))
          throw new TypeError("Invalid snapshot token ID");
        usedIds.add(id);
        tokens.push(id);
      }
      byPlace.set(
        entry.place,
        tokens.sort((a, b) => a - b),
      );
    }
    const places = Array.from(this.#places, (place) => ({
      place,
      tokens: byPlace.get(place) ?? noTokens,
    }));
    return new Marking(this, { places, nextTokenId });
  }

  isEnabled(marking: Marking, id: TransitionId): boolean {
    this.#assertOwned(marking);
    const transition = this.#transitions.get(id);
    if (transition === undefined)
      throw new TypeError(`Unknown transition ${id}`);
    return enabled(marking, transition);
  }

  enabledTransitions(marking: Marking): readonly TransitionId[] {
    this.#assertOwned(marking);
    return Array.from(this.#transitions)
      .filter(([, transition]) => enabled(marking, transition))
      .map(([id]) => id);
  }

  fire(
    marking: Marking,
    id: TransitionId,
    binding?: readonly PlaceTokens[],
  ): FiringResult {
    this.#assertOwned(marking);
    const transition = this.#transitions.get(id);
    if (transition === undefined)
      return { status: "rejected", reason: "unknown-transition" };
    if (!enabled(marking, transition))
      return { status: "rejected", reason: "disabled" };
    const consumed = resolveBinding(marking, transition.inputs, binding);
    if (consumed === undefined)
      return { status: "rejected", reason: "invalid-binding" };

    const nextSize =
      marking.size - transition.inputCount + transition.outputCount;
    const allocation = planTokenAllocation(
      BigInt(marking.nextTokenId),
      BigInt(transition.outputCount),
      BigInt(Number.MAX_SAFE_INTEGER),
    );
    if (nextSize > maxLiveTokens || !allocation.accepted) {
      return { status: "rejected", reason: "capacity" };
    }

    let first = marking.nextTokenId;
    const produced = transition.outputs.map(({ place, weight }) => {
      const tokens = allocate(first, weight);
      first += weight;
      return { place, tokens };
    });
    const removals = new Map(
      consumed.map(({ place, tokens }) => [place, new Set(tokens)]),
    );
    const additions = new Map(
      produced.map(({ place, tokens }) => [place, tokens]),
    );
    const places = Array.from(this.#places, (place) => ({
      place,
      tokens: [
        ...marking
          .tokens(place)
          .filter((token) => !removals.get(place)?.has(token)),
        ...(additions.get(place) ?? noTokens),
      ],
    }));
    return {
      status: "fired",
      marking: new Marking(this, {
        places,
        nextTokenId: Number(allocation.next),
      }),
      consumed,
      produced,
    };
  }

  clearPlaces(marking: Marking, places: ReadonlySet<PlaceId>): Marking {
    this.#assertOwned(marking);
    for (const place of places) {
      if (!this.#places.has(place))
        throw new TypeError(`Unknown place ${place}`);
    }
    const snapshot = marking.snapshot();
    return new Marking(this, {
      nextTokenId: snapshot.nextTokenId,
      places: snapshot.places.map((entry) =>
        places.has(entry.place) ? { place: entry.place, tokens: [] } : entry,
      ),
    });
  }

  #assertOwned(marking: Marking): void {
    if (ownerOf.get(marking) !== this)
      throw new TypeError("Marking belongs to a different net");
  }
}
