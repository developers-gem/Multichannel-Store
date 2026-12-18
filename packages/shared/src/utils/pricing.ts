export interface ChannelPricingInput {
  costPrice?: number;
  profit?: number;
  retailPrice?: number;
  shippingCharge?: number;
  platformFeePercent?: number;
  vatEnabled?: boolean;
  vatRate?: number;
}

export interface ChannelPricingBreakdown {
  costPrice: number;
  profit: number;
  basePrice: number;
  shippingCharge: number;
  subtotalBeforeFee: number;
  platformFeePercent: number;
  platformFeeAmount: number;
  preVatTotal: number;
  vatEnabled: boolean;
  vatRate: number;
  vatAmount: number;
  finalStorePrice: number;
}

export function roundCurrency(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Normalizes Cost Price, Profit, and Base Retail Price so that uncosted/imported products
 * (where stored costPrice is 0 or missing while retailPrice > 0) place retailPrice in
 * Cost Price and default Profit to 0—preventing product prices from appearing in Profit.
 */
export function resolveBaseCostAndProfit(params: {
  costPrice?: number;
  profit?: number;
  retailPrice?: number;
}): { costPrice: number; profit: number; retailPrice: number } {
  const rawCost =
    typeof params.costPrice === 'number' && Number.isFinite(params.costPrice) && params.costPrice > 0
      ? roundCurrency(params.costPrice)
      : 0;
  const rawRetail =
    typeof params.retailPrice === 'number' && Number.isFinite(params.retailPrice) && params.retailPrice > 0
      ? roundCurrency(params.retailPrice)
      : 0;

  if (rawCost > 0) {
    const resolvedProfit =
      typeof params.profit === 'number' && Number.isFinite(params.profit) && params.profit >= 0
        ? roundCurrency(params.profit)
        : roundCurrency(Math.max(0, rawRetail - rawCost));
    const resolvedRetail = rawRetail > 0 ? rawRetail : roundCurrency(rawCost + resolvedProfit);
    return {
      costPrice: rawCost,
      profit: resolvedProfit,
      retailPrice: resolvedRetail,
    };
  }

  return {
    costPrice: rawRetail,
    profit: 0,
    retailPrice: rawRetail,
  };
}

/**
 * Synchronizes Cost Price, Profit, and Platform Retail Price bidirectionally.
 * - Editing costPrice or profit updates retailPrice = costPrice + profit
 * - Editing retailPrice updates profit = max(0, retailPrice - costPrice)
 */
export function syncPriceAndProfit(params: {
  costPrice: number;
  profit: number;
  retailPrice: number;
  changedField: 'cost' | 'profit' | 'retail';
}): { costPrice: number; profit: number; retailPrice: number } {
  const cost = Math.max(0, roundCurrency(Number(params.costPrice) || 0));
  const profitVal = Math.max(0, roundCurrency(Number(params.profit) || 0));
  const retailVal = Math.max(0, roundCurrency(Number(params.retailPrice) || 0));

  if (params.changedField === 'retail') {
    return {
      costPrice: cost,
      retailPrice: retailVal,
      profit: roundCurrency(Math.max(0, retailVal - cost)),
    };
  }

  return {
    costPrice: cost,
    profit: profitVal,
    retailPrice: roundCurrency(cost + profitVal),
  };
}

/**
 * Computes final store price using exact fee & post-charges VAT order:
 * 1. Base/Retail Price (synced with Cost Price + Profit)
 * 2. + Shipping Charge
 * 3. + Platform Fee (%) applied on (Base Price + Shipping Charge)
 * 4. + VAT (%) applied last on the full Pre-VAT Total (including product, profit, shipping, and platform fee)
 */
export function calculateChannelPricing(input: ChannelPricingInput): ChannelPricingBreakdown {
  const cost = Math.max(0, roundCurrency(Number(input.costPrice) || 0));

  const hasExplicitRetail =
    typeof input.retailPrice === 'number' && Number.isFinite(input.retailPrice);
  const hasExplicitProfit =
    typeof input.profit === 'number' && Number.isFinite(input.profit);

  const profitAmount = hasExplicitProfit
    ? Math.max(0, roundCurrency(input.profit!))
    : hasExplicitRetail
      ? roundCurrency(Math.max(0, input.retailPrice! - cost))
      : 0;

  const basePrice = hasExplicitRetail
    ? Math.max(0, roundCurrency(input.retailPrice!))
    : roundCurrency(cost + profitAmount);

  const shippingCharge = Math.max(0, roundCurrency(Number(input.shippingCharge) || 0));
  const subtotalBeforeFee = roundCurrency(basePrice + shippingCharge);
  const platformFeePercent = Math.max(0, Number(input.platformFeePercent) || 0);
  const platformFeeAmount =
    platformFeePercent > 0 ? roundCurrency(subtotalBeforeFee * (platformFeePercent / 100)) : 0;
  const preVatTotal = roundCurrency(subtotalBeforeFee + platformFeeAmount);

  const vatEnabled = Boolean(input.vatEnabled);
  const rawVatRate = Math.max(0, Number(input.vatRate) || 0);
  const vatRate = vatEnabled ? rawVatRate : 0;
  const vatAmount = vatEnabled && vatRate > 0 ? roundCurrency(preVatTotal * (vatRate / 100)) : 0;
  const finalStorePrice = roundCurrency(preVatTotal + vatAmount);

  return {
    costPrice: cost,
    profit: profitAmount,
    basePrice,
    shippingCharge,
    subtotalBeforeFee,
    platformFeePercent,
    platformFeeAmount,
    preVatTotal,
    vatEnabled,
    vatRate,
    vatAmount,
    finalStorePrice,
  };
}
