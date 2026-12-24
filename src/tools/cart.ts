import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CookUnityAPI } from "../services/api.js";
import { AddToCartSchema, RemoveFromCartSchema, ClearCartSchema, ConfirmOrderSchema } from "../schemas/index.js";
import type { AddToCartInput, RemoveFromCartInput, ClearCartInput, ConfirmOrderInput } from "../schemas/index.js";
import { handleError, toStructured, requireDelivery, mealSource } from "../services/helpers.js";
import { quantities, sameMeals, type CartChange, type SiteCart } from "../services/cart.js";

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const total = (cart: SiteCart) => cart.products.reduce((sum, line) => sum + line.quantity, 0);

/** The delivery for either of its dates, with the site's cart for it, when it can still be edited. */
async function editableCart(api: CookUnityAPI, date: string) {
  const { day, menuKey, displayDate } = requireDelivery(await api.getUpcomingDays(), date);
  if (!day.canEdit) throw new Error(`The delivery for ${displayDate} can no longer be edited.`);
  return { day, displayDate, cart: await api.cart.read(menuKey) };
}

function report(change: CartChange, done: (cart: SiteCart) => { message: string; [key: string]: unknown }) {
  if (change.status === "unknown") return refuse(`Unknown result: ${change.reason} Check the cart in the CookUnity app or site before trying again.`);
  if (change.status === "failed") return refuse(`Error: ${change.reason}`);
  const output = { success: true, ...done(change.cart) };
  return { content: [{ type: "text" as const, text: output.message }], structuredContent: toStructured(output) };
}

