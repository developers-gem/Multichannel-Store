import {
  ChannelConnection,
  ChannelProduct,
  InventoryItem,
  InventoryMovement,
  Organization,
  ProductMapping,
} from '../database/models';
import {
  ChannelProductStatus,
  ChannelStatus,
  ChannelType,
  InventoryChangeType,
  MappingStatus,
  SyncStatus,
} from '@multichannel/shared';
import { EbayService } from '../services/ebay.service';
import { logger } from './logger';

export interface ResolveEbayStockParams {
  trackedStock: number;
  reservedStock?: number;
  itemSafetyStock?: number;
  orgSettings?: Record<string, any> | null;
  connectionConfig?: Record<string, any> | null;
  mappingMaxDisplayQty?: number | null;
  requestedStock?: number;
}

export interface ResolveEbayStockResult {
  pushQuantity: number;
  protectedAvailable: number;
  safetyBufferApplied: number;
  maxDisplayQtyApplied: number | null;
  clampedByOversell: boolean;
  clampedByDripFeed: boolean;
}

/**
 * Resolve the safe eBay push quantity respecting:
 * 1. Organization Settings (`safetyStockDefault` buffer held back from eBay & `preventOversell` clamping)
 * 2. eBay Selling-Limit Drip-Feed cap (`ebayMaxDisplayQty` / per-SKU `maxDisplayQty`, e.g., 1 or 2 units max)
 * Scoped exclusively to eBay — Shopify and Custom Store implementations remain untouched.
 */
export function resolveEbayStockAllocation(params: ResolveEbayStockParams): ResolveEbayStockResult {
  const {
    trackedStock,
    reservedStock = 0,
    itemSafetyStock = 0,
    orgSettings,
    connectionConfig,
    mappingMaxDisplayQty,
    requestedStock,
  } = params;

  const rawSafetyDefault =
    typeof orgSettings?.safetyStockDefault === 'number' && !isNaN(orgSettings.safetyStockDefault)
      ? Math.max(0, Math.floor(orgSettings.safetyStockDefault))
      : 0;
  const safetyBufferApplied = Math.max(
    Math.max(0, Math.floor(itemSafetyStock || 0)),
    rawSafetyDefault
  );

  const safeTracked = Math.max(0, Math.floor(trackedStock || 0));
  const safeReserved = Math.max(0, Math.floor(reservedStock || 0));
  const protectedAvailable = Math.max(0, safeTracked - safeReserved - safetyBufferApplied);

  const preventOversell = orgSettings?.preventOversell !== false;

  const rawMappingCap =
    typeof mappingMaxDisplayQty === 'number' && !isNaN(mappingMaxDisplayQty) && mappingMaxDisplayQty > 0
      ? Math.floor(mappingMaxDisplayQty)
      : null;
  const rawConnCap =
    typeof connectionConfig?.ebayMaxDisplayQty === 'number' &&
    !isNaN(connectionConfig.ebayMaxDisplayQty) &&
    connectionConfig.ebayMaxDisplayQty > 0
      ? Math.floor(connectionConfig.ebayMaxDisplayQty)
      : null;
  const maxDisplayQtyApplied = rawMappingCap ?? rawConnCap;

  const baseCandidate =
    requestedStock !== undefined && !isNaN(Number(requestedStock))
      ? Math.max(0, Math.floor(Number(requestedStock)))
      : protectedAvailable;

  const clampedByOversell = preventOversell && baseCandidate > protectedAvailable;
  const afterOversell = clampedByOversell ? protectedAvailable : baseCandidate;

  const clampedByDripFeed =
    maxDisplayQtyApplied !== null && maxDisplayQtyApplied > 0 && afterOversell > maxDisplayQtyApplied;
  const pushQuantity = clampedByDripFeed
    ? Math.min(afterOversell, maxDisplayQtyApplied!)
    : afterOversell;

  return {
    pushQuantity,
    protectedAvailable,
    safetyBufferApplied,
    maxDisplayQtyApplied,
    clampedByOversell,
    clampedByDripFeed,
  };
}

/**
 * Automated Background Inventory Propagation + eBay Drip-Feed Auto-Refill:
 * When an order reserves, fulfills, cancels, or reduces warehouse stock for a variant,
 * immediately push updated protected/drip-feed stock to active mapped eBay listings
 * if Organization `autoSyncInventory` is enabled (never pushes Shopify or ENDED items).
 */
