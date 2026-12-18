import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import {
  CsvImportJob,
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ProductCostHistory,
  InventoryMovement,
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
} from '../../database/models';
import {
  ChannelProductStatus,
  ChannelStatus,
  ChannelType,
  CsvJobStatus,
  InventoryChangeType,
  MappingConfidence,
  MappingStatus,
  ProductStatus,
  SyncStatus,
  roundCurrency,
} from '@multichannel/shared';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { logger } from '../../utils/logger';
import { resolveMappingPricing } from '../../utils/channel-pricing';

// Prevent spreadsheet formula injection (=, +, -, @)
function sanitizeForCsv(value: any): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

// Robust numeric parser for prices: strips currency symbols ($ € £ ¥ ₹), handles European comma decimals
export function parseNumericPrice(value: any): { value: number; isSpecified: boolean } {
  if (value === undefined || value === null) {
    return { value: 0, isSpecified: false };
  }
  if (typeof value === 'number') {
    if (isNaN(value)) return { value: 0, isSpecified: false };
    return { value: Math.max(0, Number(value.toFixed(2))), isSpecified: true };
  }
  let str = String(value).trim();
  if (!str) {
    return { value: 0, isSpecified: false };
  }

  // Handle European comma formatting vs dot decimal
  const lastDot = str.lastIndexOf('.');
  const lastComma = str.lastIndexOf(',');
  if (lastComma > -1 && lastComma > lastDot) {
    // Comma is decimal separator (e.g. "12,50" or "1.234,56")
    str = str.replace(/\./g, '').replace(',', '.');
  } else if (lastDot > -1 && lastDot > lastComma) {
    // Dot is decimal separator (e.g. "1,234.56")
    str = str.replace(/,/g, '');
  } else if (lastComma > -1 && lastDot === -1) {
    // Only comma present (e.g. "3,98")
    str = str.replace(',', '.');
  }

  // Remove currency symbols and non-numeric chars (keep digits, minus, and dot)
  str = str.replace(/[^0-9.-]/g, '');
  if (!str || str === '-' || str === '.') {
    return { value: 0, isSpecified: false };
  }

  const num = parseFloat(str);
  if (isNaN(num)) {
    return { value: 0, isSpecified: false };
  }

  return { value: Math.max(0, Number(num.toFixed(2))), isSpecified: true };
}

// Robust numeric parser for stock quantities
export function parseNumericStock(value: any): { value: number; isSpecified: boolean } {
  if (value === undefined || value === null) {
    return { value: 0, isSpecified: false };
  }
  if (typeof value === 'number') {
    if (isNaN(value)) return { value: 0, isSpecified: false };
    return { value: Math.max(0, Math.floor(value)), isSpecified: true };
  }
  const str = String(value).trim();
  if (!str) {
    return { value: 0, isSpecified: false };
  }
  const cleanStr = str.replace(/[^0-9-]/g, '');
  if (!cleanStr || cleanStr === '-') {
    return { value: 0, isSpecified: false };
  }
  const num = parseInt(cleanStr, 10);
  if (isNaN(num)) {
    return { value: 0, isSpecified: false };
  }
  return { value: Math.max(0, num), isSpecified: true };
}

const FIELD_CANDIDATES: Record<string, string[]> = {
  sku: ['sku', 'master_sku', 'mastersku', 'variant_sku', 'item_code', 'itemcode', 'product_code', 'code', 'handle', 'id'],
  title: ['title', 'product_title', 'producttitle', 'name', 'product_name', 'productname', 'item_name', 'itemname'],
  brand: ['brand', 'vendor', 'manufacturer', 'maker'],
  category: ['category', 'product_category', 'productcategory', 'type', 'product_type', 'producttype', 'department', 'collection'],
  description: ['description', 'desc', 'body', 'body_html', 'bodyhtml', 'details', 'summary'],
  costPrice: ['cost_price', 'costprice', 'cost', 'unit_cost', 'purchase_price', 'buying_price'],
  retailPrice: ['retail_price', 'retailprice', 'price', 'unit_price', 'selling_price', 'variant_price', 'msrp', 'sale_price'],
  shippingPrice: ['shipping_price', 'shippingprice', 'shipping_charge', 'shippingcharge', 'shipping', 'delivery_charge', 'postage'],
  stock: ['stock', 'quantity', 'qty', 'inventory', 'inventory_quantity', 'inventory_qty', 'tracked_stock', 'count', 'total_stock'],
  barcode: ['barcode', 'upc', 'ean', 'isbn'],
  tags: ['tags', 'tag', 'keywords', 'labels'],
  images: ['images', 'image', 'image_url', 'imageurl', 'image_link', 'imagelink', 'img', 'photo', 'picture', 'image_src', 'photo_url'],
};

function autoDetectFieldMapping(headers: string[]): Record<string, string> {
  const mapping: Record<string, string> = {};
  for (const [field, candidates] of Object.entries(FIELD_CANDIDATES)) {
    for (const cand of candidates) {
      const cleanCand = cand.toLowerCase().replace(/[^a-z0-9]/g, '');
      const match = headers.find(
        (h) => h.toLowerCase().replace(/[^a-z0-9]/g, '') === cleanCand
      );
      if (match) {
        mapping[field] = match;
        break;
      }
    }
  }
  return mapping;
}

function getRowValue(
  row: Record<string, any>,
  field: string,
  mappingConfig?: Record<string, string>
): string {
  // 1. Explicit user mapping
  if (mappingConfig && mappingConfig[field] && row[mappingConfig[field]] !== undefined && row[mappingConfig[field]] !== null) {
    return String(row[mappingConfig[field]]).trim();
  }

  // 2. Direct key match
  if (row[field] !== undefined && row[field] !== null) {
    return String(row[field]).trim();
  }

  // 3. Fuzzy search in candidate headers
  const candidates = FIELD_CANDIDATES[field] || [];
  const rowKeys = Object.keys(row);
  for (const cand of candidates) {
    const cleanCand = cand.toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const key of rowKeys) {
      const cleanKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (cleanKey === cleanCand) {
        return row[key] !== undefined && row[key] !== null ? String(row[key]).trim() : '';
      }
    }
  }
  return '';
}

export interface ProductDiffItem {
  id: string;
  rowIndex: number;
  sku: string;
  title: string;
  existingTitle?: string;
  changeType: 'NEW_PRODUCT' | 'PRICE_CHANGED' | 'STOCK_CHANGED' | 'BOTH_CHANGED' | 'UNCHANGED';
  oldPrice: number | null;
  newPrice: number;
  priceDiff: number;
  oldStock: number | null;
  newStock: number;
  stockDiff: number;
  brand?: string;
  category?: string;
  isNew: boolean;
}

export interface DiffSummary {
  totalRows: number;
  newCount: number;
  priceChangedCount: number;
  stockChangedCount: number;
  bothChangedCount: number;
  unchangedCount: number;
  totalChangedCount: number;
}

