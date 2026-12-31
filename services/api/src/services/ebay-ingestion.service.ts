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
import { buildDisambiguatedSku } from '../utils/listing-summary';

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

    // 1. Idempotently find or create ChannelProduct (scoped by listingId when present so duplicate Seller Hub SKUs remain distinct listings)
    let channelProduct = await ChannelProduct.findOne(
      listingId
        ? {
            organizationId,
            channelConnectionId: connection._id,
            $or: [
              { externalProductId: listingId, externalVariantId: cleanSku },
              { externalListingId: listingId, sku: cleanSku },
              { externalProductId: listingId, externalVariantId: { $in: ['', null] } },
            ],
          }
        : {
            organizationId,
            channelConnectionId: connection._id,
            sku: cleanSku,
          }
    );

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

    const hadExistingChannelProduct = Boolean(channelProduct);
    if (channelProduct) {
      Object.assign(channelProduct, channelProductPayload);
      await channelProduct.save();
    } else if (isLiveActive) {
      channelProduct = await ChannelProduct.create(channelProductPayload);
    }

    if (!isLiveActive || !channelProduct) {
      return {
        canonicalProductId: null,
        canonicalVariantId: null,
        channelProductId: channelProduct?._id ?? null,
        mappingId: null,
        isNewProduct: false,
        isNewVariant: false,
        sku: cleanSku,
        listingId,
      };
    }

    // 2. Find or match CanonicalProduct (group multi-variation listings sharing the same listingId together)
    let isNewProduct = false;
    let canonicalProduct: any = null;
    const isMultiVariationItem = Boolean(
      ebayItem.isVariation ||
      ebayItem.raw?.isVariation ||
      ebayItem.raw?.source === 'TRADING_API_VARIATION'
    );
    const parentTitle = (
      ebayItem.parentTitle ||
      ebayItem.raw?.parentTitle ||
      (isMultiVariationItem ? ebayItem.description : '') ||
      title
    ).trim();

    if (hadExistingChannelProduct && channelProduct?._id) {
      const existingcpMapping = await ProductMapping.findOne({
        organizationId,
        channelProductId: channelProduct._id,
      });
      if (existingcpMapping?.canonicalProductId) {
        canonicalProduct = await CanonicalProduct.findOne({
          _id: existingcpMapping.canonicalProductId,
          organizationId,
        });
      }
    }

    let useDisambiguatedSku = false;
    const disambiguatedKey = listingId ? buildDisambiguatedSku(cleanSku, listingId) : cleanSku;

    if (!canonicalProduct && listingId && disambiguatedKey !== cleanSku) {
      const disambigVar = await ProductVariant.findOne({
        organizationId,
        sku: disambiguatedKey,
      });
      if (disambigVar) {
        canonicalProduct = await CanonicalProduct.findOne({
          _id: disambigVar.canonicalProductId,
          organizationId,
        });
      }
    }

    if (!canonicalProduct && !isMultiVariationItem) {
      const existingVariant = await ProductVariant.findOne({
        organizationId,
        sku: cleanSku,
      });

      if (existingVariant) {
        // Check if this bare SKU already maps to a DIFFERENT live eBay listingId (duplicate SKU like 6ZD17AE#LS1)
        const mappedOtherEbay = listingId
          ? await ProductMapping.findOne({
              organizationId,
              canonicalVariantId: existingVariant._id,
              channelConnectionId: connection._id,
              status: MappingStatus.MAPPED,
            })
          : null;
        const otherCp: any = mappedOtherEbay?.channelProductId
          ? (typeof mappedOtherEbay.channelProductId === 'object' && (mappedOtherEbay.channelProductId as any).externalProductId
              ? mappedOtherEbay.channelProductId
              : await ChannelProduct.findOne({ _id: mappedOtherEbay.channelProductId }))
          : null;
        const otherListingId = String(otherCp?.externalListingId || otherCp?.externalProductId || '').trim();
        if (otherListingId && otherListingId !== listingId) {
          useDisambiguatedSku = true;
        } else {
          canonicalProduct = await CanonicalProduct.findOne({
            _id: existingVariant.canonicalProductId,
            organizationId,
          });
        }
      }
    }

    // Check if another variation of the same eBay ItemID (listingId) is already mapped to a parent CanonicalProduct
    if (!canonicalProduct && listingId && isMultiVariationItem) {
      const siblingChProds = await ChannelProduct.find({
        organizationId,
        channelConnectionId: connection._id,
        channelType: ChannelType.EBAY,
        $or: [{ externalListingId: listingId }, { externalProductId: listingId }],
      })
        .select('_id')
        .lean();

      if (siblingChProds.length > 0) {
        const siblingMapping = await ProductMapping.findOne({
          organizationId,
          channelConnectionId: connection._id,
          channelProductId: { $in: siblingChProds.map((cp) => cp._id) },
        }).lean();

        if (siblingMapping?.canonicalProductId) {
          canonicalProduct = await CanonicalProduct.findOne({
            _id: siblingMapping.canonicalProductId,
            organizationId,
          });
        }
      }
    }

    if (!canonicalProduct && !useDisambiguatedSku) {
      const titleCandidates = Array.from(new Set([parentTitle, title].filter(Boolean)));
      const candidateProd = await CanonicalProduct.findOne({
        organizationId,
        $or: [
          ...(disambiguatedKey !== cleanSku ? [{ masterSku: disambiguatedKey }] : []),
          { masterSku: cleanSku },
          ...(listingId ? [{ masterSku: `EBAY-${listingId}` }] : []),
          ...(!isMultiVariationItem && titleCandidates.length > 0
            ? titleCandidates.map((t) => ({
                title: { $regex: `^${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
              }))
            : []),
        ],
      });
      if (candidateProd) {
        const mappedOther = listingId
          ? await ProductMapping.findOne({
              organizationId,
              canonicalProductId: candidateProd._id,
              channelConnectionId: connection._id,
              status: MappingStatus.MAPPED,
            })
          : null;
        const otherCp: any = mappedOther?.channelProductId
          ? (typeof mappedOther.channelProductId === 'object' && (mappedOther.channelProductId as any).externalProductId
              ? mappedOther.channelProductId
              : await ChannelProduct.findOne({ _id: mappedOther.channelProductId }))
          : null;
        const otherListingId = String(otherCp?.externalListingId || otherCp?.externalProductId || '').trim();
        if (otherListingId && otherListingId !== listingId) {
          useDisambiguatedSku = true;
        } else {
          canonicalProduct = candidateProd;
        }
      }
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

      const masterTitle = isMultiVariationItem ? parentTitle : title;
      const masterSkuForProduct = isMultiVariationItem && listingId
        ? `EBAY-${listingId}`
        : (useDisambiguatedSku ? disambiguatedKey : cleanSku);
      canonicalProduct = await CanonicalProduct.create({
        organizationId,
        title: masterTitle,
        masterSku: masterSkuForProduct,
        displaySku: isMultiVariationItem && listingId ? `EBAY-${listingId}` : cleanSku,
        description,
        brand,
        category,
        tags: ['eBay'],
        images: images.map((url: string, idx: number) => ({
          url,
          altText: masterTitle,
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
      logger.info(`[eBay Ingestion] Created new CanonicalProduct "${masterTitle}" (SKU: ${masterSkuForProduct})`);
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
    const effectiveVariantSku = useDisambiguatedSku ? disambiguatedKey : cleanSku;
    let variant = await ProductVariant.findOne({
      organizationId,
      canonicalProductId: canonicalProduct._id,
      sku: { $in: Array.from(new Set([effectiveVariantSku, cleanSku, disambiguatedKey])) },
    });
    if (!variant && !useDisambiguatedSku) {
      variant = await ProductVariant.findOne({
        organizationId,
        sku: cleanSku,
      });
      if (variant && String(variant.canonicalProductId) !== String(canonicalProduct._id)) {
        variant = null;
      }
    }

    if (!variant) {
      const collision = await ProductVariant.findOne({ organizationId, sku: effectiveVariantSku });
      const finalVarSku = collision ? disambiguatedKey : effectiveVariantSku;
      variant = await ProductVariant.create({
        organizationId,
        canonicalProductId: canonicalProduct._id,
        sku: finalVarSku,
        displaySku: cleanSku,
        title,
        costPrice: price,
        profit: 0,
        retailPrice: price,
      });
      isNewVariant = true;
      if (!isNewProduct) {
        const variantCount = await ProductVariant.countDocuments({
          organizationId,
          canonicalProductId: canonicalProduct._id,
        });
        if (canonicalProduct.totalVariants !== variantCount) {
          canonicalProduct.totalVariants = variantCount;
          await canonicalProduct.save();
        }
      }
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
      // Permanently preserve explicit user-pushed pricing/stock snapshots against stale eBay polling reads
      const ebaySnap = (mapping as any).lastPricingSnapshot;
      const hasExplicitSnapshot = Boolean(
        ebaySnap &&
        (typeof ebaySnap.finalStorePrice === 'number' || typeof ebaySnap.stock === 'number')
      );
      if (hasExplicitSnapshot && channelProduct && mapping.status === MappingStatus.MAPPED) {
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

      const isManualUnmap = Boolean(
        channelProduct?.rawPayload?.platformDeletedAt ||
        channelProduct?.rawPayload?.unmappedAt ||
        (mapping.unmappedReason && /manual|user|reset|deleted from platform/i.test(mapping.unmappedReason))
      );
      const isAutoStaleUnmap = Boolean(
        mapping.unmappedReason &&
        /stale mapping reconciled|not active on ebay|listing ended or removed/i.test(mapping.unmappedReason)
      );

      if (mapping.status === MappingStatus.UNMAPPED && (isManualUnmap || !isAutoStaleUnmap)) {
        logger.info(`[eBay Ingestion] Preserving UNMAPPED status for SKU ${cleanSku} without auto-remapping.`);
      } else {
        const wasAutoUnmapped = mapping.status === MappingStatus.UNMAPPED;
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
        if (wasAutoUnmapped && mongoose.connection.readyState === 1) {
          await ProductMapping.updateOne(
            { _id: mapping._id },
            { $unset: { unmappedAt: 1, unmappedReason: 1 } }
          );
        }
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

