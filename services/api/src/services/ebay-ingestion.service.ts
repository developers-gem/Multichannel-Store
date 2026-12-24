import mongoose from 'mongoose';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  InventoryMovement,
  ChannelProduct,
  ProductMapping,
} from '../database/models';
import {
  ChannelType,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
  ProductStatus,
  InventoryChangeType,
} from '@multichannel/shared';
import { logger } from '../utils/logger';
import { NotificationService } from './notification.service';

export interface IngestEbayItemParams {
  organizationId: mongoose.Types.ObjectId | string;
  connection: any;
  ebayItem: any;
  session?: mongoose.ClientSession;
}

export interface IngestEbayItemResult {
  canonicalProductId: any;
  canonicalVariantId: any;
  channelProductId: any;
  mappingId: any;
  isNewProduct: boolean;
  isNewVariant: boolean;
  sku: string;
  listingId: string;
}

export class EbayIngestionService {
  /**
   * Dedicated ingestion service that processes incoming eBay item payloads,
   * checks for existing SKU/ID matches in our database, and safely upserts
   * new products into our platform catalog and establishes strict 1:1 mappings.
   */
  static async ingestItem(params: IngestEbayItemParams): Promise<IngestEbayItemResult> {
    const { organizationId, connection, ebayItem } = params;

    const listingId = String(
      ebayItem.listingId || ebayItem.itemId || ebayItem.offerId || ''
    ).trim();

    // Extract or generate deterministic SKU
    let rawSku = (ebayItem.sku || ebayItem.SKU || ebayItem.customLabel || '').trim();
    if (!rawSku && listingId) {
      rawSku = `EBAY-${listingId}`;
    }
    if (!rawSku) {
      rawSku = `EBAY-ITEM-${Date.now()}`;
    }
    const cleanSku = rawSku.toUpperCase();

    const title = (
      ebayItem.title ||
      ebayItem.product?.title ||
      ebayItem.Item?.Title ||
      cleanSku
    ).trim();

    const description = (
      ebayItem.description ||
      ebayItem.product?.description ||
      ebayItem.Item?.Description ||
      title
    ).trim();

    // Price extraction
    let price = 0;
    if (typeof ebayItem.price === 'number') {
      price = ebayItem.price;
    } else if (typeof ebayItem.price?.value === 'string' || typeof ebayItem.price?.value === 'number') {
      price = parseFloat(String(ebayItem.price.value)) || 0;
    } else if (typeof ebayItem.price === 'string') {
      price = parseFloat(ebayItem.price) || 0;
    } else if (ebayItem.pricingSummary?.price?.value) {
      price = parseFloat(String(ebayItem.pricingSummary.price.value)) || 0;
    } else if (ebayItem.Item?.SellingStatus?.CurrentPrice?.Value) {
      price = parseFloat(String(ebayItem.Item.SellingStatus.CurrentPrice.Value)) || 0;
    }

    // Quantity extraction
    let quantity = 0;
    if (typeof ebayItem.quantity === 'number') {
      quantity = ebayItem.quantity;
    } else if (typeof ebayItem.availableQuantity === 'number') {
      quantity = ebayItem.availableQuantity;
    } else if (ebayItem.availability?.shipToLocationAvailability?.quantity !== undefined) {
      quantity = parseInt(String(ebayItem.availability.shipToLocationAvailability.quantity), 10) || 0;
    } else if (ebayItem.Item?.Quantity !== undefined) {
      quantity = parseInt(String(ebayItem.Item.Quantity), 10) || 0;
    } else if (typeof ebayItem.quantity === 'string') {
      quantity = parseInt(ebayItem.quantity, 10) || 0;
    }
    quantity = Math.max(0, quantity);

    const offerId = ebayItem.offerId || '';
    const rawImages = Array.isArray(ebayItem.images) && ebayItem.images.length > 0
      ? ebayItem.images
      : (ebayItem.product?.imageUrls || ebayItem.Item?.PictureDetails?.PictureURL || []);
    const images: string[] = (Array.isArray(rawImages) ? rawImages : [rawImages])
      .filter((url: any) => typeof url === 'string' && url.startsWith('http'));

    const brand =
      ebayItem.aspects?.Brand?.[0] ||
      ebayItem.product?.aspects?.Brand?.[0] ||
      ebayItem.brand ||
      'Generic';

    const category =
      ebayItem.aspects?.Type?.[0] ||
      ebayItem.product?.aspects?.Type?.[0] ||
      ebayItem.category ||
      'General';

    // 1. Idempotently find or create ChannelProduct
    let channelProduct = await ChannelProduct.findOne({
      organizationId,
      channelConnectionId: connection._id,
      $or: [
        { sku: cleanSku },
        ...(listingId
          ? [
              { externalProductId: listingId, externalVariantId: cleanSku },
              { externalProductId: listingId, externalVariantId: { $in: ['', null] } },
            ]
          : []),
      ],
    });

    // NEVER resurrect a product whose ChannelProduct record was marked ENDED (deleted/unmapped from platform)
    if (channelProduct && channelProduct.status === ChannelProductStatus.ENDED) {
      logger.info(`[eBay Ingestion] Skipping ended/tombstoned ChannelProduct SKU ${cleanSku} (Listing: ${listingId || 'N/A'}) to prevent resurrection.`);
      return {
        canonicalProductId: null,
        canonicalVariantId: null,
        channelProductId: channelProduct._id,
        mappingId: null,
        isNewProduct: false,
        isNewVariant: false,
        sku: cleanSku,
        listingId,
      };
    }

    const wasOutOfSync = Boolean(channelProduct && channelProduct.syncStatus === SyncStatus.OUT_OF_SYNC);

    const isLiveActive = Boolean(
      ebayItem.inTradingActiveList !== false &&
      (
        ebayItem.isPublished === true ||
        ebayItem.offerStatus === 'PUBLISHED' ||
        (listingId && listingId.length > 0 && !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(ebayItem.offerStatus || '').toUpperCase()))
      )
    );

