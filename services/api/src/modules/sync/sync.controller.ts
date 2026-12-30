import axios from 'axios';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import {
  SyncJob,
  ChannelConnection,
  ChannelProduct,
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  InventoryMovement,
  ProductMapping,
} from '../../database/models';
import {
  SyncJobType,
  SyncJobStatus,
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
  ProductStatus,
  InventoryChangeType,
} from '@multichannel/shared';
import { decryptSecret } from '../../utils/crypto';
import { logger } from '../../utils/logger';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { NotificationService } from '../../services/notification.service';
import { resolveMappingPricing } from '../../utils/channel-pricing';
import { buildDisambiguatedSku } from '../../utils/listing-summary';

export class SyncController {
  private static async finalizeChannelPush(params: {
    tenantId: any;
    variantId: any;
    chProd: any;
    mode: 'CATALOG' | 'STOCK' | 'PRICE';
    expectedStock?: number;
  }) {
    const { tenantId, variantId, chProd, mode, expectedStock } = params;
    const [invItem, variant] = await Promise.all([
      InventoryItem.findOne({ organizationId: tenantId, canonicalVariantId: variantId }),
      ProductVariant.findOne({ _id: variantId, organizationId: tenantId }),
    ]);

    const mappings = await ProductMapping.find({
      organizationId: tenantId,
      canonicalVariantId: variantId,
      status: MappingStatus.MAPPED,
    }).populate('channelProductId');

    const activeChannelProds = mappings
      .map((m: any) => m.channelProductId)
      .filter((cp: any) => cp && cp.status !== ChannelProductStatus.ENDED);

    const targetStock = expectedStock ?? invItem?.availableToAllocate ?? 0;

    if (mode === 'STOCK') {
      const allStocksMatch = activeChannelProds.every((cp: any) =>
        cp._id.toString() === chProd._id.toString()
          ? true
          : cp.inventoryQuantity === targetStock
      );
      if (invItem && allStocksMatch && invItem.isDataChanged) {
        invItem.isDataChanged = false;
        invItem.lastSyncedAt = new Date();
        await invItem.save();
      }
      chProd.syncStatus = !variant?.isDataChanged ? SyncStatus.SYNCED : SyncStatus.OUT_OF_SYNC;
      await chProd.save();
      return;
    }

    // CATALOG or PRICE mode
    chProd.syncStatus = !invItem?.isDataChanged ? SyncStatus.SYNCED : SyncStatus.OUT_OF_SYNC;
    await chProd.save();

    if (variant?.isDataChanged) {
      const siblingPending = activeChannelProds.some((cp: any) =>
        cp._id.toString() !== chProd._id.toString() && cp.syncStatus === SyncStatus.OUT_OF_SYNC
      );
      if (!siblingPending) {
        variant.isDataChanged = false;
        variant.lastSyncedAt = new Date();
        await variant.save();
      }
    }
  }

  // GET /api/v1/sync/jobs/:id - Get single synchronization job status
  static async getJobById(req: Request, res: Response) {
    try {
      const job = await SyncJob.findOne({
        _id: req.params.id,
        organizationId: req.tenantId,
      })
        .populate('channelConnectionId', 'name channelType')
        .lean();

      if (!job) {
        return res.status(404).json({
          success: false,
          error: { message: 'Sync job not found', code: 'NOT_FOUND' },
        });
      }

      return res.json({
        success: true,
        data: job,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch sync job' },
      });
    }
  }

