const FREE_FROM_CENTS = 5000;
const STANDARD_COST_CENTS = 490;

export function shippingCost(subtotalCents) {
  return subtotalCents >= FREE_FROM_CENTS ? 0 : STANDARD_COST_CENTS;
}
