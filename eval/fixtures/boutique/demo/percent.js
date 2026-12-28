// Démonstration autonome : cette fonction homonyme n'est pas celle de la bibliothèque.
export function isValidPercent(value) {
  return value > 0 && value <= 100;
}

console.log("50 % :", isValidPercent(50));
