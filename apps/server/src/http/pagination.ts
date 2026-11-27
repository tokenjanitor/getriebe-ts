import { HttpProblem } from "./problems.ts";
import type { QueryValue } from "./transport.ts";

export interface PageQuery {
  readonly limit?: QueryValue;
  readonly cursor?: QueryValue;
}

function invalidCursor(): HttpProblem {
  return new HttpProblem(400, "invalid-cursor", "Invalid cursor for this list");
}

export function paginate<T>(
  collection: string,
  items: readonly T[],
  key: (item: T) => string,
  { limit, cursor }: PageQuery,
  order: "ascending" | "descending" = "ascending",
): { readonly items: readonly T[]; readonly nextCursor?: string } {
  if (
    limit !== undefined &&
    (typeof limit !== "string" ||
      !/^[0-9]{1,3}$/u.test(limit) ||
      Number(limit) < 1 ||
      Number(limit) > 100)
  ) {
    throw new HttpProblem(
      400,
      "invalid-limit",
      "Limit must be an integer from 1 to 100",
    );
  }
  const count = limit === undefined ? 25 : Number(limit);
  let after: string | undefined;
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || cursor.length > 1024)
      throw invalidCursor();
    try {
      const data = Buffer.from(cursor, "base64url");
      if (data.toString("base64url") !== cursor) throw invalidCursor();
      const value: unknown = JSON.parse(data.toString("utf8"));
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        value[0] !== collection ||
        typeof value[1] !== "string" ||
        value[1].length === 0
      )
        throw invalidCursor();
      after = value[1];
    } catch {
      throw invalidCursor();
    }
  }
  function compare(left: string, right: string): number {
    const ascending = left < right ? -1 : left > right ? 1 : 0;
    return order === "ascending" ? ascending : -ascending;
  }

  const entries = items
    .filter((item) => after === undefined || compare(key(item), after) > 0)
    .sort((a, b) => compare(key(a), key(b)));
  const page = entries.slice(0, count);
  const last = page.at(-1);
  if (last === undefined || entries.length <= page.length)
    return { items: page };
  return {
    items: page,
    nextCursor: Buffer.from(JSON.stringify([collection, key(last)])).toString(
      "base64url",
    ),
  };
}
