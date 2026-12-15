export const cleanQuantity = value => Number(value.toFixed(8));
export function validLots(quantity, step) {
  const lots = quantity / step;
  return Number.isSafeInteger(Math.round(lots)) && Math.abs(lots - Math.round(lots)) < 1e-8;
}
