import {
  ChannelConnection,
  ProductMapping,
  ProductVariant,
  InventoryItem,
  ChannelProduct,
  Organization,
} from '../database/models';
import {
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  MappingStatus,
  SyncStatus,
} from '@multichannel/shared';
import { EbayService } from './ebay.service';
import { ShopifyService } from './shopify.service';
import { logger } from '../utils/logger';
import { resolveMappingPricing } from '../utils/channel-pricing';
import { resolveEbayStockAllocation, reconcileEbayDripFeedSale } from '../utils/ebay-stock';

export class SyncSchedulerService {
  private static timer: NodeJS.Timeout | null = null;
  private static isRunning = false;
  private static readonly DEFAULT_INTERVAL_MS = 30 * 1000; // 30 seconds for live bi-directional sync

  /**
   * Start the background bi-directional synchronization scheduler.
   * Disabled by default so manual Inventory/Import edits stay 100% permanent on both sides
   * without background polling reverting prices or stock (opt-in via ENABLE_BACKGROUND_SYNC_SCHEDULER=true).
   */
  static start() {
    if (process.env.ENABLE_BACKGROUND_SYNC_SCHEDULER !== 'true') {
      logger.info('SyncSchedulerService automatic background polling is disabled (manual/webhook mode active so Inventory changes stay permanent).');
      return;
    }

    if (this.timer) {
      logger.info('SyncSchedulerService is already running');
      return;
    }

    const intervalMs = parseInt(process.env.SYNC_POLL_INTERVAL_MS || '', 10) || this.DEFAULT_INTERVAL_MS;
    logger.info(`Starting SyncSchedulerService (polling interval: ${intervalMs / 1000}s)`);

    // Initial sync pass 5 seconds after startup
    setTimeout(() => {
      this.runSyncCycle().catch((err) =>
        logger.error(`Initial SyncSchedulerService cycle error: ${err.message}`)
      );
    }, 5000);

    // Recurring sync interval
    this.timer = setInterval(() => {
      this.runSyncCycle().catch((err) =>
        logger.error(`Periodic SyncSchedulerService cycle error: ${err.message}`)
      );
    }, intervalMs);
  }