    const channelProductPayload: any = {
      organizationId,
      channelConnectionId: connection._id,
      channelType: ChannelType.EBAY,
      externalProductId: listingId || cleanSku,
      externalVariantId: cleanSku,
      externalListingId: listingId || undefined,
      title,
      sku: cleanSku,
      barcode: '',
      price,
      inventoryQuantity: quantity,
      status: isLiveActive ? ChannelProductStatus.ACTIVE : ChannelProductStatus.ENDED,
      syncStatus: !isLiveActive || wasOutOfSync ? SyncStatus.OUT_OF_SYNC : SyncStatus.SYNCED,
      lastSyncedAt: new Date(),
      rawPayload: {
        ...(channelProduct?.rawPayload || {}),
        ebayItem: ebayItem.raw || ebayItem,
        images,
        description,
        listingId,
        offerId,
      },
    };

    if (channelProduct) {
      Object.assign(channelProduct, channelProductPayload);
      await channelProduct.save();
    } else {
      channelProduct = await ChannelProduct.create(channelProductPayload);
    }

    // 2. Find or match CanonicalProduct
    let isNewProduct = false;
    let canonicalProduct: any = null;
    const existingVariant = await ProductVariant.findOne({
      organizationId,
      sku: cleanSku,
    });

    if (existingVariant) {
      canonicalProduct = await CanonicalProduct.findOne({
        _id: existingVariant.canonicalProductId,
        organizationId,
      });
    }

