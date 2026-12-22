import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../services/api/src/index';
import {
  CanonicalProduct,
  ProductVariant,
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
} from '../services/api/src/database/models';
import { ChannelType, ChannelStatus, MappingConfidence, MappingStatus, ChannelProductStatus } from '@multichannel/shared';
import { ShopifyService } from '../services/api/src/services/shopify.service';
import { EbayService } from '../services/api/src/services/ebay.service';
import { EbayIngestionService } from '../services/api/src/services/ebay-ingestion.service';
import { SyncSchedulerService } from '../services/api/src/services/sync-scheduler.service';

import { encryptSecret } from '../services/api/src/utils/crypto';

describe('Unmapped Products & Store Deletion Lifecycle', () => {
  let authToken = '';
  let tenantId = '';
  let connectionId = '';
  let canonicalProductId = '';
  let canonicalVariantId = '';
  let channelProductId = '';
  let mappingId = '';

  let shopifyDeleteSpy: any;
  let ebayDeleteSpy: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_unmapped');
    }

    // Spy on external store deletion methods to verify they get called during unmapping
    shopifyDeleteSpy = vi.spyOn(ShopifyService, 'deleteProduct').mockResolvedValue(true);
    ebayDeleteSpy = vi.spyOn(EbayService, 'deleteInventoryItem').mockResolvedValue(true);

    // Register user & org
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `unmap_tester_${Date.now()}@example.com`,
        password: 'Password123!',
        firstName: 'Unmap',
        lastName: 'Tester',
        organizationName: 'Unmapped Testing Org',
      });

    authToken = regRes.body.data.tokens.accessToken;
    tenantId = regRes.body.data.organization.id;

    // Create a mock Shopify connection
    const conn = await ChannelConnection.create({
      organizationId: tenantId,
      name: 'Main Shopify Store',
      channelType: ChannelType.SHOPIFY,
      status: ChannelStatus.ACTIVE,
      config: {
        storeDomain: 'test-shop.myshopify.com',
      },
      credentials: {
        accessToken: encryptSecret('shpat_mock_token_123'),
      },
    });
    connectionId = conn._id.toString();

    // Create a Canonical Product and Variant
    const prod = await CanonicalProduct.create({
      organizationId: tenantId,
      title: 'Premium Snowboard',
      masterSku: 'SNOW-001',
      brand: 'Alpine',
      category: 'Sports',
    });
    canonicalProductId = prod._id.toString();

    const variant = await ProductVariant.create({
      organizationId: tenantId,
      canonicalProductId: prod._id,
      title: 'Snowboard 156cm',
      sku: 'SNOW-001-156',
      costPrice: 150,
      retailPrice: 399,
      stockQuantity: 15,
    });
    canonicalVariantId = variant._id.toString();

    // Create a Channel Product (simulating imported Shopify product)
    const chProd = await ChannelProduct.create({
      organizationId: tenantId,
      channelConnectionId: conn._id,
      channelType: ChannelType.SHOPIFY,
      externalProductId: 'gid://shopify/Product/9876543210',
      externalVariantId: 'gid://shopify/ProductVariant/1234567890',
      title: 'Premium Snowboard',
      sku: 'SNOW-001-156',
      price: 399,
      inventoryQuantity: 15,
      status: ChannelProductStatus.ACTIVE,
    });
    channelProductId = chProd._id.toString();

    // Create active Product Mapping
    const mapping = await ProductMapping.create({
      organizationId: tenantId,
      canonicalProductId: prod._id,
      canonicalVariantId: variant._id,
      channelConnectionId: conn._id,
      channelProductId: chProd._id,
      channelType: ChannelType.SHOPIFY,
      status: MappingStatus.MAPPED,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      syncInventory: true,
      syncPrice: true,
    });
    mappingId = mapping._id.toString();
  });

  afterAll(async () => {
    shopifyDeleteSpy.mockRestore();
    ebayDeleteSpy.mockRestore();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('should list active mapping on /api/v1/mappings', async () => {
    const res = await request(app)
      .get('/api/v1/mappings')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.length).toBe(1);
    expect(res.body.data[0]._id).toBe(mappingId);
  });

  it('should unmap product and delete it from the external Shopify store', async () => {
    const res = await request(app)
      .delete(`/api/v1/mappings/${mappingId}`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.storeDeleted).toBe(true);

    // Verify ShopifyService.deleteProduct was invoked with correct arguments
    expect(shopifyDeleteSpy).toHaveBeenCalledWith(
      'test-shop.myshopify.com',
      'shpat_mock_token_123',
      'gid://shopify/Product/9876543210'
    );

    // Verify mapping is no longer in active mappings
    const activeRes = await request(app)
      .get('/api/v1/mappings')
      .set('Authorization', `Bearer ${authToken}`);

    expect(activeRes.body.data.length).toBe(0);
  });

  it('should list the unmapped product on /api/v1/mappings/unmapped with store details', async () => {
    const res = await request(app)
      .get('/api/v1/mappings/unmapped')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.length).toBe(1);

    const unmapped = res.body.data[0];
    expect(unmapped._id).toBe(mappingId);
    expect(unmapped.status).toBe(MappingStatus.UNMAPPED);
    expect(unmapped.unmappedAt).toBeDefined();

    // Verify store details are properly populated
    expect(unmapped.channelConnectionId.name).toBe('Main Shopify Store');
    expect(unmapped.channelConnectionId.channelType).toBe(ChannelType.SHOPIFY);
    expect(unmapped.canonicalProductId.title).toBe('Premium Snowboard');
  });

  it('should re-map the product when calling /api/v1/mappings/:id/remap', async () => {
    // Spy on publishProduct
    const publishSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
      id: 99999999,
      title: 'Premium Snowboard',
      variants: [{ id: 88888888 }],
    });

    const res = await request(app)
      .post(`/api/v1/mappings/${mappingId}/remap`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // Check mapping status is MAPPED again
    const dbMapping = await ProductMapping.findById(mappingId);
    expect(dbMapping?.status).toBe(MappingStatus.MAPPED);
    expect(dbMapping?.unmappedAt).toBeUndefined();

    // Check /mappings/unmapped is now empty
    const unmappedRes = await request(app)
      .get('/api/v1/mappings/unmapped')
      .set('Authorization', `Bearer ${authToken}`);

    expect(unmappedRes.body.data.length).toBe(0);

    // Check /mappings has it back
    const activeRes = await request(app)
      .get('/api/v1/mappings')
      .set('Authorization', `Bearer ${authToken}`);

    expect(activeRes.body.data.length).toBe(1);

    publishSpy.mockRestore();
  });

  it('should permanently delete record on /api/v1/mappings/:id/permanent', async () => {
    const res = await request(app)
      .delete(`/api/v1/mappings/${mappingId}/permanent`)
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const exists = await ProductMapping.findById(mappingId);
    expect(exists).toBeNull();
  });

  it('should list products with 0 active mappings on /api/v1/products/zero-mapped', async () => {
    // Create an unmapped product
    const zeroProd = await CanonicalProduct.create({
      organizationId: tenantId,
      title: 'Zero Mapped Helmet',
      masterSku: 'HELMET-001',
      brand: 'SafetyFirst',
      category: 'Accessories',
      defaultRetailPrice: 89.99,
    });

    await ProductVariant.create({
      organizationId: tenantId,
      canonicalProductId: zeroProd._id,
      title: 'Medium',
      sku: 'HELMET-001-M',
      retailPrice: 89.99,
      costPrice: 30,
    });

    const res = await request(app)
      .get('/api/v1/products/zero-mapped')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.totalZeroMapped).toBeGreaterThan(0);

    const found = res.body.data.find((p: any) => p._id.toString() === zeroProd._id.toString());
    expect(found).toBeDefined();
    expect(found.isZeroMapped).toBe(true);
    expect(found.masterSku).toBe('HELMET-001');
    expect(found.availableChannels.length).toBeGreaterThan(0);
  });

  it('should bulk map manually selected products using /api/v1/products/bulk-publish', async () => {
    const publishSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
      id: 55555555,
      title: 'Zero Mapped Helmet',
      variants: [{ id: 44444444, price: '89.99', sku: 'HELMET-001-M' }],
    });

    const zeroProd = await CanonicalProduct.findOne({
      organizationId: tenantId,
      masterSku: 'HELMET-001',
    });

    const res = await request(app)
      .post('/api/v1/products/bulk-publish')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        items: [
          {
            productId: zeroProd?._id.toString(),
            channelConnectionIds: [connectionId],
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.successfulCount).toBe(1);

    // Verify mapping was created and is active
    const mapping = await ProductMapping.findOne({
      canonicalProductId: zeroProd?._id,
      channelConnectionId: connectionId,
    });
    expect(mapping).toBeDefined();
    expect(mapping?.status).toBe(MappingStatus.MAPPED);

    publishSpy.mockRestore();
  });

  it('keeps store listing untouched on unmap-channel, blocks background auto-remap, and restores only on explicit import-to-canonical', async () => {
    shopifyDeleteSpy.mockClear();
    ebayDeleteSpy.mockClear();

    const prod = await CanonicalProduct.create({
      organizationId: tenantId,
      title: 'Safe Unmap Jacket',
      masterSku: 'SAFE-UNMAP-1',
      defaultRetailPrice: 120,
    });
    const variant = await ProductVariant.create({
      organizationId: tenantId,
      canonicalProductId: prod._id,
      title: 'Standard',
      sku: 'SAFE-UNMAP-1',
      retailPrice: 120,
      costPrice: 60,
    });
    const chProd = await ChannelProduct.create({
      organizationId: tenantId,
      channelConnectionId: connectionId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: '777001',
      externalVariantId: '777002',
      title: 'Safe Unmap Jacket',
      sku: 'SAFE-UNMAP-1',
      price: 120,
      inventoryQuantity: 10,
      status: ChannelProductStatus.ACTIVE,
    });
    await ProductMapping.create({
      organizationId: tenantId,
      canonicalProductId: prod._id,
      canonicalVariantId: variant._id,
      channelConnectionId: connectionId,
      channelProductId: chProd._id,
      channelType: ChannelType.SHOPIFY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    // 1. Unmap from platform without deleting store listing (default deleteFromStore=false)
    const unmapRes = await request(app)
      .post(`/api/v1/products/${prod._id}/unmap-channel`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: connectionId });
    expect(unmapRes.status).toBe(200);
    expect(shopifyDeleteSpy).not.toHaveBeenCalled();

    // Verify ENDED tombstone & UNMAPPED status exist
    const afterUnmapCp = await ChannelProduct.findById(chProd._id).lean();
    const afterUnmapMap = await ProductMapping.findOne({
      organizationId: tenantId,
      canonicalVariantId: variant._id,
      channelConnectionId: connectionId,
    }).lean();
    expect(afterUnmapCp?.status).toBe(ChannelProductStatus.ENDED);
    expect(afterUnmapMap?.status).toBe(MappingStatus.UNMAPPED);

    // 2. Background SyncSchedulerService polling live Shopify listing MUST NOT re-map it
    const liveShopifyPayload = {
      id: 777001,
      title: 'Safe Unmap Jacket',
      status: 'active',
      variants: [{ id: 777002, sku: 'SAFE-UNMAP-1', price: '120.00', inventory_quantity: 10 }],
    };
    const fetchSpy = vi.spyOn(ShopifyService, 'fetchAllProducts').mockResolvedValue([liveShopifyPayload]);
    vi.spyOn(ShopifyService, 'registerWebhooks').mockResolvedValue(undefined as any);

    await SyncSchedulerService.runSyncCycle();

    const afterPollMap = await ProductMapping.findOne({
      organizationId: tenantId,
      canonicalVariantId: variant._id,
      channelConnectionId: connectionId,
    }).lean();
    expect(afterPollMap?.status).toBe(MappingStatus.UNMAPPED);

    // 3. Explicit user-triggered Import from Store MUST restore it
    const importRes = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: connectionId });
    expect(importRes.status).toBe(200);

    const restoredMap = await ProductMapping.findOne({
      organizationId: tenantId,
      canonicalVariantId: variant._id,
      channelConnectionId: connectionId,
    }).lean();
    const restoredCp = await ChannelProduct.findById(chProd._id).lean();
    expect(restoredMap?.status).toBe(MappingStatus.MAPPED);
    expect(restoredCp?.status).toBe(ChannelProductStatus.ACTIVE);

    fetchSpy.mockRestore();
  });

  it('keeps store listings untouched on platform delete, blocks background resurrection (Shopify & eBay), and re-imports only on explicit import-to-canonical', async () => {
    shopifyDeleteSpy.mockClear();
    ebayDeleteSpy.mockClear();

    const ebayConn = await ChannelConnection.create({
      organizationId: tenantId,
      channelType: ChannelType.EBAY,
      name: 'Safe Delete eBay Store',
      status: ChannelStatus.ACTIVE,
      credentials: { accessToken: encryptSecret('ebay_tok_safe'), refreshToken: encryptSecret('ebay_ref_safe') },
      config: { marketplaceId: 'EBAY_GB' },
    });

    const prod = await CanonicalProduct.create({
      organizationId: tenantId,
      title: 'Safe Delete Camera',
      masterSku: 'SAFE-DEL-2',
      defaultRetailPrice: 250,
    });
    const variant = await ProductVariant.create({
      organizationId: tenantId,
      canonicalProductId: prod._id,
      title: 'Default',
      sku: 'SAFE-DEL-2',
      retailPrice: 250,
      costPrice: 120,
    });

    const shCp = await ChannelProduct.create({
      organizationId: tenantId,
      channelConnectionId: connectionId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: '888001',
      externalVariantId: '888002',
      title: 'Safe Delete Camera',
      sku: 'SAFE-DEL-2',
      price: 250,
      inventoryQuantity: 5,
      status: ChannelProductStatus.ACTIVE,
    });
    const ebCp = await ChannelProduct.create({
      organizationId: tenantId,
      channelConnectionId: ebayConn._id,
      channelType: ChannelType.EBAY,
      externalProductId: '110999888777',
      externalListingId: '110999888777',
      externalVariantId: 'SAFE-DEL-2',
      title: 'Safe Delete Camera',
      sku: 'SAFE-DEL-2',
      price: 250,
      inventoryQuantity: 5,
      status: ChannelProductStatus.ACTIVE,
    });

    await ProductMapping.create([
      {
        organizationId: tenantId,
        canonicalProductId: prod._id,
        canonicalVariantId: variant._id,
        channelConnectionId: connectionId,
        channelProductId: shCp._id,
        channelType: ChannelType.SHOPIFY,
        mappingConfidence: MappingConfidence.EXACT_SKU,
        status: MappingStatus.MAPPED,
      },
      {
        organizationId: tenantId,
        canonicalProductId: prod._id,
        canonicalVariantId: variant._id,
        channelConnectionId: ebayConn._id,
        channelProductId: ebCp._id,
        channelType: ChannelType.EBAY,
        mappingConfidence: MappingConfidence.EXACT_SKU,
        status: MappingStatus.MAPPED,
      },
    ]);

    // 1. Delete product from platform (defaults deleteFromStores=false -> stores remain untouched)
    const delRes = await request(app)
      .post(`/api/v1/products/${prod._id}/unmap-and-delete`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({});
    expect(delRes.status).toBe(200);
    expect(shopifyDeleteSpy).not.toHaveBeenCalled();
    expect(ebayDeleteSpy).not.toHaveBeenCalled();

    expect(await CanonicalProduct.findById(prod._id)).toBeNull();
    expect(await ProductMapping.countDocuments({ organizationId: tenantId, canonicalVariantId: variant._id })).toBe(0);
    expect((await ChannelProduct.findById(shCp._id).lean())?.status).toBe(ChannelProductStatus.ENDED);
    expect((await ChannelProduct.findById(ebCp._id).lean())?.status).toBe(ChannelProductStatus.ENDED);

    // 2. Background Shopify & eBay polling MUST NOT resurrect the deleted product
    const fetchShSpy = vi.spyOn(ShopifyService, 'fetchAllProducts').mockResolvedValue([
      {
        id: 888001,
        title: 'Safe Delete Camera',
        status: 'active',
        variants: [{ id: 888002, sku: 'SAFE-DEL-2', price: '250.00', inventory_quantity: 5 }],
      },
    ]);
    vi.spyOn(ShopifyService, 'registerWebhooks').mockResolvedValue(undefined as any);
    const ebSyncSpy = vi.spyOn(EbayService, 'syncAllEbayProducts').mockImplementation(async (conn: any, orgId: any) => {
      const res = await EbayIngestionService.ingestItem({
        organizationId: orgId,
        connection: conn,
        ebayItem: {
          sku: 'SAFE-DEL-2',
          listingId: '110999888777',
          title: 'Safe Delete Camera',
          price: 250,
          quantity: 5,
          isPublished: true,
          offerStatus: 'PUBLISHED',
        },
      });
      return { totalItems: 1, syncedCount: res.mappingId ? 1 : 0, endedCount: 0 };
    });

    await SyncSchedulerService.runSyncCycle();
    expect(await CanonicalProduct.findOne({ organizationId: tenantId, masterSku: 'SAFE-DEL-2' })).toBeNull();

    // 3. Explicit user Import from Store brings it back into our platform
    const reimportRes = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: connectionId });
    expect(reimportRes.status).toBe(200);

    const reimportedProd = await CanonicalProduct.findOne({ organizationId: tenantId, masterSku: 'SAFE-DEL-2' }).lean();
    expect(reimportedProd).not.toBeNull();
    const reimportedMap = await ProductMapping.findOne({
      organizationId: tenantId,
      canonicalProductId: reimportedProd!._id,
      channelConnectionId: connectionId,
    }).lean();
    expect(reimportedMap?.status).toBe(MappingStatus.MAPPED);

    fetchShSpy.mockRestore();
    ebSyncSpy.mockRestore();
  });
});

