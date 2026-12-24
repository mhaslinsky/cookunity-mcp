import assert from "node:assert/strict";
import { test } from "node:test";
import type { CookUnityAPI } from "../services/api.js";
import { CartService } from "../services/cart.js";
import { GetMenuSchema } from "../schemas/index.js";
import { registerDeliveryTools } from "./deliveries.js";
import { registerMenuTools } from "./menu.js";

const SUNDAY = "2030-03-03";
const MONDAY = "2030-03-04";

type Result = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: any };

const meal = (id: string, extra: Record<string, unknown>) => ({
  id, batchId: 1, name: `Made-up ${id}`, shortDescription: "", image: "", price: 10, finalPrice: 10, premiumFee: 0, sku: id, stock: 1,
  isNewMeal: false, userRating: 4, inventoryId: `inv-${id}`, meatType: "none", category: { title: "Bowls" }, chef: { firstName: "Sample", lastName: "Chef" },
  searchBy: { cuisines: [], dietTags: [], proteinTags: [], ingredients: ["search word"] },
  nutritionalFacts: { calories: "500", fat: "1", carbs: "2", sodium: "3", fiber: "4" }, ...extra,
});

function setup({ canEdit = true, cartStatus = 200, meals = [] as unknown[], oldCart = true } = {}) {
  const calls: string[] = [];
  const send = (async () => {
    calls.push("site cart");
    if (cartStatus !== 200) return new Response("", { status: cartStatus });
    const products = [{ inventory_id: "meal-site", quantity: 2, source: "USER_ACTION", premium_fee: 3 }];
    return Response.json({ cart: { cart_id: "cart-1", shipping_date: SUNDAY, ephemeral: false, products } });
  }) as typeof fetch;
  const day = {
    date: SUNDAY, displayDate: MONDAY, scheduled: true, canEdit, skip: false, order: null, cutoff: null, recommendation: null,
    cart: oldCart ? [{ qty: 1, product: { name: "Made-up old", inventoryId: "meal-old", chef_firstname: "Sample", price_incl_tax: 9 } }] : [],
  };
  const api = {
    cart: new CartService(async () => "token", send),
    getUpcomingDays: async () => [day],
    getMenu: async () => (calls.push("menu"), { categories: [], meals }),
    getMenuDetailed: async () => (calls.push("detailed menu"), { categories: [], meals }),
  } as unknown as CookUnityAPI;
  const tools = new Map<string, (params: unknown) => Promise<Result>>();
  const server = { registerTool: (name: string, _config: unknown, handler: never) => tools.set(name, handler) } as never;
  registerMenuTools(server, api);
  registerDeliveryTools(server, api);
  return { calls, run: (tool: string, params: Record<string, unknown>) => tools.get(`cookunity_${tool}`)!(params) };
}

const menuParams = (extra: Record<string, unknown>) => GetMenuSchema.parse({ date: MONDAY, response_format: "json", ...extra });

test("a detailed menu carries the new fields from one download, and a missing value has no key", async () => {
  const full = meal("full", {
    premiumFee: 0,
    nutritionalFacts: { calories: "500", fat: "1", carbs: "2", sodium: "3", fiber: "4", protein: "0", sugar: "5" },
    ingredients: [{ name: "Rice" }], allergens: [{ name: "Soy" }],
  });
  const bare = meal("bare", { premiumFee: null, nutritionalFacts: { calories: "500", fat: "1", carbs: "2", sodium: "3", fiber: "4", protein: null, sugar: " " }, ingredients: [], allergens: null });
  const partial = meal("partial", { ingredients: [{ name: "Rice" }, { name: " " }] });
  const { run, calls } = setup({ meals: [full, bare, partial] });
  const [first, second, third] = (await run("get_menu", menuParams({ include_details: true, limit: 600 }))).structuredContent.meals;
  assert.deepEqual([first.nutrition.protein, first.nutrition.sugar, first.ingredients, first.allergens, first.premium_fee], ["0", "5", ["Rice"], ["Soy"], 0]);
  for (const key of ["ingredients", "allergens", "premium_fee"]) assert.equal(key in second, false, key);
  assert.equal("protein" in second.nutrition || "sugar" in second.nutrition, false);
  assert.equal("ingredients" in third, false);
  assert.deepEqual(calls, ["detailed menu"]);
});

