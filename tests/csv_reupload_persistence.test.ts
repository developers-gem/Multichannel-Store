import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import {
  ChannelProductStatus,
  ChannelStatus,
  ChannelType,
  MappingStatus,
  SyncStatus,
} from '@multichannel/shared';
import { CsvController } from '../services/api/src/modules/csv/csv.controller';
import {
  CsvImportJob,
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  InventoryMovement,
  ChannelProduct,
  ProductMapping,
} from '../services/api/src/database/models';
import { ShopifyService } from '../services/api/src/services/shopify.service';
import { EbayService } from '../services/api/src/services/ebay.service';
import { EbayIngestionService } from '../services/api/src/services/ebay-ingestion.service';

describe('CSV Re-Upload Persistence & Store Propagation Suite', () => {
  const orgId = new mongoose.Types.ObjectId();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists re-uploaded CSV stock & price changes and pushes them to mapped Shopify & eBay stores', async () => {
    const canonicalId = new mongoose.Types.ObjectId();
    const variantId = new mongoose.Types.ObjectId();
    const shopifyChProdId = new mongoose.Types.ObjectId();
    const ebayChProdId = new mongoose.Types.ObjectId();
    const shopifyConnId = new mongoose.Types.ObjectId();
    const ebayConnId = new mongoose.Types.ObjectId();

    const canonicalDoc: any = {
      _id: canonicalId,
      organizationId: orgId,
      masterSku: 'SKU-KLH008',
      title: 'Ink ofpen',
      brand: 'Keychron',
      category: 'Electronics',
      description: 'Keyboard switch pen',
      tags: [],
      images: [],
      defaultCostPrice: 20,
      defaultRetailPrice: 89.99,
      shippingCharge: 0,
      save: vi.fn().mockResolvedValue(true),
    };

    const variantDoc: any = {
      _id: variantId,
      organizationId: orgId,
      canonicalProductId: canonicalId,
      sku: 'SKU-KLH008',
      title: 'Ink ofpen',
      costPrice: 20,
      retailPrice: 89.99,
      shippingCharge: 0,
      isDataChanged: false,
      save: vi.fn().mockResolvedValue(true),
    };

    const invDoc: any = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      canonicalVariantId: variantId,
      sku: 'SKU-KLH008',
      trackedStock: 2,
      reservedStock: 0,
      safetyStock: 0,
      availableToAllocate: 2,
      isDataChanged: false,
      save: vi.fn().mockResolvedValue(true),
    };

    const shopifyChProd: any = {
      _id: shopifyChProdId,
      channelConnectionId: shopifyConnId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: '99887766',
      externalVariantId: '11223344',
      sku: 'SKU-KLH008',
      price: 94.49,
      inventoryQuantity: 2,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
      rawPayload: { variant: { inventory_item_id: '55667788' } },
      save: vi.fn().mockResolvedValue(true),
    };

    const ebayChProd: any = {
      _id: ebayChProdId,
      channelConnectionId: ebayConnId,
      channelType: ChannelType.EBAY,
      externalProductId: '110558482939',
      externalListingId: '110558482939',
      sku: 'SKU-KLH008',
      price: 103.49,
      inventoryQuantity: 2,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
      save: vi.fn().mockResolvedValue(true),
    };

    const mappings = [
      {
        organizationId: orgId,
        canonicalVariantId: variantId,
        channelConnectionId: {
          _id: shopifyConnId,
          name: 'AmazingInk1',
          channelType: ChannelType.SHOPIFY,
          status: ChannelStatus.ACTIVE,
          config: { markupPercent: 5 },
        },
        channelProductId: shopifyChProd,
        status: MappingStatus.MAPPED,
        syncInventory: true,
        syncPrice: true,
      },
      {
        organizationId: orgId,
        canonicalVariantId: variantId,
        channelConnectionId: {
          _id: ebayConnId,
          name: 'wiz_mart_uk',
          channelType: ChannelType.EBAY,
          status: ChannelStatus.ACTIVE,
          config: { marketplaceId: 'EBAY_GB', markupPercent: 15 },
        },
        channelProductId: ebayChProd,
        status: MappingStatus.MAPPED,
        syncInventory: true,
        syncPrice: true,
      },
    ];

    const importJobDoc: any = {
      _id: new mongoose.Types.ObjectId(),
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(CsvImportJob, 'create').mockResolvedValue(importJobDoc);
    vi.spyOn(ProductVariant, 'findOne').mockResolvedValue(variantDoc);
    vi.spyOn(CanonicalProduct, 'findById').mockResolvedValue(canonicalDoc);
    vi.spyOn(InventoryItem, 'findOne').mockResolvedValue(invDoc);
    vi.spyOn(InventoryMovement, 'create').mockResolvedValue({} as any);
    vi.spyOn(ChannelProduct, 'find').mockResolvedValue([]);
    vi.spyOn(ChannelProduct, 'updateMany').mockResolvedValue({ modifiedCount: 2 } as any);
    vi.spyOn(ProductMapping, 'distinct').mockResolvedValue([shopifyChProdId, ebayChProdId]);

    const populateSecond = vi.fn().mockResolvedValue(mappings);
    const populateFirst = vi.fn().mockReturnValue({ populate: populateSecond });
    vi.spyOn(ProductMapping, 'find').mockImplementation(() => ({
      populate: populateFirst,
    }) as any);

    vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
      domain: 'amazingink1.myshopify.com',
      token: 'shpat_mock',
    });
    const shStockSpy = vi.spyOn(ShopifyService, 'setInventoryLevel').mockResolvedValue(true);
    const shPriceSpy = vi.spyOn(ShopifyService, 'updateVariantPrice').mockResolvedValue(true);

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.sandbox.ebay.com',
      token: 'ebay_mock_token',
    });
    const ebayUpdateSpy = vi.spyOn(EbayService, 'updatePriceAndInventory').mockResolvedValue({
      success: true,
      listingId: '110558482939',
    });

    const req: any = {
      tenantId: orgId,
      user: { userId: new mongoose.Types.ObjectId() },
      body: {
        fileName: 'newproducts1.csv',
        products: [
          {
            sku: 'SKU-KLH008',
            title: 'Ink ofpen',
            brand: 'Keychron',
            category: 'Electronics',
            retailPrice: 100,
            stock: 20,
            hasExplicitPrice: true,
            hasExplicitStock: true,
          },
        ],
      },
    };

    const jsonMock = vi.fn();
    const res: any = {
      status: vi.fn().mockReturnThis(),
      json: jsonMock,
    };

    await CsvController.import(req, res);

    expect(variantDoc.retailPrice).toBe(100);
    expect(invDoc.trackedStock).toBe(20);
    expect(invDoc.availableToAllocate).toBe(20);
    expect(invDoc.save).toHaveBeenCalled();
    expect(variantDoc.save).toHaveBeenCalled();

    // Verify mapped store updates ran with correct markup & stock
    expect(shStockSpy).toHaveBeenCalledWith('amazingink1.myshopify.com', 'shpat_mock', '55667788', 20);
    expect(shPriceSpy).toHaveBeenCalledWith('amazingink1.myshopify.com', 'shpat_mock', '11223344', 105);
    expect(ebayUpdateSpy).toHaveBeenCalledWith(
      'api.sandbox.ebay.com',
      'ebay_mock_token',
      expect.objectContaining({
        sku: 'SKU-KLH008',
        listingId: '110558482939',
        quantity: 20,
        price: 115,
      })
    );

    expect(shopifyChProd.syncStatus).toBe(SyncStatus.SYNCED);
    expect(ebayChProd.syncStatus).toBe(SyncStatus.SYNCED);
    expect(invDoc.isDataChanged).toBe(false);
    expect(variantDoc.isDataChanged).toBe(false);

    const payload = jsonMock.mock.calls[0][0];
    expect(payload.success).toBe(true);
    expect(payload.data.bothChangedCount).toBe(1);
    expect(payload.data.storeSyncedCount).toBe(2);
    expect(payload.data.storeSyncFailures).toHaveLength(0);
  });

  it('preserves dirty CSV Master Catalog stock during inbound eBay polling when store sync failed', async () => {
    const connId = new mongoose.Types.ObjectId();
    const invDoc: any = {
      _id: new mongoose.Types.ObjectId(),
      organizationId: orgId,
      trackedStock: 20,
      reservedStock: 0,
      safetyStock: 0,
      availableToAllocate: 20,
      isDataChanged: true,
      save: vi.fn().mockResolvedValue(true),
    };

    const variantDoc: any = {
      _id: new mongoose.Types.ObjectId(),
      sku: 'SKU-KLH008',
      title: 'Ink ofpen',
      retailPrice: 89.99,
      isDataChanged: false,
      save: vi.fn().mockResolvedValue(true),
    };

    const chProdDoc: any = {
      _id: new mongoose.Types.ObjectId(),
      sku: 'SKU-KLH008',
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.OUT_OF_SYNC,
      save: vi.fn().mockResolvedValue(true),
    };

    vi.spyOn(ChannelProduct, 'findOne').mockResolvedValue(chProdDoc);
    vi.spyOn(CanonicalProduct, 'findOne').mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      title: 'Ink ofpen',
      images: [],
      defaultRetailPrice: 89.99,
      save: vi.fn().mockResolvedValue(true),
    } as any);
    vi.spyOn(ProductVariant, 'findOne').mockResolvedValue(variantDoc);
    vi.spyOn(InventoryItem, 'findOne').mockResolvedValue(invDoc);
    vi.spyOn(ProductMapping, 'findOne').mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: MappingStatus.MAPPED,
      save: vi.fn().mockResolvedValue(true),
    } as any);

    await EbayIngestionService.ingestItem({
      organizationId: orgId,
      connection: { _id: connId, name: 'wiz_mart_uk' },
      ebayItem: {
        sku: 'SKU-KLH008',
        listingId: '110558482939',
        title: 'Ink ofpen',
        price: 103.49,
        quantity: 2, // stale store quantity must NOT clobber Master Catalog 20
        isPublished: true,
        offerStatus: 'PUBLISHED',
      },
    });

    expect(invDoc.trackedStock).toBe(20);
    expect(invDoc.availableToAllocate).toBe(20);
    expect(chProdDoc.syncStatus).toBe(SyncStatus.OUT_OF_SYNC);
  });
});
