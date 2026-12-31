import { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  InventoryItem,
  InventoryAllocation,
  InventoryMovement,
  ProductVariant,
  ProductCostHistory,
  CanonicalProduct,
  ChannelConnection,
  ProductMapping,
  ChannelProduct,
  Organization,
} from '../../database/models';
import {
  InventoryChangeType,
  AllocationType,
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
  ProductStatus,
  calculateChannelPricing,
  roundCurrency,
} from '@multichannel/shared';
import { runInTransaction } from '../../database';
import { logger } from '../../utils/logger';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { escapeRegex } from '../../utils/channel-pricing';
import { resolveEbayStockAllocation } from '../../utils/ebay-stock';
import { summarizePricingForProduct, resolveDisplaySku, decodeHtmlEntities, formatCleanVariationTitle, formatVariationDisplayName, extractVariationSpecificsFromMappings } from '../../utils/listing-summary';

export class InventoryController {
  /**
   * Self-healing eBay inventory/price push (Option B):
   * 1. Attempts ReviseInventoryStatus / REST update on stored listingId.
   * 2. If eBay says Error 291 (ended), silently swaps to any already-live eBay ItemID for that SKU.
   * 3. NEVER auto-relists ended/deleted items in background or normal sync (`relistIfEnded: false`).
   *    ONLY when the user explicitly triggers "Relist & Sync" (`relistIfEnded: true`) and item wasn't
   *    manually deleted/unmapped on our platform does it call RelistFixedPriceItem (with REST fallback).
   */
  private static async updateEbayWithEndedRecovery(params: {
    host: string;
    token: string;
    conn: any;
    mappingId: any;
    channelProdId: any;
    sku: string;
    listingId?: string;
    quantity?: number;
    price?: number;
    marketplaceId: string;
    currency: string;
    siteId: string;
    channelProd?: any;
    variant?: any;
    product?: any;
    relistIfEnded?: boolean;
  }): Promise<{
    success: boolean;
    listingId?: string;
    isEnded?: boolean;
    needsRelist?: boolean;
    relisted?: boolean;
    error?: string;
  }> {
    const {
      host,
      token,
      conn,
      mappingId,
      channelProdId,
      sku,
      listingId,
      quantity,
      price,
      marketplaceId,
      currency,
      siteId,
      channelProd,
      variant,
      product,
      relistIfEnded = false,
    } = params;

    const variationSpecifics =
      channelProd?.rawPayload?.variationSpecifics ||
      channelProd?.rawPayload?.ebayItem?.variationSpecifics;

    const firstAttempt = await EbayService.updatePriceAndInventory(host, token, {
      sku,
      listingId,
      quantity,
      price,
      marketplaceId,
      currency,
      siteId,
      variationSpecifics,
    });

    if (firstAttempt.success) {
      return firstAttempt;
    }

    const wasEndedLocally = channelProd?.status === ChannelProductStatus.ENDED;
    if (!firstAttempt.isEnded && !wasEndedLocally) {
      return firstAttempt;
    }

    // 1. Always check whether this SKU is ALREADY live on eBay Seller Hub under a newer ItemID
    const replacementListingId =
      typeof EbayService.findActiveListingForEndedSku === 'function'
        ? await EbayService.findActiveListingForEndedSku(host, token, {
            sku,
            endedListingId: listingId,
            title: channelProd?.title || product?.title,
            connectionOrMarketplace: conn,
          })
        : null;

    if (replacementListingId) {
      const retryAttempt = await EbayService.updatePriceAndInventory(host, token, {
        sku,
        listingId: replacementListingId,
        quantity,
        price,
        marketplaceId,
        currency,
        siteId,
        variationSpecifics,
      });
      if (retryAttempt.success) {
        return {
          ...retryAttempt,
          listingId: replacementListingId,
        };
      }
    }

    // Never auto-relist items manually deleted or unmapped by the merchant
    const wasManuallyRemoved = Boolean(
      channelProd?.rawPayload?.platformDeletedAt ||
      channelProd?.rawPayload?.unmappedAt
    );

    // 2. Option B: ONLY relist an ended listing when explicitly triggered via "Relist & Sync"
    if (relistIfEnded && !wasManuallyRemoved) {
      let relistError = '';
      if (listingId && /^\d+$/.test(String(listingId).trim()) && typeof EbayService.relistTradingItem === 'function') {
        const relistRes = await EbayService.relistTradingItem(host, token, {
          listingId: String(listingId).trim(),
          sku,
          quantity,
          price,
          siteId,
          currency,
        });
        if (relistRes.success && relistRes.listingId) {
          return {
            success: true,
            listingId: relistRes.listingId,
            relisted: true,
          };
        }
        relistError = relistRes.error || '';
      }

      // Fallback to REST offer republish if RelistFixedPriceItem could not relist (e.g. >90 days or REST-only item)
      let republishError = '';
      if (typeof EbayService.setInventoryItem === 'function' && (product || channelProd)) {
        const images = ((product?.images && product.images.length > 0 ? product.images : channelProd?.rawPayload?.images) || [])
          .map((img: any) => (typeof img === 'string' ? img : img?.url))
          .filter((u: any) => typeof u === 'string' && u.startsWith('http'));
        const repubRes = await EbayService.setInventoryItem(host, token, sku, {
          title: product?.title || channelProd?.title || variant?.title || sku,
          description: product?.description || channelProd?.rawPayload?.description || product?.title || channelProd?.title || sku,
          quantity: Math.max(0, Number(quantity ?? 1)),
          price: Math.max(0.99, Number(price ?? 0.99)),
          images,
          brand: product?.brand || 'Generic',
          category: product?.category,
          marketplaceId,
          endedListingId: listingId,
          allowRepublishIfEnded: true,
        });
        if (repubRes.success && repubRes.listingId) {
          return {
            success: true,
            listingId: repubRes.listingId,
            relisted: true,
          };
        }
        republishError = repubRes.error || '';
      }

      const endedLabel = listingId ? `Listing "${listingId}"` : `SKU ${sku}`;
      const details = [relistError, republishError, firstAttempt.error].filter(Boolean).join(' | ');
      return {
        success: false,
        isEnded: true,
        needsRelist: true,
        error: `Could not relist ${endedLabel} (SKU ${sku}) on eBay${details ? ` (${details})` : ''}.`,
      };
    }

    // 3. Normal sync (`relistIfEnded: false`): never push or relist deleted/ended listings automatically.
    // Mark ChannelProduct ENDED while keeping ProductMapping visible in Store Inventory for optional 1-click "Relist & Sync".
    if (channelProdId) {
      await ChannelProduct.findByIdAndUpdate(channelProdId, {
        $set: {
          status: ChannelProductStatus.ENDED,
          syncStatus: SyncStatus.OUT_OF_SYNC,
        },
      });
    }
    void mappingId;

    const endedLabel = listingId ? `Listing "${listingId}"` : `SKU ${sku}`;
    const reasonDetail = firstAttempt.error ? ` (${firstAttempt.error})` : '';
    return {
      success: false,
      isEnded: true,
      needsRelist: true,
      error: `${endedLabel} (SKU ${sku}) has ended on eBay${reasonDetail} and no active replacement listing was found. Click "Relist & Sync" to relist it on eBay, or relist it in Seller Hub.`,
    };
  }

