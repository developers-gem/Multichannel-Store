import {
  ChannelType,
  calculateChannelPricing,
  resolveBaseCostAndProfit,
  roundCurrency,
  ChannelPricingBreakdown,
} from '@multichannel/shared';

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves the effective channel price breakdown for an existing mapping,
 * respecting priceModifier (PERCENTAGE or FIXED), lastPricingSnapshot,
 * shippingCharge, and post-charges VAT (vatEnabled + vatRate).
 */
export function resolveMappingPricing(params: {
  variant?: any;
  product?: any;
  mapping?: any;
  connection?: any;
  channelType?: string;
  defaultMarkupPercent?: number;
  overrideFeePercent?: number;
  preferVariantOverSnapshot?: boolean;
}): {
  pricing: ChannelPricingBreakdown;
  feePercent: number;
  fixedOffset: number;
  finalPrice: number;
  minPrice: number;
} {
  const {
    variant,
    product,
    mapping,
    connection,
    channelType,
    defaultMarkupPercent,
    overrideFeePercent,
    preferVariantOverSnapshot = false,
  } = params;
  const snapshot = mapping?.lastPricingSnapshot;
  const hasSnapshot = Boolean(
    snapshot && (typeof snapshot.basePrice === 'number' || typeof snapshot.costPrice === 'number')
  );
  const useSnapshot = !preferVariantOverSnapshot && hasSnapshot;

  const typeUpper = String(channelType || mapping?.channelType || '').toUpperCase();
  const fallbackFee =
    typeof defaultMarkupPercent === 'number'
      ? defaultMarkupPercent
      : typeUpper === ChannelType.EBAY
        ? 15
        : typeUpper === ChannelType.SHOPIFY
          ? 5
          : 10;

  const isFixedModifier =
    mapping?.priceModifier?.type === 'FIXED' && typeof mapping?.priceModifier?.value === 'number';
  const fixedOffset = isFixedModifier ? Number(mapping.priceModifier.value) : 0;

  const feePercent =
    typeof overrideFeePercent === 'number'
      ? overrideFeePercent
      : isFixedModifier
        ? 0
        : useSnapshot && typeof snapshot?.markupPercent === 'number'
          ? Number(snapshot.markupPercent)
          : mapping?.priceModifier?.type === 'PERCENTAGE' && typeof mapping?.priceModifier?.value === 'number'
            ? Number(mapping.priceModifier.value)
            : typeof snapshot?.markupPercent === 'number'
              ? Number(snapshot.markupPercent)
              : fallbackFee;

  const variantCost =
    typeof variant?.costPrice === 'number' && variant.costPrice > 0
      ? variant.costPrice
      : typeof product?.defaultCostPrice === 'number' && product.defaultCostPrice > 0
        ? product.defaultCostPrice
        : 0;
  const snapshotCost =
    typeof snapshot?.costPrice === 'number' && snapshot.costPrice > 0 ? snapshot.costPrice : 0;
  const rawCostPrice = useSnapshot
    ? (snapshotCost > 0 ? snapshotCost : variantCost)
    : (variantCost > 0 ? variantCost : snapshotCost);

  const variantRetail =
    typeof variant?.retailPrice === 'number' && variant.retailPrice > 0
      ? variant.retailPrice
      : typeof product?.defaultRetailPrice === 'number' && product.defaultRetailPrice > 0
        ? product.defaultRetailPrice
        : 0;
  const snapshotRetail =
    typeof snapshot?.basePrice === 'number' && snapshot.basePrice > 0 ? snapshot.basePrice : 0;
  const rawRetail = useSnapshot
    ? (snapshotRetail > 0 ? snapshotRetail : variantRetail)
    : (variantRetail > 0 ? variantRetail : snapshotRetail);

  const variantProfit =
    typeof variant?.profit === 'number'
      ? variant.profit
      : typeof product?.defaultProfit === 'number'
        ? product.defaultProfit
        : undefined;
  const snapshotProfit = typeof snapshot?.profit === 'number' ? snapshot.profit : undefined;
  const rawProfit = useSnapshot
    ? (snapshotProfit !== undefined ? snapshotProfit : variantProfit)
    : (variantProfit !== undefined ? variantProfit : snapshotProfit);

  const normalized = resolveBaseCostAndProfit({
    costPrice: rawCostPrice,
    profit: rawProfit,
    retailPrice: rawRetail,
  });
  const costPrice = normalized.costPrice;
  const profit = normalized.profit;
  const retailPrice = Math.max(0, roundCurrency(normalized.retailPrice + fixedOffset));

  const variantShipping =
    typeof variant?.shippingCharge === 'number' && variant.shippingCharge >= 0
      ? variant.shippingCharge
      : typeof product?.shippingCharge === 'number' && product.shippingCharge >= 0
        ? product.shippingCharge
        : undefined;
  const snapshotShipping =
    typeof snapshot?.shippingCharge === 'number' && snapshot.shippingCharge >= 0
      ? snapshot.shippingCharge
      : undefined;
  const shippingCharge = useSnapshot
    ? (snapshotShipping !== undefined ? snapshotShipping : (variantShipping ?? 0))
    : (variantShipping !== undefined ? variantShipping : (snapshotShipping ?? 0));

  const hasConnection = Boolean(connection && typeof connection === 'object');
  const vatEnabled = hasConnection
    ? Boolean(connection.config?.vatEnabled)
    : variant?.vatEnabled !== undefined
      ? Boolean(variant.vatEnabled)
      : product?.vatEnabled !== undefined
        ? Boolean(product.vatEnabled)
        : Boolean(snapshot?.vatEnabled);

  const rawStoreVat = connection?.config?.vatRate;
  const vatRate = vatEnabled
    ? hasConnection
      ? typeof rawStoreVat === 'number' && !isNaN(rawStoreVat) && rawStoreVat >= 0
        ? Math.min(100, rawStoreVat)
        : 0
      : typeof variant?.vatRate === 'number' && variant.vatRate > 0
        ? variant.vatRate
        : typeof product?.vatRate === 'number' && product.vatRate > 0
          ? product.vatRate
          : typeof snapshot?.vatRate === 'number'
            ? snapshot.vatRate
            : 0
    : 0;

  const pricing = calculateChannelPricing({
    costPrice,
    profit,
    retailPrice,
    shippingCharge,
    platformFeePercent: feePercent,
    vatEnabled,
    vatRate,
  });

  const minPrice = typeUpper === ChannelType.EBAY ? 0.99 : 0.01;
  const finalPrice = Math.max(minPrice, pricing.finalStorePrice);

  return {
    pricing: {
      ...pricing,
      basePrice: Math.max(0, rawRetail),
      finalStorePrice: finalPrice,
    },
    feePercent,
    fixedOffset,
    finalPrice,
    minPrice,
  };
}