  /**
   * Stop the scheduler
   */
  static stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('SyncSchedulerService stopped');
    }
  }

  /**
   * Run a single bi-directional synchronization cycle
   */
  static async runSyncCycle(): Promise<void> {
    if (this.isRunning) {
      logger.debug('SyncSchedulerService cycle already in progress, skipping overlapping run');
      return;
    }

    this.isRunning = true;
    const startTime = Date.now();

    try {
      // Find all active channels
      const activeConnections = await ChannelConnection.find({
        status: ChannelStatus.ACTIVE,
      });

      if (activeConnections.length === 0) {
        return;
      }

      for (const conn of activeConnections) {
        try {
          if (conn.channelType === ChannelType.EBAY) {
            await this.syncEbayChannel(conn);
          } else if (conn.channelType === ChannelType.SHOPIFY) {
            await this.syncShopifyChannel(conn);
          }
        } catch (connErr: any) {
          logger.warn(`SyncSchedulerService error on channel ${conn.name}: ${connErr.message}`);
        }
      }
    } catch (err: any) {
      logger.error('SyncSchedulerService runSyncCycle error:', err);
    } finally {
      this.isRunning = false;
      const duration = ((Date.now() - startTime) / 1000).toFixed(1);
      logger.debug(`SyncSchedulerService cycle completed in ${duration}s`);
    }
  }

  /**
   * Bi-directional sync for an eBay channel
   */
  private static async syncEbayChannel(conn: any) {
    // 1. Inbound sync: Fetch latest inventory from eBay and ensure mappings are up to date
    try {
      const { syncedCount } = await EbayService.syncAllEbayProducts(conn, conn.organizationId);
      if (syncedCount > 0) {
        logger.info(`SyncScheduler: Ingested/confirmed ${syncedCount} eBay items for ${conn.name}`);
      }
    } catch (inboundErr: any) {
      logger.warn(`SyncScheduler: Inbound eBay sync warning for ${conn.name}: ${inboundErr.message}`);
    }

    // 2. Outbound sync: Push any pending platform inventory & price changes to eBay
    try {
      const mappings = await ProductMapping.find({
        organizationId: conn.organizationId,
        channelConnectionId: conn._id,
        status: MappingStatus.MAPPED,
      })
        .populate('canonicalVariantId')
        .populate('canonicalProductId')
        .populate('channelProductId');

      const { host, token } = await EbayService.getValidCredentials(conn);
      const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
      const orgDoc: any = await Organization.findById(conn.organizationId).select('settings').lean();
      const orgSettings = orgDoc?.settings;

      for (const mapping of mappings) {
        const variant: any = mapping.canonicalVariantId;
        const canonicalProduct: any = mapping.canonicalProductId;
        const chProd: any = mapping.channelProductId;

        if (!canonicalProduct) {
          mapping.status = MappingStatus.UNMAPPED;
          mapping.unmappedAt = new Date();
          mapping.unmappedReason = 'Canonical product deleted';
          await mapping.save();
          continue;
        }

        if (!variant || !chProd || !chProd.sku) continue;
        if (chProd.status !== ChannelProductStatus.ACTIVE) continue;

        await reconcileEbayDripFeedSale({
          organizationId: conn.organizationId,
          mapping,
          chProd,
          conn,
          liveEbayQty: chProd.inventoryQuantity,
          orgSettings,
        });

        const invItem = await InventoryItem.findOne({
          organizationId: conn.organizationId,
          canonicalVariantId: variant._id,
        });

        // Respect unpushed Master Catalog changes (e.g. Safe CSV mode) until explicitly pushed via Sync buttons
        if (invItem?.isDataChanged || variant?.isDataChanged || chProd.syncStatus === SyncStatus.OUT_OF_SYNC) {
          continue;
        }

        // Respect store-specific stock override while enforcing eBay safety buffer, oversell protection, and drip-feed cap
        const snapshotStock = typeof (mapping as any).lastPricingSnapshot?.stock === 'number'
          ? (mapping as any).lastPricingSnapshot.stock
          : undefined;
        const resolved = resolveMappingPricing({
          variant,
          product: canonicalProduct,
          mapping,
          connection: conn,
          channelType: conn.channelType,
          defaultMarkupPercent: typeof conn.config?.markupPercent === 'number' ? conn.config.markupPercent : 15,
        });
        const ebayStockAlloc = resolveEbayStockAllocation({
          trackedStock: invItem?.trackedStock ?? 0,
          reservedStock: invItem?.reservedStock ?? 0,
          itemSafetyStock: invItem?.safetyStock ?? 0,
          orgSettings,
          connectionConfig: conn.config,
          mappingMaxDisplayQty: (mapping as any).ebayMaxDisplayQty ?? null,
          requestedStock: snapshotStock,
        });
        const currentStock = ebayStockAlloc.pushQuantity;
        // If no explicit store snapshot was pushed by the user (e.g. an imported eBay listing),
        // never auto-push recalculated markups/VAT over live eBay pricing in the background.
        const hasExplicitSnapshot = Boolean(
          (mapping as any).lastPricingSnapshot &&
          typeof (mapping as any).lastPricingSnapshot.finalStorePrice === 'number'
        );
        const currentPrice = hasExplicitSnapshot ? resolved.finalPrice : (chProd.price || 0);

        // Check if platform data has changed compared to channel product record
        const stockChanged = mapping.syncInventory && chProd.inventoryQuantity !== currentStock;
        const priceChanged = mapping.syncPrice && currentPrice > 0 && Math.abs((chProd.price || 0) - currentPrice) > 0.009;

        if (stockChanged || priceChanged) {
          const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
          const targetQty = stockChanged || !mapping.syncInventory ? currentStock : chProd.inventoryQuantity;
          const targetPrc = priceChanged || !mapping.syncPrice ? currentPrice : (chProd.price || currentPrice);

          // Push ONLY stock and final price on background sync (do not overwrite title, description, or images)
          const setResult = await EbayService.updatePriceAndInventory(host, token, {
            sku: chProd.sku,
            listingId: existingListingId,
            quantity: targetQty,
            price: targetPrc,
            marketplaceId,
            currency,
            siteId,
          });

          if (setResult?.success) {
            chProd.inventoryQuantity = targetQty;
            chProd.price = targetPrc;
            chProd.lastSyncedAt = new Date();
            if (setResult.listingId) {
              chProd.externalListingId = setResult.listingId;
            }
            await chProd.save();
            mapping.lastPricingSnapshot = {
              costPrice: resolved.pricing.costPrice,
              profit: resolved.pricing.profit,
              basePrice: resolved.pricing.basePrice,
              shippingCharge: resolved.pricing.shippingCharge,
              markupPercent: resolved.feePercent,
              vatEnabled: resolved.pricing.vatEnabled,
              vatRate: resolved.pricing.vatRate,
              finalStorePrice: targetPrc,
              stock: targetQty,
              syncedAt: new Date(),
            };
            await mapping.save();
            logger.info(`SyncScheduler: Auto-pushed updated stock (${targetQty}) & price (${targetPrc}) to eBay for SKU ${chProd.sku}`);
          } else if (setResult?.isEnded) {
            // Live SKU recovery in background sync: ONLY swap to an already-active eBay ItemID (never relist ended/deleted listings automatically)
            let recovered = false;
            if (typeof EbayService.findActiveListingForEndedSku === 'function') {
              const replacementId = await EbayService.findActiveListingForEndedSku(host, token, {
                sku: chProd.sku,
                endedListingId: existingListingId,
                title: canonicalProduct?.title || chProd.title,
                connectionOrMarketplace: conn,
              });
              if (replacementId) {
                const retryRes = await EbayService.updatePriceAndInventory(host, token, {
                  sku: chProd.sku,
                  listingId: replacementId,
                  quantity: targetQty,
                  price: targetPrc,
                  marketplaceId,
                  currency,
                  siteId,
                });
                if (retryRes?.success) {
                  recovered = true;
                  chProd.externalProductId = replacementId;
                  chProd.externalListingId = replacementId;
                  chProd.status = ChannelProductStatus.ACTIVE;
                  chProd.syncStatus = SyncStatus.SYNCED;
                  chProd.inventoryQuantity = targetQty;
                  chProd.price = targetPrc;
                  chProd.lastSyncedAt = new Date();
                  await chProd.save();
                  mapping.lastPricingSnapshot = {
                    costPrice: resolved.pricing.costPrice,
                    profit: resolved.pricing.profit,
                    basePrice: resolved.pricing.basePrice,
                    shippingCharge: resolved.pricing.shippingCharge,
                    markupPercent: resolved.feePercent,
                    vatEnabled: resolved.pricing.vatEnabled,
                    vatRate: resolved.pricing.vatRate,
                    finalStorePrice: targetPrc,
                    stock: targetQty,
                    syncedAt: new Date(),
                  };
                  await mapping.save();
                  logger.info(`SyncScheduler: Auto-recovered relisted eBay ItemID (${existingListingId} -> ${replacementId}) and synced SKU ${chProd.sku}.`);
                }
              }
            }
            if (!recovered) {
              chProd.status = ChannelProductStatus.ENDED;
              chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
              await chProd.save();
              logger.warn(`SyncScheduler: Listing ended on eBay for SKU ${chProd.sku}; marked ENDED (never auto-relisted in background).`);
            }
          }
        }
      }
    } catch (outboundErr: any) {
      logger.warn(`SyncScheduler: Outbound eBay sync warning for ${conn.name}: ${outboundErr.message}`);
    }
  }

  /**
   * Bi-directional sync for a Shopify channel
   */
  private static async syncShopifyChannel(conn: any) {
    try {
      const { domain, token } = ShopifyService.getCredentials(conn);

      // 1. Inbound sync: Fetch latest products from Shopify and update platform catalog & inventory
      try {
        const shopifyProducts = await ShopifyService.fetchAllProducts(domain, token);
        let inboundCount = 0;
        for (const prod of shopifyProducts) {
          const { mappedCount } = await ShopifyService.ingestShopifyProduct({
            organizationId: conn.organizationId,
            connection: conn,
            shopifyProduct: prod,
          });
          inboundCount += mappedCount;
        }
        if (inboundCount > 0) {
          logger.debug(`SyncScheduler: Inbound updated ${inboundCount} Shopify products for ${conn.name}`);
        }
      } catch (inboundErr: any) {
        logger.warn(`SyncScheduler: Inbound Shopify sync warning for ${conn.name}: ${inboundErr.message}`);
      }

      // 2. Outbound sync: Push any pending platform inventory & price changes to Shopify
      const mappings = await ProductMapping.find({
        organizationId: conn.organizationId,
        channelConnectionId: conn._id,
        status: MappingStatus.MAPPED,
      })
        .populate('canonicalVariantId')
        .populate('canonicalProductId')
        .populate('channelProductId');

      const defaultFee = typeof conn.config?.markupPercent === 'number' ? conn.config.markupPercent : 5;

      for (const mapping of mappings) {
        const variant: any = mapping.canonicalVariantId;
        const canonicalProduct: any = mapping.canonicalProductId;
        const chProd: any = mapping.channelProductId;
        if (!variant || !chProd) continue;
        if (chProd.status !== ChannelProductStatus.ACTIVE) continue;

        const invItem = await InventoryItem.findOne({
          organizationId: conn.organizationId,
          canonicalVariantId: variant._id,
        });

        // Respect unpushed Master Catalog changes (e.g. Safe CSV mode) until explicitly pushed via Sync buttons
        if (invItem?.isDataChanged || variant?.isDataChanged || chProd.syncStatus === SyncStatus.OUT_OF_SYNC) {
          continue;
        }

        // Preserve store-specific stock override from Inventory sync if saved in lastPricingSnapshot
        const snapshotStock = typeof (mapping as any).lastPricingSnapshot?.stock === 'number'
          ? (mapping as any).lastPricingSnapshot.stock
          : undefined;
        const currentStock = snapshotStock !== undefined ? snapshotStock : (invItem?.availableToAllocate ?? 0);
        const resolved = resolveMappingPricing({
          variant,
          product: canonicalProduct,
          mapping,
          connection: conn,
          channelType: conn.channelType,
          defaultMarkupPercent: defaultFee,
        });
        const expectedStorePrice = resolved.finalPrice;

        const stockChanged = mapping.syncInventory && chProd.inventoryQuantity !== currentStock;
        const priceChanged = mapping.syncPrice && expectedStorePrice > 0 && Math.abs((chProd.price || 0) - expectedStorePrice) > 0.009;

        let didUpdate = false;
        if (stockChanged && chProd.rawPayload?.variant?.inventory_item_id) {
          const invOk = await ShopifyService.setInventoryLevel(
            domain,
            token,
            String(chProd.rawPayload.variant.inventory_item_id),
            currentStock
          );
          if (invOk) {
            chProd.inventoryQuantity = currentStock;
            didUpdate = true;
          } else {
            logger.warn(`SyncScheduler: Shopify rejected inventory update for SKU ${chProd.sku}`);
          }
        }

        if (priceChanged && chProd.externalVariantId) {
          const priceOk = await ShopifyService.updateVariantPrice(
            domain,
            token,
            chProd.externalVariantId,
            expectedStorePrice
          );
          if (priceOk) {
            chProd.price = expectedStorePrice;
            didUpdate = true;
          } else {
            logger.warn(`SyncScheduler: Shopify rejected price update for SKU ${chProd.sku}`);
          }
        }

        if (didUpdate) {
          chProd.lastSyncedAt = new Date();
          await chProd.save();
          mapping.lastPricingSnapshot = {
            costPrice: resolved.pricing.costPrice,
            profit: resolved.pricing.profit,
            basePrice: resolved.pricing.basePrice,
            shippingCharge: resolved.pricing.shippingCharge,
            markupPercent: resolved.feePercent,
            vatEnabled: resolved.pricing.vatEnabled,
            vatRate: resolved.pricing.vatRate,
            finalStorePrice: expectedStorePrice,
            stock: currentStock,
            syncedAt: new Date(),
          };
          await mapping.save();
        }
      }
    } catch (err: any) {
      logger.warn(`SyncScheduler: Shopify sync warning for ${conn.name}: ${err.message}`);
    }
  }
}