  private static enrichInventoryRecord(
    item: any,
    ctx: {
      mappings: any[];
      activeConnections: any[];
      allocations: any[];
      org: any;
      channelConnectionId?: string;
      isMultiVariant?: boolean;
    }
  ) {
    const { mappings, activeConnections, allocations, org, channelConnectionId } = ctx;
    const variant: any = item.canonicalVariantId;
    const product: any = variant?.canonicalProductId;

    const variantMappings = mappings.filter(
      (m: any) => m.canonicalVariantId?.toString() === variant?._id?.toString()
    );

    const itemAllocations = allocations.filter(
      (a: any) => a.canonicalVariantId?.toString() === variant?._id?.toString()
    );

    const trackedStock = item.trackedStock ?? 0;
    const availableToAllocate = item.availableToAllocate ?? 0;
    const lowStockThreshold = item.lowStockThreshold ?? 5;

    let healthStatus: 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK' = 'IN_STOCK';
    if (trackedStock <= 0) {
      healthStatus = 'OUT_OF_STOCK';
    } else if (availableToAllocate <= lowStockThreshold) {
      healthStatus = 'LOW_STOCK';
    }

    const retailPrice = roundCurrency(variant?.retailPrice ?? product?.defaultRetailPrice ?? 0);
    const costPrice = roundCurrency(variant?.costPrice ?? product?.defaultCostPrice ?? 0);
    const profit =
      typeof variant?.profit === 'number'
        ? roundCurrency(variant.profit)
        : typeof product?.defaultProfit === 'number'
          ? roundCurrency(product.defaultProfit)
          : roundCurrency(Math.max(0, retailPrice - costPrice));
    const shippingCharge = roundCurrency(variant?.shippingCharge ?? item.shippingCharge ?? product?.shippingCharge ?? 0);
    const vatEnabled =
      variant?.vatEnabled !== undefined ? Boolean(variant.vatEnabled) : Boolean(product?.vatEnabled);
    const vatRate = vatEnabled
      ? typeof variant?.vatRate === 'number' && variant.vatRate > 0
        ? variant.vatRate
        : typeof product?.vatRate === 'number'
          ? product.vatRate
          : 0
      : 0;
    const status = product?.status || ProductStatus.ACTIVE;

    const hasExplicitDataChanged = item.isDataChanged === true || variant?.isDataChanged === true;
    const hasUnsyncedMapping =
      variantMappings.length > 0 &&
      variantMappings.some((m: any) => {
        const chProd: any = m.channelProductId;
        return chProd?.syncStatus !== SyncStatus.SYNCED;
      });
    const isNeverSynced = variantMappings.length === 0;
    const isDataChanged = hasExplicitDataChanged || hasUnsyncedMapping;

    const channelDetails = activeConnections.map((conn: any) => {
      const m: any = variantMappings.find(
        (mapping: any) => mapping.channelConnectionId?._id?.toString() === conn._id?.toString()
      );
      const chProd: any = m?.channelProductId;
      const snapshot: any = m?.lastPricingSnapshot;
      const rawPayload: any = chProd?.rawPayload;
      const defaultFee =
        conn.channelType === ChannelType.EBAY ? 15 : conn.channelType === ChannelType.SHOPIFY ? 5 : 10;

      const previousStock =
        typeof snapshot?.stock === 'number'
          ? snapshot.stock
          : typeof chProd?.inventoryQuantity === 'number'
            ? chProd.inventoryQuantity
            : availableToAllocate;
      const previousCostPrice = roundCurrency(typeof snapshot?.costPrice === 'number' ? snapshot.costPrice : costPrice);
      const previousProfit = roundCurrency(typeof snapshot?.profit === 'number' ? snapshot.profit : profit);
      const previousBasePrice = roundCurrency(typeof snapshot?.basePrice === 'number' ? snapshot.basePrice : retailPrice);
      const previousShippingCharge = roundCurrency(
        typeof snapshot?.shippingCharge === 'number'
          ? snapshot.shippingCharge
          : typeof rawPayload?.shippingCharge === 'number'
            ? rawPayload.shippingCharge
            : shippingCharge
      );
      const previousMarkupPercent = roundCurrency(
        typeof snapshot?.markupPercent === 'number'
          ? snapshot.markupPercent
          : m?.priceModifier?.type === 'PERCENTAGE' && typeof m.priceModifier.value === 'number'
            ? m.priceModifier.value
            : typeof rawPayload?.markupPercent === 'number'
              ? rawPayload.markupPercent
              : defaultFee
      );
      const storeVatEnabled = Boolean(conn.config?.vatEnabled);
      const storeVatRate =
        storeVatEnabled && typeof conn.config?.vatRate === 'number' ? roundCurrency(conn.config.vatRate) : 0;
      const previousVatEnabled = storeVatEnabled;
      const previousVatRate = storeVatRate;
      const previousFinalStorePrice =
        typeof snapshot?.finalStorePrice === 'number'
          ? roundCurrency(snapshot.finalStorePrice)
          : typeof chProd?.price === 'number'
            ? roundCurrency(chProd.price)
            : null;

      const isEbayConn = conn.channelType === ChannelType.EBAY;
      const storeMaxDisplayQty =
        isEbayConn && typeof conn.config?.ebayMaxDisplayQty === 'number' && conn.config.ebayMaxDisplayQty > 0
          ? conn.config.ebayMaxDisplayQty
          : null;
      const mappingMaxDisplayQty =
        isEbayConn && typeof m?.ebayMaxDisplayQty === 'number' && m.ebayMaxDisplayQty > 0
          ? m.ebayMaxDisplayQty
          : null;
      const ebayStockAlloc = isEbayConn
        ? resolveEbayStockAllocation({
            trackedStock,
            reservedStock: item.reservedStock ?? 0,
            itemSafetyStock: item.safetyStock ?? 0,
            orgSettings: (org as any)?.settings,
            connectionConfig: conn.config,
            mappingMaxDisplayQty,
          })
        : null;

      return {
        connectionId: conn._id,
        name: conn.name,
        channelType: conn.channelType,
        storeVatEnabled,
        storeVatRate,
        ebayMaxDisplayQty: mappingMaxDisplayQty,
        storeMaxDisplayQty,
        ebaySafetyBuffer: ebayStockAlloc ? ebayStockAlloc.safetyBufferApplied : 0,
        ebaySafeMaxAvailable: ebayStockAlloc ? ebayStockAlloc.protectedAvailable : availableToAllocate,
        preventOversell: isEbayConn ? (org as any)?.settings?.preventOversell !== false : false,
        isMapped: !!m,
        channelProductStatus: chProd?.status || null,
        mappingStatus: m?.status || null,
        isEndedOnChannel: Boolean(chProd?.status === ChannelProductStatus.ENDED),
        syncStatus: m
          ? chProd?.status === ChannelProductStatus.ENDED
            ? 'ENDED'
            : chProd?.syncStatus || SyncStatus.SYNCED
          : 'NOT_MAPPED',
        channelPrice:
          typeof snapshot?.finalStorePrice === 'number'
            ? roundCurrency(snapshot.finalStorePrice)
            : roundCurrency(chProd?.price ?? retailPrice),
        channelStock:
          typeof snapshot?.stock === 'number'
            ? snapshot.stock
            : chProd?.inventoryQuantity ?? availableToAllocate,
        externalProductId: chProd?.externalProductId ?? null,
        externalListingId: chProd?.externalListingId || chProd?.externalProductId || null,
        externalVariantId: chProd?.externalVariantId ?? null,
        lastSyncedAt: snapshot?.syncedAt || chProd?.lastSyncedAt || m?.updatedAt || null,
        priceModifier: m?.priceModifier ?? null,
        lastPricingSnapshot: snapshot ?? null,
        previousStock,
        previousCostPrice,
        previousProfit,
        previousBasePrice,
        previousShippingCharge,
        previousMarkupPercent,
        previousVatEnabled,
        previousVatRate,
        previousFinalStorePrice,
      };
    });

    const pricingSummary = summarizePricingForProduct({
      variants: variant ? [variant] : [],
      mappings: variantMappings,
      activeConnections,
      channelConnectionId: channelConnectionId || undefined,
      fallbackDefaultPrice: retailPrice,
    });

    const isMultiVariantProduct =
      ctx.isMultiVariant !== undefined
        ? ctx.isMultiVariant
        : Number(product?.totalVariants || 1) > 1;
    const vSpecs = extractVariationSpecificsFromMappings(variantMappings);

    return {
      ...item,
      displaySku: resolveDisplaySku(variant || item),
      variantTitle: isMultiVariantProduct
        ? formatVariationDisplayName({
            parentTitle: product?.title || '',
            variationTitle: variant?.title || resolveDisplaySku(variant || item),
            variationSpecifics: vSpecs,
            sku: resolveDisplaySku(variant || item),
            isMultiVariant: true,
          })
        : formatCleanVariationTitle({
            parentTitle: product?.title || '',
            variationTitle: variant?.title || resolveDisplaySku(variant || item),
            sku: resolveDisplaySku(variant || item),
          }),
      productTitle: decodeHtmlEntities(product?.title || variant?.title || resolveDisplaySku(variant || item)),
      canonicalProductId: product?._id || variant?.canonicalProductId || null,
      brand: product?.brand || 'Generic',
      category: product?.category || 'General',
      retailPrice,
      costPrice,
      profit,
      shippingCharge,
      vatEnabled,
      vatRate,
      primaryListingId: pricingSummary.primaryListingId,
      storePrice: pricingSummary.storePrice,
      storePrices: pricingSummary.storePrices,
      status,
      healthStatus,
      isLowStock: healthStatus === 'LOW_STOCK',
      isOutOfStock: healthStatus === 'OUT_OF_STOCK',
      isDataChanged,
      isNeverSynced,
      mappings: variantMappings,
      channels: channelDetails,
      allocations: itemAllocations,
    };
  }

