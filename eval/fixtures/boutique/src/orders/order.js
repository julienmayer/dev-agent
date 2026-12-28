import { applyDiscount } from "../pricing/discount.js";
import { shippingCost } from "../pricing/shipping.js";

/** Total à payer : lignes, remise globale puis frais de port. */
export function orderTotal(lines, discountPercent = 0) {
  const subtotal = lines.reduce((sum, line) => sum + line.unitCents * line.quantity, 0);
  const discounted = applyDiscount(subtotal, discountPercent);
  return discounted + shippingCost(discounted);
}
