export const paperFeeRate = 0.0005;
export const paperSlippage = 0.0003;
export const btcUnit = 5 * 0.0001;
export const zecLots = 5;

export function paperLegs(held, target) {
  if (held === target) return [];
  if (held * target < 0) return [-held, target];
  return [Number((target - held).toPrecision(12))];
}