// Pure Native TypeScript Differential Comparison Engine:
// Compares CSV rows with current Master Catalog by SKU / MasterSKU without any external libraries
async function computeDifferentialComparison(
  items: any[],
  organizationId: any
): Promise<{ summary: DiffSummary; diffs: ProductDiffItem[] }> {
  // Filter out completely blank or empty rows (e.g. trailing ",,,,,," lines from Excel exports)
  const validItems = (items || []).filter((it) => {
    if (!it) return false;
    const sku = (it.sku || '').trim();
    const title = (it.title || '').trim();
    const raw = it.raw;
    if (raw && typeof raw === 'object') {
      const hasAnyRaw = Object.values(raw).some((v) => String(v ?? '').trim().length > 0);
      if (!hasAnyRaw) return false;
    }
    const hasData =
      sku.length > 0 ||
      title.length > 0 ||
      (it.retailPrice !== undefined && Number(it.retailPrice) > 0) ||
      (it.costPrice !== undefined && Number(it.costPrice) > 0) ||
      (it.stock !== undefined && Number(it.stock) > 0) ||
      (it.barcode && String(it.barcode).trim().length > 0) ||
      (it.brand && it.brand !== 'Generic' && String(it.brand).trim().length > 0) ||
      (it.category && it.category !== 'General' && String(it.category).trim().length > 0);
    return hasData;
  });

  const skus = Array.from(
    new Set(
      validItems
        .map((it) => (it.sku || '').toUpperCase().trim())
        .filter((s) => s.length > 0)
    )
  );

  const [existingVariants, existingCanonicalsByMasterSku] = await Promise.all([
    ProductVariant.find({
      organizationId,
      sku: { $in: skus },
    }).lean(),
    CanonicalProduct.find({
      organizationId,
      masterSku: { $in: skus },
    }).lean(),
  ]);

  const variantIds = existingVariants.map((v) => v._id);
  const canonicalIds = Array.from(
    new Set([
      ...existingVariants.map((v) => v.canonicalProductId).filter(Boolean),
      ...existingCanonicalsByMasterSku.map((cp) => cp._id),
    ])
  );

  const [existingInventory, existingCanonicals] = await Promise.all([
    InventoryItem.find({
      organizationId,
      canonicalVariantId: { $in: variantIds },
    }).lean(),
    CanonicalProduct.find({
      organizationId,
      _id: { $in: canonicalIds },
    }).lean(),
  ]);

  const variantMap = new Map<string, any>();
  for (const v of existingVariants) {
    variantMap.set(v.sku.toUpperCase(), v);
  }

  const canonicalByMasterSkuMap = new Map<string, any>();
  for (const cp of existingCanonicalsByMasterSku) {
    canonicalByMasterSkuMap.set(cp.masterSku.toUpperCase(), cp);
  }

  const inventoryMap = new Map<string, any>();
  for (const inv of existingInventory) {
    if (inv.canonicalVariantId) {
      inventoryMap.set(inv.canonicalVariantId.toString(), inv);
    }
  }

  const canonicalMap = new Map<string, any>();
  for (const cp of existingCanonicals) {
    canonicalMap.set(cp._id.toString(), cp);
  }

  let newCount = 0;
  let priceChangedCount = 0;
  let stockChangedCount = 0;
  let bothChangedCount = 0;
  let unchangedCount = 0;

  const diffs: ProductDiffItem[] = [];

  for (let i = 0; i < validItems.length; i++) {
    const item = validItems[i];
    const rowIndex = i + 1;
    let sku = (item.sku || '').toUpperCase().trim();
    const title = (item.title || '').trim();

    const parsedPrice = parseNumericPrice(item.retailPrice);
    const hasExplicitPrice = item.hasExplicitPrice !== undefined ? Boolean(item.hasExplicitPrice) : parsedPrice.isSpecified;

    const parsedStock = parseNumericStock(item.stock);
    const hasExplicitStock = item.hasExplicitStock !== undefined ? Boolean(item.hasExplicitStock) : parsedStock.isSpecified;

    // Auto-generate clean fallback SKU if title is provided but SKU was empty
    if (!sku && title) {
      const cleanTitle = title.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 16).replace(/^-|-$/g, '');
      sku = `${cleanTitle || 'PROD'}-${String(rowIndex).padStart(3, '0')}`;
    }

    let existingVariant = sku ? variantMap.get(sku) : undefined;
    let cp = existingVariant ? canonicalMap.get(existingVariant.canonicalProductId?.toString()) : undefined;

    if (!existingVariant && sku) {
      const foundCanonical = canonicalByMasterSkuMap.get(sku);
      if (foundCanonical) {
        cp = foundCanonical;
        existingVariant = existingVariants.find(
          (v) => v.canonicalProductId?.toString() === foundCanonical._id.toString()
        );
      }
    }

    if (!existingVariant && !cp) {
      newCount++;
      const newPrice = parsedPrice.value;
      const newStock = parsedStock.value;
      diffs.push({
        id: item.id || `row-${rowIndex}`,
        rowIndex,
        sku: sku || `(NEW-${rowIndex})`,
        title,
        changeType: 'NEW_PRODUCT',
        oldPrice: null,
        newPrice,
        priceDiff: 0,
        oldStock: null,
        newStock,
        stockDiff: 0,
        brand: item.brand,
        category: item.category,
        isNew: true,
      });
    } else {
      const inv = existingVariant ? inventoryMap.get(existingVariant._id.toString()) : undefined;

      const oldPrice = Number(existingVariant?.retailPrice ?? (cp?.defaultRetailPrice ?? 0)) || 0;
      const oldStock = Number(inv?.trackedStock ?? 0);

      // Price comparison:
      // If price was NOT explicitly specified in the CSV row, OR if parsed price is <= 0 while oldPrice > 0,
      // preserve oldPrice so existing catalog pricing is not wiped or falsely flagged as dropping to €0.00
      let newPrice = oldPrice;
      let priceChanged = false;
      let priceDiff = 0;

      if (hasExplicitPrice && parsedPrice.value > 0) {
        newPrice = parsedPrice.value;
        priceDiff = Number((newPrice - oldPrice).toFixed(2));
        priceChanged = Math.abs(priceDiff) > 0.001;
      }

      // Stock comparison:
      // If stock was NOT explicitly specified in the CSV row, preserve oldStock
      let newStock = oldStock;
      let stockChanged = false;
      let stockDiff = 0;

      if (hasExplicitStock) {
        newStock = parsedStock.value;
        stockDiff = newStock - oldStock;
        stockChanged = stockDiff !== 0;
      }

      let changeType: 'BOTH_CHANGED' | 'PRICE_CHANGED' | 'STOCK_CHANGED' | 'UNCHANGED';
      if (priceChanged && stockChanged) {
        changeType = 'BOTH_CHANGED';
        bothChangedCount++;
      } else if (priceChanged) {
        changeType = 'PRICE_CHANGED';
        priceChangedCount++;
      } else if (stockChanged) {
        changeType = 'STOCK_CHANGED';
        stockChangedCount++;
      } else {
        changeType = 'UNCHANGED';
        unchangedCount++;
      }

      diffs.push({
        id: item.id || `row-${rowIndex}`,
        rowIndex,
        sku: sku || existingVariant?.sku || cp?.masterSku || '',
        title: title || existingVariant?.title || cp?.title || '',
        existingTitle: existingVariant?.title || cp?.title,
        changeType,
        oldPrice,
        newPrice,
        priceDiff,
        oldStock,
        newStock,
        stockDiff,
        brand: item.brand || cp?.brand,
        category: item.category || cp?.category,
        isNew: false,
      });
    }
  }

  const summary: DiffSummary = {
    totalRows: validItems.length,
    newCount,
    priceChangedCount,
    stockChangedCount,
    bothChangedCount,
    unchangedCount,
    totalChangedCount: newCount + priceChangedCount + stockChangedCount + bothChangedCount,
  };

  return { summary, diffs };
}

