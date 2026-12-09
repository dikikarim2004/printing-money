export function quoteExceedsBreakEven(quotedProceeds: bigint, remainingCostBasis: bigint): boolean {
  return quotedProceeds > remainingCostBasis;
}

export function exceedsEntryPriceIncrease(entryPrice: number, currentPrice: number, increasePercent: number): boolean {
  if (![entryPrice, currentPrice, increasePercent].every(Number.isFinite) || entryPrice <= 0 || currentPrice <= 0 || increasePercent <= 0) return false;
  return currentPrice > entryPrice * (1 + increasePercent / 100);
}

export function fallsBelowEntryPriceDecrease(entryPrice: number, currentPrice: number, decreasePercent: number): boolean {
  if (![entryPrice, currentPrice, decreasePercent].every(Number.isFinite) || entryPrice <= 0 || currentPrice <= 0 || decreasePercent <= 0 || decreasePercent >= 100) return false;
  return currentPrice < entryPrice * (1 - decreasePercent / 100);
}

export function addProfitMargin(costBasis: bigint, profitPercent: number): bigint {
  if (costBasis < 0n) throw new Error("Position cost basis cannot be negative");
  if (!Number.isFinite(profitPercent) || profitPercent < 0) throw new Error("Profit target must be a nonnegative finite percentage");
  const profitBasisPoints = Math.ceil(profitPercent * 100);
  if (!Number.isSafeInteger(profitBasisPoints)) throw new Error("Profit target percentage is too large");
  const denominator = 10_000n;
  const numerator = 10_000n + BigInt(profitBasisPoints);
  return (costBasis * numerator + denominator - 1n) / denominator;
}

export function newTokenAccountRentLamports(existingAccountIndices: ReadonlySet<number>, newAccountIndices: readonly number[], preBalances: readonly number[], postBalances: readonly number[]): bigint {
  let rentLamports = 0n;
  for (const index of newAccountIndices) {
    const preBalance = preBalances[index];
    const postBalance = postBalances[index];
    if (existingAccountIndices.has(index) || !Number.isSafeInteger(preBalance) || !Number.isSafeInteger(postBalance) || preBalance !== 0 || postBalance <= 0) continue;
    rentLamports += BigInt(postBalance);
  }
  return rentLamports;
}

export function remainingCostBasisAfterRealized(entryCost: bigint, realizedProceeds: bigint): bigint {
  if (entryCost < 0n) throw new Error("Position entry cost cannot be negative");
  return entryCost > realizedProceeds ? entryCost - realizedProceeds : 0n;
}

export function minimumNetSellProceeds(minimumOutput: bigint, outputFeeBps: number, transactionCosts: bigint): bigint {
  if (minimumOutput < 0n || transactionCosts < 0n) throw new Error("Sell output and transaction costs cannot be negative");
  if (!Number.isInteger(outputFeeBps) || outputFeeBps < 0 || outputFeeBps > 10000) throw new Error("Sell output fee must be between 0 and 10000 basis points");
  const fee = (minimumOutput * BigInt(outputFeeBps) + 9999n) / 10000n;
  return minimumOutput - fee - transactionCosts;
}

export function resolvePositionCostBasis(amountNative: number | null | undefined, amountSol: number): number {
  return amountNative !== null && amountNative !== undefined && amountNative > 0 ? amountNative : amountSol;
}

export function calculatePositionPnl(currentValue: number, realizedProceeds: number, costBasis: number): { amount: number; percent: number } | undefined {
  if (![currentValue, realizedProceeds, costBasis].every(Number.isFinite) || costBasis <= 0) return undefined;
  const amount = realizedProceeds + currentValue - costBasis;
  return { amount, percent: amount / costBasis * 100 };
}

export function balanceIncreasedSinceFailure(balanceAtFailure: number, currentBalance: number): boolean {
  return currentBalance > balanceAtFailure;
}

export function canRetryAfterInsufficientBalanceFailure(
  balanceAtFailure: number,
  positionSizeAtFailure: number,
  currentBalance: number,
  currentPositionSize: number
): boolean {
  return balanceIncreasedSinceFailure(balanceAtFailure, currentBalance)
    || (currentPositionSize < positionSizeAtFailure && currentBalance >= currentPositionSize);
}

export function fullPositionSellAmount(positionTokenAmount: number): number {
  if (!Number.isFinite(positionTokenAmount) || positionTokenAmount <= 0) throw new Error("Open position has no valid remaining token amount");
  return positionTokenAmount;
}