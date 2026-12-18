import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../services/api/src/index';
import {
  ChannelConnection,
  ChannelProduct,
  Order,
  OrderLine,
  SyncJob,
} from '../services/api/src/database/models';
import {
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  SyncJobType,
  SyncJobStatus,
} from '@multichannel/shared';

describe('Two-Tier Store Isolation (Global vs. Store-Scoped channelConnectionId)', () => {
  let authToken = '';
  let orgId = '';
  let storeAId = '';
  let storeBId = '';
  let prodAId = '';
  let prodBId = '';
  let prodMasterOnlyId = '';
  let variantAId = '';
  let variantBId = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_store_scoping');
    }

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `store_scope_${Date.now()}@example.com`,
        password: 'Password123!',
        firstName: 'Store',
        lastName: 'Tester',
        organizationName: 'Store Scoping Corp',
      });

    authToken = reg.body.data.tokens.accessToken;
    orgId = reg.body.data.organization.id;

    // Create two distinct stores (Store A and Store B)
    const [storeA, storeB] = await ChannelConnection.create([
      {
        organizationId: orgId,
        channelType: ChannelType.CUSTOM_STORE,
        name: 'Store Alpha',
        status: ChannelStatus.ACTIVE,
        config: { baseUrl: 'https://alpha.example.com' },
      },
      {
        organizationId: orgId,
        channelType: ChannelType.CUSTOM_STORE,
        name: 'Store Beta',
        status: ChannelStatus.ACTIVE,
        config: { baseUrl: 'https://beta.example.com' },
      },
    ]);

    storeAId = storeA._id.toString();
    storeBId = storeB._id.toString();

    // Create Product A, Product B, and Master-Only Product
    const resA = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Alpha Exclusive Jacket',
        masterSku: `ALPHA-SKU-${Date.now()}`,
        defaultCostPrice: 30,
        defaultRetailPrice: 100,
        variants: [{ sku: `ALPHA-V1-${Date.now()}`, title: 'Default', costPrice: 30, retailPrice: 100, initialStock: 25 }],
      });
    prodAId = resA.body.data._id;
    variantAId = resA.body.data.variants[0]._id;

    const resB = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Beta Exclusive Sneakers',
        masterSku: `BETA-SKU-${Date.now()}`,
        defaultCostPrice: 40,
        defaultRetailPrice: 150,
        variants: [{ sku: `BETA-V1-${Date.now()}`, title: 'Default', costPrice: 40, retailPrice: 150, initialStock: 40 }],
      });
    prodBId = resB.body.data._id;
    variantBId = resB.body.data.variants[0]._id;

    const resMaster = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Master Unmapped Watch',
        masterSku: `MASTER-ONLY-${Date.now()}`,
        defaultCostPrice: 20,
        defaultRetailPrice: 80,
        variants: [{ sku: `MASTER-V1-${Date.now()}`, title: 'Default', costPrice: 20, retailPrice: 80, initialStock: 10 }],
      });
    prodMasterOnlyId = resMaster.body.data._id;

    // Publish Product A ONLY to Store A, and Product B ONLY to Store B
    const pubA = await request(app)
      .post(`/api/v1/products/${prodAId}/publish`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionIds: [storeAId] });
    expect(pubA.status).toBe(200);

    const pubB = await request(app)
      .post(`/api/v1/products/${prodBId}/publish`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionIds: [storeBId] });
    expect(pubB.status).toBe(200);

    // Seed an unmapped ChannelProduct in Store A for suggestions isolation
    await ChannelProduct.create({
      organizationId: orgId,
      channelConnectionId: storeAId,
      channelType: ChannelType.CUSTOM_STORE,
      externalProductId: 'ext-unmapped-a',
      externalVariantId: 'ext-unmapped-a-v1',
      title: 'Unmapped Store A Item',
      sku: resMaster.body.data.variants[0].sku,
      price: 80,
      inventoryQuantity: 10,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });

    // Seed Store A Order & Store B Order
    const [orderA, orderB] = await Order.create([
      {
        organizationId: orgId,
        channelConnectionId: storeAId,
        channelType: ChannelType.CUSTOM_STORE,
        externalOrderId: `EXT-ORD-A-${Date.now()}`,
        orderNumber: '#A-1001',
        financialStatus: OrderFinancialStatus.PAID,
        fulfillmentStatus: OrderFulfillmentStatus.UNFULFILLED,
        subtotalPrice: 100,
        totalPrice: 100,
        channelFee: 5,
        placedAt: new Date(),
      },
      {
        organizationId: orgId,
        channelConnectionId: storeBId,
        channelType: ChannelType.CUSTOM_STORE,
        externalOrderId: `EXT-ORD-B-${Date.now()}`,
        orderNumber: '#B-2001',
        financialStatus: OrderFinancialStatus.PAID,
        fulfillmentStatus: OrderFulfillmentStatus.FULFILLED,
        subtotalPrice: 150,
        totalPrice: 150,
        channelFee: 10,
        placedAt: new Date(),
      },
    ]);

    await OrderLine.create([
      {
        organizationId: orgId,
        orderId: orderA._id,
        canonicalVariantId: variantAId,
        sku: resA.body.data.variants[0].sku,
        title: 'Alpha Exclusive Jacket',
        quantity: 1,
        unitPrice: 100,
        unitCost: 30,
        totalPrice: 100,
      },
      {
        organizationId: orgId,
        orderId: orderB._id,
        canonicalVariantId: variantBId,
        sku: resB.body.data.variants[0].sku,
        title: 'Beta Exclusive Sneakers',
        quantity: 1,
        unitPrice: 150,
        unitCost: 40,
        totalPrice: 150,
      },
    ]);

    // Seed Store A & Store B SyncJobs
    await SyncJob.create([
      {
        organizationId: orgId,
        channelConnectionId: storeAId,
        jobType: SyncJobType.CATALOG_IMPORT,
        status: SyncJobStatus.COMPLETED,
        details: { channelName: 'Store Alpha', message: 'Alpha synced' },
      },
      {
        organizationId: orgId,
        channelConnectionId: storeBId,
        jobType: SyncJobType.INVENTORY_SYNC,
        status: SyncJobStatus.COMPLETED,
        details: { channelName: 'Store Beta', message: 'Beta synced' },
      },
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('scopes dashboard metrics globally vs. per channelConnectionId', async () => {
    const globalRes = await request(app)
      .get('/api/v1/dashboard/metrics')
      .set('Authorization', `Bearer ${authToken}`);
    expect(globalRes.status).toBe(200);
    expect(globalRes.body.data.catalog.totalProducts).toBe(3);
    expect(globalRes.body.data.sales.revenue30d).toBe(250);

    const storeARes = await request(app)
      .get(`/api/v1/dashboard/metrics?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(storeARes.status).toBe(200);
    expect(storeARes.body.data.scopedChannel.name).toBe('Store Alpha');
    expect(storeARes.body.data.catalog.totalProducts).toBe(1);
    expect(storeARes.body.data.inventory.totalStockOnHand).toBe(25);
    expect(storeARes.body.data.sales.revenue30d).toBe(100);
    expect(storeARes.body.data.recentOrders).toHaveLength(1);
    expect(storeARes.body.data.recentOrders[0].orderNumber).toBe('#A-1001');

    const storeBRes = await request(app)
      .get(`/api/v1/dashboard/metrics?channelConnectionId=${storeBId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(storeBRes.status).toBe(200);
    expect(storeBRes.body.data.scopedChannel.name).toBe('Store Beta');
    expect(storeBRes.body.data.catalog.totalProducts).toBe(1);
    expect(storeBRes.body.data.inventory.totalStockOnHand).toBe(40);
    expect(storeBRes.body.data.sales.revenue30d).toBe(150);
  });

  it('scopes products list & unmappedForChannel strictly to the selected store', async () => {
    const resA = await request(app)
      .get(`/api/v1/products?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(resA.status).toBe(200);
    expect(resA.body.data.map((p: any) => p._id)).toEqual([prodAId]);

    const resB = await request(app)
      .get(`/api/v1/products?channelConnectionId=${storeBId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(resB.status).toBe(200);
    expect(resB.body.data.map((p: any) => p._id)).toEqual([prodBId]);

    const notInA = await request(app)
      .get(`/api/v1/products?channelConnectionId=${storeAId}&unmappedForChannel=true`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(notInA.status).toBe(200);
    const idsNotInA = notInA.body.data.map((p: any) => p._id);
    expect(idsNotInA).toContain(prodBId);
    expect(idsNotInA).toContain(prodMasterOnlyId);
    expect(idsNotInA).not.toContain(prodAId);
  });

  it('scopes inventory items and movements to the selected store', async () => {
    const invA = await request(app)
      .get(`/api/v1/inventory?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(invA.status).toBe(200);
    expect(invA.body.data).toHaveLength(1);
    expect(invA.body.data[0].canonicalVariantId._id).toBe(variantAId);
    expect(invA.body.data[0].channels).toHaveLength(1);
    expect(invA.body.data[0].channels[0].connectionId).toBe(storeAId);

    const invB = await request(app)
      .get(`/api/v1/inventory?channelConnectionId=${storeBId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(invB.status).toBe(200);
    expect(invB.body.data).toHaveLength(1);
    expect(invB.body.data[0].canonicalVariantId._id).toBe(variantBId);

    const movA = await request(app)
      .get(`/api/v1/inventory/movements?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(movA.status).toBe(200);
    expect(movA.body.data.every((m: any) => m.canonicalVariantId._id === variantAId)).toBe(true);
  });

  it('scopes mappings and mapping suggestions to the selected store', async () => {
    const mapA = await request(app)
      .get(`/api/v1/mappings?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(mapA.status).toBe(200);
    expect(mapA.body.data).toHaveLength(1);
    expect(mapA.body.data[0].canonicalProductId._id).toBe(prodAId);

    const suggA = await request(app)
      .get(`/api/v1/mappings/suggestions?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(suggA.status).toBe(200);
    expect(suggA.body.data).toHaveLength(1);

    const suggB = await request(app)
      .get(`/api/v1/mappings/suggestions?channelConnectionId=${storeBId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(suggB.status).toBe(200);
    expect(suggB.body.data).toHaveLength(0);
  });

  it('scopes orders, PnL endpoints, and sync jobs to the selected store', async () => {
    const ordA = await request(app)
      .get(`/api/v1/orders?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(ordA.status).toBe(200);
    expect(ordA.body.data).toHaveLength(1);
    expect(ordA.body.data[0].orderNumber).toBe('#A-1001');

    const pnlSummaryA = await request(app)
      .get(`/api/v1/pnl/summary?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(pnlSummaryA.status).toBe(200);
    expect(pnlSummaryA.body.data.metrics.totalRevenue).toBe(100);
    expect(pnlSummaryA.body.data.metrics.totalCOGS).toBe(30);

    const pnlProductsB = await request(app)
      .get(`/api/v1/pnl/products?channelConnectionId=${storeBId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(pnlProductsB.status).toBe(200);
    expect(pnlProductsB.body.data).toHaveLength(1);
    expect(pnlProductsB.body.data[0].revenue).toBe(150);

    const pnlTrendsA = await request(app)
      .get(`/api/v1/pnl/trends?days=7&channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(pnlTrendsA.status).toBe(200);
    const totalTrendRevA = pnlTrendsA.body.data.reduce((s: number, d: any) => s + d.revenue, 0);
    expect(totalTrendRevA).toBe(100);

    const jobsA = await request(app)
      .get(`/api/v1/sync/jobs?channelConnectionId=${storeAId}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(jobsA.status).toBe(200);
    expect(jobsA.body.data).toHaveLength(1);
    expect(jobsA.body.data[0].details.message).toBe('Alpha synced');
  });
});
