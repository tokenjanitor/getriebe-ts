import assert from "node:assert/strict";
import { test } from "vitest";
import {
  json,
  problem,
  signIn,
} from "../../server-test/support/http-client.ts";
import { durableStorageSuite } from "../../server-test/support/storage-fixture.ts";
import { listen } from "./fixture.ts";

durableStorageSuite("Effect administration", (storage) => {
  test("competing demotions retain an active administrator", async (t) => {
    const { origin } = await listen(t, { storage: await storage(t) });
    const admin = await signIn(origin, "admin");
    const {
      user: { id: firstId },
    } = await json<{ user: { id: string } }>(await admin("GET", "/profile"));
    await problem(
      await admin("PATCH", `/users/${firstId}`, { administrator: false }),
      409,
      "last-active-admin",
    );

    const { id: secondId } = await json<{ id: string }>(
      await admin("POST", "/users", {
        username: "second-admin",
        password: "local-password",
        administrator: true,
      }),
      201,
    );
    const secondAdmin = await signIn(origin, "second-admin", "local-password");
    const [first, second] = await Promise.all([
      admin("PATCH", `/users/${firstId}`, { administrator: false }),
      secondAdmin("PATCH", `/users/${secondId}`, { administrator: false }),
    ]);

    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const retained = first.status === 409 ? admin : secondAdmin;
    const { items } = await json<{
      items: readonly { active: boolean; administrator: boolean }[];
    }>(await retained("GET", "/users"));
    assert.equal(
      items.filter((user) => user.active && user.administrator).length,
      1,
    );
  });
});