    if (!canonicalProduct) {
      canonicalProduct = await CanonicalProduct.findOne({
        organizationId,
        $or: [
          { masterSku: cleanSku },
          { title: { $regex: `^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } },
        ],
      });
    }

    if (!canonicalProduct) {
      // If the item on eBay is ended, unpublished, or inactive, NEVER auto-create a CanonicalProduct in the Master Catalog!
      if (!isLiveActive) {
        return {
          canonicalProductId: null,
          canonicalVariantId: null,
          channelProductId: channelProduct._id,
          mappingId: null,
          isNewProduct: false,
          isNewVariant: false,
          sku: cleanSku,
          listingId,
        };
      }

      canonicalProduct = await CanonicalProduct.create({
        organizationId,
        title,
        masterSku: cleanSku,
        description,
        brand,
        category,
        tags: ['eBay'],
        images: images.map((url: string, idx: number) => ({
          url,
          altText: title,
          position: idx + 1,
          isPrimary: idx === 0,
        })),
        defaultCostPrice: price,
        defaultProfit: 0,
        defaultRetailPrice: price,
        totalVariants: 1,
        status: ProductStatus.ACTIVE,
      });
      isNewProduct = true;
      logger.info(`[eBay Ingestion] Created new CanonicalProduct "${title}" (SKU: ${cleanSku})`);
    } else if (!wasOutOfSync) {
      // Backfill missing description/images only; never overwrite existing Master Catalog details during polling
      let canonicalChanged = false;
      if ((!canonicalProduct.defaultRetailPrice || canonicalProduct.defaultRetailPrice <= 0) && price > 0) {
        canonicalProduct.defaultRetailPrice = price;
        canonicalChanged = true;
      }
      if (title && (canonicalProduct.title.startsWith('eBay Item') || canonicalProduct.title.startsWith('EBAY-'))) {
        canonicalProduct.title = title;
        canonicalChanged = true;
      }
      if (!canonicalProduct.description && description) {
        canonicalProduct.description = description;
        canonicalChanged = true;
      }
      if (canonicalProduct.images.length === 0 && images.length > 0) {
        canonicalProduct.images = images.map((url: string, idx: number) => ({
          url,
          altText: title,
          position: idx + 1,
          isPrimary: idx === 0,
        }));
        canonicalChanged = true;
      }
      if (canonicalChanged) {
        await canonicalProduct.save();
      }
    }

    // 3. Find or create ProductVariant
    let isNewVariant = false;
    let variant = await ProductVariant.findOne({
      organizationId,
      sku: cleanSku,
    });

    if (!variant) {
      variant = await ProductVariant.create({
        organizationId,
        canonicalProductId: canonicalProduct._id,
        sku: cleanSku,
        title,
        costPrice: price,
        profit: 0,
        retailPrice: price,
      });
      isNewVariant = true;
      logger.info(`[eBay Ingestion] Created ProductVariant for SKU ${cleanSku}`);
    } else if (!variant.isDataChanged && !wasOutOfSync) {
      let varChanged = false;
      // Preserve existing Master Variant price & title
      if ((!variant.retailPrice || variant.retailPrice <= 0) && price > 0) {
        variant.retailPrice = price;
        varChanged = true;
      }
      if (!variant.title && title) {
        variant.title = title;
        varChanged = true;
      }
      if (varChanged) {
        await variant.save();
      }
    }

    // 4. Ensure InventoryItem exists (never overwrite existing platform Master trackedStock during background polling)
    let invItem = await InventoryItem.findOne({
      organizationId,
      canonicalVariantId: variant._id,
    });

    if (!invItem) {
      invItem = await InventoryItem.create({
        organizationId,
        canonicalVariantId: variant._id,
        sku: cleanSku,
        trackedStock: quantity,
        reservedStock: 0,
        safetyStock: 0,
        availableToAllocate: quantity,
        lowStockThreshold: 5,
      });

      if (quantity > 0) {
        await InventoryMovement.create({
          organizationId,
          canonicalVariantId: variant._id,
          changeType: InventoryChangeType.RESTOCK,
          quantityChanged: quantity,
          previousTrackedStock: 0,
          newTrackedStock: quantity,
          reason: `Ingested from eBay item ${listingId || cleanSku}`,
        });
      }
    } else if (wasOutOfSync && channelProduct && channelProduct.syncStatus !== SyncStatus.OUT_OF_SYNC && isLiveActive) {
      channelProduct.syncStatus = SyncStatus.OUT_OF_SYNC;
      await channelProduct.save();
    }

    // 5. Establish unique ProductMapping (never override an explicit UNMAPPED status)
    let mapping = await ProductMapping.findOne({
      organizationId,
      $or: [
        { channelProductId: channelProduct._id },
        { canonicalVariantId: variant._id, channelConnectionId: connection._id },
      ],
    });

    if (mapping) {
      // Preserve recent store-level pricing/stock snapshots against stale eBay polling reads
      const ebaySnap = (mapping as any).lastPricingSnapshot;
      const withinEbaySnapGrace = Boolean(
        ebaySnap?.syncedAt && Date.now() - new Date(ebaySnap.syncedAt).getTime() < 5 * 60 * 1000
      );
      if (withinEbaySnapGrace && channelProduct) {
        let snapPreserved = false;
        if (typeof ebaySnap.finalStorePrice === 'number' && channelProduct.price !== ebaySnap.finalStorePrice) {
          channelProduct.price = ebaySnap.finalStorePrice;
          snapPreserved = true;
        }
        if (typeof ebaySnap.stock === 'number' && channelProduct.inventoryQuantity !== ebaySnap.stock) {
          channelProduct.inventoryQuantity = ebaySnap.stock;
          snapPreserved = true;
        }
        if (snapPreserved && typeof channelProduct.save === 'function') {
          await channelProduct.save();
        }
      }

      if (mapping.status === MappingStatus.UNMAPPED) {
        logger.info(`[eBay Ingestion] Preserving UNMAPPED status for SKU ${cleanSku} without auto-remapping.`);
      } else {
        mapping.canonicalProductId = canonicalProduct._id;
        mapping.canonicalVariantId = variant._id;
        mapping.channelConnectionId = connection._id;
        mapping.channelProductId = channelProduct._id;
        mapping.channelType = ChannelType.EBAY;
        mapping.mappingConfidence = MappingConfidence.EXACT_SKU;
        mapping.syncPrice = true;
        mapping.syncInventory = true;
        mapping.status = MappingStatus.MAPPED;
        mapping.updatedAt = new Date();
        mapping.unmappedAt = undefined;
        mapping.unmappedReason = undefined;
        await mapping.save();
      }
    } else {
      try {
        mapping = await ProductMapping.create({
          organizationId,
          canonicalProductId: canonicalProduct._id,
          canonicalVariantId: variant._id,
          channelConnectionId: connection._id,
          channelProductId: channelProduct._id,
          channelType: ChannelType.EBAY,
          mappingConfidence: MappingConfidence.EXACT_SKU,
          syncPrice: true,
          syncInventory: true,
          status: MappingStatus.MAPPED,
        });
      } catch (mapErr: any) {
        if (mapErr.code === 11000) {
          const existingByVariant = await ProductMapping.findOne({
            organizationId,
            canonicalVariantId: variant._id,
            channelConnectionId: connection._id,
          });
          if (existingByVariant?.status === MappingStatus.UNMAPPED) {
            mapping = existingByVariant;
            logger.info(`[eBay Ingestion] Preserving UNMAPPED status for SKU ${cleanSku} on conflict.`);
          } else {
            mapping = await ProductMapping.findOneAndUpdate(
              {
                organizationId,
                canonicalVariantId: variant._id,
                channelConnectionId: connection._id,
              },
              {
                $set: {
                  canonicalProductId: canonicalProduct._id,
                  channelProductId: channelProduct._id,
                  channelType: ChannelType.EBAY,
                  mappingConfidence: MappingConfidence.EXACT_SKU,
                  syncPrice: true,
                  syncInventory: true,
                  status: MappingStatus.MAPPED,
                  updatedAt: new Date(),
                },
                $unset: { unmappedAt: 1, unmappedReason: 1 },
              },
              { new: true, upsert: true }
            );
          }
        } else {
          throw mapErr;
        }
      }
    }

    if (isNewProduct || isNewVariant) {
      await NotificationService.notifyProductUploaded({
        organizationId,
        productTitle: title,
        channelName: connection.name || 'eBay',
        channelType: ChannelType.EBAY,
        sku: cleanSku,
      });
    }

    return {
      canonicalProductId: canonicalProduct._id,
      canonicalVariantId: variant._id,
      channelProductId: channelProduct._id,
      mappingId: mapping?.status === MappingStatus.MAPPED ? mapping._id : null,
      isNewProduct,
      isNewVariant,
      sku: cleanSku,
      listingId,
    };
  }
}

