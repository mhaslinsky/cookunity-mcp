import { SDUI_URL } from "../constants.js";

export interface SiteCartLine {
  inventory_id: string;
  quantity: number;
  source: string;
  is_extra?: boolean;
  is_premium?: boolean;
  premium_fee?: number;
}

export interface SiteCart {
  cart_id: string;
  shipping_date: string;
  ephemeral: boolean;
  products: SiteCartLine[];
}

type Line = { inventory_id: string; quantity: number };

export type CartChange =
  | { status: "done"; cart: SiteCart }
  | { status: "failed"; reason: string }
  | { status: "unknown"; reason: string };

/** The service answered and turned the write down, so nothing changed. */
class Refused extends Error {}

export function quantities(lines: Line[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const line of lines) {
    if (line.quantity > 0) totals.set(line.inventory_id, (totals.get(line.inventory_id) ?? 0) + line.quantity);
  }
  return totals;
}

export function sameMeals(first: Line[], second: Line[]): boolean {
  const left = quantities(first);
  const right = quantities(second);
  return left.size === right.size && [...left].every(([id, quantity]) => right.get(id) === quantity);
}

/** The cart the CookUnity site shows and ships, kept by its "sdui" service. */
export class CartService {
  constructor(private token: () => Promise<string>, private send: typeof fetch = fetch) {}

  async read(menuKey: string): Promise<SiteCart> {
    const response = await this.request(`/view/v1/cart/${encodeURIComponent(menuKey)}`, "GET", await this.token());
    if (!response.ok) throw new Error(`The CookUnity cart could not be read (HTTP ${response.status}).`);
    // The parser's own message quotes the reply, which must not reach a tool result.
    const reply = (await response.json().catch(() => {
      throw new Error(`CookUnity's cart reply was not JSON (HTTP ${response.status}).`);
    })) as { cart?: Partial<SiteCart> } | null;
    const cart = reply?.cart;
    const usable = cart
      && typeof cart.cart_id === "string" && cart.cart_id !== ""
      && typeof cart.ephemeral === "boolean"
      && Array.isArray(cart.products)
      && cart.products.every((line) => typeof line?.inventory_id === "string" && Number.isInteger(line.quantity));
    if (!usable) throw new Error("CookUnity returned a cart in a shape this server does not know.");
    if (cart.shipping_date !== menuKey) throw new Error(`CookUnity returned the cart of another delivery than ${menuKey}.`);
    return cart as SiteCart;
  }

  /**
   * Adds (delta above zero) or removes meals in one write, then reads the cart to see whether it
   * shows them. `before` must be a fresh read: its cart id and quantities are what the write builds on.
   */
  async change(before: SiteCart, deltas: Array<{ inventory_id: string; delta: number }>, method: "POST" | "DELETE"): Promise<CartChange> {
    const menuKey = before.shipping_date;
    const held = quantities(before.products);
    const products = deltas.map(({ inventory_id, delta }) => ({ inventory_id, quantity: Math.abs(delta), source: "USER_ACTION" }));

    // Outside the try below: a failed token refresh sends nothing, so it is not an unclear write.
    let authorization: string;
    try {
      authorization = await this.token();
    } catch (error) {
      return { status: "failed", reason: `Nothing was sent, because the sign-in failed: ${(error as Error).message}` };
    }

    let unclear: string | null = null;
    try {
      const response = await this.request(`/cart/v2/${encodeURIComponent(before.cart_id)}/products`, method, authorization, { products });
      // A timeout status or a server error can follow a write that was already applied.
      if (response.status >= 500 || response.status === 408) unclear = `HTTP ${response.status}`;
      else if (!response.ok) throw new Refused(`CookUnity refused the change (HTTP ${response.status}).`);
    } catch (error) {
      if (error instanceof Refused) return { status: "failed", reason: error.message };
      unclear = error instanceof Error ? error.message : String(error);
    }

    let after: SiteCart;
    try {
      // The write can move the cart to a new id, so it is read by date, never by the old id.
      after = await this.read(menuKey);
    } catch (error) {
      return { status: "unknown", reason: `The change was sent, but the cart could not be read back: ${(error as Error).message}` };
    }
    const now = quantities(after.products);
    const shown = deltas.every(({ inventory_id, delta }) => (now.get(inventory_id) ?? 0) === (held.get(inventory_id) ?? 0) + delta);
    if (shown) return { status: "done", cart: after };
    // Accepted or unanswered, the write may still arrive, and calling it failed invites a second one.
    const answer = unclear ? `No clear answer to the change (${unclear})` : "CookUnity accepted the change";
    return { status: "unknown", reason: `${answer}, but the cart does not show it yet. It may still arrive.` };
  }

  private async request(path: string, method: string, authorization: string, body?: unknown): Promise<Response> {
    return this.send(`${SDUI_URL}${path}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: authorization,
        platform: "web",
        "accept-version": "1.25.0",
        "Content-Type": "application/json",
        "User-Agent": "CookUnity-MCP/1.0.0",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
}