export function registerCartTools(server: McpServer, api: CookUnityAPI): void {
  server.registerTool(
    "cookunity_add_to_cart",
    {
      title: "Add Meal to CookUnity Cart",
      description: `Add a meal to the cart for a specific delivery date.

Args:
  - date (string, required): YYYY-MM-DD delivery date
  - inventory_id (string, required): Inventory ID from menu/search results
  - quantity (number): Portions to add, default 1 (max 10)
  - replace_auto_picks (boolean, optional): add even though auto-picks are still in place

Returns: Confirmation with the quantity the site's cart shows

Examples:
  - Add one meal: { date: "2025-02-24", inventory_id: "ABC123" }
  - Add 2 portions: { date: "2025-02-24", inventory_id: "ABC123", quantity: 2 }

Error Handling:
  - Refused when auto-picks are in place, or past the cutoff
  - "Unknown result" means check the cart in the CookUnity app or site before adding again`,
      inputSchema: AddToCartSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params: AddToCartInput) => {
      try {
        const { day, displayDate, cart } = await editableCart(api, params.date);
        const autoPicks = mealSource(day) === "auto_picks" || cart.products.some((line) => line.source === "RECOMMENDATION");
        if (autoPicks && !params.replace_auto_picks) {
          return refuse(`Not added: ${displayDate} still has CookUnity auto-picks, and what an add does to them is not known. Pass replace_auto_picks: true to add anyway.`);
        }
        const change = await api.cart.change(cart, [{ inventory_id: params.inventory_id, delta: params.quantity }], "POST");
        return report(change, (after) => ({
          date: displayDate,
          inventory_id: params.inventory_id,
          quantity: quantities(after.products).get(params.inventory_id),
          cart_total_items: total(after),
          message: `Added ${params.quantity} portion(s) for ${displayDate}. The cart now holds ${total(after)} item(s).`,
        }));
      } catch (error) {
        return handleError(error);
      }
    }
  );

  server.registerTool(
    "cookunity_remove_from_cart",
    {
      title: "Remove Meal from CookUnity Cart",
      description: `Remove a meal from the cart for a specific delivery date.

Args:
  - date (string, required): YYYY-MM-DD delivery date
  - inventory_id (string, required): Inventory ID of meal to remove
  - quantity (number): Portions to remove, default 1

Returns: Confirmation with updated quantity

Error Handling:
  - Refused when the cart holds fewer portions than asked
  - "Unknown result" means check the cart in the CookUnity app or site before removing again`,
      inputSchema: RemoveFromCartSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params: RemoveFromCartInput) => {
      try {
        const { displayDate, cart } = await editableCart(api, params.date);
        const held = quantities(cart.products).get(params.inventory_id) ?? 0;
        if (held < params.quantity) return refuse(`Not removed: the cart for ${displayDate} holds ${held} of that meal.`);
        const change = await api.cart.change(cart, [{ inventory_id: params.inventory_id, delta: -params.quantity }], "DELETE");
        return report(change, (after) => ({
          date: displayDate,
          inventory_id: params.inventory_id,
          remaining_quantity: quantities(after.products).get(params.inventory_id) ?? 0,
          message: `Removed ${params.quantity} portion(s) for ${displayDate}.`,
        }));
      } catch (error) {
        return handleError(error);
      }
    }
  );

  server.registerTool(
    "cookunity_clear_cart",
    {
      title: "Clear CookUnity Cart",
      description: `Clear all items from the cart for a specific delivery date. This removes ALL meals.

Args:
  - date (string, required): YYYY-MM-DD delivery date

Returns: Confirmation message

Error Handling:
  - Past cutoff: refused
  - "Unknown result" means check the cart in the CookUnity app or site before trying again`,
      inputSchema: ClearCartSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (params: ClearCartInput) => {
      try {
        const { displayDate, cart } = await editableCart(api, params.date);
        const done = () => ({ date: displayDate, message: `The cart for ${displayDate} is empty.` });
        const deltas = [...quantities(cart.products)].map(([inventory_id, quantity]) => ({ inventory_id, delta: -quantity }));
        if (deltas.length === 0) return report({ status: "done", cart }, done);
        const change = await api.cart.change(cart, deltas, "DELETE");
        // change() checks only the meals it removed; another can have arrived meanwhile.
        if (change.status === "done" && total(change.cart) > 0) {
          return refuse(`Error: the cart for ${displayDate} is not empty. It still holds ${total(change.cart)} item(s).`);
        }
        return report(change, done);
      } catch (error) {
        return handleError(error);
      }
    }
  );

  server.registerTool(
    "cookunity_confirm_order",
    {
      title: "Confirm CookUnity Order",
      description: `Confirm/place the order for a delivery date. Takes the current cart contents and submits them as an order.

Prerequisites:
  - Meals must be in the cart (use cookunity_add_to_cart first)
  - Must be before the cutoff (check with cookunity_list_deliveries)
  - Cart should have enough meals to meet the plan minimum (typically 6)
  - The order's meals must match the cart the CookUnity site shows, or nothing is placed

Args:
  - date (string, required): YYYY-MM-DD delivery date
  - comment (string, optional): Delivery instructions
  - tip (number, optional): Tip amount in dollars

Returns: Order confirmation with ID and payment status, or error with out-of-stock meal IDs

Important: Without confirming, cart items are NOT locked in. CookUnity will auto-fill with recommendations at cutoff instead.`,
      inputSchema: ConfirmOrderSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params: ConfirmOrderInput) => {
      try {
        // Get upcoming days to find cart contents and delivery window
        const days = await api.getUpcomingDays();
        const { day, menuKey, displayDate } = requireDelivery(days, params.date);
        if (!day.canEdit) return refuse(`The delivery for ${displayDate} can no longer be edited.`);
        const site = await api.cart.read(menuKey);
        const products = (day.cart ?? []).map((item) => ({
          qty: item.qty,
          inventoryId: item.product.inventoryId,
        }));
        if (!sameMeals(site.products, products.map((item) => ({ inventory_id: item.inventoryId, quantity: item.qty })))) {
          return refuse(`Not ordered: the cart the site shows for ${displayDate} and the order this would place are different. Confirm it in the CookUnity app.`);
        }
        if (products.length === 0) return refuse(`Cart is empty for ${displayDate}. Add meals first with cookunity_add_to_cart.`);

        // Pull delivery window from user profile, fallback to common defaults
        let start = "11:00";
        let end = "20:00";
        try {
          const userInfo = await api.getUserInfo();
          if (userInfo.deliveryDays?.length) {
            start = userInfo.deliveryDays[0].time_start ?? start;
            end = userInfo.deliveryDays[0].time_end ?? end;
          }
        } catch {
          // Fall back to defaults if user info fetch fails
        }

        const result = await api.createOrder(menuKey, start, end, products, {
          comment: params.comment,
          tip: params.tip,
        });

        if (result.__typename === "OrderCreationError") {
          const msg = result.error || "Unknown error";
          const oos = result.outOfStockIds?.length ? ` Out of stock: ${result.outOfStockIds.join(", ")}` : "";
          return { content: [{ type: "text", text: `Order failed: ${msg}${oos}` }], isError: true };
        }

        const portions = products.reduce((sum, product) => sum + product.qty, 0);
        const output = {
          success: true,
          order_id: result.id,
          delivery_date: result.deliveryDate,
          payment_status: result.paymentStatus,
          meals_confirmed: portions,
          message: `Order confirmed for ${displayDate}! ${portions} meals locked in. Order ID: ${result.id}`,
        };
        return { content: [{ type: "text", text: output.message }], structuredContent: toStructured(output) };
      } catch (error) {
        return handleError(error);
      }
    }
  );
}
