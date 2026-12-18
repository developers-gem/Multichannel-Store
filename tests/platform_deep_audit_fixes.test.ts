import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import axios from 'axios';
import app from '../services/api/src/index';
import {
  ChannelConnection,
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ChannelProduct,
  ProductMapping,
  Order,
  OrderLine,
  FinancialTransaction,
  SyncJob,
} from '../services/api/src/database/models';
import {
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  MappingStatus,
  MappingConfidence,
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  SyncJobType,
  SyncJobStatus,
  SyncStatus,
  ProductStatus,
} from '@multichannel/shared';
import { encryptSecret } from '../services/api/src/utils/crypto';
import { ShopifyService } from '../services/api/src/services/shopify.service';

describe('Platform Deep Audit Regression Suite', () => {
  let authToken = '';
  let orgId = '';
  let shopifyChannelId = '';
  let customChannelId = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_deep_audit');
    }

    const email = `deep_audit_${Date.now()}@example.com`;
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email,
        password: 'Password123!',
        firstName: 'Deep',
        lastName: 'Auditor',
        organizationName: 'Deep Audit Store',
      });

    expect(reg.status).toBe(201);
    expect(reg.body.data.organization.defaultCurrency).toBeTruthy();

    authToken = reg.body.data.tokens.accessToken;
    orgId = reg.body.data.organization.id;

    // Seed partial settings first
    const initSettings = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        defaultCurrency: 'EUR',
        settings: { autoSyncIntervalMinutes: 30, lowStockThreshold: 5 },
      });
    expect(initSettings.status).toBe(200);

    // Partial nested settings update should preserve autoSyncIntervalMinutes
    const partialSettings = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ settings: { lowStockThreshold: 12 } });
    expect(partialSettings.status).toBe(200);
    expect(partialSettings.body.data.settings.autoSyncIntervalMinutes).toBe(30);
    expect(partialSettings.body.data.settings.lowStockThreshold).toBe(12);

    // Login should return organization.defaultCurrency
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'Password123!' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.organization.defaultCurrency).toBe('EUR');

    const [shopConn, customConn] = await ChannelConnection.create([
      {
        organizationId: orgId,
        channelType: ChannelType.SHOPIFY,
        name: 'Audit Shopify',
        status: ChannelStatus.ACTIVE,
        config: { storeDomain: 'audit-shop.myshopify.com' },
        credentials: { accessToken: encryptSecret('shpat_audit_123') },
      },
      {
        organizationId: orgId,
        channelType: ChannelType.CUSTOM_STORE,
        name: 'Audit Custom',
        status: ChannelStatus.ACTIVE,
        config: { baseUrl: 'https://custom.audit.example.com' },
        credentials: {},
      },
    ]);

    shopifyChannelId = shopConn._id.toString();
    customChannelId = customConn._id.toString();
  });

  afterAll(async () => {
    try {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    } catch {
      // ignore
    }
  });

  it('allows inspecting fulfilled/cancelled orders via GET /orders/:id, saves notes on refund tx, and keeps PnL netRevenue at 0', async () => {
    const order = await Order.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      channelType: ChannelType.SHOPIFY,
      externalOrderId: `EXT-ORD-${Date.now()}`,
      orderNumber: '#5001',
      customer: { name: 'Alice', email: 'alice@example.com' },
      financialStatus: OrderFinancialStatus.PAID,
      fulfillmentStatus: OrderFulfillmentStatus.UNFULFILLED,
      totalPrice: 120,
      subtotalPrice: 120,
      placedAt: new Date(),
    });
    await OrderLine.create({
      organizationId: orgId,
      orderId: order._id,
      sku: 'ORD-SKU-1',
      title: 'Test Item',
      quantity: 1,
      unitPrice: 120,
      unitCost: 40,
      totalPrice: 120,
    });

    const fulfillRes = await request(app)
      .post(`/api/v1/orders/${order._id}/fulfill`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ trackingCompany: 'UPS', trackingNumber: '1ZAUDIT123' });
    expect(fulfillRes.status).toBe(200);

    // Fulfilled order MUST still be viewable in GET /orders/:id
    const viewFulfilled = await request(app)
      .get(`/api/v1/orders/${order._id}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(viewFulfilled.status).toBe(200);
    expect(viewFulfilled.body.data.fulfillmentStatus).toBe(OrderFulfillmentStatus.FULFILLED);
    expect(viewFulfilled.body.data.fulfillments.length).toBe(1);

    const cancelRes = await request(app)
      .post(`/api/v1/orders/${order._id}/cancel`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ reason: 'Refund test' });
    expect(cancelRes.status).toBe(200);

    // Cancelled order MUST still be viewable in GET /orders/:id with FinancialTransaction.notes
    const viewCancelled = await request(app)
      .get(`/api/v1/orders/${order._id}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(viewCancelled.status).toBe(200);
    expect(viewCancelled.body.data.fulfillmentStatus).toBe(OrderFulfillmentStatus.CANCELLED);
    expect(viewCancelled.body.data.transactions[0]?.notes).toContain('#5001');

    // PnL summary must report 0 netRevenue (not double-subtracting cancelled order refund to -120)
    const pnlRes = await request(app)
      .get(`/api/v1/pnl/summary?channelConnectionId=${shopifyChannelId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(pnlRes.status).toBe(200);
    expect(pnlRes.body.data.metrics.totalRevenue).toBe(0);
    expect(pnlRes.body.data.metrics.totalRefunds).toBe(120);
    expect(pnlRes.body.data.metrics.netRevenue).toBe(0);
  });

  it('excludes ENDED listings and CANCELLED/VOIDED orders from dashboard metrics', async () => {
    const activeCp = await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: 'SH-ACTIVE-1',
      title: 'Live Listing',
      sku: 'LIVE-DASH-1',
      price: 50,
      status: ChannelProductStatus.ACTIVE,
    });
    const endedCp = await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: 'SH-ENDED-1',
      title: 'Ended Listing',
      sku: 'END-DASH-1',
      price: 50,
      status: ChannelProductStatus.ENDED,
    });
    expect(activeCp._id).toBeTruthy();
    expect(endedCp._id).toBeTruthy();

    await Order.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      channelType: ChannelType.SHOPIFY,
      externalOrderId: `VALID-DASH-${Date.now()}`,
      orderNumber: '#6001',
      financialStatus: OrderFinancialStatus.PAID,
      fulfillmentStatus: OrderFulfillmentStatus.FULFILLED,
      totalPrice: 75,
      subtotalPrice: 75,
      placedAt: new Date(),
    });

    const dashRes = await request(app)
      .get(`/api/v1/dashboard/metrics?channelConnectionId=${shopifyChannelId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data.catalog.shopifyListings).toBe(1);
    expect(dashRes.body.data.sales.revenue24h).toBe(75);
    expect(dashRes.body.data.sales.revenue30d).toBe(75);
    expect(dashRes.body.data.sales.orders30d).toBe(1);
  });

  it('guards SyncController.retryJob against PROCESSING jobs and missing connections', async () => {
    const processingJob = await SyncJob.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      jobType: SyncJobType.CATALOG_IMPORT,
      status: SyncJobStatus.PROCESSING,
      attemptCount: 1,
    });

    const procRetry = await request(app)
      .post(`/api/v1/sync/jobs/${processingJob._id}/retry`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(procRetry.status).toBe(400);

    const missingConnJob = await SyncJob.create({
      organizationId: orgId,
      channelConnectionId: new mongoose.Types.ObjectId(),
      jobType: SyncJobType.CATALOG_IMPORT,
      status: SyncJobStatus.FAILED,
      attemptCount: 1,
    });
    const missingRetry = await request(app)
      .post(`/api/v1/sync/jobs/${missingConnJob._id}/retry`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(missingRetry.status).toBe(404);
  });

  it('supports CsvController profit recalculation and updateMasterCatalog: false store-only pricing sync', async () => {
    const prodRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Store Isolation Widget',
        masterSku: 'ISO-WIDGET-1',
        defaultCostPrice: 20,
        defaultProfit: 30,
        defaultRetailPrice: 50,
        shippingCharge: 5,
        vatEnabled: true,
        vatRate: 20,
        variants: [
          {
            sku: 'ISO-WIDGET-1',
            title: 'Default',
            costPrice: 20,
            profit: 30,
            retailPrice: 50,
            shippingCharge: 5,
            vatEnabled: true,
            vatRate: 20,
            initialStock: 10,
          },
        ],
      });
    expect(prodRes.status).toBe(201);
    const variantId = prodRes.body.data.variants[0]._id;

    // Import CSV updating retailPrice to 60 -> profit must update to 40
    const csvRes = await request(app)
      .post('/api/v1/csv/import')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        fileName: 'price-update.csv',
        products: [
          {
            sku: 'ISO-WIDGET-1',
            title: 'Store Isolation Widget',
            retailPrice: 60,
            stock: 15,
            hasExplicitPrice: true,
            hasExplicitStock: true,
          },
        ],
      });
    expect(csvRes.status).toBe(200);

    const updatedVariant = await ProductVariant.findById(variantId).lean();
    expect(updatedVariant?.retailPrice).toBe(60);
    expect(updatedVariant?.profit).toBe(40);

    // Search Inventory with unescaped regex meta-characters should not throw 500
    const invSearch = await request(app)
      .get('/api/v1/inventory?search=%5BISO')
      .set('Authorization', `Bearer ${authToken}`);
    expect(invSearch.status).toBe(200);

    // Create Custom Store mapping & push store-specific price with updateMasterCatalog: false
    const customCp = await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: customChannelId,
      channelType: ChannelType.CUSTOM_STORE,
      externalProductId: 'CUST-EXT-1',
      title: 'Store Isolation Widget',
      sku: 'ISO-WIDGET-1',
      price: 50,
      status: ChannelProductStatus.ACTIVE,
    });
    const canonical = await CanonicalProduct.findOne({ organizationId: orgId, masterSku: 'ISO-WIDGET-1' }).lean();
    await ProductMapping.create({
      organizationId: orgId,
      canonicalProductId: canonical!._id,
      canonicalVariantId: variantId,
      channelConnectionId: customChannelId,
      channelProductId: customCp._id,
      channelType: ChannelType.CUSTOM_STORE,
      mappingConfidence: MappingConfidence.MANUAL,
      status: MappingStatus.MAPPED,
    });

    const syncRes = await request(app)
      .post(`/api/v1/inventory/${variantId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        updateMasterCatalog: false,
        channels: [
          {
            channelConnectionId: customChannelId,
            stock: 12,
            costPrice: 20,
            profit: 80,
            basePrice: 100,
            shippingCharge: 5,
            markupPercent: 10,
            vatEnabled: false,
            vatRate: 0,
          },
        ],
      });
    expect(syncRes.status).toBe(200);

    // Master catalog price must stay untouched at 60 while mapping snapshot holds store's 100
    const variantAfter = await ProductVariant.findById(variantId).lean();
    expect(variantAfter?.retailPrice).toBe(60);
    expect(variantAfter?.profit).toBe(40);
  });

  it('filters unmapped listings via search/channelType, rejects invalid map ObjectIds, and purges ChannelProducts on channel delete', async () => {
    const badMap = await request(app)
      .post('/api/v1/mappings/map')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ canonicalVariantId: 'not-an-id', channelProductId: 'bad' });
    expect(badMap.status).toBe(400);

    const cp1 = await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: customChannelId,
      channelType: ChannelType.CUSTOM_STORE,
      externalProductId: 'UNMAP-EXT-1',
      title: 'Alpha Unmapped Camera',
      sku: 'UNMAP-CAM-1',
      price: 99,
      status: ChannelProductStatus.ENDED,
    });
    const cp2 = await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: shopifyChannelId,
      channelType: ChannelType.SHOPIFY,
      externalProductId: 'UNMAP-EXT-2',
      title: 'Beta Unmapped Speaker',
      sku: 'UNMAP-SPK-2',
      price: 49,
      status: ChannelProductStatus.ENDED,
    });
    const prod = await CanonicalProduct.create({
      organizationId: orgId,
      title: 'Unmapped Helper Product',
      masterSku: 'UNMAP-HELP-1',
      status: ProductStatus.ACTIVE,
    });
    const v = await ProductVariant.create({
      organizationId: orgId,
      canonicalProductId: prod._id,
      sku: 'UNMAP-HELP-1',
      title: 'Default',
      retailPrice: 49,
      costPrice: 10,
    });

    await ProductMapping.create([
      {
        organizationId: orgId,
        canonicalProductId: prod._id,
        canonicalVariantId: v._id,
        channelConnectionId: customChannelId,
        channelProductId: cp1._id,
        channelType: ChannelType.CUSTOM_STORE,
        status: MappingStatus.UNMAPPED,
        unmappedReason: 'Removed by merchant',
      },
      {
        organizationId: orgId,
        canonicalProductId: prod._id,
        canonicalVariantId: v._id,
        channelConnectionId: shopifyChannelId,
        channelProductId: cp2._id,
        channelType: ChannelType.SHOPIFY,
        status: MappingStatus.UNMAPPED,
        unmappedReason: 'Removed by merchant',
      },
    ]);

    const searchRes = await request(app)
      .get('/api/v1/mappings/unmapped?search=Camera&channelType=CUSTOM_STORE')
      .set('Authorization', `Bearer ${authToken}`);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.length).toBe(1);
    expect(searchRes.body.data[0].channelProductId.sku).toBe('UNMAP-CAM-1');

    // ShopifyService.ingestShopifyProduct tombstone protection with missing title
    const shopConn = await ChannelConnection.findById(shopifyChannelId);
    const ingestTombstone = await ShopifyService.ingestShopifyProduct({
      organizationId: orgId,
      connection: shopConn,
      shopifyProduct: {
        id: 'UNMAP-EXT-2',
        title: undefined,
        variants: [{ id: 'V-UNMAP-2', sku: 'UNMAP-SPK-2', price: '49.00', inventory_quantity: 5 }],
      },
    });
    expect(ingestTombstone.mappedCount).toBe(0);

    // Deleting a channel connection must purge its ChannelProducts and ProductMappings
    const delChannel = await request(app)
      .delete(`/api/v1/channels/${customChannelId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(delChannel.status).toBe(200);

    const remainingCustomCps = await ChannelProduct.countDocuments({
      organizationId: orgId,
      channelConnectionId: customChannelId,
    });
    expect(remainingCustomCps).toBe(0);
  });
});