test("the menu without details keeps its fields and uses the plain query", async () => {
  const { run, calls } = setup({ meals: [meal("plain", {})] });
  const [row] = (await run("get_menu", menuParams({}))).structuredContent.meals;
  assert.deepEqual(Object.keys(row), ["id", "name", "description", "chef", "category", "price", "original_price", "premium_fee", "rating", "inventory_id", "batch_id", "in_stock", "stock", "is_new", "image", "nutrition", "tags", "meat_type"]);
  assert.deepEqual(row.tags.ingredients, ["search word"]);
  assert.deepEqual(calls, ["menu"]);
});

test("Markdown says unknown for a missing list and names the extra cost only above zero", async () => {
  const fees = [["free", 0], ["extra", 4], ["unpriced", null]] as const;
  const meals = fees.map(([id, premiumFee]) => meal(id, { premiumFee, nutritionalFacts: { calories: null, fat: "1", carbs: "2", sodium: "3", fiber: "4" } }));
  const { run } = setup({ meals });
  const menu = (await run("get_menu", menuParams({ include_details: true, response_format: "markdown" }))).content[0]!.text;
  assert.match(menu, /Protein: unknown \| Sugar: unknown\nIngredients: unknown\nAllergens: unknown/);
  assert.equal(menu.match(/premium\)/g)?.length, 1);
  assert.match(menu, /\+\$4\.00 premium/);
  const details = (id: string, response_format: string) => run("get_meal_details", { date: MONDAY, inventory_id: `inv-${id}`, response_format });
  const text = (await details("free", "markdown")).content[0]!.text;
  assert.match(text, /## Ingredients\nunknown\n\n## Allergens\nunknown/);
  assert.match(text, /\| Protein  \| unknown \|/);
  assert.doesNotMatch(text, /premium|No allergens|No ingredient|null/i);
  const rows = await Promise.all(fees.map(async ([id]) => (await details(id, "json")).structuredContent));
  assert.deepEqual(rows.map((row) => row.premium_fee), [0, 4, undefined]);
  for (const key of ["ingredients", "allergens", "premium_fee"]) assert.equal(key in rows[2], false, key);
  assert.equal("calories" in rows[0].nutrition, false);
});

test("get_cart shows the site's cart apart from the deliveries data", async () => {
  const { run } = setup();
  const { structuredContent, content } = await run("get_cart", { date: MONDAY, response_format: "markdown" });
  assert.deepEqual(structuredContent.items.map((item: any) => item.inventory_id), ["meal-old"]);
  assert.equal(structuredContent.total_items, 1);
  assert.deepEqual(structuredContent.site_cart, { ephemeral: false, items: [{ inventory_id: "meal-site", quantity: 2, source: "USER_ACTION", premium_fee: 3 }], total_items: 2 });
  assert.match(content[0]!.text, /from the deliveries data[\s\S]*Made-up old[\s\S]*Site cart[\s\S]*meal-site.*\+\$3\.00 premium/);
  const bare = (await setup({ oldCart: false }).run("get_cart", { date: MONDAY, response_format: "markdown" })).content[0]!.text;
  assert.match(bare, /deliveries data shows no meals[\s\S]*meal-site/);
  assert.doesNotMatch(bare, /empty/i);
});

test("a site cart that cannot be read is an error, and a locked delivery does not ask for one", async () => {
  const failed = await setup({ cartStatus: 500 }).run("get_cart", { date: MONDAY, response_format: "json" });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent, undefined);
  assert.match(failed.content[0]!.text, /could not be read/);
  const locked = setup({ canEdit: false, cartStatus: 500 });
  const result = await locked.run("get_cart", { date: MONDAY, response_format: "json" });
  assert.equal("site_cart" in result.structuredContent, false);
  assert.deepEqual(locked.calls, []);
});
