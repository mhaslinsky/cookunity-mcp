import assert from "node:assert/strict";
import { test } from "node:test";
import type { CookUnityAPI } from "../services/api.js";
import { CartService, type SiteCartLine } from "../services/cart.js";
import { registerCartTools } from "./cart.js";

const SUNDAY = "2030-03-03";
const MONDAY = "2030-03-04";

type Fault = "refused" | "ignored" | "lost" | "lost-after-write" | "extra-meal" | "not-json";

/** A made-up cart service and delivery, with the tools registered against them. */
function setup({ lines = [] as SiteCartLine[], oldCart = [] as SiteCartLine[], autoPicks = false, fault = undefined as Fault | undefined, token = async () => "token" } = {}) {
  let cart = lines.map((line) => ({ ...line }));
  let cartId = "cart-1";
  const calls: string[] = [];
  const orders: unknown[] = [];
  const send = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${url.split("/sdui-service")[1]}`);
    if (init.method === "GET" && fault === "not-json") return new Response("<p>made-up page</p>");
    if (init.method === "GET") return Response.json({ cart: { cart_id: cartId, shipping_date: SUNDAY, ephemeral: true, products: cart } });
    if (fault === "extra-meal") cart.push(mine("meal-late"));
    if (fault === "refused") return new Response("", { status: 422 });
    if (fault === "lost") throw new Error("timeout");
    if (fault !== "ignored") {
      const sign = init.method === "POST" ? 1 : -1;
      for (const { inventory_id, quantity } of JSON.parse(String(init.body)).products) {
        const line = cart.find((entry) => entry.inventory_id === inventory_id);
        if (line) line.quantity += sign * quantity;
        else cart.push({ inventory_id, quantity, source: "USER_ACTION" });
      }
      cart = cart.filter((line) => line.quantity > 0);
      cartId = "cart-2";
    }
    if (fault === "lost-after-write") throw new Error("timeout");
    return Response.json({});
  }) as typeof fetch;

  const day = {
    date: SUNDAY, displayDate: MONDAY, scheduled: true, canEdit: true, order: null,
    cart: oldCart.map((line) => ({ qty: line.quantity, product: { inventoryId: line.inventory_id } })),
    recommendation: autoPicks ? { meals: [{ inventoryId: "pick-1", qty: 1 }] } : null,
  };
  const api = {
    cart: new CartService(token, send),
    getUpcomingDays: async () => [day],
    getUserInfo: async () => ({}),
    createOrder: async (...args: unknown[]) => (orders.push(args), { __typename: "OrderCreation", id: "order-1" }),
  } as unknown as CookUnityAPI;

  const tools = new Map<string, (params: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>();
  registerCartTools({ registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler) } as never, api);
  const run = async (tool: string, params: Record<string, unknown> = {}) => {
    const result = await tools.get(`cookunity_${tool}`)!({ date: MONDAY, inventory_id: "meal-a", quantity: 1, ...params });
    return { error: result.isError === true, text: result.content[0]!.text };
  };
  return { run, calls, orders, held: () => cart.map((line) => [line.inventory_id, line.quantity]) };
}

const mine = (inventory_id: string, quantity = 1): SiteCartLine => ({ inventory_id, quantity, source: "USER_ACTION" });

test("add, remove and clear write the Sunday cart and re-read it under its new id", async () => {
  const { run, calls, held } = setup({ lines: [mine("meal-b")] });
  assert.equal((await run("add_to_cart", { quantity: 2 })).error, false);
  assert.equal((await run("remove_from_cart")).error, false);
  assert.deepEqual(held(), [["meal-b", 1], ["meal-a", 1]]);
  assert.equal((await run("clear_cart")).error, false);
  assert.deepEqual(held(), []);
  assert.deepEqual(calls.slice(0, 3), [`GET /view/v1/cart/${SUNDAY}`, "POST /cart/v2/cart-1/products", `GET /view/v1/cart/${SUNDAY}`]);
  assert.ok(calls.includes("DELETE /cart/v2/cart-2/products"));
});

test("a write the cart does not show is an error, never a success, and is sent once", async () => {
  for (const [fault, text] of [["refused", /refused/], ["ignored", /^Unknown result: CookUnity accepted .* Check the cart in the CookUnity app or site before trying again\.$/], ["lost", /^Unknown result/]] as const) {
    const { run, calls } = setup({ fault });
    const result = await run("add_to_cart");
    assert.equal(result.error, true, fault);
    assert.match(result.text, text);
    assert.equal(calls.filter((call) => call.startsWith("POST")).length, 1, fault);
  }
});

test("a lost reply is a success when the read back shows the change", async () => {
  const { run } = setup({ fault: "lost-after-write" });
  assert.equal((await run("add_to_cart")).error, false);
});

test("an add over auto-picks needs the explicit option", async () => {
  for (const state of [{ autoPicks: true }, { lines: [{ inventory_id: "pick-1", quantity: 1, source: "RECOMMENDATION" }] }]) {
    const { run, calls } = setup(state);
    assert.match((await run("add_to_cart")).text, /auto-picks/);
    assert.ok(calls.every((call) => call.startsWith("GET")));
    assert.equal((await run("add_to_cart", { replace_auto_picks: true })).error, false);
  }
});

test("removing more than the cart holds writes nothing", async () => {
  const { run, calls } = setup({ lines: [mine("meal-a")] });
  assert.equal((await run("remove_from_cart", { quantity: 2 })).error, true);
  assert.equal(calls.length, 1);
});

test("confirm refuses when the site's cart and the order differ, and orders the Sunday key when they match", async () => {
  const different = setup({ lines: [mine("meal-a")], oldCart: [mine("meal-b")] });
  assert.match((await different.run("confirm_order")).text, /are different/);
  assert.equal(different.orders.length, 0);
  const matching = setup({ lines: [mine("meal-a", 2)], oldCart: [mine("meal-a", 2)] });
  const placed = await matching.run("confirm_order");
  assert.equal(placed.error, false);
  assert.match(placed.text, / 2 meals locked in/);
  assert.equal((matching.orders[0] as unknown[])[0], SUNDAY);
});

test("clear is not a success while a meal that arrived meanwhile is still there", async () => {
  const { run } = setup({ lines: [mine("meal-a")], fault: "extra-meal" });
  const result = await run("clear_cart");
  assert.equal(result.error, true);
  assert.match(result.text, /still holds 1 item/);
});

test("a sign-in that fails before the write is reported as nothing sent", async () => {
  let asked = 0;
  const { run, calls } = setup({ token: async () => { if (++asked > 1) throw new Error("refresh failed"); return "token"; } });
  assert.match((await run("add_to_cart")).text, /^Error: Nothing was sent/);
  assert.equal(calls.length, 1);
});

test("a reply that is not JSON gives the status and none of its text", async () => {
  const { run } = setup({ fault: "not-json" });
  assert.equal((await run("add_to_cart")).text, "Error: CookUnity's cart reply was not JSON (HTTP 200).");
});