  // GET /api/v1/sync/jobs - List synchronization jobs and status
  static async listJobs(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const channelConnectionId = (req.query.channelConnectionId as string) || (req.query.channelId as string);

      const query: any = { organizationId: req.tenantId };
      if (channelConnectionId) {
        query.channelConnectionId = channelConnectionId;
      }

      const total = await SyncJob.countDocuments(query);
      const rawJobs = await SyncJob.find(query)
        .populate('channelConnectionId', 'name channelType')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      const jobs = rawJobs.map((job: any) => ({
        ...job,
        targetChannelName:
          job.channelConnectionId?.name ||
          (job.details?.channelName
            ? `${job.details.channelName} (Disconnected)`
            : 'All Connected Stores'),
      }));

      return res.json({
        success: true,
        data: jobs,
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
        error: { message: error.message || 'Failed to list sync jobs' },
      });
    }
  }

  // POST /api/v1/sync/trigger - Trigger synchronization job (Catalog, Inventory, Orders, Reconciliation)
  static async triggerSync(req: Request, res: Response) {
    try {
      const { channelConnectionId, jobType, details } = req.body;

      if (!jobType || !Object.values(SyncJobType).includes(jobType)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Valid jobType is required', code: 'INVALID_JOB_TYPE' },
        });
      }

      const supportedJobTypes = [
        SyncJobType.CATALOG_IMPORT,
        SyncJobType.INVENTORY_SYNC,
        SyncJobType.PRICE_SYNC,
        SyncJobType.RECONCILIATION,
      ];
      if (!supportedJobTypes.includes(jobType)) {
        return res.status(400).json({
          success: false,
          error: {
            message: `Job type ${jobType} is not supported for manual sync triggers`,
            code: 'UNSUPPORTED_JOB_TYPE',
          },
        });
      }

      let connection = null;
      if (channelConnectionId) {
        connection = await ChannelConnection.findOne({
          _id: channelConnectionId,
          organizationId: req.tenantId,
        });

        if (!connection) {
          return res.status(404).json({
            success: false,
            error: { message: 'Channel connection not found', code: 'CHANNEL_NOT_FOUND' },
          });
        }
      }

      // Create SyncJob record
      const syncJob = await SyncJob.create({
        organizationId: req.tenantId,
        channelConnectionId: connection?._id,
        jobType,
        status: SyncJobStatus.PROCESSING,
        details: {
          ...(details || {}),
          channelName: connection?.name || 'All Connected Stores',
        },
        attemptCount: 1,
      });

      // Execute sync processing asynchronously
      SyncController.scheduleSyncJobExecution(syncJob, req.tenantId!, connection);

      logger.info(`Sync job dispatched: ${jobType} (Job: ${syncJob._id})`);

      return res.status(202).json({
        success: true,
        data: syncJob,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to trigger sync' },
      });
    }
  }

  private static scheduleSyncJobExecution(syncJob: any, tenantId: any, connection: any) {
    const jobType = syncJob.jobType;
    const details = syncJob.details || {};
    const tenantReq = { tenantId };
    setTimeout(async () => {
      if (mongoose.connection.readyState !== 1) return;
      try {
        let syncedCount = 0;
        const storeErrors: string[] = [];
        const req = tenantReq;

          // 1. CATALOG_IMPORT: Fetch products from Shopify into ChannelProduct
          if (jobType === SyncJobType.CATALOG_IMPORT) {
            const connections = connection
              ? [connection]
              : await ChannelConnection.find({
                  organizationId: req.tenantId,
                  status: ChannelStatus.ACTIVE,
                });

            for (const conn of connections) {
              // When triggered from Channel Integrations "Sync Catalog", push Master Catalog updates to the store first
              if (details?.pushCatalogUpdates) {
                const mappedItems = await ProductMapping.find({
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  status: MappingStatus.MAPPED,
                })
                  .populate('canonicalProductId')
                  .populate('canonicalVariantId')
                  .populate('channelProductId');

                const pushedCanonicalIds = new Set<string>();
                for (const mapping of mappedItems) {
                  const canonicalProd: any = mapping.canonicalProductId;
                  const variant: any = mapping.canonicalVariantId;
                  const chProd: any = mapping.channelProductId;
                  if (!canonicalProd || !chProd || chProd.status === ChannelProductStatus.ENDED) continue;

                  const images = (canonicalProd.images || [])
                    .map((img: any) => (typeof img === 'string' ? img : img.url))
                    .filter((u: any) => typeof u === 'string' && u.startsWith('http'));

                  if (conn.channelType === ChannelType.SHOPIFY && chProd.externalProductId) {
                    const canonicalKey = canonicalProd._id.toString();
                    try {
                      if (!pushedCanonicalIds.has(canonicalKey)) {
                        const { domain, token } = ShopifyService.getCredentials(conn);
                        await ShopifyService.updateProduct(domain, token, chProd.externalProductId, {
                          title: canonicalProd.title,
                          description: canonicalProd.description,
                          brand: canonicalProd.brand,
                          category: canonicalProd.category,
                          tags: canonicalProd.tags,
                          images,
                        });
                        pushedCanonicalIds.add(canonicalKey);
                      }
                      chProd.title = canonicalProd.title;
                      chProd.lastSyncedAt = new Date();
                      if (variant?._id) {
                        await SyncController.finalizeChannelPush({
                          tenantId: req.tenantId,
                          variantId: variant._id,
                          chProd,
                          mode: 'CATALOG',
                        });
                      } else {
                        chProd.syncStatus = SyncStatus.SYNCED;
                        await chProd.save();
                      }
                      syncedCount++;
                    } catch (shCatErr: any) {
                      logger.warn(`Failed to push Shopify catalog update for product ${chProd.externalProductId}: ${shCatErr.message}`);
                    }
                  } else if (conn.channelType === ChannelType.EBAY) {
                    try {
                      const { host, token } = await EbayService.getValidCredentials(conn);
                      const { marketplaceId, siteId } = EbayService.resolveMarketplace(conn);
                      const existingListingId =
                        chProd.externalListingId ||
                        (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
                      const reviseRes = await EbayService.reviseTradingItemDetails(host, token, {
                        listingId: existingListingId,
                        sku: chProd.sku,
                        title: canonicalProd.title,
                        description: canonicalProd.description,
                        images,
                        brand: canonicalProd.brand,
                        category: canonicalProd.category,
                        marketplaceId,
                        siteId,
                      });
                      if (reviseRes.success) {
                        chProd.title = canonicalProd.title;
                        chProd.lastSyncedAt = new Date();
                        if (variant?._id) {
                          await SyncController.finalizeChannelPush({
                            tenantId: req.tenantId,
                            variantId: variant._id,
                            chProd,
                            mode: 'CATALOG',
                          });
                        } else {
                          chProd.syncStatus = SyncStatus.SYNCED;
                          await chProd.save();
                        }
                        syncedCount++;
                      } else if (reviseRes.isEnded) {
                        chProd.status = ChannelProductStatus.ENDED;
                        chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
                        await chProd.save();
                        mapping.status = MappingStatus.UNMAPPED;
                        mapping.unmappedAt = new Date();
                        mapping.unmappedReason = 'Listing ended on eBay';
                        await mapping.save();
                      }
                    } catch (ebayCatErr: any) {
                      logger.warn(`Failed to push eBay catalog update for SKU ${chProd.sku}: ${ebayCatErr.message}`);
                    }
                  } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
                    chProd.title = canonicalProd.title;
                    chProd.lastSyncedAt = new Date();
                    if (variant?._id) {
                      await SyncController.finalizeChannelPush({
                        tenantId: req.tenantId,
                        variantId: variant._id,
                        chProd,
                        mode: 'CATALOG',
                      });
                    } else {
                      chProd.syncStatus = SyncStatus.SYNCED;
                      await chProd.save();
                    }
                    syncedCount++;
                  }
                }
              }

              if (conn.channelType === ChannelType.SHOPIFY) {
                try {
                  const { domain, token } = ShopifyService.getCredentials(conn);
                  const products = await ShopifyService.fetchAllProducts(domain, token);

                  for (const prod of products) {
                    const { mappedCount } = await ShopifyService.ingestShopifyProduct({
                      organizationId: req.tenantId,
                      connection: conn,
                      shopifyProduct: prod,
                    });
                    syncedCount += mappedCount;
                  }

                  // Auto-register webhooks for real-time updates
                  ShopifyService.registerWebhooks(domain, token, conn._id.toString()).catch((e) =>
                    logger.warn(`Could not register webhooks during sync: ${e.message}`)
                  );

                  await ChannelConnection.findByIdAndUpdate(conn._id, {
                    $set: { lastSyncAt: new Date() },
                  }).catch(() => {});
                  logger.info(`Successfully imported ${syncedCount} Shopify products from ${domain}`);

                  if (syncedCount > 0) {
                    await NotificationService.notifyProductImported({
                      organizationId: req.tenantId,
                      channelName: conn.name,
                      channelType: ChannelType.SHOPIFY,
                      count: syncedCount,
                    });
                  }
                } catch (fetchErr: any) {
                  storeErrors.push(`${conn.name}: ${fetchErr.message}`);
                  logger.error(`Failed to fetch Shopify products for ${conn.name}: ${fetchErr.message}`);
                }
              } else if (conn.channelType === ChannelType.EBAY) {
                try {
                  const result = await EbayService.syncAllEbayProducts(conn, req.tenantId);
                  syncedCount += result.syncedCount;
                  logger.info(`Successfully imported ${result.syncedCount} eBay products for ${conn.name}`);

                  if (result.syncedCount > 0) {
                    await NotificationService.notifyProductImported({
                      organizationId: req.tenantId,
                      channelName: conn.name,
                      channelType: ChannelType.EBAY,
                      count: result.syncedCount,
                    });
                  }
                } catch (ebayErr: any) {
                  storeErrors.push(`${conn.name}: ${ebayErr.message}`);
                  logger.error(`Failed to fetch eBay products for ${conn.name}: ${ebayErr.message}`);
                }
              }
            }
          }

          // 2. INVENTORY_SYNC: Push platform stock levels to external channels
          else if (jobType === SyncJobType.INVENTORY_SYNC) {
            const mappingsQuery: any = {
              organizationId: req.tenantId,
              status: MappingStatus.MAPPED,
              syncInventory: true,
            };
            if (connection) {
              mappingsQuery.channelConnectionId = connection._id;
            }

            const mappings = await ProductMapping.find(mappingsQuery)
              .populate('canonicalVariantId')
              .populate('channelProductId')
              .populate('channelConnectionId');

            for (const mapping of mappings) {
              const conn: any = mapping.channelConnectionId;
              const chProd: any = mapping.channelProductId;
              const variant: any = mapping.canonicalVariantId;
              if (!conn || !chProd || !variant || chProd.status === ChannelProductStatus.ENDED) continue;

              const invItem = await InventoryItem.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
              });
              if (!invItem) continue;

              const targetStock = Math.max(0, invItem.availableToAllocate ?? invItem.trackedStock ?? 0);

              if (conn.channelType === ChannelType.SHOPIFY) {
                try {
                  const { domain, token } = ShopifyService.getCredentials(conn);
                  let invItemId = chProd.rawPayload?.variant?.inventory_item_id;
                  if (!invItemId && chProd.externalVariantId) {
                    invItemId = await ShopifyService.getVariantInventoryItemId(domain, token, chProd.externalVariantId);
                    if (invItemId) {
                      chProd.rawPayload = {
                        ...(chProd.rawPayload || {}),
                        variant: { ...(chProd.rawPayload?.variant || {}), inventory_item_id: invItemId },
                      };
                    }
                  }

                  if (invItemId) {
                    const success = await ShopifyService.setInventoryLevel(
                      domain,
                      token,
                      String(invItemId),
                      targetStock
                    );

                    if (success) {
                      chProd.inventoryQuantity = targetStock;
                      chProd.lastSyncedAt = new Date();
                      await SyncController.finalizeChannelPush({
                        tenantId: req.tenantId,
                        variantId: variant._id,
                        chProd,
                        mode: 'STOCK',
                        expectedStock: targetStock,
                      });
                      syncedCount++;
                    }
                  }
                } catch (invErr: any) {
                  logger.warn(`Failed to sync inventory for variant ${variant.sku}: ${invErr.message}`);
                }
              } else if (conn.channelType === ChannelType.EBAY && chProd.sku) {
                try {
                  const { host, token } = await EbayService.getValidCredentials(conn);
                  const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
                  const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
                  const updateResult = await EbayService.updatePriceAndInventory(host, token, {
                    sku: chProd.sku,
                    listingId: existingListingId,
                    quantity: targetStock,
                    marketplaceId,
                    currency,
                    siteId,
                  });
                  if (updateResult?.success) {
                    chProd.inventoryQuantity = targetStock;
                    chProd.lastSyncedAt = new Date();
                    if (updateResult.listingId) {
                      chProd.externalListingId = updateResult.listingId;
                    }
                    await SyncController.finalizeChannelPush({
                      tenantId: req.tenantId,
                      variantId: variant._id,
                      chProd,
                      mode: 'STOCK',
                      expectedStock: targetStock,
                    });
                    syncedCount++;
                  } else if (updateResult?.isEnded) {
                    chProd.status = ChannelProductStatus.ENDED;
                    chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
                    await chProd.save();
                    mapping.status = MappingStatus.UNMAPPED;
                    mapping.unmappedAt = new Date();
                    mapping.unmappedReason = 'Listing ended on eBay';
                    await mapping.save();
                  }
                } catch (ebayInvErr: any) {
                  logger.warn(`Failed to sync eBay inventory for SKU ${chProd.sku}: ${ebayInvErr.message}`);
                }
              } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
                chProd.inventoryQuantity = targetStock;
                chProd.lastSyncedAt = new Date();
                await SyncController.finalizeChannelPush({
                  tenantId: req.tenantId,
                  variantId: variant._id,
                  chProd,
                  mode: 'STOCK',
                  expectedStock: targetStock,
                });
                syncedCount++;
              }
            }
            logger.info(`Inventory sync finished. Synced ${syncedCount} items.`);
          }

          // 3. PRICE_SYNC: Push platform prices to external channels
          else if (jobType === SyncJobType.PRICE_SYNC) {
            const mappingsQuery: any = {
              organizationId: req.tenantId,
              status: MappingStatus.MAPPED,
              syncPrice: true,
            };
            if (connection) {
              mappingsQuery.channelConnectionId = connection._id;
            }

            const mappings = await ProductMapping.find(mappingsQuery)
              .populate('canonicalProductId')
              .populate('canonicalVariantId')
              .populate('channelProductId')
              .populate('channelConnectionId');

            for (const mapping of mappings) {
              const conn: any = mapping.channelConnectionId;
              const chProd: any = mapping.channelProductId;
              const variant: any = mapping.canonicalVariantId;
              const prod: any = mapping.canonicalProductId;
              if (!conn || !chProd || !variant || chProd.status === ChannelProductStatus.ENDED) continue;

              const resolved = resolveMappingPricing({
                variant,
                product: prod,
                mapping,
                connection: conn,
                channelType: conn?.channelType,
                defaultMarkupPercent: typeof conn?.config?.markupPercent === 'number' ? conn.config.markupPercent : undefined,
              });
              const finalPrice = resolved.finalPrice;
              const invForSnap = await InventoryItem.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
              }).select('availableToAllocate trackedStock').lean();
              const snapStock = chProd.inventoryQuantity ?? invForSnap?.availableToAllocate ?? invForSnap?.trackedStock ?? 0;
              const updatedSnapshot = {
                costPrice: resolved.pricing.costPrice,
                profit: resolved.pricing.profit,
                basePrice: resolved.pricing.basePrice,
                shippingCharge: resolved.pricing.shippingCharge,
                markupPercent: resolved.feePercent,
                vatEnabled: resolved.pricing.vatEnabled,
                vatRate: resolved.pricing.vatRate,
                finalStorePrice: finalPrice,
                stock: snapStock,
                syncedAt: new Date(),
              };

              if (conn.channelType === ChannelType.SHOPIFY && chProd.externalVariantId) {
                try {
                  const { domain, token } = ShopifyService.getCredentials(conn);

                  const success = await ShopifyService.updateVariantPrice(
                    domain,
                    token,
                    chProd.externalVariantId,
                    finalPrice
                  );

                  if (success) {
                    chProd.price = finalPrice;
                    chProd.lastSyncedAt = new Date();
                    mapping.lastPricingSnapshot = updatedSnapshot;
                    await mapping.save();
                    await SyncController.finalizeChannelPush({
                      tenantId: req.tenantId,
                      variantId: variant._id,
                      chProd,
                      mode: 'PRICE',
                    });
                    syncedCount++;
                  }
                } catch (priceErr: any) {
                  logger.warn(`Failed to sync price for variant ${variant.sku}: ${priceErr.message}`);
                }
              } else if (conn.channelType === ChannelType.EBAY && chProd.sku) {
                try {
                  const { host, token } = await EbayService.getValidCredentials(conn);
                  const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
                  const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
                  const updateResult = await EbayService.updatePriceAndInventory(host, token, {
                    sku: chProd.sku,
                    listingId: existingListingId,
                    price: finalPrice,
                    marketplaceId,
                    currency,
                    siteId,
                  });
                  if (updateResult?.success) {
                    chProd.price = finalPrice;
                    chProd.lastSyncedAt = new Date();
                    if (updateResult.listingId) {
                      chProd.externalListingId = updateResult.listingId;
                    }
                    mapping.lastPricingSnapshot = updatedSnapshot;
                    await mapping.save();
                    await SyncController.finalizeChannelPush({
                      tenantId: req.tenantId,
                      variantId: variant._id,
                      chProd,
                      mode: 'PRICE',
                    });
                    syncedCount++;
                  } else if (updateResult?.isEnded) {
                    chProd.status = ChannelProductStatus.ENDED;
                    chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
                    await chProd.save();
                    mapping.status = MappingStatus.UNMAPPED;
                    mapping.unmappedAt = new Date();
                    mapping.unmappedReason = 'Listing ended on eBay';
                    await mapping.save();
                  }
                } catch (ebayPriceErr: any) {
                  logger.warn(`Failed to sync eBay price for SKU ${chProd.sku}: ${ebayPriceErr.message}`);
                }
              } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
                chProd.price = finalPrice;
                chProd.lastSyncedAt = new Date();
                await SyncController.finalizeChannelPush({
                  tenantId: req.tenantId,
                  variantId: variant._id,
                  chProd,
                  mode: 'PRICE',
                });
                syncedCount++;
              }
            }
            logger.info(`Price sync finished. Synced ${syncedCount} items.`);
          }

          // 4. RECONCILIATION: Check mapped items against eBay live status and resolve discrepancies
          else if (jobType === SyncJobType.RECONCILIATION) {
            const connections = connection
              ? [connection]
              : await ChannelConnection.find({
                  organizationId: req.tenantId,
                  status: ChannelStatus.ACTIVE,
                });

            for (const conn of connections) {
              if (conn.channelType === ChannelType.EBAY) {
                try {
                  const reconResult = await EbayService.reconcileEbaySync(req.tenantId, conn);
                  syncedCount += reconResult.verifiedCount + reconResult.newlyIngestedCount;
                  logger.info(
                    `Reconciliation finished for ${conn.name}: ${reconResult.verifiedCount} verified, ${reconResult.discrepanciesResolvedCount} discrepancies resolved, ${reconResult.newlyIngestedCount} ingested.`
                  );
                } catch (reconErr: any) {
                  storeErrors.push(`${conn.name}: ${reconErr.message}`);
                  logger.error(`Reconciliation error for ${conn.name}: ${reconErr.message}`);
                }
              }
            }
          }

          if (storeErrors.length > 0 && syncedCount === 0) {
            syncJob.status = SyncJobStatus.FAILED;
            syncJob.errorMessage = storeErrors.join('; ');
          } else {
            syncJob.status = SyncJobStatus.COMPLETED;
            if (storeErrors.length > 0) {
              syncJob.errorMessage = `Partial warnings: ${storeErrors.join('; ')}`;
            }
          }
          syncJob.finishedAt = new Date();
          syncJob.details = {
            ...syncJob.details,
            message:
              storeErrors.length > 0 && syncedCount === 0
                ? `Sync failed: ${storeErrors.join('; ')}`
                : `Synchronized ${syncedCount} items for ${jobType}`,
            syncedItems: syncedCount,
            ...(storeErrors.length > 0 ? { warnings: storeErrors } : {}),
          };
          await syncJob.save();

          if (connection) {
            await ChannelConnection.findByIdAndUpdate(connection._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => {});
          }
        } catch (e: any) {
          logger.error('Background sync job error:', e);
          if (mongoose.connection.readyState === 1) {
            syncJob.status = SyncJobStatus.FAILED;
            syncJob.errorMessage = e.message;
            await syncJob.save().catch(() => {});
          }
        }
      }, 300);
  }

  // POST /api/v1/sync/import-to-canonical - Import products from external channels directly into Canonical Master Catalog
  static async importToCanonical(req: Request, res: Response) {
    try {
      const { channelConnectionId, forceReimport = false } = req.body;

      const connQuery: any = {
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      };
      if (channelConnectionId) {
        connQuery._id = channelConnectionId;
      }

      const connections = await ChannelConnection.find(connQuery);
      if (connections.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No active channel connection found' },
        });
      }

      let newlyImportedProductsCount = 0;
      let alreadyImportedProductsCount = 0;
      let newlyImportedVariantsCount = 0;
      let updatedProductsCount = 0;
      let mappedCount = 0;

      for (const conn of connections) {
        let ebayLiveFetchSucceeded = false;
        const liveEbayChannelProductIds: any[] = [];

        // Fetch latest products from channel
        if (conn.channelType === ChannelType.SHOPIFY) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);
            const prods = await ShopifyService.fetchAllProducts(domain, token);

            // Auto-ensure webhooks are registered to deliver updates
            ShopifyService.registerWebhooks(domain, token, conn._id.toString()).catch((e) =>
              logger.warn(`Could not register webhooks during importToCanonical: ${e.message}`)
            );

            for (const prod of prods) {
              if (prod.status && String(prod.status).toLowerCase() !== 'active') continue;
              for (const variant of prod.variants || []) {
                const existingCp = await ChannelProduct.findOne({
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  externalProductId: String(prod.id),
                  externalVariantId: String(variant.id),
                });

                const cleanedPayload: any = {
                  ...(existingCp?.rawPayload || {}),
                  product: prod,
                  variant,
                };
                delete cleanedPayload.storeListingPreserved;
                delete cleanedPayload.unmappedAt;
                delete cleanedPayload.platformDeletedAt;

                await ChannelProduct.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    channelConnectionId: conn._id,
                    externalProductId: String(prod.id),
                    externalVariantId: String(variant.id),
                  },
                  {
                    channelType: ChannelType.SHOPIFY,
                    title: (prod.title || 'Untitled Product') + (variant.title && variant.title !== 'Default Title' ? ` - ${variant.title}` : ''),
                    sku: (variant.sku && variant.sku.trim()) || `SHOPIFY-${variant.id}`,
                    barcode: variant.barcode || '',
                    price: parseFloat(variant.price) || 0,
                    inventoryQuantity: variant.inventory_quantity || 0,
                    status: ChannelProductStatus.ACTIVE,
                    syncStatus: existingCp?.syncStatus === SyncStatus.OUT_OF_SYNC ? SyncStatus.OUT_OF_SYNC : SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                    rawPayload: cleanedPayload,
                  },
                  { upsert: true, new: true }
                );
              }
            }
          } catch (fetchErr: any) {
            logger.warn(`Could not refresh Shopify channel catalog directly: ${fetchErr.message}`);
          }
        } else if (conn.channelType === ChannelType.EBAY) {
          try {
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { items, hadError } = await EbayService.getInventoryItemsWithStatus(host, token, 100, conn);
            const activeSkus = new Set<string>();
            const activeListingIds = new Set<string>();

            // Respect local ENDED tombstones helper
            const isItemTombstoned = await EbayService.getEndedTombstoneMatcher(req.tenantId, conn._id);

            for (const item of items) {
              const sku = (item.sku || '').trim();
              const listingId = String(item.listingId || '').trim();
              const cleanSku = (sku || (listingId ? `EBAY-${listingId}` : `EBAY-ITEM-${Date.now()}`)).toUpperCase().trim();
              const isLiveActive = Boolean(
                item.inTradingActiveList !== false &&
                (
                  item.isPublished === true ||
                  item.offerStatus === 'PUBLISHED' ||
                  (listingId.length > 0 && !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase()))
                )
              );

              // Explicit user-triggered Import from Store only imports genuinely live store listings;
              // stale/ended/unlisted items are NEVER imported into Master Products.
              if (!isLiveActive) {
                if (!hadError && (cleanSku || listingId)) {
                  await ChannelProduct.updateMany(
                    {
                      organizationId: req.tenantId,
                      channelConnectionId: conn._id,
                      $or: [
                        ...(cleanSku ? [{ sku: cleanSku }] : []),
                        ...(listingId ? [{ externalProductId: listingId }, { externalListingId: listingId }] : []),
                      ],
                    },
                    {
                      $set: {
                        status: ChannelProductStatus.ENDED,
                        syncStatus: SyncStatus.OUT_OF_SYNC,
                      },
                    }
                  );
                }
                continue;
              }
              void isItemTombstoned;

              if (cleanSku) activeSkus.add(cleanSku);
              if (listingId) activeListingIds.add(listingId);

              const cpTargetFilter = {
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                externalProductId: listingId || cleanSku,
                externalVariantId: cleanSku,
              };
              const cpUpdateDoc = {
                channelType: ChannelType.EBAY,
                externalProductId: listingId || cleanSku,
                externalVariantId: cleanSku,
                externalListingId: listingId || undefined,
                title: item.title,
                sku: cleanSku,
                barcode: '',
                price: item.price || 0,
                inventoryQuantity: item.quantity || 0,
                status: ChannelProductStatus.ACTIVE,
                syncStatus: SyncStatus.SYNCED,
                lastSyncedAt: new Date(),
                rawPayload: {
                  ebayItem: item.raw || item,
                  parentTitle: item.parentTitle || item.raw?.parentTitle,
                  isVariation: Boolean(item.isVariation || item.raw?.isVariation),
                  variationTitle: item.variationTitle || item.raw?.variationTitle,
                  variationSpecifics: item.variationSpecifics || item.raw?.variationSpecifics,
                  images: item.images,
                  description: item.description,
                  listingId,
                  offerId: item.offerId,
                },
              };
              let upsertedCp = await ChannelProduct.findOneAndUpdate(
                cpTargetFilter,
                { $set: cpUpdateDoc },
                { new: true }
              );
              if (!upsertedCp && listingId) {
                const legacyCp = await ChannelProduct.findOne({
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [
                    { externalListingId: listingId, sku: cleanSku },
                    { externalProductId: listingId, externalVariantId: { $in: ['', null] } },
                  ],
                });
                if (legacyCp) {
                  Object.assign(legacyCp, cpUpdateDoc);
                  upsertedCp = await legacyCp.save();
                }
              }
              if (!upsertedCp) {
                upsertedCp = await ChannelProduct.findOneAndUpdate(
                  cpTargetFilter,
                  { $set: cpUpdateDoc },
                  { upsert: true, new: true }
                );
              }
              if (upsertedCp?._id) {
                liveEbayChannelProductIds.push(upsertedCp._id);
              }
            }

            ebayLiveFetchSucceeded = !hadError;

            // Reconcile ended/deleted eBay listings only when eBay API responded cleanly
            if (!hadError) {
              const existingChannelProds = await ChannelProduct.find({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                status: { $in: [ChannelProductStatus.ACTIVE, ChannelProductStatus.DRAFT] },
              });

              for (const cp of existingChannelProds) {
                const cpSku = (cp.sku || '').toUpperCase().trim();
                const cpListingId = String(cp.externalListingId || cp.externalProductId || '').trim();
                const isStillActive = cpListingId
                  ? activeListingIds.has(cpListingId)
                  : (cpSku ? activeSkus.has(cpSku) : false);

                if (!isStillActive) {
                  cp.status = ChannelProductStatus.ENDED;
                  cp.syncStatus = SyncStatus.OUT_OF_SYNC;
                  await cp.save();

                  await ProductMapping.updateMany(
                    {
                      organizationId: req.tenantId,
                      channelProductId: cp._id,
                      status: MappingStatus.MAPPED,
                    },
                    {
                      $set: {
                        status: MappingStatus.UNMAPPED,
                        unmappedAt: new Date(),
                        unmappedReason: 'Listing ended or removed from eBay store',
                      },
                    }
                  );
                }
              }

              await EbayService.removeStaleEbayImportedCanonicalProducts({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                activeSkus,
                activeListingIds,
                respectGraceWindow: false,
              });
            }
          } catch (fetchErr: any) {
            logger.warn(`Could not refresh eBay channel catalog directly: ${fetchErr.message}`);
          }
        }

        const channelProdQuery: any = {
          organizationId: req.tenantId,
          channelConnectionId: conn._id,
          status: {
            $nin: [
              ChannelProductStatus.ENDED,
              ChannelProductStatus.UNPUBLISHED,
              ChannelProductStatus.ERROR,
              ChannelProductStatus.DRAFT,
            ],
          },
        };
        if (conn.channelType === ChannelType.EBAY && ebayLiveFetchSucceeded) {
          channelProdQuery._id = { $in: liveEbayChannelProductIds };
        }
        const channelProducts = await ChannelProduct.find(channelProdQuery);

        // Group channel products by externalProductId
        const productMap = new Map<string, any[]>();
        for (const cp of channelProducts) {
          const extId = cp.externalProductId || String(cp._id);
          if (!productMap.has(extId)) {
            productMap.set(extId, []);
          }
          productMap.get(extId)!.push(cp);
        }

        for (const [extId, items] of productMap.entries()) {
          const firstItem = items[0];
          const rawProd = firstItem.rawPayload?.product;
          const rawParentTitle =
            firstItem.rawPayload?.parentTitle ||
            firstItem.rawPayload?.ebayItem?.parentTitle ||
            rawProd?.title;
          const isEbayMultiVar =
            conn.channelType === ChannelType.EBAY &&
            (items.length > 1 || Boolean(firstItem.rawPayload?.isVariation || firstItem.rawPayload?.ebayItem?.isVariation));

          const baseTitle = conn.channelType === ChannelType.EBAY
            ? EbayService.decodeHtmlEntities(
                rawParentTitle ||
                firstItem.title.replace(/\s*\([^)]+\)\s*$/, '').split(' - ')[0] ||
                firstItem.title
              )
            : (rawProd?.title || firstItem.title.split(' - ')[0] || firstItem.title);
          const prefix = conn.channelType === ChannelType.EBAY ? 'EBAY' : 'SH';
          const baseDisplaySku = isEbayMultiVar
            ? `${prefix}-${extId}`.toUpperCase().trim()
            : (firstItem.sku || `${prefix}-${extId}`).toUpperCase().trim();
          let masterSku = baseDisplaySku;
          const disambiguatedMasterSku = conn.channelType === ChannelType.EBAY && extId && !isEbayMultiVar
            ? buildDisambiguatedSku(baseDisplaySku, extId)
            : baseDisplaySku;

          // Transform images to match CanonicalProduct embedded schema: [{ url, altText, position, isPrimary }]
          let images: any[] = [];
          if (conn.channelType === ChannelType.EBAY) {
            const rawImgUrls = firstItem.rawPayload?.images || [];
            images = rawImgUrls.map((url: string, idx: number) => ({
              url,
              altText: baseTitle,
              position: idx,
              isPrimary: idx === 0,
            })).filter((img: any) => img.url && typeof img.url === 'string' && img.url.trim().length > 0);
          } else {
            const rawImages = rawProd?.images && Array.isArray(rawProd.images) && rawProd.images.length > 0
              ? rawProd.images
              : rawProd?.image
              ? [rawProd.image]
              : [];
            images = (Array.isArray(rawImages) ? rawImages : [rawImages])
              .map((img: any, idx: number) => {
                const url = typeof img === 'string' ? img : img?.src || img?.url || '';
                return {
                  url,
                  altText: typeof img === 'object' ? img?.alt || '' : '',
                  position: typeof img === 'object' && typeof img?.position === 'number' ? img.position : idx,
                  isPrimary: idx === 0,
                };
              })
              .filter((img: any) => img.url && typeof img.url === 'string' && img.url.trim().length > 0);
          }

          const rawTags = rawProd?.tags || [];
          const tags = Array.isArray(rawTags)
            ? rawTags
            : typeof rawTags === 'string'
            ? rawTags.split(',').map((t: string) => t.trim()).filter(Boolean)
            : [];

          const description = conn.channelType === ChannelType.EBAY
            ? (firstItem.rawPayload?.description || '')
            : (rawProd?.body_html || '');
          const brand = conn.channelType === ChannelType.EBAY
            ? 'eBay'
            : (rawProd?.vendor || 'Shopify');
          const category = conn.channelType === ChannelType.EBAY
            ? 'General'
            : (rawProd?.product_type || 'General');

          // 1. Try finding existing CanonicalProduct by ProductMapping
          let canonicalProduct: any = null;
          const existingMapping = await ProductMapping.findOne({
            organizationId: req.tenantId,
            channelProductId: firstItem._id,
          });
          if (existingMapping?.canonicalProductId) {
            canonicalProduct = await CanonicalProduct.findOne({
              _id: existingMapping.canonicalProductId,
              organizationId: req.tenantId,
            });
          }

          // 2. Try finding by disambiguated SKU first when distinct listingId exists
          let useDisambiguated = false;
          if (!canonicalProduct && disambiguatedMasterSku !== masterSku) {
            canonicalProduct = await CanonicalProduct.findOne({
              organizationId: req.tenantId,
              masterSku: disambiguatedMasterSku,
            });
            if (canonicalProduct) {
              masterSku = disambiguatedMasterSku;
            }
          }

          // 3. Try finding by variant SKU or masterSku (keeping duplicate Seller Hub SKUs on distinct eBay ItemIDs separate)
          if (!canonicalProduct && firstItem.sku) {
            const existingVar = await ProductVariant.findOne({
              organizationId: req.tenantId,
              sku: firstItem.sku.toUpperCase().trim(),
            });
            if (existingVar) {
              const candidateCp = await CanonicalProduct.findOne({
                _id: existingVar.canonicalProductId,
                organizationId: req.tenantId,
              });
              if (candidateCp) {
                const otherMapped = conn.channelType === ChannelType.EBAY && extId
                  ? await ProductMapping.findOne({
                      organizationId: req.tenantId,
                      canonicalProductId: candidateCp._id,
                      channelConnectionId: conn._id,
                      status: MappingStatus.MAPPED,
                    })
                      .populate('channelProductId', 'externalProductId externalListingId')
                      .lean()
                  : null;
                const otherListingId = String(
                  (otherMapped?.channelProductId as any)?.externalListingId ||
                  (otherMapped?.channelProductId as any)?.externalProductId ||
                  ''
                ).trim();
                if (otherListingId && otherListingId !== extId && !isEbayMultiVar) {
                  useDisambiguated = true;
                  masterSku = disambiguatedMasterSku;
                } else {
                  canonicalProduct = candidateCp;
                }
              }
            }
          }

          // 4. Try finding by masterSku (do not merge distinct SKUs or distinct eBay ItemIDs)
          if (!canonicalProduct && !useDisambiguated) {
            const candidateByMaster = await CanonicalProduct.findOne({
              organizationId: req.tenantId,
              masterSku,
            });
            if (candidateByMaster) {
              const otherMapped = conn.channelType === ChannelType.EBAY && extId
                ? await ProductMapping.findOne({
                    organizationId: req.tenantId,
                    canonicalProductId: candidateByMaster._id,
                    channelConnectionId: conn._id,
                    status: MappingStatus.MAPPED,
                  })
                    .populate('channelProductId', 'externalProductId externalListingId')
                    .lean()
                : null;
              const otherListingId = String(
                (otherMapped?.channelProductId as any)?.externalListingId ||
                (otherMapped?.channelProductId as any)?.externalProductId ||
                ''
              ).trim();
              if (otherListingId && otherListingId !== extId && !isEbayMultiVar) {
                useDisambiguated = true;
                masterSku = disambiguatedMasterSku;
              } else {
                canonicalProduct = candidateByMaster;
              }
            }
          }

          if (canonicalProduct) {
            alreadyImportedProductsCount++;
            const hasPendingProductChanges = await ProductVariant.exists({
              organizationId: req.tenantId,
              canonicalProductId: canonicalProduct._id,
              isDataChanged: true,
            });
            let hasProductChanged = false;
            if (!hasPendingProductChanges || forceReimport) {
              if (baseTitle && canonicalProduct.title !== baseTitle) {
                canonicalProduct.title = baseTitle;
                hasProductChanged = true;
              }
              if (description && canonicalProduct.description !== description) {
                canonicalProduct.description = description;
                hasProductChanged = true;
              }
              if (brand && (conn.channelType !== ChannelType.EBAY || !canonicalProduct.brand) && canonicalProduct.brand !== brand) {
                canonicalProduct.brand = brand;
                hasProductChanged = true;
              }
              if (category && (conn.channelType !== ChannelType.EBAY || !canonicalProduct.category) && canonicalProduct.category !== category) {
                canonicalProduct.category = category;
                hasProductChanged = true;
              }
              if (tags.length > 0) {
                canonicalProduct.tags = tags;
                hasProductChanged = true;
              }
              if (images.length > 0) {
                canonicalProduct.images = images;
                hasProductChanged = true;
              }
            }
            // Preserve Master Base Retail Price. Do not overwrite existing platform base price with store marked-up price.
            if ((!canonicalProduct.defaultRetailPrice || canonicalProduct.defaultRetailPrice <= 0) && firstItem.price !== undefined && firstItem.price > 0) {
              canonicalProduct.defaultRetailPrice = firstItem.price;
              hasProductChanged = true;
            }
            if (canonicalProduct.totalVariants !== items.length) {
              canonicalProduct.totalVariants = items.length;
              hasProductChanged = true;
            }
            if (hasProductChanged || forceReimport) {
              await canonicalProduct.save();
              updatedProductsCount++;
            }
          } else {
            canonicalProduct = await CanonicalProduct.create({
              organizationId: req.tenantId,
              title: baseTitle,
              masterSku,
              displaySku: baseDisplaySku,
              description,
              brand,
              category,
              tags,
              images,
              defaultCostPrice: firstItem.price || 0,
              defaultProfit: 0,
              defaultRetailPrice: firstItem.price || 0,
              totalVariants: items.length,
              status: ProductStatus.ACTIVE,
            });
            newlyImportedProductsCount++;
          }

          // Process variants for this product
          for (const item of items) {
            const rawVarDisplaySku = (item.sku || `${prefix}-VAR-${item.externalVariantId || item.externalProductId}`).toUpperCase().trim();
            const disambiguatedVarSku = conn.channelType === ChannelType.EBAY && extId && !isEbayMultiVar
              ? buildDisambiguatedSku(rawVarDisplaySku, extId)
              : rawVarDisplaySku;
            const preferredVarSku = useDisambiguated ? disambiguatedVarSku : rawVarDisplaySku;

            let variant: any = null;
            if (item._id) {
              const varMap = await ProductMapping.findOne({
                organizationId: req.tenantId,
                channelProductId: item._id,
              });
              if (varMap?.canonicalVariantId) {
                variant = await ProductVariant.findOne({
                  _id: varMap.canonicalVariantId,
                  organizationId: req.tenantId,
                });
              }
            }

            if (!variant) {
              variant = await ProductVariant.findOne({
                organizationId: req.tenantId,
                canonicalProductId: canonicalProduct._id,
                sku: { $in: Array.from(new Set([preferredVarSku, rawVarDisplaySku, disambiguatedVarSku])) },
              });
            }

            if (!variant && !useDisambiguated) {
              const globalVar = await ProductVariant.findOne({
                organizationId: req.tenantId,
                sku: preferredVarSku,
              });
              if (globalVar && String(globalVar.canonicalProductId) === String(canonicalProduct._id)) {
                variant = globalVar;
              }
            }

            let finalVarSku = preferredVarSku;
            if (!variant && (await ProductVariant.exists({ organizationId: req.tenantId, sku: preferredVarSku }))) {
              finalVarSku = disambiguatedVarSku;
              if (await ProductVariant.exists({ organizationId: req.tenantId, sku: finalVarSku })) {
                finalVarSku = `${disambiguatedVarSku}-${String(item._id).slice(-4).toUpperCase()}`;
              }
            }

            if (variant) {
              let hasVarChanged = false;
              if (variant.displaySku !== rawVarDisplaySku) {
                variant.displaySku = rawVarDisplaySku;
                hasVarChanged = true;
              }
              const rawVar = item.rawPayload?.variant;
              const varTitle = rawVar?.title && rawVar.title !== 'Default Title' ? rawVar.title : item.title;
              if (varTitle && variant.title !== varTitle) {
                variant.title = varTitle;
                hasVarChanged = true;
              }
              // Preserve Variant Base Retail Price. Do not overwrite existing platform base price with store marked-up price.
              if ((!variant.retailPrice || variant.retailPrice <= 0) && item.price !== undefined && item.price > 0) {
                variant.retailPrice = item.price;
                hasVarChanged = true;
              }
              if (item.barcode && variant.barcode !== item.barcode) {
                variant.barcode = item.barcode;
                hasVarChanged = true;
              }
              if (hasVarChanged || forceReimport) {
                await variant.save();
              }

              const invItem = await InventoryItem.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
              });
              // Preserve existing platform warehouse stock unless user explicitly runs forceReimport;
              // prevents eBay safety-reserve quantities from overwriting original warehouse stock during normal imports.
              if (forceReimport && invItem && typeof item.inventoryQuantity === 'number') {
                const safeStock = Math.max(0, item.inventoryQuantity);
                const hasPendingLocalChanges = invItem.isDataChanged === true || variant.isDataChanged === true;
                if (!hasPendingLocalChanges && invItem.trackedStock !== safeStock) {
                  const prevTracked = invItem.trackedStock;
                  invItem.trackedStock = safeStock;
                  invItem.availableToAllocate = Math.max(
                    0,
                    safeStock - invItem.reservedStock - invItem.safetyStock
                  );
                  await invItem.save();

                  await InventoryMovement.create({
                    organizationId: req.tenantId,
                    canonicalVariantId: variant._id,
                    changeType: InventoryChangeType.RECONCILIATION,
                    quantityChanged: safeStock - prevTracked,
                    previousTrackedStock: prevTracked,
                    newTrackedStock: safeStock,
                    reason: `Imported stock update from ${conn.name} (${conn.channelType})`,
                  });
                }
              }
            } else {
              const rawVar = item.rawPayload?.variant;
              const varTitle = rawVar?.title && rawVar.title !== 'Default Title' ? rawVar.title : item.title;

              variant = await ProductVariant.create({
                organizationId: req.tenantId,
                canonicalProductId: canonicalProduct._id,
                sku: finalVarSku,
                displaySku: rawVarDisplaySku,
                barcode: item.barcode || undefined,
                title: varTitle,
                costPrice: item.price || 0,
                profit: 0,
                retailPrice: item.price || 0,
                compareAtPrice: rawVar?.compare_at_price ? parseFloat(rawVar.compare_at_price) : undefined,
                weight: rawVar?.weight || 0,
                weightUnit: rawVar?.weight_unit || 'lb',
              });

              // Create inventory record (clamping at 0 to avoid negative inventory validation errors)
              const stock = Math.max(0, item.inventoryQuantity || 0);
              await InventoryItem.create({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                sku: variant.sku,
                trackedStock: stock,
                reservedStock: 0,
                safetyStock: 0,
                availableToAllocate: stock,
                lowStockThreshold: 5,
              });

              if (stock > 0) {
                await InventoryMovement.create({
                  organizationId: req.tenantId,
                  canonicalVariantId: variant._id,
                  changeType: InventoryChangeType.RESTOCK,
                  quantityChanged: stock,
                  previousTrackedStock: 0,
                  newTrackedStock: stock,
                  reason: `Imported from ${conn.name} (${conn.channelType}) catalog`,
                  performedBy: req.user?.userId,
                });
              }

              newlyImportedVariantsCount++;
            }

            // Safely establish unique 1:1 ProductMapping without duplicate key collisions
            const applyMappingSet = {
              canonicalProductId: canonicalProduct._id,
              canonicalVariantId: variant._id,
              channelConnectionId: conn._id,
              channelProductId: item._id,
              channelType: conn.channelType,
              mappingConfidence: MappingConfidence.EXACT_SKU,
              syncPrice: true,
              syncInventory: true,
              status: MappingStatus.MAPPED,
              updatedAt: new Date(),
            };
            try {
              const byChannelProd = await ProductMapping.findOne({
                organizationId: req.tenantId,
                channelProductId: item._id,
              });
              const byVariantConn = await ProductMapping.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                channelConnectionId: conn._id,
              }).sort({ status: 1, updatedAt: -1 });

              if (
                byChannelProd &&
                byVariantConn &&
                byChannelProd._id.toString() !== byVariantConn._id.toString()
              ) {
                await ProductMapping.deleteOne({ _id: byChannelProd._id });
              }

              const targetMapping = byVariantConn || byChannelProd;
              if (targetMapping) {
                const snapUpdate: Record<string, any> = { ...applyMappingSet };
                const existingSnap = (targetMapping as any).lastPricingSnapshot;
                if (conn.channelType === ChannelType.EBAY && existingSnap) {
                  if (forceReimport) {
                    snapUpdate['lastPricingSnapshot.finalStorePrice'] = item.price || existingSnap.finalStorePrice;
                    snapUpdate['lastPricingSnapshot.stock'] = typeof item.inventoryQuantity === 'number'
                      ? item.inventoryQuantity
                      : existingSnap.stock;
                    snapUpdate['lastPricingSnapshot.syncedAt'] = new Date();
                  } else {
                    // Keep previously pushed snapshot intact on ChannelProduct if not force-reimporting
                    let restoreCp = false;
                    if (typeof existingSnap.finalStorePrice === 'number' && item.price !== existingSnap.finalStorePrice) {
                      item.price = existingSnap.finalStorePrice;
                      restoreCp = true;
                    }
                    if (typeof existingSnap.stock === 'number' && item.inventoryQuantity !== existingSnap.stock) {
                      item.inventoryQuantity = existingSnap.stock;
                      restoreCp = true;
                    }
                    if (restoreCp && typeof item.save === 'function') {
                      await item.save();
                    }
                  }
                }
                await ProductMapping.updateOne(
                  { _id: targetMapping._id },
                  {
                    $set: snapUpdate,
                    $unset: { unmappedAt: 1, unmappedReason: 1 },
                  }
                );
              } else {
                await ProductMapping.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    canonicalVariantId: variant._id,
                    channelConnectionId: conn._id,
                  },
                  {
                    $set: applyMappingSet,
                    $unset: { unmappedAt: 1, unmappedReason: 1 },
                  },
                  { upsert: true, new: true }
                );
              }
              mappedCount++;
            } catch (mapErr: any) {
              if (mapErr?.code === 11000) {
                try {
                  await ProductMapping.deleteMany({
                    organizationId: req.tenantId,
                    $or: [
                      { channelProductId: item._id },
                      {
                        canonicalVariantId: variant._id,
                        channelConnectionId: conn._id,
                        status: MappingStatus.MAPPED,
                      },
                    ],
                  });
                  await ProductMapping.create(applyMappingSet);
                  mappedCount++;
                } catch (retryErr: any) {
                  logger.warn(`Could not resolve mapping conflict for channel product ${item._id}: ${retryErr.message}`);
                }
              } else {
                logger.warn(`Could not establish mapping for channel product ${item._id}: ${mapErr.message}`);
              }
            }
          }
        }
      }

      const channelLabel = connections.length === 1 ? `${connections[0].name} (${connections[0].channelType})` : 'your connected stores';
      const alreadyImported = newlyImportedProductsCount === 0 && alreadyImportedProductsCount > 0 && !forceReimport && updatedProductsCount === 0;

      logger.info(
        `Import summary for ${channelLabel}: ${newlyImportedProductsCount} new products, ${alreadyImportedProductsCount} already existing, ${updatedProductsCount} updated products, ${newlyImportedVariantsCount} new variants, ${mappedCount} mappings.`
      );

      let responseMessage = '';
      if (newlyImportedProductsCount > 0) {
        responseMessage = `Successfully imported ${newlyImportedProductsCount} new products (${newlyImportedVariantsCount} variants) from ${channelLabel} into Master Catalog!`;
      } else if (updatedProductsCount > 0) {
        responseMessage = `Successfully synchronized ${updatedProductsCount} products with latest prices and stock from ${channelLabel}!`;
      } else {
        responseMessage = `All products from ${channelLabel} are already imported and up-to-date in the Master Catalog (${alreadyImportedProductsCount} products).`;
      }

      return res.json({
        success: true,
        data: {
          alreadyImported,
          alreadyImportedCount: alreadyImportedProductsCount,
          importedProductsCount: newlyImportedProductsCount,
          updatedProductsCount,
          importedVariantsCount: newlyImportedVariantsCount,
          mappedCount,
          channelName: connections.length === 1 ? connections[0].name : 'All Channels',
          channelType: connections.length === 1 ? connections[0].channelType : undefined,
          message: responseMessage,
        },
      });
    } catch (error: any) {
      logger.error('Failed to import products to master catalog:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to import products to canonical catalog' },
      });
    }
  }


  // DELETE /api/v1/sync/jobs - Clear completed or failed sync jobs
  static async clearJobs(req: Request, res: Response) {
    try {
      const { status } = req.query;
      const channelConnectionId = (req.query.channelConnectionId as string) || (req.query.channelId as string);
      const filter: any = { organizationId: req.tenantId };
      if (channelConnectionId) {
        filter.channelConnectionId = channelConnectionId;
      }
      const clearableStatuses = [SyncJobStatus.COMPLETED, SyncJobStatus.FAILED, SyncJobStatus.CANCELLED];
      if (status) {
        const upperStatus = (status as string).toUpperCase() as SyncJobStatus;
        if (!clearableStatuses.includes(upperStatus)) {
          return res.status(400).json({
            success: false,
            error: { message: 'Only COMPLETED, FAILED, or CANCELLED jobs can be cleared', code: 'INVALID_STATUS' },
          });
        }
        filter.status = upperStatus;
      } else {
        filter.status = { $in: [SyncJobStatus.COMPLETED, SyncJobStatus.FAILED] };
      }

      const result = await SyncJob.deleteMany(filter);
      return res.json({
        success: true,
        data: {
          deletedCount: result.deletedCount,
          message: `Cleared ${result.deletedCount} sync jobs from history.`,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to clear sync jobs' },
      });
    }
  }

  // POST /api/v1/sync/jobs/:id/retry - Retry a failed sync job
  static async retryJob(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const job = await SyncJob.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!job) {
        return res.status(404).json({
          success: false,
          error: { message: 'Sync job not found', code: 'NOT_FOUND' },
        });
      }

      if (job.status === SyncJobStatus.PROCESSING) {
        return res.status(400).json({
          success: false,
          error: { message: 'Sync job is already processing', code: 'ALREADY_PROCESSING' },
        });
      }

      let connection: any = null;
      if (job.channelConnectionId) {
        connection = await ChannelConnection.findOne({ _id: job.channelConnectionId, organizationId: req.tenantId });
        if (!connection) {
          return res.status(404).json({
            success: false,
            error: { message: 'Target channel connection no longer exists', code: 'CHANNEL_NOT_FOUND' },
          });
        }
      }

      job.status = SyncJobStatus.PROCESSING;
      job.attemptCount += 1;
      job.errorMessage = undefined;
      await job.save();

      SyncController.scheduleSyncJobExecution(job, req.tenantId!, connection);

      return res.json({
        success: true,
        data: job,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to retry sync job' },
      });
    }
  }


  // POST /api/v1/sync/reconcile-ebay - Verify mapped items exist on eBay and resolve discrepancies automatically
  static async reconcileEbay(req: Request, res: Response) {
    try {
      const { channelConnectionId } = req.body;
      const connQuery: any = {
        organizationId: req.tenantId,
        channelType: ChannelType.EBAY,
        status: ChannelStatus.ACTIVE,
      };
      if (channelConnectionId) {
        connQuery._id = channelConnectionId;
      }

      const connections = await ChannelConnection.find(connQuery);
      if (connections.length === 0) {
        return res.status(404).json({
          success: false,
          error: { message: 'No active eBay channel connection found', code: 'NO_EBAY_CONNECTION' },
        });
      }

      const allResults: any[] = [];
      for (const conn of connections) {
        const result = await EbayService.reconcileEbaySync(req.tenantId, conn);
        allResults.push({
          channelConnectionId: conn._id,
          channelName: conn.name,
          ...result,
        });
      }

      return res.json({
        success: true,
        data: {
          results: allResults,
          message: `Reconciliation check completed for ${connections.length} eBay connection(s).`,
        },
      });
    } catch (error: any) {
      logger.error('Failed to run eBay reconciliation:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to run eBay reconciliation' },



      });
    }
  }
}
