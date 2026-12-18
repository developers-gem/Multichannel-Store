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

export class InventoryController {
  // GET /api/v1/inventory - List stock items with comprehensive SKU, price, shipping, health status, and channel sync info
  static async list(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 50;
      const lowStockOnly = req.query.lowStock === 'true';
      const search = (req.query.search as string || '').trim();
      const channelConnectionId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();

      const query: any = { organizationId: req.tenantId };
      if (channelConnectionId) {
        const mappedVariantIds = await ProductMapping.distinct('canonicalVariantId', {
          organizationId: req.tenantId,
          channelConnectionId,
          status: MappingStatus.MAPPED,
        });
        query.canonicalVariantId = { $in: mappedVariantIds };
      }
      if (lowStockOnly) {
        query.$expr = { $lte: ['$availableToAllocate', '$lowStockThreshold'] };
      }
      if (search) {
        query.sku = { $regex: escapeRegex(search), $options: 'i' };
      }

      const total = await InventoryItem.countDocuments(query);
      const items = await InventoryItem.find(query)
        .populate({
          path: 'canonicalVariantId',
          select: 'title sku costPrice profit retailPrice shippingCharge vatEnabled vatRate isDataChanged lastSyncedAt canonicalProductId options barcode weight weightUnit',
          populate: {
            path: 'canonicalProductId',
            select: 'title brand masterSku status category images shippingCharge defaultRetailPrice defaultCostPrice defaultProfit vatEnabled vatRate',
          },
        })
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      // Collect variant IDs
      const variantIds = items.map((i) => i.canonicalVariantId?._id).filter(Boolean);

      // Fetch all active channel mappings for these items
      const mappingsQuery: any = {
        organizationId: req.tenantId,
        canonicalVariantId: { $in: variantIds },
        status: MappingStatus.MAPPED,
      };
      if (channelConnectionId) {
        mappingsQuery.channelConnectionId = channelConnectionId;
      }
      const mappings = await ProductMapping.find(mappingsQuery)
        .populate('channelConnectionId', 'name channelType status config')
        .populate('channelProductId', 'externalProductId externalVariantId title price inventoryQuantity syncStatus lastSyncedAt rawPayload')
        .lean();

      // Fetch active channel connections in this organization (Shopify, eBay, etc.)
      const connQuery: any = {
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      };
      if (channelConnectionId) {
        connQuery._id = channelConnectionId;
      }
      const activeConnections = await ChannelConnection.find(connQuery)
        .select('name channelType status lastSyncAt config')
        .lean();

      // Fetch allocations for these items
      const allocQuery: any = {
        organizationId: req.tenantId,
        canonicalVariantId: { $in: variantIds },
      };
      if (channelConnectionId) {
        allocQuery.channelConnectionId = channelConnectionId;
      }
      const allocations = await InventoryAllocation.find(allocQuery)
        .populate('channelConnectionId', 'name channelType')
        .lean();

      const enrichedItems = items.map((item: any) => {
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

        // Determine Health Status
        let healthStatus = 'IN_STOCK';
        if (trackedStock <= 0) {
          healthStatus = 'OUT_OF_STOCK';
        } else if (availableToAllocate <= lowStockThreshold) {
          healthStatus = 'LOW_STOCK';
        }

        // Determine Price, Profit, Shipping & VAT
        const retailPrice = variant?.retailPrice ?? product?.defaultRetailPrice ?? 0;
        const costPrice = variant?.costPrice ?? product?.defaultCostPrice ?? 0;
        const profit = typeof variant?.profit === 'number'
          ? variant.profit
          : (typeof product?.defaultProfit === 'number'
            ? product.defaultProfit
            : roundCurrency(Math.max(0, retailPrice - costPrice)));
        const shippingCharge = variant?.shippingCharge ?? item.shippingCharge ?? product?.shippingCharge ?? 0;
        const vatEnabled = variant?.vatEnabled !== undefined
          ? Boolean(variant.vatEnabled)
          : Boolean(product?.vatEnabled);
        const vatRate = vatEnabled
          ? (typeof variant?.vatRate === 'number' && variant.vatRate > 0
            ? variant.vatRate
            : (typeof product?.vatRate === 'number' ? product.vatRate : 0))
          : 0;
        const status = product?.status || ProductStatus.ACTIVE;

        // Check if row data changed / out-of-sync
        const hasExplicitDataChanged = item.isDataChanged === true || variant?.isDataChanged === true;
        const hasUnsyncedMapping = variantMappings.length > 0 && variantMappings.some((m: any) => {
          const chProd: any = m.channelProductId;
          return chProd?.syncStatus !== SyncStatus.SYNCED;
        });
        const isNeverSynced = variantMappings.length === 0;

        const isDataChanged = hasExplicitDataChanged || hasUnsyncedMapping;

        // Channel summary list with resolved previous store pricing & stock snapshots
        const channelDetails = activeConnections.map((conn: any) => {
          const m: any = variantMappings.find(
            (mapping: any) => mapping.channelConnectionId?._id?.toString() === conn._id?.toString()
          );
          const chProd: any = m?.channelProductId;
          const snapshot: any = m?.lastPricingSnapshot;
          const rawPayload: any = chProd?.rawPayload;
          const defaultFee = conn.channelType === ChannelType.EBAY
            ? 15
            : (conn.channelType === ChannelType.SHOPIFY ? 5 : 10);

          const previousStock = typeof chProd?.inventoryQuantity === 'number'
            ? chProd.inventoryQuantity
            : (typeof snapshot?.stock === 'number' ? snapshot.stock : availableToAllocate);
          const previousCostPrice = typeof snapshot?.costPrice === 'number' ? snapshot.costPrice : costPrice;
          const previousProfit = typeof snapshot?.profit === 'number' ? snapshot.profit : profit;
          const previousBasePrice = typeof snapshot?.basePrice === 'number' ? snapshot.basePrice : retailPrice;
          const previousShippingCharge = typeof snapshot?.shippingCharge === 'number'
            ? snapshot.shippingCharge
            : (typeof rawPayload?.shippingCharge === 'number' ? rawPayload.shippingCharge : shippingCharge);
          const previousMarkupPercent = typeof snapshot?.markupPercent === 'number'
            ? snapshot.markupPercent
            : (m?.priceModifier?.type === 'PERCENTAGE' && typeof m.priceModifier.value === 'number'
              ? m.priceModifier.value
              : (typeof rawPayload?.markupPercent === 'number' ? rawPayload.markupPercent : defaultFee));
          const storeVatEnabled = Boolean(conn.config?.vatEnabled);
          const storeVatRate = storeVatEnabled && typeof conn.config?.vatRate === 'number'
            ? conn.config.vatRate
            : 0;
          const previousVatEnabled = storeVatEnabled;
          const previousVatRate = storeVatRate;
          const previousFinalStorePrice = typeof snapshot?.finalStorePrice === 'number'
            ? snapshot.finalStorePrice
            : (typeof chProd?.price === 'number' ? chProd.price : null);

          return {
            connectionId: conn._id,
            name: conn.name,
            channelType: conn.channelType,
            storeVatEnabled,
            storeVatRate,
            isMapped: !!m,
            syncStatus: m ? (chProd?.syncStatus || SyncStatus.SYNCED) : 'NOT_MAPPED',
            channelPrice: chProd?.price ?? retailPrice,
            channelStock: chProd?.inventoryQuantity ?? availableToAllocate,
            externalProductId: chProd?.externalProductId ?? null,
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

        return {
          ...item,
          variantTitle: variant?.title || item.sku,
          productTitle: product?.title || variant?.title || item.sku,
          brand: product?.brand || 'Generic',
          category: product?.category || 'General',
          retailPrice,
          costPrice,
          profit,
          shippingCharge,
          vatEnabled,
          vatRate,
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
      });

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
      } = req.body;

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
      const quantityChanged = newStock - previousStock;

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

          let finalPrice: number;
          let adjustPricingSnapshot: any = null;
          if (isFixedModifier) {
            const preVatFixed = Math.max(0, baseRetail + effectiveShip + m.priceModifier!.value);
            finalPrice = effectiveVatEnabled && effectiveVatRate > 0
              ? roundCurrency(preVatFixed * (1 + effectiveVatRate / 100))
              : roundCurrency(preVatFixed);
            adjustPricingSnapshot = {
              costPrice: variant?.costPrice ?? 0,
              profit: variant?.profit ?? Math.max(0, baseRetail - (variant?.costPrice ?? 0)),
              basePrice: baseRetail,
              shippingCharge: effectiveShip,
              markupPercent: 0,
              vatEnabled: effectiveVatEnabled,
              vatRate: effectiveVatRate,
              finalStorePrice: finalPrice,
              stock: item.availableToAllocate,
              syncedAt: new Date(),
            };
          } else {
            const computed = calculateChannelPricing({
              costPrice: variant?.costPrice,
              profit: variant?.profit,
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
              stock: item.availableToAllocate,
              syncedAt: new Date(),
            };
          }

          if (conn.channelType === ChannelType.EBAY && chProd?.sku) {
            try {
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
              const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
              const updateResult = await EbayService.updatePriceAndInventory(host, token, {
                sku: chProd.sku,
                listingId: existingListingId,
                quantity: m.syncInventory !== false ? item.availableToAllocate : chProd.inventoryQuantity,
                price: m.syncPrice !== false ? Math.max(0.99, finalPrice) : chProd.price,
                marketplaceId,
                currency,
                siteId,
              });
              if (updateResult.success) {
                propagatedSuccessCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, {
                  $set: {
                    ...(m.syncInventory !== false ? { inventoryQuantity: item.availableToAllocate } : {}),
                    ...(m.syncPrice !== false ? { price: Math.max(0.99, finalPrice) } : {}),
                    syncStatus: SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                    ...(updateResult.listingId ? { externalProductId: updateResult.listingId, externalListingId: updateResult.listingId } : {}),
                  },
                });
                await ProductMapping.findByIdAndUpdate(m._id, {
                  $set: {
                    lastPricingSnapshot: {
                      ...adjustPricingSnapshot,
                      markupPercent: adjustFeePct,
                      stock: m.syncInventory !== false ? item.availableToAllocate : chProd.inventoryQuantity,
                      finalStorePrice: m.syncPrice !== false ? Math.max(0.99, finalPrice) : chProd.price,
                    },
                  },
                });
                logger.info(`Auto-propagated inventory & price to eBay for SKU ${chProd.sku} (stock: ${item.availableToAllocate}, price: ${finalPrice})`);
              } else {
                propagatedFailCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, { $set: { syncStatus: SyncStatus.OUT_OF_SYNC } });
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
                  ? await ShopifyService.setInventoryLevel(domain, token, String(invItemId), item.availableToAllocate)
                  : false;
              }
              if (m.syncPrice !== false && chProd.externalVariantId) {
                priceOk = await ShopifyService.updateVariantPrice(domain, token, chProd.externalVariantId, finalPrice);
              }
              if (invOk && priceOk) {
                propagatedSuccessCount++;
                await ChannelProduct.findByIdAndUpdate(chProd._id, {
                  $set: {
                    ...(m.syncInventory !== false ? { inventoryQuantity: item.availableToAllocate } : {}),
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
                      stock: m.syncInventory !== false ? item.availableToAllocate : chProd.inventoryQuantity,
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
                ...(m.syncInventory !== false ? { inventoryQuantity: item.availableToAllocate } : {}),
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
                  stock: m.syncInventory !== false ? item.availableToAllocate : chProd.inventoryQuantity,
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
          status: MappingStatus.MAPPED,
        }).select('priceModifier lastPricingSnapshot').lean();
        const priorSnapshot = existingMappingForFee?.lastPricingSnapshot;

        // 1. Stock update logic with asymmetric threshold rule:
        // Case 1: If requested stock > current platform stock, expand platform master inventory & record InventoryMovement.
        // Case 2: If requested stock <= current platform stock, push to store only; DO NOT reduce or update platform master stock.
        const currentPlatformStock = item.trackedStock ?? 0;
        const requestedChannelStock = stock !== undefined && !isNaN(Number(stock))
          ? Math.max(0, Number(stock))
          : item.availableToAllocate;

        let platformStockUpdated = false;
        if (requestedChannelStock > currentPlatformStock) {
          const stockDelta = requestedChannelStock - currentPlatformStock;
          item.trackedStock = requestedChannelStock;
          item.availableToAllocate = Math.max(0, requestedChannelStock - (item.reservedStock || 0) - (item.safetyStock || 0));
          await item.save();

          await InventoryMovement.create({
            organizationId: req.tenantId,
            canonicalVariantId: variant._id,
            changeType: InventoryChangeType.MANUAL_ADJUSTMENT,
            quantityChanged: stockDelta,
            previousTrackedStock: currentPlatformStock,
            newTrackedStock: requestedChannelStock,
            reason: `Platform master stock expanded via ${conn.name} channel adjustment (${currentPlatformStock} -> ${requestedChannelStock})`,
            performedBy: req.user?.userId,
          });
          platformStockUpdated = true;
        }

        // 2. Check if Master Catalog cost/profit/base/shipping/VAT should also be updated (skipped when store-only override sets updateMasterCatalog: false)
        const shouldUpdateMaster = updateMasterCatalog !== false && req.body.updateMasterCatalog !== false;
        if (shouldUpdateMaster) {
          const prevVarCost = Number(variant.costPrice || 0);
          if (costPrice !== undefined && Number(costPrice) >= 0) {
            variant.costPrice = Number(costPrice);
          }
          if (basePrice !== undefined && Number(basePrice) > 0) {
            variant.retailPrice = Number(basePrice);
          }
          if (profit !== undefined && Number(profit) >= 0) {
            variant.profit = roundCurrency(Number(profit));
          } else if (basePrice !== undefined || costPrice !== undefined) {
            variant.profit = roundCurrency(Math.max(0, (variant.retailPrice || 0) - (variant.costPrice || 0)));
          }
          if (shippingCharge !== undefined && Number(shippingCharge) >= 0) {
            variant.shippingCharge = Number(shippingCharge);
          }
          if (vatEnabled !== undefined) {
            variant.vatEnabled = Boolean(vatEnabled);
            if (!variant.vatEnabled && vatRate === undefined) {
              variant.vatRate = 0;
            }
          }
          if (vatRate !== undefined && Number(vatRate) >= 0) {
            variant.vatRate = variant.vatEnabled ? roundCurrency(Math.min(100, Number(vatRate))) : 0;
          }
          await variant.save();

          if (costPrice !== undefined && Math.abs(Number(costPrice) - prevVarCost) > 0.001) {
            await ProductCostHistory.create({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              costPrice: Number(costPrice),
              effectiveFrom: new Date(),
              reason: `Updated via channel sync (${conn.name})`,
            });
          }

          if (canonicalProduct) {
            if (costPrice !== undefined && Number(costPrice) >= 0) {
              canonicalProduct.defaultCostPrice = Number(costPrice);
            }
            if (basePrice !== undefined && Number(basePrice) > 0) {
              canonicalProduct.defaultRetailPrice = Number(basePrice);
            }
            if (profit !== undefined || basePrice !== undefined || costPrice !== undefined) {
              canonicalProduct.defaultProfit = variant.profit;
            }
            if (shippingCharge !== undefined && Number(shippingCharge) >= 0) {
              canonicalProduct.shippingCharge = Number(shippingCharge);
            }
            if (vatEnabled !== undefined) {
              canonicalProduct.vatEnabled = variant.vatEnabled;
              if (!variant.vatEnabled && vatRate === undefined) {
                canonicalProduct.vatRate = 0;
              }
            }
            if (vatRate !== undefined && Number(vatRate) >= 0) {
              canonicalProduct.vatRate = variant.vatRate;
            }
            await canonicalProduct.save();
          }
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
              // Publish new product to Shopify if not mapped yet
              if (canonicalProduct) {
                const shopifyProduct = await ShopifyService.publishProduct(domain, token, {
                  title: canonicalProduct.title,
                  description: canonicalProduct.description || '',
                  brand: canonicalProduct.brand || 'Generic',
                  category: canonicalProduct.category || 'General',
                  tags: canonicalProduct.tags || [],
                  images: (canonicalProduct.images || []).map((img: any) =>
                    typeof img === 'string' ? img : img.url
                  ),
                  variants: [
                    {
                      title: variant.title,
                      sku: variant.sku,
                      barcode: variant.barcode,
                      retailPrice: targetPrice,
                      stockQuantity: targetStock,
                    },
                  ],
                });

                const shVariant = shopifyProduct.variants?.[0];
                const channelProd = await ChannelProduct.create({
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  channelType: ChannelType.SHOPIFY,
                  externalProductId: String(shopifyProduct.id),
                  externalVariantId: shVariant ? String(shVariant.id) : '',
                  title: `${shopifyProduct.title} - ${variant.title}`,
                  sku: variant.sku,
                  price: targetPrice,
                  inventoryQuantity: targetStock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    product: shopifyProduct,
                    variant: shVariant,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: currentFee,
                    vatEnabled: currentVatEnabled,
                    vatRate: currentVatRate,
                  },
                });

                await ProductMapping.create({
                  organizationId: req.tenantId,
                  canonicalProductId: canonicalProduct._id,
                  canonicalVariantId: variant._id,
                  channelConnectionId: conn._id,
                  channelProductId: channelProd._id,
                  channelType: ChannelType.SHOPIFY,
                  priceModifier: { type: 'PERCENTAGE', value: currentFee },
                  lastPricingSnapshot: channelSnapshot,
                  mappingConfidence: MappingConfidence.EXACT_SKU,
                  syncPrice: true,
                  syncInventory: true,
                  status: MappingStatus.MAPPED,
                });

                results.push({
                  channel: conn.name,
                  channelType: conn.channelType,
                  status: 'PUBLISHED_AND_SYNCED',
                  price: targetPrice,
                  stock: targetStock,
                  platformStock: item.trackedStock,
                  platformStockUpdated,
                });
              }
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
        // EBAY SYNC (Dedicated price & inventory update + live Trading/REST fallback)
        else if (conn.channelType === ChannelType.EBAY) {
          try {
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
            const images = (canonicalProduct?.images || []).map((img: any) => typeof img === 'string' ? img : img.url).filter(Boolean);

            let mapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              channelConnectionId: conn._id,
              status: MappingStatus.MAPPED,
            }).populate('channelProductId');

            const existingMappedEbayProd: any = mapping?.channelProductId;
            let channelProd: any = existingMappedEbayProd && existingMappedEbayProd.status !== ChannelProductStatus.ENDED
              ? existingMappedEbayProd
              : null;
            const existingListingId = channelProd?.externalListingId ||
              (channelProd?.externalProductId && /^\d+$/.test(channelProd.externalProductId) ? channelProd.externalProductId : undefined) ||
              channelProd?.rawPayload?.listingId;
            const targetSku = channelProd?.sku || variant.sku;

            // 1. Try dedicated fast price & inventory update first
            const updateResult = await EbayService.updatePriceAndInventory(host, token, {
              sku: targetSku,
              listingId: existingListingId,
              quantity: targetStock,
              price: targetPrice,
              marketplaceId,
              currency,
              siteId,
            });

            let listingId = updateResult.listingId || existingListingId;

            // 2. If dedicated update was unable to revise, either publish if unlisted or throw failure
            if (!updateResult.success) {
              if (!existingListingId) {
                const setResult = await EbayService.setInventoryItem(host, token, targetSku, {
                  title: canonicalProduct?.title || variant.title,
                  description: canonicalProduct?.description || variant.title,
                  quantity: targetStock,
                  price: targetPrice,
                  images,
                  brand: canonicalProduct?.brand || 'Generic',
                  marketplaceId,
                  listingId: existingListingId,
                });

                if (setResult.success) {
                  listingId = setResult.listingId || targetSku;
                } else {
                  throw new Error(setResult.error || updateResult.error || `Failed to push SKU ${targetSku} to eBay`);
                }
              } else {
                throw new Error(updateResult.error || `Failed to update existing eBay listing ${existingListingId} for SKU ${targetSku}`);
              }
            }

            listingId = listingId || existingListingId || targetSku;

            if (!channelProd) {
              channelProd = await ChannelProduct.create({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                channelType: ChannelType.EBAY,
                externalProductId: listingId,
                externalListingId: listingId,
                externalVariantId: targetSku,
                title: canonicalProduct?.title || variant.title,
                sku: targetSku,
                price: targetPrice,
                inventoryQuantity: targetStock,
                status: ChannelProductStatus.ACTIVE,
                syncStatus: SyncStatus.SYNCED,
                lastSyncedAt: new Date(),
                rawPayload: {
                  listingId,
                  markupPercent: currentFee,
                  shippingCharge: pricing.shippingCharge,
                  vatEnabled: currentVatEnabled,
                  vatRate: currentVatRate,
                },
              });

              await ProductMapping.create({
                organizationId: req.tenantId,
                canonicalProductId: variant.canonicalProductId,
                canonicalVariantId: variant._id,
                channelConnectionId: conn._id,
                channelProductId: channelProd._id,
                channelType: ChannelType.EBAY,
                priceModifier: { type: 'PERCENTAGE', value: currentFee },
                lastPricingSnapshot: channelSnapshot,
                syncPrice: true,
                syncInventory: true,
                status: MappingStatus.MAPPED,
              });
            } else {
              channelProd.externalProductId = listingId;
              if (listingId && /^\d+$/.test(listingId)) {
                channelProd.externalListingId = listingId;
              }
              channelProd.price = targetPrice;
              channelProd.inventoryQuantity = targetStock;
              channelProd.syncStatus = SyncStatus.SYNCED;
              channelProd.lastSyncedAt = new Date();
              channelProd.rawPayload = {
                ...channelProd.rawPayload,
                listingId,
                markupPercent: currentFee,
                shippingCharge: pricing.shippingCharge,
                vatEnabled: currentVatEnabled,
                vatRate: currentVatRate,
              };
              await channelProd.save();

              mapping!.status = MappingStatus.MAPPED;
              mapping!.priceModifier = { type: 'PERCENTAGE', value: currentFee };
              mapping!.lastPricingSnapshot = channelSnapshot;
              mapping!.updatedAt = new Date();
              await mapping!.save();
            }

            conn.lastSyncAt = new Date();
            await conn.save();

            results.push({
              channel: conn.name,
              channelType: conn.channelType,
              status: 'SYNCED',
              price: targetPrice,
              stock: targetStock,
              listingId,
              platformStock: item.trackedStock,
              platformStockUpdated,
              note: 'Successfully pushed and synchronized to eBay',
            });
          } catch (ebayErr: any) {
            logger.error(`Failed to sync variant ${variant.sku} to eBay: ${ebayErr.message}`);
            results.push({
              channel: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: ebayErr.message,
            });
          }
        }
        // OTHER CHANNELS (Amazon, Custom, etc.)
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
            } else if (canonicalProduct) {
              const createdCustomProd = await ChannelProduct.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [{ sku: variant.sku }, { externalVariantId: variant.sku }],
                },
                {
                  channelType: conn.channelType,
                  externalProductId: String(canonicalProduct._id),
                  externalVariantId: variant.sku,
                  title: `${canonicalProduct.title} - ${variant.title}`,
                  sku: variant.sku,
                  price: targetPrice,
                  inventoryQuantity: targetStock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    sku: variant.sku,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: currentFee,
                    vatEnabled: currentVatEnabled,
                    vatRate: currentVatRate,
                  },
                },
                { upsert: true, new: true }
              );

              await ProductMapping.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: variant._id,
                  channelConnectionId: conn._id,
                },
                {
                  $set: {
                    canonicalProductId: canonicalProduct._id,
                    canonicalVariantId: variant._id,
                    channelConnectionId: conn._id,
                    channelProductId: createdCustomProd._id,
                    channelType: conn.channelType,
                    priceModifier: { type: 'PERCENTAGE', value: currentFee },
                    lastPricingSnapshot: channelSnapshot,
                    mappingConfidence: MappingConfidence.EXACT_SKU,
                    syncPrice: true,
                    syncInventory: true,
                    status: MappingStatus.MAPPED,
                    updatedAt: new Date(),
                  },
                  $unset: { unmappedAt: 1, unmappedReason: 1 },
                },
                { upsert: true, new: true }
              );

              results.push({
                channel: conn.name,
                channelType: conn.channelType,
                status: 'PUBLISHED_AND_SYNCED',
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
                error: 'No active custom store mapping or canonical product found',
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
