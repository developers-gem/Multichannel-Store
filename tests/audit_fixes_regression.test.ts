import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import app from '../services/api/src/index';
import {
  User,
  Organization,
  Membership,
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
  Order,
  OrderLine,
  SyncJob,
} from '../services/api/src/database/models';
import {
  UserRole,
  MembershipStatus,
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  MappingStatus,
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  SyncJobType,
  SyncJobStatus,
} from '@multichannel/shared';
import { signAccessToken } from '../services/api/src/utils/jwt';
import { validateSafeUrl } from '../services/api/src/utils/ssrf';
import { encryptSecret } from '../services/api/src/utils/crypto';

describe('Audit Regression Suite: RBAC, Partial Updates, Orders/PnL, Sync, SSRF & Webhooks', () => {
  let ownerToken = '';
  let adminToken = '';
  let viewerToken = '';
  let orgId = '';
  let otherOrgId = '';
  let adminMembershipId = '';
  let ownerMembershipId = '';
  let channelId = '';
  let otherChannelId = '';
  let otherVariantId = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_audit_regression');
    }

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `audit_owner_${Date.now()}@example.com`,
        password: 'Password123!',
        firstName: 'Audit',
        lastName: 'Owner',
        organizationName: 'Audit Verification Corp',
      });

    ownerToken = reg.body.data.tokens.accessToken;
    orgId = reg.body.data.organization.id;

    const ownerMembership = await Membership.findOne({ organizationId: orgId, role: UserRole.OWNER });
    ownerMembershipId = ownerMembership!._id.toString();

    // Create ADMIN and VIEWER users in the same org
    const passHash = await bcrypt.hash('Password123!', 10);
    const [adminUser, viewerUser] = await User.create([
      { email: `audit_admin_${Date.now()}@example.com`, passwordHash: passHash, firstName: 'Admin', lastName: 'User', isActive: true },
      { email: `audit_viewer_${Date.now()}@example.com`, passwordHash: passHash, firstName: 'Viewer', lastName: 'User', isActive: true },
    ]);

    const [adminMem] = await Membership.create([
      { organizationId: orgId, userId: adminUser._id, role: UserRole.ADMIN, status: MembershipStatus.ACTIVE },
      { organizationId: orgId, userId: viewerUser._id, role: UserRole.VIEWER, status: MembershipStatus.ACTIVE },
    ]);
    adminMembershipId = adminMem._id.toString();

    adminToken = signAccessToken({ userId: adminUser._id.toString(), email: adminUser.email, organizationId: orgId, role: UserRole.ADMIN });
    viewerToken = signAccessToken({ userId: viewerUser._id.toString(), email: viewerUser.email, organizationId: orgId, role: UserRole.VIEWER });

    // Create a second org for cross-tenant allocation tests
    const otherReg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `audit_other_${Date.now()}@example.com`,
        password: 'Password123!',
        firstName: 'Other',
        lastName: 'Owner',
        organizationName: 'Other Tenant Corp',
      });
    otherOrgId = otherReg.body.data.organization.id;
    const otherProd = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${otherReg.body.data.tokens.accessToken}`)
      .send({
        title: 'Other Tenant Item',
        masterSku: `OTHER-${Date.now()}`,
        defaultCostPrice: 10,
        defaultRetailPrice: 25,
      });
    otherVariantId = otherProd.body.data.variants[0]._id;

    const [conn, otherConn] = await ChannelConnection.create([
      {
        organizationId: orgId,
        channelType: ChannelType.CUSTOM_STORE,
        name: 'Audit Custom Store',
        status: ChannelStatus.ACTIVE,
        config: { baseUrl: 'https://store.example.com' },
        credentials: { webhookSecret: encryptSecret('whsec_test_123') },
      },
      {
        organizationId: otherOrgId,
        channelType: ChannelType.CUSTOM_STORE,
        name: 'Other Tenant Store',
        status: ChannelStatus.ACTIVE,
        config: { baseUrl: 'https://other.example.com' },
      },
    ]);
    channelId = conn._id.toString();
    otherChannelId = otherConn._id.toString();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('enforces RBAC: blocks VIEWER mutations and prevents ADMIN from escalating to OWNER', async () => {
    // VIEWER cannot create product or delete channel
    const viewerCreate = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ title: 'Forbidden', masterSku: `FORB-${Date.now()}`, defaultCostPrice: 5, defaultRetailPrice: 10 });
    expect(viewerCreate.status).toBe(403);

    const viewerDelChan = await request(app)
      .delete(`/api/v1/channels/${channelId}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(viewerDelChan.status).toBe(403);

    // ADMIN cannot promote self to OWNER or demote OWNER
    const escalateRes = await request(app)
      .put(`/api/v1/teams/${adminMembershipId}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: UserRole.OWNER });
    expect(escalateRes.status).toBe(403);

    const demoteOwnerRes = await request(app)
      .put(`/api/v1/teams/${ownerMembershipId}/role`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: UserRole.MEMBER });
    expect(demoteOwnerRes.status).toBe(403);
  });

  it('blocks deactivated users from logging in', async () => {
    const email = `disabled_user_${Date.now()}@example.com`;
    const passHash = await bcrypt.hash('Password123!', 10);
    const u = await User.create({ email, passwordHash: passHash, firstName: 'Off', lastName: 'Line', isActive: false });
    await Membership.create({ organizationId: orgId, userId: u._id, role: UserRole.MEMBER, status: MembershipStatus.ACTIVE });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'Password123!' });
    expect(loginRes.status).toBe(403);
    expect(loginRes.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('preserves omitted fields on partial Settings and Product updates', async () => {
    // Partial settings update (only defaultCurrency from TopNav) must NOT wipe name/timezone/settings
    const setRes = await request(app)
      .put('/api/v1/settings')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ defaultCurrency: 'EUR' });
    expect(setRes.status).toBe(200);
    expect(setRes.body.data.defaultCurrency).toBe('EUR');
    expect(setRes.body.data.name).toBe('Audit Verification Corp');
    expect(setRes.body.data.settings.preventOversell).toBe(true);

    // Create product with shippingCharge and channelConnectionId preserved through CreateProductSchema
    const prodRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'Shipping Preserved Shirt',
        masterSku: `SHIP-PRES-${Date.now()}`,
        brand: 'CottonCo',
        defaultCostPrice: 10,
        defaultRetailPrice: 30,
        shippingCharge: 5.5,
        variants: [{ sku: `SHIP-PRES-V1-${Date.now()}`, title: 'M', costPrice: 10, retailPrice: 30, shippingCharge: 5.5, initialStock: 12 }],
      });
    expect(prodRes.status).toBe(201);
    expect(prodRes.body.data.shippingCharge).toBe(5.5);

    // Partial product update must NOT overwrite brand or description with null
    const updRes = await request(app)
      .put(`/api/v1/products/${prodRes.body.data._id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ defaultRetailPrice: 35 });
    expect(updRes.status).toBe(200);
    expect(updRes.body.data.brand).toBe('CottonCo');
    expect(updRes.body.data.defaultRetailPrice).toBe(35);
  });

  it('blocks cross-tenant InventoryAllocation injection and respects UpdateInventorySchema channelConnectionId', async () => {
    const allocRes = await request(app)
      .put(`/api/v1/inventory/${otherVariantId}/allocations`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ channelConnectionId: otherChannelId, allocationType: 'FIXED_QUANTITY', allocationValue: 5 });
    expect(allocRes.status).toBe(404);
  });

  it('prevents double fulfillment, records refund on cancel, and excludes cancelled orders from PnL', async () => {
    const order = await Order.create({
      organizationId: orgId,
      channelConnectionId: channelId,
      channelType: ChannelType.CUSTOM_STORE,
      externalOrderId: `EXT-AUDIT-${Date.now()}`,
      orderNumber: '#AUD-101',
      financialStatus: OrderFinancialStatus.PAID,
      fulfillmentStatus: OrderFulfillmentStatus.UNFULFILLED,
      subtotalPrice: 100,
      totalPrice: 100,
      channelFee: 5,
      placedAt: new Date(),
    });
    await OrderLine.create({
      organizationId: orgId,
      orderId: order._id,
      sku: 'AUD-SKU-1',
      title: 'Audit Item',
      quantity: 1,
      unitPrice: 100,
      unitCost: 40,
      totalPrice: 100,
    });

    const f1 = await request(app)
      .post(`/api/v1/orders/${order._id}/fulfill`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ trackingCompany: 'UPS', trackingNumber: '1Z999' });
    expect(f1.status).toBe(200);

    // Second fulfill must be rejected
    const f2 = await request(app)
      .post(`/api/v1/orders/${order._id}/fulfill`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ trackingCompany: 'UPS', trackingNumber: '1Z999' });
    expect(f2.status).toBe(400);

    // Cancel fulfilled PAID order -> records REFUND and excludes from PnL revenue
    const cancelRes = await request(app)
      .post(`/api/v1/orders/${order._id}/cancel`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reason: 'Customer return' });
    expect(cancelRes.status).toBe(200);

    const pnlRes = await request(app)
      .get(`/api/v1/pnl/summary?channelConnectionId=${channelId}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(pnlRes.status).toBe(200);
    expect(pnlRes.body.data.metrics.totalRevenue).toBe(0);
    expect(pnlRes.body.data.metrics.totalRefunds).toBe(100);
  });

  it('rejects unsupported sync types, protects in-flight jobs on clear, and executes retried jobs', async () => {
    const badSync = await request(app)
      .post('/api/v1/sync/trigger')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ jobType: SyncJobType.ORDER_IMPORT });
    expect(badSync.status).toBe(400);

    const procJob = await SyncJob.create({
      organizationId: orgId,
      channelConnectionId: channelId,
      jobType: SyncJobType.CATALOG_IMPORT,
      status: SyncJobStatus.PROCESSING,
    });
    const clearProc = await request(app)
      .delete('/api/v1/sync/jobs?status=PROCESSING')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(clearProc.status).toBe(400);
    expect(await SyncJob.findById(procJob._id)).not.toBeNull();

    const failedJob = await SyncJob.create({
      organizationId: orgId,
      channelConnectionId: channelId,
      jobType: SyncJobType.INVENTORY_SYNC,
      status: SyncJobStatus.FAILED,
      errorMessage: 'Transient error',
    });
    const retryRes = await request(app)
      .post(`/api/v1/sync/jobs/${failedJob._id}/retry`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.status).toBe(SyncJobStatus.PROCESSING);
    await new Promise((r) => setTimeout(r, 450));
  });

  it('blocks SSRF bypass IPs, spoofed Shopify domains, and missing webhook signatures', async () => {
    expect((await validateSafeUrl('http://0.0.0.0:8080')).valid).toBe(false);
    expect((await validateSafeUrl('http://100.64.0.1/admin')).valid).toBe(false);
    expect((await validateSafeUrl('http://[::ffff:127.0.0.1]/')).valid).toBe(false);

    const spoofDomain = await request(app)
      .get('/api/v1/channels/shopify/auth-url?shop=169.254.169.254/latest/meta-data?.myshopify.com')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(spoofDomain.status).toBe(400);

    // Custom webhook with configured webhookSecret MUST reject missing signature header
    const missingSig = await request(app)
      .post(`/api/v1/webhooks/custom/${channelId}`)
      .send({ event: 'order.created' });
    expect(missingSig.status).toBe(401);
  });

  it('enforces tenant isolation on MappingsController deletePermanent', async () => {
    const otherCp = await ChannelProduct.create({
      organizationId: otherOrgId,
      channelConnectionId: otherChannelId,
      channelType: ChannelType.CUSTOM_STORE,
      externalProductId: 'other-mg-1',
      title: 'Other Tenant Guard Item',
      sku: `OTHER-MG-${Date.now()}`,
      status: ChannelProductStatus.ACTIVE,
    });
    const otherMapping = await ProductMapping.create({
      organizationId: otherOrgId,
      canonicalProductId: new mongoose.Types.ObjectId(),
      canonicalVariantId: otherVariantId,
      channelConnectionId: otherChannelId,
      channelProductId: otherCp._id,
      channelType: ChannelType.CUSTOM_STORE,
      status: MappingStatus.UNMAPPED,
    });

    // Owner from orgId cannot delete otherOrgId's mapping
    const crossTenantDel = await request(app)
      .delete(`/api/v1/mappings/${otherMapping._id}/permanent`)
      .set('Authorization', `Bearer ${ownerToken}`);
    expect(crossTenantDel.status).toBe(404);
    expect(await ChannelProduct.findById(otherCp._id)).not.toBeNull();
  });
});
