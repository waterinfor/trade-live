// Existing five-contract positions run to their exit. Only a new entry uses the new size.
export function effectiveTarget(side,held,contracts) {
  if (![-1,0,1].includes(side) || ![10,20].includes(contracts) || !Number.isFinite(held))
    throw Error('Invalid live size or direction');
  return Math.sign(held)===side && Math.abs(held)===5 ? held : side*contracts;
}