export class CsvController {
  /**
   * Push updated Master Catalog fields, prices, and inventory levels to active mapped channels.
   * Preserves ENDED tombstones and keeps isDataChanged/OUT_OF_SYNC if any store fails.
   */
  private static async syncUpdatedVariantToChannels(params: {
    tenantId: any;
    canonicalProd: any;
    variant: any;
    inv: any;
    stockChanged: boolean;
    priceOrShippingChanged: boolean;
    catalogMetadataChanged: boolean;
    destinationChannels?: string[];
  }): Promise<{ syncedStores: number; failures: Array<{ sku: string; channel: string; error: string }> }> {
    const {
      tenantId,
      canonicalProd,
      variant,
      inv,
      stockChanged,
      priceOrShippingChanged,
      catalogMetadataChanged,
      destinationChannels,
    } = params;

    if (!variant?._id || (!stockChanged && !priceOrShippingChanged && !catalogMetadataChanged)) {
      return { syncedStores: 0, failures: [] };
    }

    const mappingQuery: any = {
      organizationId: tenantId,
      canonicalVariantId: variant._id,
      status: MappingStatus.MAPPED,
    };
    if (Array.isArray(destinationChannels) && destinationChannels.length > 0) {
      mappingQuery.channelConnectionId = { $in: destinationChannels };
    }

    const mappings = await ProductMapping.find(mappingQuery)
      .populate('channelConnectionId')
      .populate('channelProductId');

    let syncedStores = 0;
    const failures: Array<{ sku: string; channel: string; error: string }> = [];
    const targetStock = Math.max(0, inv?.availableToAllocate ?? inv?.trackedStock ?? 0);
    const imageUrls = (canonicalProd?.images || [])
      .map((img: any) => (typeof img === 'string' ? img : img?.url))
      .filter((u: any) => typeof u === 'string' && u.startsWith('http'));

    for (const mapping of mappings) {
      const conn: any = mapping.channelConnectionId;
      const chProd: any = mapping.channelProductId;
      if (!conn || conn.status !== ChannelStatus.ACTIVE || !chProd || chProd.status === ChannelProductStatus.ENDED) {
        continue;
      }

      const resolved = resolveMappingPricing({
        variant,
        product: canonicalProd,
        mapping,
        connection: conn,
        channelType: conn.channelType,
        defaultMarkupPercent: typeof conn.config?.markupPercent === 'number' ? conn.config.markupPercent : undefined,
        preferVariantOverSnapshot: Boolean(priceOrShippingChanged),
      });
      const finalStorePrice = resolved.finalPrice;

      let channelOk = true;
      let errMessage = '';

      if (conn.channelType === ChannelType.SHOPIFY) {
        try {
          const { domain, token } = ShopifyService.getCredentials(conn);

          if (catalogMetadataChanged && chProd.externalProductId && canonicalProd) {
            await ShopifyService.updateProduct(domain, token, chProd.externalProductId, {
              title: canonicalProd.title,
              description: canonicalProd.description,
              brand: canonicalProd.brand,
              category: canonicalProd.category,
              tags: canonicalProd.tags,
              images: imageUrls,
            });
            chProd.title = canonicalProd.title;
          }

          if (stockChanged && mapping.syncInventory) {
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
              const ok = await ShopifyService.setInventoryLevel(domain, token, String(invItemId), targetStock);
              if (ok) {
                chProd.inventoryQuantity = targetStock;
              } else {
                channelOk = false;
                errMessage = 'Shopify inventory level update failed';
              }
            } else {
              channelOk = false;
              errMessage = 'Missing Shopify inventory_item_id';
            }
          }

          if (priceOrShippingChanged && mapping.syncPrice && chProd.externalVariantId) {
            const ok = await ShopifyService.updateVariantPrice(domain, token, chProd.externalVariantId, finalStorePrice);
            if (ok) {
              chProd.price = finalStorePrice;
            } else {
              channelOk = false;
              errMessage = errMessage || 'Shopify variant price update failed';
            }
          }
        } catch (shErr: any) {
          channelOk = false;
          errMessage = shErr.message || 'Shopify push failed';
        }
      } else if (conn.channelType === ChannelType.EBAY && chProd.sku) {
        try {
          const { host, token } = await EbayService.getValidCredentials(conn);
          const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
          const existingListingId =
            chProd.externalListingId ||
            (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);

          if (catalogMetadataChanged && canonicalProd) {
            const catRes = await EbayService.reviseTradingItemDetails(host, token, {
              listingId: existingListingId,
              sku: chProd.sku,
              title: canonicalProd.title,
              description: canonicalProd.description,
              images: imageUrls,
              brand: canonicalProd.brand,
              category: canonicalProd.category,
              marketplaceId,
              siteId,
            });
            if (catRes.isEnded) {
              chProd.status = ChannelProductStatus.ENDED;
              chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
              await chProd.save();
              mapping.status = MappingStatus.UNMAPPED;
              mapping.unmappedAt = new Date();
              mapping.unmappedReason = 'Listing ended on eBay';
              await mapping.save();
              continue;
            }
            if (catRes.success) {
              chProd.title = canonicalProd.title;
            } else {
              channelOk = false;
              errMessage = catRes.error || 'eBay catalog update failed';
            }
          }

          const pushStock = stockChanged && mapping.syncInventory;
          const pushPrice = priceOrShippingChanged && mapping.syncPrice;
          if (pushStock || pushPrice) {
            const invPriceRes = await EbayService.updatePriceAndInventory(host, token, {
              sku: chProd.sku,
              listingId: existingListingId,
              quantity: pushStock ? targetStock : undefined,
              price: pushPrice ? finalStorePrice : undefined,
              marketplaceId,
              currency,
              siteId,
            });
            if (invPriceRes.isEnded) {
              chProd.status = ChannelProductStatus.ENDED;
              chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
              await chProd.save();
              mapping.status = MappingStatus.UNMAPPED;
              mapping.unmappedAt = new Date();
              mapping.unmappedReason = 'Listing ended on eBay';
              await mapping.save();
              continue;
            }
            if (invPriceRes.success) {
              if (pushStock) chProd.inventoryQuantity = targetStock;
              if (pushPrice) chProd.price = finalStorePrice;
              if (invPriceRes.listingId) chProd.externalListingId = invPriceRes.listingId;
            } else {
              channelOk = false;
              errMessage = errMessage || invPriceRes.error || 'eBay stock/price update failed';
            }
          }
        } catch (ebayErr: any) {
          channelOk = false;
          errMessage = ebayErr.message || 'eBay push failed';
        }
      } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
        if (catalogMetadataChanged && canonicalProd) chProd.title = canonicalProd.title;
        if (stockChanged && mapping.syncInventory) chProd.inventoryQuantity = targetStock;
        if (priceOrShippingChanged && mapping.syncPrice) chProd.price = finalStorePrice;
      } else {
        continue;
      }