export async function propagateEbayStockForVariant(params: {
  organizationId: any;
  canonicalVariantId: any;
  reason?: string;
}): Promise<void> {
  const { organizationId, canonicalVariantId, reason } = params;
  if (!organizationId || !canonicalVariantId) return;

  try {
    const org = await Organization.findById(organizationId).select('settings').lean();
    if (org?.settings?.autoSyncInventory === false) {
      return;
    }

    const invItem = await InventoryItem.findOne({
      organizationId,
      canonicalVariantId,
    }).lean();
    if (!invItem) return;

    const mappings = await ProductMapping.find({
      organizationId,
      canonicalVariantId,
      channelType: ChannelType.EBAY,
      status: MappingStatus.MAPPED,
      syncInventory: { $ne: false },
    })
      .populate('channelConnectionId')
      .populate('channelProductId');

    for (const m of mappings) {
      const conn: any = m.channelConnectionId;
      const chProd: any = m.channelProductId;
      if (
        !conn ||
        conn.status !== ChannelStatus.ACTIVE ||
        conn.syncSettings?.autoSyncInventory === false ||
        !chProd ||
        chProd.status !== ChannelProductStatus.ACTIVE
      ) {
        continue;
      }

      const sku = chProd.sku || invItem.sku;
      const listingId =
        chProd.externalListingId ||
        (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId)
          ? chProd.externalProductId
          : undefined);
      if (!sku && !listingId) continue;

      const alloc = resolveEbayStockAllocation({
        trackedStock: invItem.trackedStock,
        reservedStock: invItem.reservedStock,
        itemSafetyStock: invItem.safetyStock,
        orgSettings: org?.settings,
        connectionConfig: conn.config,
        mappingMaxDisplayQty: (m as any).ebayMaxDisplayQty ?? (m as any).lastPricingSnapshot?.maxDisplayQty ?? null,
      });

      const hasDripFeed = Boolean(alloc.maxDisplayQtyApplied && alloc.maxDisplayQtyApplied > 0);
      if (!hasDripFeed && chProd.inventoryQuantity === alloc.pushQuantity) {
        continue;
      }

      try {
        const { host, token } = await EbayService.getValidCredentials(conn);
        const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
        const targetPrice =
          typeof (m as any).lastPricingSnapshot?.finalStorePrice === 'number' &&
          (m as any).lastPricingSnapshot.finalStorePrice > 0
            ? (m as any).lastPricingSnapshot.finalStorePrice
            : chProd.price;

        const updateRes = await EbayService.updatePriceAndInventory(host, token, {
          sku,
          listingId,
          quantity: alloc.pushQuantity,
          price: targetPrice,
          marketplaceId,
          currency,
          siteId,
        });

        if (updateRes.success) {
          chProd.inventoryQuantity = alloc.pushQuantity;
          chProd.syncStatus = SyncStatus.SYNCED;
          chProd.lastSyncedAt = new Date();
          await chProd.save();

          if ((m as any).lastPricingSnapshot) {
            (m as any).lastPricingSnapshot.stock = alloc.pushQuantity;
            (m as any).lastPricingSnapshot.syncedAt = new Date();
            await m.save();
          }
          logger.info(
            `[eBay Auto-Propagation] Pushed qty ${alloc.pushQuantity} to eBay SKU ${sku} (${reason || 'order stock change'})`
          );
        }
      } catch (pushErr: any) {
        logger.warn(`[eBay Auto-Propagation] Skipped SKU ${sku}: ${pushErr.message}`);
      }
    }
  } catch (err: any) {
    logger.warn(`[eBay Auto-Propagation] Error for variant ${canonicalVariantId}: ${err.message}`);
  }
}

/**
 * Detect when live eBay listing stock dropped due to an eBay sale while drip-feed / safety buffer is active,
 * deduct the sold quantity from warehouse InventoryItem, and trigger refill up to `resolveEbayStockAllocation`.
 */
export async function reconcileEbayDripFeedSale(params: {
  organizationId: any;
  mapping: any;
  chProd: any;
  conn: any;
  liveEbayQty: number;
  orgSettings?: Record<string, any> | null;
}): Promise<{ soldDelta: number; refilledQty: number | null }> {
  const { organizationId, mapping, chProd, conn, liveEbayQty, orgSettings } = params;
  if (!mapping || !chProd || !conn || typeof liveEbayQty !== 'number' || liveEbayQty < 0) {
    return { soldDelta: 0, refilledQty: null };
  }
  if (orgSettings?.autoSyncInventory === false) {
    return { soldDelta: 0, refilledQty: null };
  }

  const prevDisplayedQty =
    typeof (mapping as any).lastPricingSnapshot?.stock === 'number'
      ? (mapping as any).lastPricingSnapshot.stock
      : chProd.inventoryQuantity;
  const maxCap =
    (mapping as any).ebayMaxDisplayQty ??
    (mapping as any).lastPricingSnapshot?.maxDisplayQty ??
    conn.config?.ebayMaxDisplayQty ??
    null;

  if (!maxCap || maxCap <= 0 || typeof prevDisplayedQty !== 'number' || liveEbayQty >= prevDisplayedQty) {
    return { soldDelta: 0, refilledQty: null };
  }

  const soldDelta = prevDisplayedQty - liveEbayQty;
  const invItem = await InventoryItem.findOne({
    organizationId,
    canonicalVariantId: mapping.canonicalVariantId,
  });
  if (!invItem) {
    return { soldDelta: 0, refilledQty: null };
  }

  const prevTracked = invItem.trackedStock;
  invItem.trackedStock = Math.max(0, prevTracked - soldDelta);
  invItem.availableToAllocate = Math.max(0, invItem.trackedStock - invItem.reservedStock - invItem.safetyStock);
  await invItem.save();

  await InventoryMovement.create({
    organizationId,
    canonicalVariantId: mapping.canonicalVariantId,
    changeType: InventoryChangeType.ORDER_FULFILLED,
    quantityChanged: -soldDelta,
    previousTrackedStock: prevTracked,
    newTrackedStock: invItem.trackedStock,
    reason: `eBay drip-feed sale detected (${prevDisplayedQty} -> ${liveEbayQty}); auto-refilling listing`,
  });

  const alloc = resolveEbayStockAllocation({
    trackedStock: invItem.trackedStock,
    reservedStock: invItem.reservedStock,
    itemSafetyStock: invItem.safetyStock,
    orgSettings,
    connectionConfig: conn.config,
    mappingMaxDisplayQty: maxCap,
  });

  return { soldDelta, refilledQty: alloc.pushQuantity };
}