  // GET /api/v1/inventory - List stock items with comprehensive SKU, price, shipping, health status, and channel sync info
  static async list(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const lowStockOnly = req.query.lowStock === 'true';
      const grouped = req.query.grouped === 'true';
      const search = (req.query.search as string || '').trim();
      const channelConnectionId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();

      const storeInventoryMappingFilter = {
        $or: [
          { status: MappingStatus.MAPPED },
          { status: MappingStatus.UNMAPPED, unmappedReason: { $regex: /ended/i } },
        ],
      };

      const connQuery: any = {
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      };
      if (channelConnectionId) {
        connQuery._id = channelConnectionId;
      }

      const [activeConnections, org] = await Promise.all([
        ChannelConnection.find(connQuery).select('name channelType status lastSyncAt config').lean(),
        Organization.findById(req.tenantId).select('settings').lean(),
      ]);

      // Server-side parent product grouping mode (1 row per CanonicalProduct; multi-variation products contain nested `variants[]`)
      if (grouped) {
        const prodQuery: any = { organizationId: req.tenantId };
        if (channelConnectionId) {
          const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            channelConnectionId,
            ...storeInventoryMappingFilter,
          });
          prodQuery._id = { $in: mappedProductIds };
        }
        if (search) {
          const safeSearch = escapeRegex(search);
          const matchingVariantProdIds = await ProductVariant.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            $or: [
              { sku: { $regex: safeSearch, $options: 'i' } },
              { displaySku: { $regex: safeSearch, $options: 'i' } },
              { title: { $regex: safeSearch, $options: 'i' } },
            ],
          });
          prodQuery.$or = [
            { title: { $regex: safeSearch, $options: 'i' } },
            { masterSku: { $regex: safeSearch, $options: 'i' } },
            { displaySku: { $regex: safeSearch, $options: 'i' } },
            { brand: { $regex: safeSearch, $options: 'i' } },
            ...(matchingVariantProdIds.length > 0 ? [{ _id: { $in: matchingVariantProdIds } }] : []),
          ];
        }
        if (lowStockOnly) {
          const lowVariantIds = await InventoryItem.distinct('canonicalVariantId', {
            organizationId: req.tenantId,
            $expr: { $lte: ['$availableToAllocate', '$lowStockThreshold'] },
          });
          const lowProdIds = await ProductVariant.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            _id: { $in: lowVariantIds },
          });
          prodQuery._id = prodQuery._id
            ? { $in: lowProdIds.filter((id: any) => prodQuery._id.$in.some((x: any) => String(x) === String(id))) }
            : { $in: lowProdIds };
        }

        const total = await CanonicalProduct.countDocuments(prodQuery);
        const parentProducts = await CanonicalProduct.find(prodQuery)
          .sort({ updatedAt: -1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean();

        const parentIds = parentProducts.map((p: any) => p._id);
        const allVariants = await ProductVariant.find({
          organizationId: req.tenantId,
          canonicalProductId: { $in: parentIds },
        }).lean();

        const allVariantIds = allVariants.map((v: any) => v._id);
        const invFilter: any = {
          organizationId: req.tenantId,
          canonicalVariantId: { $in: allVariantIds },
        };
        const [allInvItems, allMappings, allAllocations] = await Promise.all([
          InventoryItem.find(invFilter).lean(),
          ProductMapping.find({
            organizationId: req.tenantId,
            canonicalVariantId: { $in: allVariantIds },
            ...storeInventoryMappingFilter,
            ...(channelConnectionId ? { channelConnectionId } : {}),
          })
            .populate('channelConnectionId', 'name channelType status config')
            .populate('channelProductId', 'status externalProductId externalVariantId externalListingId sku title price inventoryQuantity syncStatus lastSyncedAt rawPayload')
            .lean(),
          InventoryAllocation.find({
            organizationId: req.tenantId,
            canonicalVariantId: { $in: allVariantIds },
            ...(channelConnectionId ? { channelConnectionId } : {}),
          })
            .populate('channelConnectionId', 'name channelType')
            .lean(),
        ]);

        const groupedRows = parentProducts.map((prod: any) => {
          const prodVars = allVariants.filter(
            (v: any) => String(v.canonicalProductId) === String(prod._id)
          );
          const prodMappings = allMappings.filter(
            (m: any) => String(m.canonicalProductId) === String(prod._id)
          );

          const hydratedVariants = prodVars.map((v: any) => {
            const rawInv = allInvItems.find(
              (inv: any) => String(inv.canonicalVariantId) === String(v._id)
            ) || {
              _id: `virtual-${String(v._id)}`,
              organizationId: prod.organizationId,
              canonicalVariantId: v._id,
              sku: v.sku,
              trackedStock: 0,
              reservedStock: 0,
              safetyStock: 0,
              availableToAllocate: 0,
              lowStockThreshold: 5,
            };
            return InventoryController.enrichInventoryRecord(
              { ...rawInv, canonicalVariantId: { ...v, canonicalProductId: prod } },
              { mappings: prodMappings, activeConnections, allocations: allAllocations, org, channelConnectionId, isMultiVariant: prodVars.length > 1 }
            );
          });

          const totalTrackedStock = hydratedVariants.reduce((sum, v) => sum + (v.trackedStock || 0), 0);
          const totalAvailableToAllocate = hydratedVariants.reduce((sum, v) => sum + (v.availableToAllocate || 0), 0);
          const anyOutOfStock = hydratedVariants.some((v) => v.healthStatus === 'OUT_OF_STOCK');
          const allOutOfStock = hydratedVariants.length > 0 && hydratedVariants.every((v) => v.healthStatus === 'OUT_OF_STOCK');
          const anyLowStock = hydratedVariants.some((v) => v.healthStatus === 'LOW_STOCK');
          const healthStatus = allOutOfStock ? 'OUT_OF_STOCK' : (anyLowStock || anyOutOfStock ? 'LOW_STOCK' : 'IN_STOCK');
          const isDataChanged = hydratedVariants.some((v) => v.isDataChanged);

          const pricingSummary = summarizePricingForProduct({
            variants: prodVars,
            mappings: prodMappings,
            activeConnections,
            channelConnectionId: channelConnectionId || undefined,
            fallbackDefaultPrice: prod.defaultRetailPrice ?? hydratedVariants[0]?.retailPrice ?? 0,
          });

          const firstVar = hydratedVariants[0];
          const mergedChannels = (firstVar?.channels || []).map((baseCh: any) => {
            const matchingVariantChannels = hydratedVariants
              .map((hv: any) =>
                (hv.channels || []).find(
                  (c: any) => String(c.connectionId) === String(baseCh.connectionId)
                )
              )
              .filter(Boolean);
            const mappedEntry = matchingVariantChannels.find((c: any) => c.isMapped);
            const representative = mappedEntry || baseCh;
            return {
              ...representative,
              isMapped: Boolean(mappedEntry),
              isEndedOnChannel:
                matchingVariantChannels.length > 0 &&
                matchingVariantChannels.every((c: any) => c.isEndedOnChannel),
            };
          });
          return {
            _id: prod._id,
            canonicalProductId: prod._id,
            title: decodeHtmlEntities(prod.title || ''),
            productTitle: decodeHtmlEntities(prod.title || ''),
            masterSku: prod.masterSku,
            displaySku: resolveDisplaySku(prod),
            sku: resolveDisplaySku(prod),
            brand: prod.brand || 'Generic',
            category: prod.category || 'General',
            status: prod.status || ProductStatus.ACTIVE,
            totalVariants: hydratedVariants.length || prod.totalVariants || 1,
            trackedStock: totalTrackedStock,
            availableToAllocate: totalAvailableToAllocate,
            totalTrackedStock,
            totalAvailableToAllocate,
            healthStatus,
            isLowStock: healthStatus === 'LOW_STOCK',
            isOutOfStock: healthStatus === 'OUT_OF_STOCK',
            isDataChanged,
            shippingCharge: roundCurrency(prod.shippingCharge ?? firstVar?.shippingCharge ?? 0),
            defaultCostPrice: roundCurrency(prod.defaultCostPrice ?? firstVar?.costPrice ?? 0),
            defaultProfit: roundCurrency(prod.defaultProfit ?? firstVar?.profit ?? 0),
            retailPrice: roundCurrency(prod.defaultRetailPrice ?? firstVar?.retailPrice ?? 0),
            costPrice: roundCurrency(prod.defaultCostPrice ?? firstVar?.costPrice ?? 0),
            profit: roundCurrency(prod.defaultProfit ?? firstVar?.profit ?? 0),
            defaultPriceMin: pricingSummary.defaultPriceMin,
            defaultPriceMax: pricingSummary.defaultPriceMax,
            storePrice: pricingSummary.storePrice,
            storePriceMin: pricingSummary.storePriceMin,
            storePriceMax: pricingSummary.storePriceMax,
            storePrices: pricingSummary.storePrices,
            primaryListingId: pricingSummary.primaryListingId,
            channels: mergedChannels,
            variants: hydratedVariants,
          };
        });

        return res.json({
          success: true,
          data: groupedRows,
          grouped: true,
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
          },
        });
      }

      const query: any = { organizationId: req.tenantId };
      if (channelConnectionId) {
        const mappedVariantIds = await ProductMapping.distinct('canonicalVariantId', {
          organizationId: req.tenantId,
          channelConnectionId,
          ...storeInventoryMappingFilter,
        });
        query.canonicalVariantId = { $in: mappedVariantIds };
      }
      if (lowStockOnly) {
        query.$expr = { $lte: ['$availableToAllocate', '$lowStockThreshold'] };
      }
      if (search) {
        const safeSearch = escapeRegex(search);
        const matchingDisplayVariantIds = await ProductVariant.distinct('_id', {
          organizationId: req.tenantId,
          $or: [
            { sku: { $regex: safeSearch, $options: 'i' } },
            { displaySku: { $regex: safeSearch, $options: 'i' } },
            { title: { $regex: safeSearch, $options: 'i' } },
          ],
        });
        query.$or = [
          { sku: { $regex: safeSearch, $options: 'i' } },
          ...(matchingDisplayVariantIds.length > 0 ? [{ canonicalVariantId: { $in: matchingDisplayVariantIds } }] : []),
        ];
      }

      const total = await InventoryItem.countDocuments(query);
      const items = await InventoryItem.find(query)
        .populate({
          path: 'canonicalVariantId',
          select: 'title sku displaySku costPrice profit retailPrice shippingCharge vatEnabled vatRate isDataChanged lastSyncedAt canonicalProductId options barcode weight weightUnit',
          populate: {
            path: 'canonicalProductId',
            select: 'title brand masterSku displaySku status category shippingCharge defaultRetailPrice defaultCostPrice defaultProfit vatEnabled vatRate',
          },
        })
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      const variantIds = items.map((i) => i.canonicalVariantId?._id).filter(Boolean);

      const mappingsQuery: any = {
        organizationId: req.tenantId,
        canonicalVariantId: { $in: variantIds },
        ...storeInventoryMappingFilter,
      };
      if (channelConnectionId) {
        mappingsQuery.channelConnectionId = channelConnectionId;
      }
      const allocQuery: any = {
        organizationId: req.tenantId,
        canonicalVariantId: { $in: variantIds },
      };
      if (channelConnectionId) {
        allocQuery.channelConnectionId = channelConnectionId;
      }

      const [mappings, allocations] = await Promise.all([
        ProductMapping.find(mappingsQuery)
          .populate('channelConnectionId', 'name channelType status config')
          .populate('channelProductId', 'status externalProductId externalVariantId externalListingId sku title price inventoryQuantity syncStatus lastSyncedAt rawPayload')
          .lean(),
        InventoryAllocation.find(allocQuery)
          .populate('channelConnectionId', 'name channelType')
          .lean(),
      ]);

      const enrichedItems = items.map((item: any) =>
        InventoryController.enrichInventoryRecord(item, {
          mappings,
          activeConnections,
          allocations,
          org,
          channelConnectionId,
        })
      );

      return res.json({
        success: true,
        data: enrichedItems,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      logger.error('Failed to list inventory items:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list inventory items' },
      });
    }
  }

  // POST /api/v1/inventory/:variantId/adjust - Atomically adjust inventory, prices, shipping, and status with audit movement logging
  static async adjust(req: Request, res: Response) {
    try {
      const { variantId } = req.params;
      const {
        trackedStock,
        safetyStock,
        retailPrice,
        costPrice,
        profit,
        shippingCharge,
        vatEnabled,
        vatRate,
        status,
        reason = 'Inventory & details update',
        channelConnectionId,
        storeOnly,
        updateMasterCatalog,
      } = req.body;

      const preserveMasterCatalog = storeOnly === true || updateMasterCatalog === false;

      const item = await InventoryItem.findOne({
        organizationId: req.tenantId,
        canonicalVariantId: variantId,
      });

      if (!item) {
        return res.status(404).json({
          success: false,
          error: { message: 'Inventory item not found' },
        });
      }

      const variant = await ProductVariant.findOne({
        _id: variantId,
        organizationId: req.tenantId,
      });

      const previousStock = item.trackedStock;
      const newStock = trackedStock !== undefined ? Number(trackedStock) : previousStock;
      const targetChannelStock = Math.max(0, newStock);
      const quantityChanged = newStock - previousStock;

      if (!preserveMasterCatalog) {
        // Update inventory item
        item.trackedStock = newStock;
        if (safetyStock !== undefined) {
          item.safetyStock = Number(safetyStock);
        }
        if (shippingCharge !== undefined) {
          item.shippingCharge = Number(shippingCharge);
        }
        item.availableToAllocate = Math.max(0, item.trackedStock - item.reservedStock - item.safetyStock);
        item.isDataChanged = true; // Mark data changed so "Data Changed - Sync Again" button is shown!
        item.version += 1;
        await item.save();

        // Update variant if price, profit, shipping, or VAT changed
        if (variant) {
          const previousCost = Number(variant.costPrice || 0);
          if (costPrice !== undefined) {
            variant.costPrice = Number(costPrice);
          }
          if (retailPrice !== undefined) {
            variant.retailPrice = Number(retailPrice);
          }
          if (profit !== undefined) {
            variant.profit = roundCurrency(Math.max(0, Number(profit)));
          } else if (retailPrice !== undefined || costPrice !== undefined) {
            variant.profit = roundCurrency(Math.max(0, (variant.retailPrice || 0) - (variant.costPrice || 0)));
          }
          if (shippingCharge !== undefined) {
            variant.shippingCharge = Number(shippingCharge);
          }
          if (vatEnabled !== undefined) {
            variant.vatEnabled = Boolean(vatEnabled);
            if (!variant.vatEnabled && vatRate === undefined) {
              variant.vatRate = 0;
            }
          }
          if (vatRate !== undefined) {
            variant.vatRate = variant.vatEnabled ? roundCurrency(Math.min(100, Math.max(0, Number(vatRate)))) : 0;
          }
          variant.isDataChanged = true;
          await variant.save();

          if (costPrice !== undefined && Math.abs(Number(costPrice) - previousCost) > 0.001) {
            await ProductCostHistory.create({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              costPrice: Number(costPrice),
              effectiveFrom: new Date(),
              reason: reason || 'Updated via inventory adjustment',
            });
          }

          // Also update canonical product default prices, VAT, and status if changed
          if (variant.canonicalProductId) {
            const updateProduct: any = {};
            if (retailPrice !== undefined) updateProduct.defaultRetailPrice = Number(retailPrice);
            if (costPrice !== undefined) updateProduct.defaultCostPrice = Number(costPrice);
            if (profit !== undefined || retailPrice !== undefined || costPrice !== undefined) {
              updateProduct.defaultProfit = variant.profit;
            }
            if (shippingCharge !== undefined) updateProduct.shippingCharge = Number(shippingCharge);
            if (vatEnabled !== undefined) {
              updateProduct.vatEnabled = variant.vatEnabled;
              if (!variant.vatEnabled && vatRate === undefined) {
                updateProduct.vatRate = 0;
              }
            }
            if (vatRate !== undefined) {
              updateProduct.vatRate = variant.vatRate;
            }
            if (status) updateProduct.status = status;

            if (Object.keys(updateProduct).length > 0) {
              await CanonicalProduct.findByIdAndUpdate(variant.canonicalProductId, {
                $set: updateProduct,
              });
            }
          }
        }

        // Create immutable movement entry
        await InventoryMovement.create({
          organizationId: req.tenantId,
          canonicalVariantId: item.canonicalVariantId,
          changeType: InventoryChangeType.MANUAL_ADJUSTMENT,
          quantityChanged,
          previousTrackedStock: previousStock,
          newTrackedStock: newStock,
          reason: reason || 'Manual stock and details adjustment',
          performedBy: req.user?.userId,
        });

        logger.info(
          `Inventory & details updated for SKU ${item.sku}: stock ${previousStock} -> ${newStock}, retailPrice: ${retailPrice}, reason: ${reason}`
        );
      }

      // Automatically propagate stock and price adjustments to mapped channels (eBay, Shopify)
      try {
        const propQuery: any = {
          organizationId: req.tenantId,
          canonicalVariantId: item.canonicalVariantId,
          status: MappingStatus.MAPPED,
        };
        if (channelConnectionId) {
          propQuery.channelConnectionId = channelConnectionId;
        }
        const mappings = await ProductMapping.find(propQuery)
          .populate('channelConnectionId')
          .populate('channelProductId')
          .lean();

        const allMappingsCount = await ProductMapping.countDocuments({
          organizationId: req.tenantId,
          canonicalVariantId: item.canonicalVariantId,
          status: MappingStatus.MAPPED,
        });
        let propagatedSuccessCount = 0;
        let propagatedFailCount = 0;
        const orgForAdjust: any = await Organization.findById(req.tenantId).select('settings').lean();

        for (const m of mappings) {
          const conn: any = m.channelConnectionId;
          const chProd: any = m.channelProductId;
          if (!conn || conn.status !== ChannelStatus.ACTIVE || !chProd || chProd.status === ChannelProductStatus.ENDED) continue;

          const baseRetail = retailPrice !== undefined ? Number(retailPrice) : (variant?.retailPrice || chProd?.price || 0);
          const effectiveShip = shippingCharge !== undefined ? Number(shippingCharge) : (variant?.shippingCharge ?? item.shippingCharge ?? 0);
          const effectiveVatEnabled = Boolean(conn.config?.vatEnabled);
          const effectiveVatRate = effectiveVatEnabled && typeof conn.config?.vatRate === 'number'
            ? Math.min(100, Math.max(0, conn.config.vatRate))
            : 0;

          const defaultFee = conn.channelType === ChannelType.EBAY
            ? 15
            : (conn.channelType === ChannelType.SHOPIFY ? 5 : 10);
          const isFixedModifier = m.priceModifier?.type === 'FIXED' && typeof m.priceModifier.value === 'number';
          const adjustFeePct = isFixedModifier
            ? 0
            : (m.priceModifier?.type === 'PERCENTAGE' && typeof m.priceModifier.value === 'number'
              ? m.priceModifier.value
              : (typeof (m as any).lastPricingSnapshot?.markupPercent === 'number'
                ? (m as any).lastPricingSnapshot.markupPercent
                : defaultFee));

          const resolvedCost = costPrice !== undefined ? Number(costPrice) : (variant?.costPrice ?? 0);
          const resolvedProfit = profit !== undefined
            ? Number(profit)
            : (variant?.profit ?? Math.max(0, baseRetail - resolvedCost));
          const resolvedStockForStore = preserveMasterCatalog ? targetChannelStock : item.availableToAllocate;
          let finalPrice: number;
          let adjustPricingSnapshot: any = null;
          if (isFixedModifier) {
            const preVatFixed = Math.max(0, baseRetail + effectiveShip + m.priceModifier!.value);
            finalPrice = effectiveVatEnabled && effectiveVatRate > 0
              ? roundCurrency(preVatFixed * (1 + effectiveVatRate / 100))
              : roundCurrency(preVatFixed);
            adjustPricingSnapshot = {
              costPrice: resolvedCost,
              profit: resolvedProfit,
              basePrice: baseRetail,
              shippingCharge: effectiveShip,
              markupPercent: 0,
              vatEnabled: effectiveVatEnabled,
              vatRate: effectiveVatRate,
              finalStorePrice: finalPrice,
              stock: resolvedStockForStore,
              syncedAt: new Date(),
            };
          } else {
            const computed = calculateChannelPricing({
              costPrice: resolvedCost,
              profit: resolvedProfit,
              retailPrice: baseRetail,
              shippingCharge: effectiveShip,
              platformFeePercent: adjustFeePct,
              vatEnabled: effectiveVatEnabled,
              vatRate: effectiveVatRate,
            });
            finalPrice = computed.finalStorePrice;
            adjustPricingSnapshot = {
              costPrice: computed.costPrice,
              profit: computed.profit,
              basePrice: computed.basePrice,
              shippingCharge: computed.shippingCharge,
              markupPercent: adjustFeePct,
              vatEnabled: computed.vatEnabled,
              vatRate: computed.vatRate,
              finalStorePrice: conn.channelType === ChannelType.EBAY ? Math.max(0.99, finalPrice) : finalPrice,
              stock: resolvedStockForStore,
              syncedAt: new Date(),
            };
          }

          if (conn.channelType === ChannelType.EBAY && chProd?.sku) {
            try {
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
              const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
              const ebayAdjustAlloc = resolveEbayStockAllocation({
                trackedStock: item.trackedStock,
                reservedStock: item.reservedStock,
                itemSafetyStock: item.safetyStock,
                orgSettings: orgForAdjust?.settings,
                connectionConfig: conn.config,
                mappingMaxDisplayQty: (m as any).ebayMaxDisplayQty ?? null,
                requestedStock: preserveMasterCatalog ? targetChannelStock : undefined,
              });
              const ebayTargetQty = m.syncInventory !== false ? ebayAdjustAlloc.pushQuantity : chProd.inventoryQuantity;
              const updateResult = await InventoryController.updateEbayWithEndedRecovery({
                host,
                token,
                conn,
                mappingId: m._id,
                channelProdId: chProd._id,
                sku: chProd.sku,
                listingId: existingListingId,
                quantity: ebayTargetQty,
                price: m.syncPrice !== false ? Math.max(0.99, finalPrice) : chProd.price,
                marketplaceId,
                currency,
                siteId,
                channelProd: chProd,
                variant,
                relistIfEnded: false,
              });
              if (updateResult.success) {
                propagatedSuccessCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, {
                  $set: {
                    status: ChannelProductStatus.ACTIVE,
                    ...(m.syncInventory !== false ? { inventoryQuantity: ebayTargetQty } : {}),
                    ...(m.syncPrice !== false ? { price: Math.max(0.99, finalPrice) } : {}),
                    syncStatus: SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                    ...(updateResult.listingId ? { externalProductId: updateResult.listingId, externalListingId: updateResult.listingId } : {}),
                  },
                });
                await ProductMapping.findByIdAndUpdate(m._id, {
                  $set: {
                    status: MappingStatus.MAPPED,
                    lastPricingSnapshot: {
                      ...adjustPricingSnapshot,
                      markupPercent: adjustFeePct,
                      stock: m.syncInventory !== false ? ebayTargetQty : chProd.inventoryQuantity,
                      finalStorePrice: m.syncPrice !== false ? Math.max(0.99, finalPrice) : chProd.price,
                    },
                  },
                  $unset: { unmappedAt: 1, unmappedReason: 1 },
                });
                logger.info(`Auto-propagated inventory & price to eBay for SKU ${chProd.sku} (stock: ${ebayTargetQty}, price: ${finalPrice})`);
              } else {
                propagatedFailCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, {
                  $set: {
                    syncStatus: SyncStatus.OUT_OF_SYNC,
                    ...(updateResult.isEnded ? { status: ChannelProductStatus.ENDED } : {}),
                  },
                });
                logger.warn(`Auto-sync to eBay returned failure for SKU ${chProd.sku}: ${updateResult.error}`);
              }
            } catch (ebayErr: any) {
              propagatedFailCount++;
              await ChannelProduct.findByIdAndUpdate(chProd._id, { $set: { syncStatus: SyncStatus.OUT_OF_SYNC } }).catch(() => {});
              logger.warn(`Failed to auto-sync inventory to eBay for SKU ${chProd.sku}: ${ebayErr.message}`);
            }
          } else if (conn.channelType === ChannelType.SHOPIFY && chProd) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              let invItemId = chProd.rawPayload?.variant?.inventory_item_id;
              if (m.syncInventory !== false && !invItemId && chProd.externalVariantId) {
                invItemId = await ShopifyService.getVariantInventoryItemId(domain, token, chProd.externalVariantId);
              }
              let invOk = m.syncInventory === false;
              let priceOk = m.syncPrice === false;
              if (m.syncInventory !== false) {
                invOk = invItemId
                  ? await ShopifyService.setInventoryLevel(domain, token, String(invItemId), resolvedStockForStore)
                  : false;
              }
              if (m.syncPrice !== false && chProd.externalVariantId) {
                priceOk = await ShopifyService.updateVariantPrice(domain, token, chProd.externalVariantId, finalPrice);
              }
              if (invOk && priceOk) {
                propagatedSuccessCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, {
                  $set: {
                    ...(m.syncInventory !== false ? { inventoryQuantity: resolvedStockForStore } : {}),
                    ...(m.syncPrice !== false ? { price: finalPrice } : {}),
                    syncStatus: SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                  },
                });
                await ProductMapping.findByIdAndUpdate(m._id, {
                  $set: {
                    lastPricingSnapshot: {
                      ...adjustPricingSnapshot,
                      markupPercent: adjustFeePct,
                      stock: m.syncInventory !== false ? resolvedStockForStore : chProd.inventoryQuantity,
                      finalStorePrice: m.syncPrice !== false ? finalPrice : chProd.price,
                    },
                  },
                });
                logger.info(`Auto-propagated inventory & price to Shopify for SKU ${chProd.sku}`);
              } else {
                propagatedFailCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, { $set: { syncStatus: SyncStatus.OUT_OF_SYNC } });
                logger.warn(`Auto-sync to Shopify partially failed for SKU ${chProd.sku}`);
              }
            } catch (shErr: any) {
              propagatedFailCount++;
              await ChannelProduct.findByIdAndUpdate(chProd._id, { $set: { syncStatus: SyncStatus.OUT_OF_SYNC } }).catch(() => {});
              logger.warn(`Failed to auto-sync inventory to Shopify for SKU ${chProd.sku}: ${shErr.message}`);
            }
          } else if (conn.channelType === ChannelType.CUSTOM_STORE && chProd) {
            propagatedSuccessCount++;
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                ...(m.syncInventory !== false ? { inventoryQuantity: resolvedStockForStore } : {}),
                ...(m.syncPrice !== false ? { price: finalPrice } : {}),
                syncStatus: SyncStatus.SYNCED,
                lastSyncedAt: new Date(),
              },
            });
            await ProductMapping.findByIdAndUpdate(m._id, {
              $set: {
                lastPricingSnapshot: {
                  ...adjustPricingSnapshot,
                  markupPercent: adjustFeePct,
                  stock: m.syncInventory !== false ? resolvedStockForStore : chProd.inventoryQuantity,
                  finalStorePrice: m.syncPrice !== false ? finalPrice : chProd.price,
                },
              },
            });
          }
        }

        if (propagatedFailCount === 0 && propagatedSuccessCount > 0 && propagatedSuccessCount >= allMappingsCount) {
          item.isDataChanged = false;
          item.lastSyncedAt = new Date();
          await item.save();
          if (variant) {
            variant.isDataChanged = false;
            variant.lastSyncedAt = new Date();
            await variant.save();
          }
        }
      } catch (propErr: any) {
        logger.error(`Error propagating inventory adjustment to channels: ${propErr.message}`);
      }

      return res.json({
        success: true,
        data: item,
      });
    } catch (error: any) {
      logger.error('Failed to adjust inventory:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to adjust inventory' },
      });
    }
  }

  // POST /api/v1/inventory/:variantId/sync-channels - Push updated inventory, retail price, and custom eBay price to channels
  static async syncChannels(req: Request, res: Response) {
    try {
      const { variantId } = req.params;
      const { channels = [] } = req.body;

      const item = await InventoryItem.findOne({
        organizationId: req.tenantId,
        canonicalVariantId: variantId,
      });

      const variant = await ProductVariant.findOne({
        organizationId: req.tenantId,
        _id: variantId,
      });

      if (!item || !variant) {
        return res.status(404).json({
          success: false,
          error: { message: 'Variant or Inventory item not found' },
        });
      }

      const canonicalProduct = await CanonicalProduct.findById(variant.canonicalProductId);
      const results: any[] = [];

      const orgForSync: any = await Organization.findById(req.tenantId).select('settings').lean();

      for (const ch of channels) {
        const {
          channelConnectionId,
          stock,
          price,
          basePrice,
          costPrice,
          profit,
          shippingCharge,
          markupPercent,
          finalStorePrice,
          ebayMarkupPercent,
          vatEnabled,
          vatRate,
          updateMasterCatalog,
          relistIfEnded,
          maxDisplayQty,
          ebayMaxDisplayQty,
        } = ch;
        const conn = await ChannelConnection.findOne({
          _id: channelConnectionId,
          organizationId: req.tenantId,
        });
        if (!conn) continue;

        const existingMappingForFee: any = await ProductMapping.findOne({
          organizationId: req.tenantId,
          canonicalVariantId: variant._id,
          channelConnectionId: conn._id,
        })
          .sort({ status: 1, updatedAt: -1 })
          .select('priceModifier lastPricingSnapshot ebayMaxDisplayQty')
          .lean();
        const priorSnapshot = existingMappingForFee?.lastPricingSnapshot;

        // 1. Preserve Platform Master stock & pricing:
        // Inventory sync pushes ONLY stock and final calculated price to the targeted store(s),
        // keeping our platform's original InventoryItem, ProductVariant, and CanonicalProduct untouched.
        const requestedChannelStock = stock !== undefined && !isNaN(Number(stock))
          ? Math.max(0, Number(stock))
          : item.availableToAllocate;
        const platformStockUpdated = false;
        const shouldUpdateMaster = false;
        void updateMasterCatalog;
        if (shouldUpdateMaster) {
          // Master Catalog updates are strictly disabled during Inventory channel sync.
        }

        // 3. Compute final store price to push (per-channel request -> store's prior snapshot -> variant/product defaults)
        const currentCost = costPrice !== undefined
          ? Number(costPrice)
          : (typeof priorSnapshot?.costPrice === 'number' ? priorSnapshot.costPrice : (variant.costPrice || 0));
        const currentBase = basePrice !== undefined
          ? Number(basePrice)
          : (typeof priorSnapshot?.basePrice === 'number' ? priorSnapshot.basePrice : (variant.retailPrice || 0));
        const currentProfit = profit !== undefined
          ? Number(profit)
          : (typeof priorSnapshot?.profit === 'number'
            ? priorSnapshot.profit
            : (basePrice !== undefined || costPrice !== undefined
              ? Math.max(0, currentBase - currentCost)
              : (variant.profit ?? Math.max(0, currentBase - currentCost))));
        const currentShip = shippingCharge !== undefined
          ? Number(shippingCharge)
          : (typeof priorSnapshot?.shippingCharge === 'number' ? priorSnapshot.shippingCharge : (variant.shippingCharge || 0));
        const savedFeePercent = typeof priorSnapshot?.markupPercent === 'number'
          ? priorSnapshot.markupPercent
          : (existingMappingForFee?.priceModifier?.type === 'PERCENTAGE' && typeof existingMappingForFee.priceModifier.value === 'number'
            ? existingMappingForFee.priceModifier.value
            : undefined);
        const currentFee = Number(
          markupPercent !== undefined
            ? markupPercent
            : (ebayMarkupPercent !== undefined
              ? ebayMarkupPercent
              : (savedFeePercent !== undefined
                ? savedFeePercent
                : (conn.channelType === ChannelType.EBAY ? 15 : (conn.channelType === ChannelType.SHOPIFY ? 5 : 10))))
        );
        const currentVatEnabled = Boolean(conn.config?.vatEnabled);
        const currentVatRate = currentVatEnabled && typeof conn.config?.vatRate === 'number'
          ? Math.min(100, Math.max(0, conn.config.vatRate))
          : 0;
        const pricing = calculateChannelPricing({
          costPrice: currentCost,
          profit: currentProfit,
          retailPrice: currentBase,
          shippingCharge: currentShip,
          platformFeePercent: currentFee,
          vatEnabled: currentVatEnabled,
          vatRate: currentVatRate,
        });
        const targetPrice = finalStorePrice !== undefined && Number(finalStorePrice) > 0
          ? Number(finalStorePrice)
          : (price !== undefined && Number(price) > 0
              ? Number(price)
              : pricing.finalStorePrice);

        // Use requested channel stock as the target stock for this channel storefront push
        const targetStock = requestedChannelStock;
        const channelSnapshot = {
          costPrice: pricing.costPrice,
          profit: pricing.profit,
          basePrice: pricing.basePrice,
          shippingCharge: pricing.shippingCharge,
          markupPercent: currentFee,
          vatEnabled: currentVatEnabled,
          vatRate: currentVatRate,
          finalStorePrice: targetPrice,
          stock: targetStock,
          syncedAt: new Date(),
        };

        // SHOPIFY SYNC
        if (conn.channelType === ChannelType.SHOPIFY) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);
            let mapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              channelConnectionId: conn._id,
              status: MappingStatus.MAPPED,
            }).populate('channelProductId');

            const mappedChProd: any = mapping?.channelProductId;
            if (mapping && mappedChProd && mappedChProd.status !== ChannelProductStatus.ENDED) {
              const chProd = mappedChProd;
              const invItemId = chProd.rawPayload?.variant?.inventory_item_id;

              if (invItemId) {
                const invOk = await ShopifyService.setInventoryLevel(
                  domain,
                  token,
                  String(invItemId),
                  targetStock
                );
                if (!invOk) {
                  const shopifyDetail = ShopifyService.getLastInventoryError?.(domain, String(invItemId));
                  throw new Error(
                    shopifyDetail
                      ? `Shopify rejected inventory level update for SKU ${variant.sku}: ${shopifyDetail}`
                      : `Shopify rejected inventory level update for SKU ${variant.sku}`
                  );
                }
              }
              if (chProd.externalVariantId) {
                const priceOk = await ShopifyService.updateVariantPrice(
                  domain,
                  token,
                  chProd.externalVariantId,
                  targetPrice
                );
                if (!priceOk) {
                  throw new Error(`Shopify rejected variant price update for SKU ${variant.sku}`);
                }
              }

              chProd.price = targetPrice;
              chProd.inventoryQuantity = targetStock;
              chProd.syncStatus = SyncStatus.SYNCED;
              chProd.lastSyncedAt = new Date();
              chProd.rawPayload = {
                ...(chProd.rawPayload || {}),
                shippingCharge: pricing.shippingCharge,
                markupPercent: currentFee,
                vatEnabled: currentVatEnabled,
                vatRate: currentVatRate,
              };
              await chProd.save();

              mapping.status = MappingStatus.MAPPED;
              mapping.syncPrice = true;
              mapping.syncInventory = true;
              mapping.priceModifier = { type: 'PERCENTAGE', value: currentFee };
              mapping.lastPricingSnapshot = channelSnapshot;
              mapping.updatedAt = new Date();
              await mapping.save();

              results.push({
                channel: conn.name,
                channelType: conn.channelType,
                status: 'SYNCED',
                price: targetPrice,
                stock: targetStock,
                platformStock: item.trackedStock,
                platformStockUpdated,
              });
            } else {
              results.push({
                channel: conn.name,
                channelType: conn.channelType,
                status: 'FAILED',
                error: `Product is not mapped to ${conn.name}. Publish or map the product from Products first; Inventory only syncs stock and price.`,
              });
            }
          } catch (err: any) {
            logger.error(`Shopify sync failed: ${err.message}`);
            results.push({
              channel: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: err.message,
            });
          }
        }
        // EBAY SYNC (SKU-keyed live ActiveList self-healing + Option B explicit Relist & Sync; Shopify untouched)
        else if (conn.channelType === ChannelType.EBAY) {
          let ebayNeedsRelist = false;
          try {
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);

            let mapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              channelConnectionId: conn._id,
              status: MappingStatus.MAPPED,
            }).populate('channelProductId');

            if (!mapping) {
              mapping = await ProductMapping.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                channelConnectionId: conn._id,
                status: MappingStatus.UNMAPPED,
                unmappedReason: { $regex: /ended/i },
              }).populate('channelProductId');
            }

            const existingMappedEbayProd: any = mapping?.channelProductId;
            const isManuallyRemoved = Boolean(
              existingMappedEbayProd?.rawPayload?.platformDeletedAt ||
              existingMappedEbayProd?.rawPayload?.unmappedAt
            );

            if (!mapping || !existingMappedEbayProd || isManuallyRemoved) {
              throw new Error(
                `Product is not mapped to ${conn.name}. Publish or map the product from Products first; Inventory only syncs stock and price.`
              );
            }

            const channelProd: any = existingMappedEbayProd;
            const existingListingId = channelProd.externalListingId ||
              (channelProd.externalProductId && /^\d+$/.test(channelProd.externalProductId) ? channelProd.externalProductId : undefined) ||
              channelProd.rawPayload?.listingId;
            const targetSku = channelProd.sku || variant.sku;
            const rawMaxDisplayInput = maxDisplayQty !== undefined ? maxDisplayQty : ebayMaxDisplayQty;
            const nextEbayMaxDisplayQty =
              rawMaxDisplayInput !== undefined
                ? (rawMaxDisplayInput === null || rawMaxDisplayInput === '' || Number(rawMaxDisplayInput) <= 0
                    ? null
                    : Math.floor(Number(rawMaxDisplayInput)))
                : ((mapping as any).ebayMaxDisplayQty ?? null);

            const ebayAlloc = resolveEbayStockAllocation({
              trackedStock: item.trackedStock,
              reservedStock: item.reservedStock,
              itemSafetyStock: item.safetyStock,
              orgSettings: orgForSync?.settings,
              connectionConfig: conn.config,
              mappingMaxDisplayQty: nextEbayMaxDisplayQty,
              requestedStock: targetStock,
            });
            const ebayTargetStock = ebayAlloc.pushQuantity;

            // Push ONLY stock and final price; auto-swaps to live Seller Hub ItemID for SKU, and relists ONLY if relistIfEnded is true
            const updateResult = await InventoryController.updateEbayWithEndedRecovery({
              host,
              token,
              conn,
              mappingId: mapping._id,
              channelProdId: channelProd._id,
              sku: targetSku,
              listingId: existingListingId,
              quantity: ebayTargetStock,
              price: targetPrice,
              marketplaceId,
              currency,
              siteId,
              channelProd,
              variant,
              product: canonicalProduct,
              relistIfEnded: Boolean(relistIfEnded),
            });

            if (!updateResult.success) {
              ebayNeedsRelist = Boolean(updateResult.needsRelist);
              throw new Error(
                updateResult.error || `Failed to update stock and price on eBay listing ${existingListingId || targetSku} for SKU ${targetSku}`
              );
            }

            const listingId = updateResult.listingId || existingListingId || targetSku;

            channelProd.externalProductId = listingId;
            if (listingId && /^\d+$/.test(listingId)) {
              channelProd.externalListingId = listingId;
            }
            channelProd.status = ChannelProductStatus.ACTIVE;
            channelProd.price = targetPrice;
            channelProd.inventoryQuantity = ebayTargetStock;
            channelProd.syncStatus = SyncStatus.SYNCED;
            channelProd.lastSyncedAt = new Date();
            channelProd.rawPayload = {
              ...(channelProd.rawPayload || {}),
              listingId,
              markupPercent: currentFee,
              shippingCharge: pricing.shippingCharge,
              vatEnabled: currentVatEnabled,
              vatRate: currentVatRate,
            };
            await channelProd.save();

            mapping.status = MappingStatus.MAPPED;
            mapping.syncPrice = true;
            mapping.syncInventory = true;
            mapping.priceModifier = { type: 'PERCENTAGE', value: currentFee };
            (mapping as any).ebayMaxDisplayQty = nextEbayMaxDisplayQty;
            mapping.lastPricingSnapshot = {
              ...channelSnapshot,
              stock: ebayTargetStock,
            };
            mapping.updatedAt = new Date();
            mapping.unmappedAt = undefined;
            mapping.unmappedReason = undefined;
            await mapping.save();
            await ProductMapping.updateOne(
              { _id: mapping._id },
              { $unset: { unmappedAt: 1, unmappedReason: 1 } }
            );

            conn.lastSyncAt = new Date();
            await conn.save();

            results.push({
              channel: conn.name,
              channelConnectionId: conn._id,
              channelType: conn.channelType,
              status: 'SYNCED',
              price: targetPrice,
              stock: ebayTargetStock,
              clampedByOversell: ebayAlloc.clampedByOversell,
              clampedByDripFeed: ebayAlloc.clampedByDripFeed,
              safetyBufferApplied: ebayAlloc.safetyBufferApplied,
              maxDisplayQty: nextEbayMaxDisplayQty,
              listingId,
              platformStock: item.trackedStock,
              platformStockUpdated,
              relisted: Boolean(updateResult.relisted),
              note: updateResult.relisted
                ? 'Relisted ended eBay listing and pushed updated stock & final price'
                : 'Successfully pushed stock and final price to eBay',
            });
          } catch (ebayErr: any) {
            logger.error(`Failed to sync variant ${variant.sku} to eBay: ${ebayErr.message}`);
            results.push({
              channel: conn.name,
              channelConnectionId: conn._id,
              channelType: conn.channelType,
              status: 'FAILED',
              needsRelist: ebayNeedsRelist,
              error: ebayErr.message,
            });
          }
        }
        // OTHER CHANNELS (Custom Store — stock & final price only when mapped)
        else {
          try {
            let mapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              channelConnectionId: conn._id,
              status: MappingStatus.MAPPED,
            }).populate('channelProductId');

            const existingCustomChProd: any = mapping?.channelProductId;
            if (mapping && existingCustomChProd && existingCustomChProd.status !== ChannelProductStatus.ENDED) {
              const chProd = existingCustomChProd;
              chProd.price = targetPrice;
              chProd.inventoryQuantity = targetStock;
              chProd.syncStatus = SyncStatus.SYNCED;
              chProd.lastSyncedAt = new Date();
              chProd.rawPayload = {
                ...(chProd.rawPayload || {}),
                shippingCharge: pricing.shippingCharge,
                markupPercent: currentFee,
                vatEnabled: currentVatEnabled,
                vatRate: currentVatRate,
              };
              await chProd.save();

              mapping.syncPrice = true;
              mapping.syncInventory = true;
              mapping.priceModifier = { type: 'PERCENTAGE', value: currentFee };
              mapping.lastPricingSnapshot = channelSnapshot;
              mapping.updatedAt = new Date();
              await mapping.save();

              results.push({
                channel: conn.name,
                channelType: conn.channelType,
                status: 'SYNCED',
                price: targetPrice,
                stock: targetStock,
                platformStock: item.trackedStock,
                platformStockUpdated,
              });
            } else {
              results.push({
                channel: conn.name,
                channelType: conn.channelType,
                status: 'FAILED',
                error: `Product is not mapped to ${conn.name}. Publish or map the product from Products first; Inventory only syncs stock and price.`,
              });
            }
          } catch (customErr: any) {
            results.push({
              channel: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: customErr.message,
            });
          }
        }
      }

      // Clear dirty flags only if no channel push failed and all active mapped channels are now SYNCED
      const anyFailed = results.some((r) => r.status === 'FAILED');
      if (!anyFailed && results.length > 0) {
        const remainingOutOfSync = await ProductMapping.find({
          organizationId: req.tenantId,
          canonicalVariantId: variant._id,
          status: MappingStatus.MAPPED,
        })
          .populate('channelProductId', 'syncStatus status')
          .lean();

        const hasUnsyncedSibling = remainingOutOfSync.some((m: any) => {
          const cp = m.channelProductId;
          return cp && cp.status !== ChannelProductStatus.ENDED && cp.syncStatus !== SyncStatus.SYNCED;
        });

        if (!hasUnsyncedSibling) {
          item.isDataChanged = false;
          item.lastSyncedAt = new Date();
          await item.save();

          variant.isDataChanged = false;
          variant.lastSyncedAt = new Date();
          await variant.save();
        }
      }

      return res.json({
        success: true,
        data: {
          syncedAt: new Date(),
          results,
        },
      });
    } catch (error: any) {
      logger.error('Failed to sync channels for variant:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to sync to channels' },
      });
    }
  }

  // GET /api/v1/inventory/movements - Get historical inventory movement ledger
  static async getMovements(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 30;
      const variantId = req.query.variantId as string;
      const channelConnectionId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();

      const query: any = { organizationId: req.tenantId };
      if (variantId) {
        query.canonicalVariantId = variantId;
      } else if (channelConnectionId) {
        const mappedVariantIds = await ProductMapping.distinct('canonicalVariantId', {
          organizationId: req.tenantId,
          channelConnectionId,
          status: MappingStatus.MAPPED,
        });
        query.canonicalVariantId = { $in: mappedVariantIds };
      }

      const total = await InventoryMovement.countDocuments(query);
      const movements = await InventoryMovement.find(query)
        .populate('canonicalVariantId', 'title sku')
        .populate('performedBy', 'firstName lastName email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      return res.json({
        success: true,
        data: movements,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list inventory movements' },
      });
    }
  }

  // PUT /api/v1/inventory/:variantId/allocations - Set channel allocation policy
  static async setAllocation(req: Request, res: Response) {
    try {
      const { variantId } = req.params;
      const { channelConnectionId, allocationType, allocationValue } = req.body;

      const [variant, channelConn] = await Promise.all([
        ProductVariant.findOne({ _id: variantId, organizationId: req.tenantId }).lean(),
        ChannelConnection.findOne({ _id: channelConnectionId, organizationId: req.tenantId }).lean(),
      ]);

      if (!variant) {
        return res.status(404).json({
          success: false,
          error: { message: 'Variant not found in your organization', code: 'VARIANT_NOT_FOUND' },
        });
      }

      if (!channelConn) {
        return res.status(404).json({
          success: false,
          error: { message: 'Channel connection not found in your organization', code: 'CHANNEL_NOT_FOUND' },
        });
      }

      const allocation = await InventoryAllocation.findOneAndUpdate(
        {
          organizationId: req.tenantId,
          canonicalVariantId: variantId,
          channelConnectionId,
        },
        {
          $set: {
            allocationType: allocationType || AllocationType.SHARED_POOL,
            allocationValue: allocationValue ?? 100,
          },
        },
        { upsert: true, new: true }
      );

      return res.json({
        success: true,
        data: allocation,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to update channel allocation' },
      });
    }
  }
}