      if (channelOk) {
        chProd.syncStatus = SyncStatus.SYNCED;
        chProd.lastSyncedAt = new Date();
        mapping.lastPricingSnapshot = {
          costPrice: resolved.pricing.costPrice,
          profit: resolved.pricing.profit,
          basePrice: resolved.pricing.basePrice,
          shippingCharge: resolved.pricing.shippingCharge,
          markupPercent: resolved.feePercent,
          vatEnabled: resolved.pricing.vatEnabled,
          vatRate: resolved.pricing.vatRate,
          finalStorePrice,
          stock: typeof chProd.inventoryQuantity === 'number' ? chProd.inventoryQuantity : targetStock,
          syncedAt: new Date(),
        };
        if (typeof (mapping as any).save === 'function') {
          await (mapping as any).save().catch(() => {});
        } else if (mapping._id) {
          await ProductMapping.updateOne(
            { _id: mapping._id },
            { $set: { lastPricingSnapshot: mapping.lastPricingSnapshot } }
          ).catch(() => {});
        }
        syncedStores++;
      } else {
        chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
        failures.push({ sku: variant.sku, channel: conn.name || conn.channelType, error: errMessage });
        logger.warn(`[CSV Store Sync] Failed pushing ${variant.sku} to ${conn.name}: ${errMessage}`);
      }
      await chProd.save();
    }

    // Clear dirty flags ONLY if every active mapped channel for this variant is now SYNCED
    if (mappings.length > 0 && failures.length === 0) {
      const hasAnyOutOfSync = mappings.some(
        (m: any) =>
          m.channelProductId &&
          m.channelProductId.status !== ChannelProductStatus.ENDED &&
          m.channelProductId.syncStatus === SyncStatus.OUT_OF_SYNC
      );
      if (!hasAnyOutOfSync) {
        if (inv && inv.isDataChanged) {
          inv.isDataChanged = false;
          inv.lastSyncedAt = new Date();
          await inv.save();
        }
        if (variant && variant.isDataChanged) {
          variant.isDataChanged = false;
          variant.lastSyncedAt = new Date();
          await variant.save();
        }
      }
    }

    return { syncedStores, failures };
  }

  // POST /api/v1/csv/preview - Parse raw CSV text and return columns, row count, detected mappings, differential comparison, and duplicate SKUs
  static async preview(req: Request, res: Response) {
    try {
      const { csvContent } = req.body;
      if (!csvContent || typeof csvContent !== 'string') {
        return res.status(400).json({
          success: false,
          error: { message: 'CSV content string required', code: 'INVALID_CSV' },
        });
      }

      const rawRecords = parse(csvContent, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
      });

      // Filter out completely blank rows where all columns are empty strings (e.g. trailing ",,,,," lines from Excel)
      const records = (rawRecords || []).filter((r: any) => {
        if (!r || typeof r !== 'object') return false;
        return Object.values(r).some((v) => String(v ?? '').trim().length > 0);
      });

      if (!records || records.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'CSV contains no rows or invalid headers', code: 'EMPTY_CSV' },
        });
      }

      const headers = Object.keys(records[0]);
      const detectedMapping = autoDetectFieldMapping(headers);

      const skuCountMap = new Map<string, number>();

      const products = records
        .map((record: any, index: number) => {
          let sku = getRowValue(record, 'sku', detectedMapping).toUpperCase();
          const title = getRowValue(record, 'title', detectedMapping);
          const brand = getRowValue(record, 'brand', detectedMapping) || 'Generic';
          const category = getRowValue(record, 'category', detectedMapping) || 'General';
          const description = getRowValue(record, 'description', detectedMapping);
          const barcode = getRowValue(record, 'barcode', detectedMapping);
          const rawCost = getRowValue(record, 'costPrice', detectedMapping);
          const rawRetail = getRowValue(record, 'retailPrice', detectedMapping);
          const rawShipping = getRowValue(record, 'shippingPrice', detectedMapping);
          const rawStock = getRowValue(record, 'stock', detectedMapping);

          const parsedCost = parseNumericPrice(rawCost);
          const parsedRetail = parseNumericPrice(rawRetail);
          const parsedShipping = parseNumericPrice(rawShipping);
          const parsedStock = parseNumericStock(rawStock);

          const costPrice = parsedCost.value;
          const retailPrice = parsedRetail.value;
          const shippingPrice = parsedShipping.value;
          const stock = parsedStock.value;
          const images = getRowValue(record, 'images', detectedMapping);
          const tags = getRowValue(record, 'tags', detectedMapping);

          // Auto-generate clean fallback SKU if title is provided but SKU was empty
          if (!sku && title) {
            const cleanTitle = title.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 16).replace(/^-|-$/g, '');
            sku = `${cleanTitle || 'PROD'}-${String(index + 1).padStart(3, '0')}`;
          }

          if (sku) {
            skuCountMap.set(sku, (skuCountMap.get(sku) || 0) + 1);
          }

          return {
            id: `row-${index + 1}`,
            rowIndex: index + 1,
            sku,
            title,
            brand,
            category,
            description,
            barcode,
            costPrice,
            retailPrice,
            shippingPrice,
            stock,
            hasExplicitPrice: parsedRetail.isSpecified,
            hasExplicitShipping: parsedShipping.isSpecified,
            hasExplicitStock: parsedStock.isSpecified,
            images,
            tags,
            raw: record,
          };
        })
        .filter((p: any) => {
          return Boolean(
            p.sku ||
            p.title ||
            p.retailPrice > 0 ||
            p.costPrice > 0 ||
            p.stock > 0 ||
            p.barcode ||
            (p.brand && p.brand !== 'Generic') ||
            (p.category && p.category !== 'General')
          );
        });

      const duplicateSkus: string[] = [];
      skuCountMap.forEach((count, sku) => {
        if (count > 1) duplicateSkus.push(sku);
      });

      // Compute native differential comparison against current database records
      const diffResult = await computeDifferentialComparison(products, req.tenantId);

      // Backfill products array with actual catalog values if fields were omitted in CSV
      for (let i = 0; i < products.length; i++) {
        const p = products[i];
        const diff = diffResult.diffs[i];
        if (diff) {
          if (!p.hasExplicitPrice && diff.oldPrice !== null && diff.oldPrice > 0) {
            p.retailPrice = diff.oldPrice;
          }
          if (!p.hasExplicitStock && diff.oldStock !== null) {
            p.stock = diff.oldStock;
          }
        }
      }

      return res.json({
        success: true,
        data: {
          headers,
          detectedMapping,
          totalRows: records.length,
          previewRows: records,
          products,
          duplicateSkus,
          summary: diffResult.summary,
          diffs: diffResult.diffs,
        },
      });
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        error: { message: `CSV Parsing error: ${error.message}` },
      });
    }
  }

  // POST /api/v1/csv/inspect - Inspect and compare arbitrary products list against Master Catalog
  static async inspect(req: Request, res: Response) {
    try {
      const { csvContent, products: suppliedProducts, mappingConfig } = req.body;
      let items: any[] = [];

      if (Array.isArray(suppliedProducts) && suppliedProducts.length > 0) {
        items = suppliedProducts;
      } else if (csvContent && typeof csvContent === 'string') {
        const rawRecords = parse(csvContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        });

        const records = (rawRecords || []).filter((r: any) => {
          if (!r || typeof r !== 'object') return false;
          return Object.values(r).some((v) => String(v ?? '').trim().length > 0);
        });

        if (records && records.length > 0) {
          const headers = Object.keys(records[0]);
          const resolvedMapping = {
            ...autoDetectFieldMapping(headers),
            ...mappingConfig,
          };

          items = records.map((record: any, index: number) => {
            const rawCost = getRowValue(record, 'costPrice', resolvedMapping);
            const rawRetail = getRowValue(record, 'retailPrice', resolvedMapping);
            const rawShipping = getRowValue(record, 'shippingPrice', resolvedMapping);
            const rawStock = getRowValue(record, 'stock', resolvedMapping);

            const parsedCost = parseNumericPrice(rawCost);
            const parsedRetail = parseNumericPrice(rawRetail);
            const parsedShipping = parseNumericPrice(rawShipping);
            const parsedStock = parseNumericStock(rawStock);

            return {
              id: `row-${index + 1}`,
              rowIndex: index + 1,
              sku: getRowValue(record, 'sku', resolvedMapping).toUpperCase(),
              title: getRowValue(record, 'title', resolvedMapping),
              brand: getRowValue(record, 'brand', resolvedMapping) || 'Generic',
              category: getRowValue(record, 'category', resolvedMapping) || 'General',
              description: getRowValue(record, 'description', resolvedMapping),
              costPrice: parsedCost.value,
              retailPrice: parsedRetail.value,
              shippingPrice: parsedShipping.value,
              stock: parsedStock.value,
              hasExplicitPrice: parsedRetail.isSpecified,
              hasExplicitStock: parsedStock.isSpecified,
            };
          });
        }
      }

      const diffResult = await computeDifferentialComparison(items, req.tenantId);
      return res.json({
        success: true,
        data: diffResult,
      });
    } catch (error: any) {
      return res.status(400).json({
        success: false,
        error: { message: `Inspection error: ${error.message}` },
      });
    }
  }

  // POST /api/v1/csv/import - Execute CSV import with smart auto-mapping, multi-field ingestion, and duplicate SKU protection
  static async import(req: Request, res: Response) {
    try {
      const { csvContent, products: suppliedProducts, fileName, mappingConfig = {}, destinationChannels } = req.body;

      let items: any[] = [];
      let totalRows = 0;
      let fileSize = 0;

      if (Array.isArray(suppliedProducts) && suppliedProducts.length > 0) {
        items = suppliedProducts;
        totalRows = suppliedProducts.length;
        fileSize = Buffer.byteLength(JSON.stringify(suppliedProducts), 'utf8');
      } else if (csvContent && typeof csvContent === 'string') {
        const records = parse(csvContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
        });

        if (!records || records.length === 0) {
          return res.status(400).json({
            success: false,
            error: { message: 'The uploaded CSV file contains no valid rows.' },
          });
        }

        const headers = Object.keys(records[0]);
        const resolvedMapping = {
          ...autoDetectFieldMapping(headers),
          ...mappingConfig,
        };

        items = records.map((row: any, idx: number) => {
          const rawCost = getRowValue(row, 'costPrice', resolvedMapping);
          const rawRetail = getRowValue(row, 'retailPrice', resolvedMapping);
          const rawShipping = getRowValue(row, 'shippingPrice', resolvedMapping);
          const rawStock = getRowValue(row, 'stock', resolvedMapping);

          const parsedCost = parseNumericPrice(rawCost);
          const parsedRetail = parseNumericPrice(rawRetail);
          const parsedShipping = parseNumericPrice(rawShipping);
          const parsedStock = parseNumericStock(rawStock);

          return {
            sku: getRowValue(row, 'sku', resolvedMapping).toUpperCase(),
            title: getRowValue(row, 'title', resolvedMapping),
            brand: getRowValue(row, 'brand', resolvedMapping) || 'Generic',
            category: getRowValue(row, 'category', resolvedMapping) || 'General',
            description: getRowValue(row, 'description', resolvedMapping),
            barcode: getRowValue(row, 'barcode', resolvedMapping),
            costPrice: parsedCost.value,
            retailPrice: parsedRetail.value,
            shippingPrice: parsedShipping.value,
            stock: parsedStock.value,
            hasExplicitPrice: parsedRetail.isSpecified,
            hasExplicitShipping: parsedShipping.isSpecified,
            hasExplicitStock: parsedStock.isSpecified,
            tags: getRowValue(row, 'tags', resolvedMapping),
            images: getRowValue(row, 'images', resolvedMapping),
          };
        });

        totalRows = records.length;
        fileSize = Buffer.byteLength(csvContent, 'utf8');
      } else {
        return res.status(400).json({
          success: false,
          error: { message: 'CSV file content or products list is required' },
        });
      }

      // Create tracking job
      const importJob = await CsvImportJob.create({
        organizationId: req.tenantId,
        fileName: fileName || 'catalog-import.csv',
        fileSize,
        status: CsvJobStatus.IMPORTING,
        totalRows,
        mappingConfig,
        destinationChannels: destinationChannels || [],
      });

      let successfulRows = 0;
      let createdCount = 0;
      let updatedCount = 0;
      let priceOnlyCount = 0;
      let stockOnlyCount = 0;
      let bothChangedCount = 0;
      let unchangedCount = 0;
      let failedRows = 0;
      let storeSyncedCount = 0;
      const storeSyncFailures: Array<{ sku: string; channel: string; error: string }> = [];
      const rowErrors: any[] = [];

      // Duplicate SKU tracking in this batch: add ONLY the first one and skip subsequent duplicates
      const seenBatchSkus = new Map<string, { rowNumber: number; title: string }>();
      const skippedDuplicates: Array<{
        rowNumber: number;
        sku: string;
        title: string;
        firstRow: number;
        firstTitle: string;
      }> = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const rowNumber = i + 1;

        try {
          let sku = (item.sku || '').toUpperCase().trim();
          const title = (item.title || '').trim();
          const brand = (item.brand || '').trim() || 'Generic';
          const category = (item.category || '').trim() || 'General';
          const description = (item.description || '').trim();
          const barcode = (item.barcode || '').trim();
          const rawCost = item.costPrice ?? getRowValue(item, 'costPrice', mappingConfig);
          const rawRetail = item.retailPrice ?? getRowValue(item, 'retailPrice', mappingConfig);
          const rawShipping = item.shippingPrice ?? item.shippingCharge ?? getRowValue(item, 'shippingPrice', mappingConfig);
          const rawStock = item.stock ?? getRowValue(item, 'stock', mappingConfig);

          const parsedCost = parseNumericPrice(rawCost);
          const parsedRetail = parseNumericPrice(rawRetail);
          const parsedShipping = parseNumericPrice(rawShipping);
          const parsedStock = parseNumericStock(rawStock);

          const costPrice = parsedCost.value;
          const retailPrice = parsedRetail.value;
          const shippingPrice = parsedShipping.value;
          const stock = parsedStock.value;
          const hasExplicitShipping =
            item.hasExplicitShipping !== undefined ? Boolean(item.hasExplicitShipping) : parsedShipping.isSpecified;
          const hasExplicitStock = item.hasExplicitStock !== undefined ? Boolean(item.hasExplicitStock) : parsedStock.isSpecified;

          // If row is completely blank (e.g. trailing blank lines in CSV), skip silently without failing
          const isBlankRow =
            !sku &&
            !title &&
            costPrice === 0 &&
            retailPrice === 0 &&
            stock === 0 &&
            brand === 'Generic' &&
            category === 'General' &&
            !barcode &&
            !description;

          if (isBlankRow) {
            continue;
          }

          if (!sku) {
            if (title) {
              const cleanTitle = title.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 16).replace(/^-|-$/g, '');
              sku = `${cleanTitle || 'PROD'}-${String(rowNumber).padStart(3, '0')}`;
            } else {
              // Completely empty row, skip safely
              continue;
            }
          }

          if (!title) {
            throw new Error(`Missing required Title at row ${rowNumber}`);
          }

          // If SKU already seen in this batch, keep ONLY the first one and skip this duplicate
          if (seenBatchSkus.has(sku)) {
            const first = seenBatchSkus.get(sku)!;
            skippedDuplicates.push({
              rowNumber,
              sku,
              title,
              firstRow: first.rowNumber,
              firstTitle: first.title,
            });
            continue;
          }

          seenBatchSkus.set(sku, { rowNumber, title });

          const rawTags = item.tags;
          const tags = Array.isArray(rawTags)
            ? rawTags
            : typeof rawTags === 'string'
            ? rawTags.split(',').map((t: string) => t.trim()).filter(Boolean)
            : [];

          const rawImages = item.images;
          const images = Array.isArray(rawImages)
            ? rawImages
            : typeof rawImages === 'string'
            ? rawImages
                .split(/[,;|]/)
                .map((u: string) => u.trim())
                .filter((u: string) => u.length > 0)
                .map((url: string, idx: number) => ({
                  url,
                  altText: title,
                  position: idx,
                  isPrimary: idx === 0,
                }))
            : [];

          // Check if variant or canonical product already exists in database
          let variant: any = await ProductVariant.findOne({
            organizationId: req.tenantId,
            sku,
          });

          let canonicalProd: any;

          if (variant) {
            canonicalProd = await CanonicalProduct.findById(variant.canonicalProductId);
          } else {
            canonicalProd = await CanonicalProduct.findOne({
              organizationId: req.tenantId,
              masterSku: sku,
            });
            if (canonicalProd) {
              variant = await ProductVariant.findOne({
                organizationId: req.tenantId,
                canonicalProductId: canonicalProd._id,
              });
            }
          }

          let hasAnyRecordChange = false;
          let stockChangedForStore = false;
          let priceOrShippingChangedForStore = false;
          let catalogMetadataChangedForStore = false;
          let invDocForStore: any = null;

          if (variant || canonicalProd) {
            // Capture pre-update baseline BEFORE mutating canonicalProd / variant
            const oldPrice = Number(variant?.retailPrice ?? canonicalProd?.defaultRetailPrice ?? 0) || 0;
            const oldShipping = Number(variant?.shippingCharge ?? canonicalProd?.shippingCharge ?? 0) || 0;
            const oldTitle = canonicalProd?.title || variant?.title || '';
            const oldBrand = canonicalProd?.brand || '';
            const oldCategory = canonicalProd?.category || '';
            const oldDescription = canonicalProd?.description || '';
            const oldImageUrls = (canonicalProd?.images || []).map((img: any) => img?.url || '').filter(Boolean).join('|');
            const newImageUrls = images.map((img: any) => img?.url || '').filter(Boolean).join('|');
            const oldTags = (canonicalProd?.tags || []).join(',');
            const newTags = tags.join(',');

            const shippingChanged = hasExplicitShipping && Math.abs(shippingPrice - oldShipping) > 0.001;
            const catalogMetadataChanged = Boolean(
              (title && title !== oldTitle) ||
              (brand && brand !== 'Generic' && brand !== oldBrand) ||
              (category && category !== 'General' && category !== oldCategory) ||
              (description && description !== oldDescription) ||
              (images.length > 0 && newImageUrls !== oldImageUrls) ||
              (tags.length > 0 && newTags !== oldTags)
            );
            const metadataChanged = catalogMetadataChanged || shippingChanged;

            // Only count price as changed if a positive retailPrice differs from oldPrice
            const priceChanged = retailPrice > 0 && Math.abs(Number((retailPrice - oldPrice).toFixed(2))) > 0.001;

            // Update existing product
            if (canonicalProd) {
              if (title) canonicalProd.title = title;
              if (brand && brand !== 'Generic') canonicalProd.brand = brand;
              if (category && category !== 'General') canonicalProd.category = category;
              if (description) canonicalProd.description = description;
              if (tags.length > 0) canonicalProd.tags = tags;
              if (images.length > 0) canonicalProd.images = images;
              if (costPrice > 0) canonicalProd.defaultCostPrice = costPrice;
              if (retailPrice > 0) canonicalProd.defaultRetailPrice = retailPrice;
              if (costPrice > 0 || retailPrice > 0) {
                if ((canonicalProd.defaultCostPrice || 0) <= 0 && (canonicalProd.defaultRetailPrice || 0) > 0) {
                  canonicalProd.defaultCostPrice = canonicalProd.defaultRetailPrice;
                  canonicalProd.defaultProfit = 0;
                } else {
                  canonicalProd.defaultProfit = roundCurrency(
                    Math.max(0, (canonicalProd.defaultRetailPrice || 0) - (canonicalProd.defaultCostPrice || 0))
                  );
                }
              }
              if (shippingPrice > 0 || hasExplicitShipping) canonicalProd.shippingCharge = shippingPrice;
              await canonicalProd.save();
            }

            if (variant) {
              const oldCost = Number(variant.costPrice || 0);
              if (title) variant.title = title;
              if (costPrice > 0) variant.costPrice = costPrice;
              if (retailPrice > 0) variant.retailPrice = retailPrice;
              if (costPrice > 0 || retailPrice > 0) {
                if ((variant.costPrice || 0) <= 0 && (variant.retailPrice || 0) > 0) {
                  variant.costPrice = variant.retailPrice;
                  variant.profit = 0;
                } else {
                  variant.profit = roundCurrency(
                    Math.max(0, (variant.retailPrice || 0) - (variant.costPrice || 0))
                  );
                }
              }
              if (barcode) variant.barcode = barcode;
              if (shippingPrice > 0 || hasExplicitShipping) variant.shippingCharge = shippingPrice;
              if (priceChanged || metadataChanged) {
                variant.isDataChanged = true;
              }
              await variant.save();

              if (costPrice > 0 && Math.abs(costPrice - oldCost) > 0.001) {
                await ProductCostHistory.create({
                  organizationId: req.tenantId,
                  canonicalVariantId: variant._id,
                  costPrice,
                  effectiveFrom: new Date(),
                  reason: `Updated via CSV Import (Job: ${importJob._id})`,
                });
              }
            } else if (canonicalProd) {
              variant = await ProductVariant.create({
                organizationId: req.tenantId,
                canonicalProductId: canonicalProd._id,
                sku,
                barcode: barcode || undefined,
                title,
                options: [{ name: 'Title', value: 'Default Title' }],
                costPrice: costPrice > 0 ? costPrice : retailPrice,
                profit: costPrice > 0 ? roundCurrency(Math.max(0, retailPrice - costPrice)) : 0,
                retailPrice,
                shippingCharge: shippingPrice,
                isDataChanged: true,
              });
            }

            // Upsert inventory
            let inv = await InventoryItem.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
            });

            const oldStock = Number(inv?.trackedStock ?? 0);

            // Only count stock as changed if stock was explicitly provided and differs from oldStock
            const stockDiff = hasExplicitStock ? stock - oldStock : 0;
            const stockChanged = hasExplicitStock && stockDiff !== 0;
            hasAnyRecordChange = priceChanged || stockChanged || metadataChanged;
            stockChangedForStore = stockChanged;
            priceOrShippingChangedForStore = priceChanged || shippingChanged;
            catalogMetadataChangedForStore = catalogMetadataChanged;

            if (priceChanged && stockChanged) {
              bothChangedCount++;
            } else if (priceChanged) {
              priceOnlyCount++;
            } else if (stockChanged) {
              stockOnlyCount++;
            } else {
              unchangedCount++;
            }

            if (!inv) {
              inv = await InventoryItem.create({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                sku: variant.sku,
                trackedStock: stock,
                reservedStock: 0,
                safetyStock: 0,
                availableToAllocate: stock,
                isDataChanged: hasExplicitStock && stock > 0,
              });
            } else if (hasExplicitStock) {
              inv.trackedStock = stock;
              inv.availableToAllocate = Math.max(0, stock - (inv.reservedStock || 0) - (inv.safetyStock || 0));
              if (stockChanged) {
                inv.isDataChanged = true;
              }
              await inv.save();
            }
            invDocForStore = inv;

            if (stockChanged && stockDiff !== 0) {
              await InventoryMovement.create({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                changeType: InventoryChangeType.MANUAL_ADJUSTMENT,
                quantityChanged: stockDiff,
                previousTrackedStock: oldStock,
                newTrackedStock: stock,
                reason: `CSV Differential Update (Job: ${importJob._id})`,
                performedBy: req.user?.userId,
              });
            }
            updatedCount++;
          } else {
            // Create brand new CanonicalProduct and Variant
            canonicalProd = await CanonicalProduct.create({
              organizationId: req.tenantId,
              title,
              masterSku: sku,
              brand,
              category,
              description,
              tags,
              images,
              status: ProductStatus.ACTIVE,
              defaultCostPrice: costPrice > 0 ? costPrice : retailPrice,
              defaultProfit: costPrice > 0 ? roundCurrency(Math.max(0, retailPrice - costPrice)) : 0,
              defaultRetailPrice: retailPrice,
              shippingCharge: shippingPrice,
              totalVariants: 1,
            });

            variant = await ProductVariant.create({
              organizationId: req.tenantId,
              canonicalProductId: canonicalProd._id,
              sku,
              barcode: barcode || undefined,
              title,
              options: [{ name: 'Title', value: 'Default Title' }],
              costPrice: costPrice > 0 ? costPrice : retailPrice,
              profit: costPrice > 0 ? roundCurrency(Math.max(0, retailPrice - costPrice)) : 0,
              retailPrice,
              shippingCharge: shippingPrice,
            });

            await ProductCostHistory.create({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              costPrice,
              effectiveFrom: new Date(),
              reason: 'Created via CSV Import',
            });

            const createdInv = await InventoryItem.create({
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              sku,
              trackedStock: stock,
              reservedStock: 0,
              safetyStock: 0,
              availableToAllocate: stock,
            });
            invDocForStore = createdInv;

            if (stock > 0) {
              await InventoryMovement.create({
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                changeType: InventoryChangeType.RESTOCK,
                quantityChanged: stock,
                previousTrackedStock: 0,
                newTrackedStock: stock,
                reason: `Initial stock from CSV Import (Job: ${importJob._id})`,
                performedBy: req.user?.userId,
              });
            }
            createdCount++;
          }

          // Auto-link with active matching channel products (eBay, Shopify, etc.) and mark OUT_OF_SYNC if Master Catalog changed
          const validDestIds = Array.isArray(destinationChannels)
            ? destinationChannels.filter((id: any) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
            : [];
          const ownedDestChannels = validDestIds.length > 0
            ? await ChannelConnection.distinct('_id', {
                organizationId: req.tenantId,
                _id: { $in: validDestIds },
              })
            : [];
          const destFilter = ownedDestChannels.length > 0
            ? { channelConnectionId: { $in: ownedDestChannels } }
            : {};
          const matchingChannelProducts = await ChannelProduct.find({
            organizationId: req.tenantId,
            sku,
            status: { $ne: ChannelProductStatus.ENDED },
            ...destFilter,
          });
          if (!hasAnyRecordChange && matchingChannelProducts.length > 0) {
            hasAnyRecordChange = true;
            stockChangedForStore = true;
            priceOrShippingChangedForStore = retailPrice > 0 || hasExplicitShipping;
            catalogMetadataChangedForStore = true;
          }
          for (const chProd of matchingChannelProducts) {
            if (hasAnyRecordChange && chProd.syncStatus !== SyncStatus.OUT_OF_SYNC) {
              chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
              await chProd.save();
            }
            const existingMap = await ProductMapping.findOne({
              organizationId: req.tenantId,
              $or: [
                { channelProductId: chProd._id },
                { canonicalVariantId: variant._id, channelConnectionId: chProd.channelConnectionId, status: MappingStatus.MAPPED },
              ],
            });
            if (existingMap) {
              if (String(existingMap.channelProductId) !== String(chProd._id)) {
                continue;
              }
              existingMap.canonicalProductId = canonicalProd._id;
              existingMap.canonicalVariantId = variant._id;
              existingMap.channelConnectionId = chProd.channelConnectionId;
              existingMap.channelType = chProd.channelType;
              existingMap.mappingConfidence = MappingConfidence.EXACT_SKU;
              existingMap.syncPrice = true;
              existingMap.syncInventory = true;
              existingMap.status = MappingStatus.MAPPED;
              existingMap.unmappedAt = undefined;
              existingMap.unmappedReason = undefined;
              await existingMap.save();
            } else {
              await ProductMapping.create({
                organizationId: req.tenantId,
                canonicalProductId: canonicalProd._id,
                canonicalVariantId: variant._id,
                channelConnectionId: chProd.channelConnectionId,
                channelProductId: chProd._id,
                channelType: chProd.channelType,
                mappingConfidence: MappingConfidence.EXACT_SKU,
                syncPrice: true,
                syncInventory: true,
                status: MappingStatus.MAPPED,
              });
            }
          }

          if (hasAnyRecordChange && variant?._id) {
            const mappedChProdIds = await ProductMapping.distinct('channelProductId', {
              organizationId: req.tenantId,
              canonicalVariantId: variant._id,
              status: MappingStatus.MAPPED,
            });
            if (mappedChProdIds.length > 0) {
              await ChannelProduct.updateMany(
                {
                  _id: { $in: mappedChProdIds },
                  organizationId: req.tenantId,
                  status: { $ne: ChannelProductStatus.ENDED },
                },
                { $set: { syncStatus: SyncStatus.OUT_OF_SYNC } }
              );
            }

            const pushOutcome = await CsvController.syncUpdatedVariantToChannels({
              tenantId: req.tenantId,
              canonicalProd,
              variant,
              inv: invDocForStore,
              stockChanged: stockChangedForStore,
              priceOrShippingChanged: priceOrShippingChangedForStore,
              catalogMetadataChanged: catalogMetadataChangedForStore,
              destinationChannels: Array.isArray(destinationChannels) ? destinationChannels : undefined,
            });
            storeSyncedCount += pushOutcome.syncedStores;
            storeSyncFailures.push(...pushOutcome.failures);
          }

          successfulRows++;
        } catch (err: any) {
          failedRows++;
          rowErrors.push({
            row: rowNumber,
            sku: item.sku || 'UNKNOWN',
            error: err.message,
          });
        }
      }

      importJob.status = failedRows > 0 && successfulRows === 0 ? CsvJobStatus.FAILED : CsvJobStatus.COMPLETED;
      importJob.processedRows = successfulRows + failedRows;
      importJob.totalRows = successfulRows + failedRows;
      importJob.successfulRows = successfulRows;
      importJob.failedRows = failedRows;
      importJob.rowErrors = rowErrors;
      importJob.completedAt = new Date();
      await importJob.save();

      let message = `File processed successfully! Master Catalog updated: ${successfulRows} product${successfulRows === 1 ? '' : 's'} (${createdCount} new, ${priceOnlyCount} price updates, ${stockOnlyCount} stock updates, ${bothChangedCount} price & stock updates, ${unchangedCount} unchanged).`;
      if (storeSyncedCount > 0) {
        message += ` Synced ${storeSyncedCount} mapped store listing${storeSyncedCount === 1 ? '' : 's'}.`;
      }
      if (storeSyncFailures.length > 0) {
        message += ` ${storeSyncFailures.length} store sync${storeSyncFailures.length === 1 ? '' : 's'} pending retry.`;
      }

      if (skippedDuplicates.length > 0) {
        const dupSummary = skippedDuplicates.map(
          (d) => `SKU "${d.sku}" (${d.firstTitle} & ${d.title})`
        ).join(', ');
        message += ` Notice: Duplicate SKU products in file (${dupSummary}) were deduplicated; the first occurrence was imported.`;
      }

      return res.json({
        success: true,
        data: {
          jobId: importJob._id,
          totalRows: successfulRows + failedRows,
          successfulRows,
          createdCount,
          updatedCount,
          priceOnlyCount,
          stockOnlyCount,
          bothChangedCount,
          unchangedCount,
          storeSyncedCount,
          storeSyncFailures,
          failedRows,
          skippedDuplicates,
          errors: rowErrors.slice(0, 20),
          message,
        },
      });
    } catch (error: any) {
      logger.error('CSV Import failed:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'CSV Import failed' },
      });
    }
  }

  // GET /api/v1/csv/jobs - List import job history
  static async getJobs(req: Request, res: Response) {
    try {
      const jobs = await CsvImportJob.find({ organizationId: req.tenantId })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();

      return res.json({
        success: true,
        data: jobs,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list CSV jobs' },
      });
    }
  }

  // GET /api/v1/csv/export - Export product catalog to CSV with formula injection sanitization
  static async export(req: Request, res: Response) {
    try {
      const variants = await ProductVariant.find({ organizationId: req.tenantId })
        .populate('canonicalProductId', 'title brand category status defaultRetailPrice defaultCostPrice')
        .lean();

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
      }).lean();

      const rows = variants.map((v: any) => {
        const inv = inventoryItems.find(
          (i) => i.canonicalVariantId?.toString() === v._id?.toString()
        );
        const costPrice = v.costPrice && Number(v.costPrice) > 0
          ? Number(v.costPrice)
          : Number(v.canonicalProductId?.defaultCostPrice ?? 0);
        const retailPrice = v.retailPrice && Number(v.retailPrice) > 0
          ? Number(v.retailPrice)
          : Number(v.canonicalProductId?.defaultRetailPrice ?? 0);

        return {
          SKU: sanitizeForCsv(v.sku),
          Title: sanitizeForCsv(v.title || v.canonicalProductId?.title),
          Brand: sanitizeForCsv(v.canonicalProductId?.brand),
          Category: sanitizeForCsv(v.canonicalProductId?.category),
          Barcode: sanitizeForCsv(v.barcode),
          'Cost Price': sanitizeForCsv(costPrice),
          'Retail Price': sanitizeForCsv(retailPrice),
          'Tracked Stock': sanitizeForCsv(inv?.trackedStock ?? 0),
          'Reserved Stock': sanitizeForCsv(inv?.reservedStock ?? 0),
          'Safety Stock': sanitizeForCsv(inv?.safetyStock ?? 0),
          'Available to Allocate': sanitizeForCsv(inv?.availableToAllocate ?? 0),
          Status: sanitizeForCsv(v.canonicalProductId?.status),
        };
      });

      const csvData = stringify(rows, { header: true });

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="canonical-products-export.csv"');
      return res.send(csvData);
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to export products to CSV' },
      });
    }
  }
}
