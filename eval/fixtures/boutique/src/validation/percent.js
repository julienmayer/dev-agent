const MAX_PERCENT = 100;

export function isValidPercent(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_PERCENT;
}
