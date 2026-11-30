import { readFileSync } from "node:fs";
import { json, signIn } from "./http-client.ts";

export const sequentialReviewXml = readFileSync(
  new URL(
    "../../server/examples/order-approval-with-sequential-reviews.bpmn",
    import.meta.url,
  ),
  "utf8",
);

export const orderData = {
  orderNumber: "PO-17",
  currency: "EUR",
  amount: "125.50",
};

export async function setupPurchasingReviewers(origin: string) {
  const admin = await signIn(origin, "admin");
  await json(
    await admin("POST", "/roles", {
      key: "purchasing-reviewer",
      name: "Purchasing",
    }),
    201,
  );
  for (const username of ["purchasing-1", "purchasing-2"]) {
    await json(
      await admin("POST", "/users", {
        username,
        password: username,
        roles: ["purchasing-reviewer"],
      }),
      201,
    );
  }
  return admin;
}
