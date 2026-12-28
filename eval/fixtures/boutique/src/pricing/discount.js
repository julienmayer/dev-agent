import { isValidPercent } from "../validation/percent.js";

/** Applique une remise en pourcentage à un montant en centimes. */
export function applyDiscount(cents, percent) {
  if (!isValidPercent(percent)) throw new RangeError("pourcentage invalide");
  return cents - Math.round((cents * percent) / 100);
}
