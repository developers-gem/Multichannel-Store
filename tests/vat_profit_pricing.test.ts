import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../services/api/src/index';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
} from '../services/api/src/database/models';
import {
  ChannelType,
  ChannelStatus,
  calculateChannelPricing,
  resolveBaseCostAndProfit,
  syncPriceAndProfit,
} from '@multichannel/shared';
import { ShopifyService } from '../services/api/src/services/shopify.service';
import { EbayService } from '../services/api/src/services/ebay.service';
import { SyncSchedulerService } from '../services/api/src/services/sync-scheduler.service';
import { resolveMappingPricing } from '../services/api/src/utils/channel-pricing';

describe('Product Profit & Post-Charges VAT Pricing Engine', () => {
  describe('Shared Pricing Helpers (calculateChannelPricing & syncPriceAndProfit)', () => {
    it('syncs Cost, Profit, and Retail Price bidirectionally', () => {
      const fromProfit = syncPriceAndProfit({
        costPrice: 40,
        profit: 60,
        retailPrice: 0,
        changedField: 'profit',
      });
      expect(fromProfit).toEqual({ costPrice: 40, profit: 60, retailPrice: 100 });

      const fromCost = syncPriceAndProfit({
        costPrice: 55,
        profit: 60,
        retailPrice: 100,
        changedField: 'cost',
      });
      expect(fromCost).toEqual({ costPrice: 55, profit: 60, retailPrice: 115 });

      const fromRetail = syncPriceAndProfit({
        costPrice: 55,
        profit: 60,
        retailPrice: 150,
        changedField: 'retail',
      });
      expect(fromRetail).toEqual({ costPrice: 55, profit: 95, retailPrice: 150 });
    });

    it('applies VAT after product, profit, shipping charge, and platform fee', () => {
      // Cost 60 + Profit 40 = 100 base
      // + Shipping 10 = 110
      // + Platform Fee 15% of 110 = 16.50 -> Pre-VAT Total = 126.50
      // + VAT 20% of 126.50 = 25.30 -> Final Store Price = 151.80
      const result = calculateChannelPricing({
        costPrice: 60,
        profit: 40,
        retailPrice: 100,
        shippingCharge: 10,
        platformFeePercent: 15,
        vatEnabled: true,
        vatRate: 20,
      });

      expect(result.subtotalBeforeFee).toBe(110);
      expect(result.platformFeeAmount).toBe(16.5);
      expect(result.preVatTotal).toBe(126.5);
      expect(result.vatEnabled).toBe(true);
      expect(result.vatRate).toBe(20);
      expect(result.vatAmount).toBe(25.3);
      expect(result.finalStorePrice).toBe(151.8);
    });

    it('omits VAT when vatEnabled is false even if vatRate is non-zero', () => {
      const result = calculateChannelPricing({
        costPrice: 45,
        profit: 55,
        retailPrice: 100,
        shippingCharge: 5,
        platformFeePercent: 10,
        vatEnabled: false,
        vatRate: 20,
      });

      expect(result.preVatTotal).toBe(115.5);
      expect(result.vatEnabled).toBe(false);
      expect(result.vatRate).toBe(0);
      expect(result.vatAmount).toBe(0);
      expect(result.finalStorePrice).toBe(115.5);
    });

    it('places retail price into costPrice and defaults profit to 0 when stored costPrice is 0', () => {
      // Uncosted / imported product (cost=0, retail=16, profit=16 or undefined) -> cost=16, profit=0, retail=16
      expect(
        resolveBaseCostAndProfit({ costPrice: 0, profit: 16, retailPrice: 16 })
      ).toEqual({ costPrice: 16, profit: 0, retailPrice: 16 });

      expect(
        resolveBaseCostAndProfit({ costPrice: 0, retailPrice: 16 })
      ).toEqual({ costPrice: 16, profit: 0, retailPrice: 16 });

      // Explicit cost > 0 keeps explicit cost and profit untouched
      expect(
        resolveBaseCostAndProfit({ costPrice: 10, profit: 6, retailPrice: 16 })
      ).toEqual({ costPrice: 10, profit: 6, retailPrice: 16 });
    });
  });

  describe('API Integration: Add Product, Publish, Inventory Adjust & Store-Scoped Sync', () => {
    let authToken = '';
    let orgId = '';
    let storeAId = '';
    let storeBId = '';
    let shopifyConnId = '';
    let ebayConnId = '';
    let productId = '';
    let variantId = '';

    beforeAll(async () => {
      if (mongoose.connection.readyState === 0) {
        await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_vat_pricing');
      }

      const reg = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: `vat_tester_${Date.now()}@example.com`,
          password: 'Password123!',
          firstName: 'VAT',
          lastName: 'Tester',
          organizationName: 'VAT Commerce Corp',
        });

      authToken = reg.body.data.tokens.accessToken;
      orgId = reg.body.data.organization.id;

      const [storeA, storeB, shopifyStore, ebayStore] = await ChannelConnection.create([
        {
          organizationId: orgId,
          channelType: ChannelType.CUSTOM_STORE,
          name: 'Custom Store Alpha',
          status: ChannelStatus.ACTIVE,
          config: { baseUrl: 'https://alpha-vat.example.com', vatEnabled: true, vatRate: 20 },
        },
        {
          organizationId: orgId,
          channelType: ChannelType.CUSTOM_STORE,
          name: 'Custom Store Beta',
          status: ChannelStatus.ACTIVE,
          config: { baseUrl: 'https://beta-vat.example.com', vatEnabled: false, vatRate: 0 },
        },
        {
          organizationId: orgId,
          channelType: ChannelType.SHOPIFY,
          name: 'Shopify VAT Store',
          status: ChannelStatus.ACTIVE,
          config: { storeDomain: 'vat-test-store.myshopify.com', vatEnabled: true, vatRate: 20 },
          credentials: { encrypted: 'mock-enc', iv: 'mock-iv', tag: 'mock-tag' },
        },
        {
          organizationId: orgId,
          channelType: ChannelType.EBAY,
          name: 'eBay VAT Store',
          status: ChannelStatus.ACTIVE,
          config: { marketplaceId: 'EBAY_GB', vatEnabled: true, vatRate: 20 },
          credentials: { encrypted: 'mock-enc', iv: 'mock-iv', tag: 'mock-tag' },
        },
      ]);

      storeAId = storeA._id.toString();
      storeBId = storeB._id.toString();
      shopifyConnId = shopifyStore._id.toString();
      ebayConnId = ebayStore._id.toString();
    }, 30000);

    afterAll(async () => {
      vi.restoreAllMocks();
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }, 30000);

    it('persists profit, vatEnabled, and vatRate on product creation and pushes VAT-inclusive prices to channels', async () => {
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shopifyPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 990011,
        title: 'VAT Espresso Machine',
        variants: [
          {
            id: 990012,
            sku: 'VAT-ESP-100-BLK',
            price: '138.60',
            inventory_quantity: 25,
            inventory_item_id: 990013,
          },
        ],
      } as any);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      const ebaySetSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '4455667788',
        offerId: 'offer-vat-1',
      });

      const createRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'VAT Espresso Machine',
          masterSku: 'VAT-ESP-100',
          defaultCostPrice: 60,
          defaultProfit: 40,
          defaultRetailPrice: 100,
          shippingCharge: 10,
          vatEnabled: true,
          vatRate: 20,
          variants: [
            {
              sku: 'VAT-ESP-100-BLK',
              title: 'Matte Black',
              costPrice: 60,
              profit: 40,
              retailPrice: 100,
              shippingCharge: 10,
              vatEnabled: true,
              vatRate: 20,
              initialStock: 25,
            },
          ],
        });

      expect(createRes.status).toBe(201);
      expect(createRes.body.data.defaultProfit).toBe(40);
      expect(createRes.body.data.vatEnabled).toBe(true);
      expect(createRes.body.data.vatRate).toBe(20);
      expect(createRes.body.data.variants[0].profit).toBe(40);
      expect(createRes.body.data.variants[0].vatEnabled).toBe(true);
      expect(createRes.body.data.variants[0].vatRate).toBe(20);

      productId = createRes.body.data._id;
      variantId = createRes.body.data.variants[0]._id;

      // Publish to Shopify (5% fee), eBay (15% fee), and Custom Store Alpha (10% fee)
      const pubRes = await request(app)
        .post(`/api/v1/products/${productId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [shopifyConnId, ebayConnId, storeAId],
          channelMarkups: {
            [shopifyConnId]: 5,
            [ebayConnId]: 15,
            [storeAId]: 10,
          },
          forceRepublish: true,
        });

      expect(pubRes.status).toBe(200);

      // Shopify: (100 + 10) * 1.05 = 115.50; +20% VAT = 138.60
      expect(shopifyPubSpy).toHaveBeenCalledTimes(1);
      expect(shopifyPubSpy.mock.calls[0][2].variants[0].retailPrice).toBe(138.6);

      // eBay: (100 + 10) * 1.15 = 126.50; +20% VAT = 151.80
      expect(ebaySetSpy).toHaveBeenCalledTimes(1);
      expect(ebaySetSpy.mock.calls[0][3].price).toBe(151.8);

      // Custom Store Alpha: (100 + 10) * 1.10 = 121.00; +20% VAT = 145.20
      const customAlphaListing = await ChannelProduct.findOne({
        organizationId: orgId,
        channelConnectionId: storeAId,
        sku: 'VAT-ESP-100-BLK',
      }).lean();
      expect(customAlphaListing?.price).toBe(145.2);
      expect(customAlphaListing?.rawPayload?.vatEnabled).toBe(true);
      expect(customAlphaListing?.rawPayload?.vatRate).toBe(20);

      // Store Beta was not selected so it must remain unmapped
      const storeBMapping = await ProductMapping.findOne({
        organizationId: orgId,
        channelConnectionId: storeBId,
        canonicalVariantId: variantId,
      });
      expect(storeBMapping).toBeNull();
    });

    it('returns profit & VAT fields in inventory (global & store-scoped) and syncs updated VAT/profit strictly to targeted store', async () => {
      const invRes = await request(app)
        .get(`/api/v1/inventory?channelConnectionId=${storeAId}`)
        .set('Authorization', `Bearer ${authToken}`);

      expect(invRes.status).toBe(200);
      expect(invRes.body.data).toHaveLength(1);
      const item = invRes.body.data[0];
      expect(item.profit).toBe(40);
      expect(item.vatEnabled).toBe(true);
      expect(item.vatRate).toBe(20);
      expect(item.channels).toHaveLength(1);
      expect(item.channels[0].connectionId.toString()).toBe(storeAId);

      // Update costPrice=70, profit=50 -> retailPrice=120, shipping=10, fee=10%, VAT=20%
      // Expected: (120 + 10) * 1.10 = 143.00; +20% VAT = 171.60
      const syncRes = await request(app)
        .post(`/api/v1/inventory/${variantId}/sync-channels`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channels: [
            {
              channelConnectionId: storeAId,
              stock: 20,
              costPrice: 70,
              profit: 50,
              basePrice: 120,
              shippingCharge: 10,
              markupPercent: 10,
              vatEnabled: true,
              vatRate: 20,
            },
          ],
        });

      expect(syncRes.status).toBe(200);
      expect(syncRes.body.data.results[0].status).toBe('SYNCED');
      expect(syncRes.body.data.results[0].price).toBe(171.6);

      const updatedCustomAlpha = await ChannelProduct.findOne({
        organizationId: orgId,
        channelConnectionId: storeAId,
        sku: 'VAT-ESP-100-BLK',
      }).lean();
      expect(updatedCustomAlpha?.price).toBe(171.6);

      // Now turn Store VAT OFF on Custom Store Alpha via PATCH /api/v1/channels/:id (recalculates to 143.00 immediately)
      const vatOffRes = await request(app)
        .patch(`/api/v1/channels/${storeAId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          vatEnabled: false,
          vatRate: 0,
          recalculatePrices: true,
        });
      expect(vatOffRes.status).toBe(200);
      expect(vatOffRes.body.data.vatEnabled).toBe(false);
      expect(vatOffRes.body.data.priceRecalculation.updatedCount).toBe(1);

      // Sync Again omitting price/finalStorePrice -> uses stored mapping markup (10%) & store VAT (false) -> 143.00
      const resyncRes = await request(app)
        .post(`/api/v1/inventory/${variantId}/sync-channels`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channels: [
            {
              channelConnectionId: storeAId,
              stock: 20,
            },
          ],
        });

      expect(resyncRes.status).toBe(200);
      expect(resyncRes.body.data.results[0].price).toBe(143);

      // Store Beta must remain completely unaffected
      const storeBListing = await ChannelProduct.findOne({
        organizationId: orgId,
        channelConnectionId: storeBId,
      });
      expect(storeBListing).toBeNull();
    });

    it('preserves independent previous store snapshots (Shopify vs eBay) across inventory list and per-store syncs', async () => {
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 880011,
        title: 'MultiStore Snapshot Product',
        variants: [
          {
            id: 880012,
            sku: 'SNAP-SKU-100',
            price: '126.00',
            inventory_quantity: 40,
            inventory_item_id: 880013,
          },
        ],
      } as any);
      vi.spyOn(ShopifyService, 'setInventoryLevel').mockResolvedValue(true);
      vi.spyOn(ShopifyService, 'updateVariantPrice').mockResolvedValue(true);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '7788990011',
        offerId: 'offer-snap-1',
      });
      vi.spyOn(EbayService, 'updatePriceAndInventory').mockResolvedValue({
        success: true,
        listingId: '7788990011',
      });

      // 1. Create product and publish to Shopify (5% fee) and eBay (18% custom fee)
      const createRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'MultiStore Snapshot Product',
          masterSku: 'SNAP-SKU',
          defaultCostPrice: 50,
          defaultProfit: 50,
          defaultRetailPrice: 100,
          shippingCharge: 5,
          vatEnabled: true,
          vatRate: 20,
          variants: [
            {
              sku: 'SNAP-SKU-100',
              title: 'Standard',
              costPrice: 50,
              profit: 50,
              retailPrice: 100,
              shippingCharge: 5,
              vatEnabled: true,
              vatRate: 20,
              initialStock: 40,
            },
          ],
        });
      expect(createRes.status).toBe(201);
      const snapProdId = createRes.body.data._id;
      const snapVarId = createRes.body.data.variants[0]._id;

      const pubRes = await request(app)
        .post(`/api/v1/products/${snapProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [shopifyConnId, ebayConnId],
          channelMarkups: {
            [shopifyConnId]: 5,
            [ebayConnId]: 18,
          },
          forceRepublish: true,
        });
      expect(pubRes.status).toBe(200);

      // 2. Turn Store VAT OFF on eBay via PATCH /api/v1/channels/:id, then sync custom shipping (12), fee (18%)
      // Expected eBay price: (100 + 12) * 1.18 = 132.16 (Store VAT disabled)
      const disableEbayVatRes = await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: false, vatRate: 0, recalculatePrices: false });
      expect(disableEbayVatRes.status).toBe(200);

      const ebaySyncRes = await request(app)
        .post(`/api/v1/inventory/${snapVarId}/sync-channels`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channels: [
            {
              channelConnectionId: ebayConnId,
              stock: 30,
              costPrice: 50,
              profit: 50,
              basePrice: 100,
              shippingCharge: 12,
              markupPercent: 18,
            },
          ],
        });
      expect(ebaySyncRes.status).toBe(200);
      expect(ebaySyncRes.body.data.results[0].price).toBe(132.16);

      // 3. Verify GET /api/v1/inventory returns distinct previous data for Shopify vs eBay
      const invAllRes = await request(app)
        .get('/api/v1/inventory?search=SNAP-SKU-100')
        .set('Authorization', `Bearer ${authToken}`);
      expect(invAllRes.status).toBe(200);
      expect(invAllRes.body.data).toHaveLength(1);
      const row = invAllRes.body.data[0];

      const shopifyCh = row.channels.find((c: any) => c.connectionId.toString() === shopifyConnId);
      const ebayCh = row.channels.find((c: any) => c.connectionId.toString() === ebayConnId);

      // Shopify kept its 5% fee, 5 shipping, VAT 20% -> (100+5)*1.05 = 110.25 -> +20% VAT = 132.30
      expect(shopifyCh.previousMarkupPercent).toBe(5);
      expect(shopifyCh.previousShippingCharge).toBe(5);
      expect(shopifyCh.previousVatEnabled).toBe(true);
      expect(shopifyCh.previousVatRate).toBe(20);
      expect(shopifyCh.previousFinalStorePrice).toBe(132.3);
      expect(shopifyCh.previousStock).toBe(40);

      // eBay kept its 18% custom fee, 12 shipping, VAT OFF -> 132.16, stock 30
      expect(ebayCh.previousMarkupPercent).toBe(18);
      expect(ebayCh.previousShippingCharge).toBe(12);
      expect(ebayCh.previousVatEnabled).toBe(false);
      expect(ebayCh.previousVatRate).toBe(0);
      expect(ebayCh.previousFinalStorePrice).toBe(132.16);
      expect(ebayCh.previousStock).toBe(30);

      // 4. Update ONLY Shopify (shipping 8, fee 7%, VAT 20%) and verify eBay snapshot is untouched!
      // Expected Shopify price: (100 + 8) * 1.07 = 115.56 -> +20% VAT = 138.67
      const shopifyUpdateRes = await request(app)
        .post(`/api/v1/inventory/${snapVarId}/sync-channels`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channels: [
            {
              channelConnectionId: shopifyConnId,
              stock: 25,
              costPrice: 50,
              profit: 50,
              basePrice: 100,
              shippingCharge: 8,
              markupPercent: 7,
              vatEnabled: true,
              vatRate: 20,
            },
          ],
        });
      expect(shopifyUpdateRes.status).toBe(200);
      expect(shopifyUpdateRes.body.data.results[0].price).toBe(138.67);

      // Verify store-scoped eBay inventory query still returns eBay's original previous data
      const invEbayRes = await request(app)
        .get(`/api/v1/inventory?channelConnectionId=${ebayConnId}&search=SNAP-SKU-100`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(invEbayRes.status).toBe(200);
      const ebayOnlyCh = invEbayRes.body.data[0].channels[0];
      expect(ebayOnlyCh.previousMarkupPercent).toBe(18);
      expect(ebayOnlyCh.previousShippingCharge).toBe(12);
      expect(ebayOnlyCh.previousVatEnabled).toBe(false);
      expect(ebayOnlyCh.previousFinalStorePrice).toBe(132.16);

      // And store-scoped Shopify inventory query shows Shopify's newly updated previous data
      const invShopifyRes = await request(app)
        .get(`/api/v1/inventory?channelConnectionId=${shopifyConnId}&search=SNAP-SKU-100`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(invShopifyRes.status).toBe(200);
      const shopifyOnlyCh = invShopifyRes.body.data[0].channels[0];
      expect(shopifyOnlyCh.previousMarkupPercent).toBe(7);
      expect(shopifyOnlyCh.previousShippingCharge).toBe(8);
      expect(shopifyOnlyCh.previousVatEnabled).toBe(true);
      expect(shopifyOnlyCh.previousVatRate).toBe(20);
      expect(shopifyOnlyCh.previousFinalStorePrice).toBe(138.67);
      expect(shopifyOnlyCh.previousStock).toBe(25);
    });

    it('returns full profit, VAT, and per-store channelDetails in GET /api/v1/products and supports per-channel overrides in publish', async () => {
      // 1. Verify GET /api/v1/products (global) returns full profit, VAT, and distinct Shopify vs eBay channelDetails for SNAP-SKU
      const listAllRes = await request(app)
        .get('/api/v1/products?search=SNAP-SKU')
        .set('Authorization', `Bearer ${authToken}`);
      expect(listAllRes.status).toBe(200);
      expect(listAllRes.body.data).toHaveLength(1);
      const prodRow = listAllRes.body.data[0];
      expect(prodRow.defaultProfit).toBe(50);
      expect(prodRow.vatEnabled).toBe(true);
      expect(prodRow.vatRate).toBe(20);
      expect(Array.isArray(prodRow.channelDetails)).toBe(true);
      expect(prodRow.channelDetails.length).toBe(2);

      const prodShopify = prodRow.channelDetails.find((d: any) => String(d.channelConnectionId) === shopifyConnId);
      const prodEbay = prodRow.channelDetails.find((d: any) => String(d.channelConnectionId) === ebayConnId);
      expect(prodShopify.previousMarkupPercent).toBe(7);
      expect(prodShopify.previousShippingCharge).toBe(8);
      expect(prodShopify.previousVatEnabled).toBe(true);
      expect(prodShopify.previousVatRate).toBe(20);
      expect(prodShopify.previousFinalStorePrice).toBe(138.67);
      expect(prodEbay.previousMarkupPercent).toBe(18);
      expect(prodEbay.previousShippingCharge).toBe(12);
      expect(prodEbay.previousVatEnabled).toBe(false);
      expect(prodEbay.previousFinalStorePrice).toBe(132.16);

      // 2. Verify store-scoped GET /api/v1/products?channelConnectionId=ebayConnId returns only eBay's channelDetails
      const listEbayRes = await request(app)
        .get(`/api/v1/products?channelConnectionId=${ebayConnId}&search=SNAP-SKU`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(listEbayRes.status).toBe(200);
      expect(listEbayRes.body.data[0].channelDetails).toHaveLength(1);
      expect(String(listEbayRes.body.data[0].channelDetails[0].channelConnectionId)).toBe(ebayConnId);

      // 3. Turn Store VAT (20%) back ON on eBay via PATCH /api/v1/channels/:id & republish via POST /api/v1/products/:id/publish:
      // eBay: cost 50 + profit 70 = 120 retail, shipping 10, fee 15%, Store VAT 20% -> (120+10)*1.15 = 149.50 -> +20% VAT = 179.40
      const enableEbayVatRes = await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });
      expect(enableEbayVatRes.status).toBe(200);

      const ebaySpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '7788990011',
        offerId: 'offer-snap-repub',
      });
      const repubRes = await request(app)
        .post(`/api/v1/products/${prodRow._id}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionId: ebayConnId,
          channelMarkups: { [ebayConnId]: 15 },
          channelConfigs: {
            [ebayConnId]: {
              costPrice: 50,
              profit: 70,
              retailPrice: 120,
              shippingCharge: 10,
              markupPercent: 15,
            },
          },
          forceRepublish: true,
        });
      expect(repubRes.status).toBe(200);
      expect(ebaySpy.mock.calls[ebaySpy.mock.calls.length - 1][3].price).toBe(179.4);

      // Verify updated snapshot reflects on GET /api/v1/products
      const verifyEbayRes = await request(app)
        .get(`/api/v1/products?channelConnectionId=${ebayConnId}&search=SNAP-SKU`)
        .set('Authorization', `Bearer ${authToken}`);
      expect(verifyEbayRes.status).toBe(200);
      const updatedDetail = verifyEbayRes.body.data[0].channelDetails[0];
      expect(updatedDetail.previousProfit).toBe(70);
      expect(updatedDetail.previousBasePrice).toBe(120);
      expect(updatedDetail.previousShippingCharge).toBe(10);
      expect(updatedDetail.previousMarkupPercent).toBe(15);
      expect(updatedDetail.previousVatEnabled).toBe(true);
      expect(updatedDetail.previousVatRate).toBe(20);
      expect(updatedDetail.previousFinalStorePrice).toBe(179.4);
    });

    it('applies Store-Level VAT automatically to VAT-enabled eBay store while keeping non-VAT Shopify store at 0% VAT for the same product, and recalculates on store VAT change', async () => {
      // Configure Shopify store: No VAT (0%), eBay store: 20% VAT
      const shopPatch = await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: false, vatRate: 0, recalculatePrices: false });
      expect(shopPatch.status).toBe(200);

      const ebayPatch = await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });
      expect(ebayPatch.status).toBe(200);

      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 551100,
        title: 'Dual Store VAT Product',
        variants: [{ id: 551101, sku: 'DUAL-VAT-1', price: '115.50', inventory_quantity: 10, inventory_item_id: 551102 }],
      } as any);
      const shPriceSpy = vi.spyOn(ShopifyService, 'updateVariantPrice').mockResolvedValue(true);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      const ebSetSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '9911223344',
        offerId: 'offer-dual-1',
      });
      const ebUpdateSpy = vi.spyOn(EbayService, 'updatePriceAndInventory').mockResolvedValue({
        success: true,
        listingId: '9911223344',
      });

      // Product has vatEnabled: false — Store settings alone drive VAT!
      const prodCreate = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'Dual Store VAT Product',
          masterSku: 'DUAL-VAT',
          defaultCostPrice: 60,
          defaultProfit: 40,
          defaultRetailPrice: 100,
          shippingCharge: 10,
          vatEnabled: false,
          vatRate: 0,
          variants: [
            {
              sku: 'DUAL-VAT-1',
              title: 'Standard',
              costPrice: 60,
              profit: 40,
              retailPrice: 100,
              shippingCharge: 10,
              vatEnabled: false,
              vatRate: 0,
              initialStock: 10,
            },
          ],
        });
      expect(prodCreate.status).toBe(201);
      const dualProdId = prodCreate.body.data._id;

      // Publish simultaneously to Shopify (5% fee, Store VAT OFF) and eBay (15% fee, Store VAT 20%)
      // Shopify expected: (60 + 40 + 10) * 1.05 = 115.50 (no VAT)
      // eBay expected:    (60 + 40 + 10) * 1.15 = 126.50 -> +20% Store VAT = 151.80
      const pubDual = await request(app)
        .post(`/api/v1/products/${dualProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [shopifyConnId, ebayConnId],
          channelMarkups: { [shopifyConnId]: 5, [ebayConnId]: 15 },
          forceRepublish: true,
        });
      expect(pubDual.status).toBe(200);
      expect(shPubSpy).toHaveBeenCalledTimes(1);
      expect(shPubSpy.mock.calls[0][2].variants[0].retailPrice).toBe(115.5);
      expect(ebSetSpy).toHaveBeenCalledTimes(1);
      expect(ebSetSpy.mock.calls[0][3].price).toBe(151.8);

      // Enable 12% Store VAT on Shopify via PATCH /api/v1/channels/:id -> pushes recalculated price to Shopify:
      // 115.50 * 1.12 = 129.36
      shPriceSpy.mockClear();
      const recalcShopify = await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 12, recalculatePrices: true });
      expect(recalcShopify.status).toBe(200);
      expect(recalcShopify.body.data.vatEnabled).toBe(true);
      expect(recalcShopify.body.data.vatRate).toBe(12);
      expect(shPriceSpy).toHaveBeenCalled();

      const updatedDualShopify = await ChannelProduct.findOne({
        organizationId: orgId,
        channelConnectionId: shopifyConnId,
        sku: 'DUAL-VAT-1',
      }).lean();
      expect(updatedDualShopify?.price).toBe(129.36);

      // Also verify eBay recalculation call works via PATCH /api/v1/channels/:id when changing eBay VAT to 10%
      // 126.50 * 1.10 = 139.15
      ebUpdateSpy.mockClear();
      const recalcEbay = await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 10, recalculatePrices: true });
      expect(recalcEbay.status).toBe(200);
      expect(ebUpdateSpy).toHaveBeenCalled();

      const updatedDualEbay = await ChannelProduct.findOne({
        organizationId: orgId,
        channelConnectionId: ebayConnId,
        sku: 'DUAL-VAT-1',
      }).lean();
      expect(updatedDualEbay?.price).toBe(139.15);
    });

    it('blocks duplicate push to already-synced channels and processes only unsynced channels when mixed without forceRepublish', async () => {
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 661100,
        title: 'Guard Publish Product',
        variants: [{ id: 661101, sku: 'GUARD-PUB-1', price: '100.00', inventory_quantity: 5, inventory_item_id: 661102 }],
      } as any);
      const shUpdateSpy = vi.spyOn(ShopifyService, 'updateProduct').mockResolvedValue({
        id: 661100,
        variants: [{ id: 661101, sku: 'GUARD-PUB-1', price: '100.00', inventory_quantity: 5, inventory_item_id: 661102 }],
      } as any);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      const ebSetSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '8811223344',
        offerId: 'offer-guard-1',
      });

      const createRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'Guard Publish Product',
          masterSku: 'GUARD-PUB',
          defaultCostPrice: 50,
          defaultProfit: 50,
          defaultRetailPrice: 100,
          variants: [
            {
              sku: 'GUARD-PUB-1',
              title: 'Standard',
              costPrice: 50,
              profit: 50,
              retailPrice: 100,
              initialStock: 5,
            },
          ],
        });
      expect(createRes.status).toBe(201);
      const guardProdId = createRes.body.data._id;

      // 1. Push first only to Shopify (unsynced)
      const pushShopRes = await request(app)
        .post(`/api/v1/products/${guardProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ channelConnectionIds: [shopifyConnId] });
      expect(pushShopRes.status).toBe(200);
      expect(pushShopRes.body.data.alreadyMapped).toBe(false);
      expect(shPubSpy).toHaveBeenCalledTimes(1);

      // 2. Try pushing again to Shopify without forceRepublish -> returns alreadyMapped: true with no Shopify push
      shPubSpy.mockClear();
      shUpdateSpy.mockClear();
      const dupShopRes = await request(app)
        .post(`/api/v1/products/${guardProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ channelConnectionIds: [shopifyConnId] });
      expect(dupShopRes.status).toBe(200);
      expect(dupShopRes.body.data.alreadyMapped).toBe(true);
      expect(shPubSpy).not.toHaveBeenCalled();
      expect(shUpdateSpy).not.toHaveBeenCalled();

      // 3. Push with mixed [synced Shopify, unsynced eBay] without forceRepublish -> skips Shopify, pushes only eBay
      ebSetSpy.mockClear();
      const mixedRes = await request(app)
        .post(`/api/v1/products/${guardProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ channelConnectionIds: [shopifyConnId, ebayConnId] });
      expect(mixedRes.status).toBe(200);
      expect(mixedRes.body.data.alreadyMapped).toBe(false);
      expect(mixedRes.body.data.results).toHaveLength(1);
      expect(String(mixedRes.body.data.results[0].channelId)).toBe(ebayConnId);
      expect(mixedRes.body.data.skippedAlreadyMapped).toHaveLength(1);
      expect(String(mixedRes.body.data.skippedAlreadyMapped[0].channelId)).toBe(shopifyConnId);
      expect(shPubSpy).not.toHaveBeenCalled();
      expect(shUpdateSpy).not.toHaveBeenCalled();
      expect(ebSetSpy).toHaveBeenCalledTimes(1);

      // 4. Push with both now synced without forceRepublish -> returns alreadyMapped: true, zero external calls
      ebSetSpy.mockClear();
      const allSyncedRes = await request(app)
        .post(`/api/v1/products/${guardProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ channelConnectionIds: [shopifyConnId, ebayConnId] });
      expect(allSyncedRes.status).toBe(200);
      expect(allSyncedRes.body.data.alreadyMapped).toBe(true);
      expect(allSyncedRes.body.data.alreadyMappedChannelIds).toHaveLength(2);
      expect(shPubSpy).not.toHaveBeenCalled();
      expect(ebSetSpy).not.toHaveBeenCalled();
    });

    it('resolves uncosted/imported product (cost=0, retail=16) as costPrice=16 & profit=0 in GET /api/v1/products and applies profit, shipping, fee, then Store VAT on publish', async () => {
      // Configure Shopify with 20% Store VAT
      await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });

      // Simulate legacy/imported product in DB with cost=0 and retail=16 (and legacy derived profit=16)
      const legacyProd = await CanonicalProduct.create({
        organizationId: orgId,
        title: 'USB-C Fast Charging Cable',
        masterSku: 'UNCOSTED-710008',
        defaultCostPrice: 0,
        defaultProfit: 16,
        defaultRetailPrice: 16,
        shippingCharge: 2,
      });
      const legacyVar = await ProductVariant.create({
        organizationId: orgId,
        canonicalProductId: legacyProd._id,
        sku: 'UNCOSTED-710008',
        title: 'Default',
        costPrice: 0,
        profit: 16,
        retailPrice: 16,
        shippingCharge: 2,
      });

      // 1. GET /api/v1/products must return defaultCostPrice=16, defaultProfit=0, defaultRetailPrice=16 (NOT profit=16)
      const listRes = await request(app)
        .get('/api/v1/products?search=UNCOSTED-710008')
        .set('Authorization', `Bearer ${authToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data).toHaveLength(1);
      const returnedProd = listRes.body.data[0];
      expect(returnedProd.defaultCostPrice).toBe(16);
      expect(returnedProd.defaultProfit).toBe(0);
      expect(returnedProd.defaultRetailPrice).toBe(16);

      // 2. Push with added profit=4, shipping=2, platformFee=10% to 20% VAT Shopify store:
      // Cost 16 + Profit 4 = 20 -> + Shipping 2 = 22 -> + 10% Fee (2.20) = 24.20 pre-VAT -> + 20% VAT (4.84) = 29.04
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 7100081,
        title: 'USB-C Fast Charging Cable',
        variants: [{ id: 7100082, sku: 'UNCOSTED-710008', price: '29.04', inventory_quantity: 10, inventory_item_id: 7100083 }],
      } as any);

      const pubRes = await request(app)
        .post(`/api/v1/products/${legacyProd._id}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [shopifyConnId],
          channelMarkups: { [shopifyConnId]: 10 },
          channelConfigs: {
            [shopifyConnId]: {
              costPrice: 16,
              profit: 4,
              retailPrice: 20,
              shippingCharge: 2,
              markupPercent: 10,
            },
          },
        });
      expect(pubRes.status).toBe(200);
      expect(shPubSpy).toHaveBeenCalledTimes(1);
      expect(shPubSpy.mock.calls[0][2].variants[0].retailPrice).toBe(29.04);

      const savedMap = await ProductMapping.findOne({
        organizationId: orgId,
        canonicalVariantId: legacyVar._id,
        channelConnectionId: shopifyConnId,
      }).lean();
      expect(savedMap?.lastPricingSnapshot).toMatchObject({
        costPrice: 16,
        profit: 4,
        basePrice: 20,
        shippingCharge: 2,
        markupPercent: 10,
        vatEnabled: true,
        vatRate: 20,
        finalStorePrice: 29.04,
      });

      // 3. Disable Shopify Store VAT without recalculating pushed prices ->
      // historical previous* values in GET /api/v1/products channelDetails must preserve the exact pushed snapshot
      await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: false, vatRate: 0, recalculatePrices: false });

      const afterToggleRes = await request(app)
        .get('/api/v1/products?search=UNCOSTED-710008')
        .set('Authorization', `Bearer ${authToken}`);
      expect(afterToggleRes.status).toBe(200);
      const preservedDetail = afterToggleRes.body.data[0].channelDetails[0];
      expect(preservedDetail.previousCostPrice).toBe(16);
      expect(preservedDetail.previousProfit).toBe(4);
      expect(preservedDetail.previousBasePrice).toBe(20);
      expect(preservedDetail.previousShippingCharge).toBe(2);
      expect(preservedDetail.previousMarkupPercent).toBe(10);
      expect(preservedDetail.previousVatEnabled).toBe(true);
      expect(preservedDetail.previousVatRate).toBe(20);
      expect(preservedDetail.previousFinalStorePrice).toBe(29.04);
      expect(preservedDetail.storeVatEnabled).toBe(false);
      expect(preservedDetail.storeVatRate).toBe(0);
    });

    it('preserves store-specific push overrides (Profit=5, Shipping=2, Fee=12%) during resolveMappingPricing, PRICE_SYNC, and SyncSchedulerService and returns identical channelDetails across global and store-scoped endpoints', async () => {
      // Configure eBay: No Store VAT, Shopify: 20% Store VAT
      await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: false, vatRate: 0, recalculatePrices: false });
      await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });

      // Create Ceramic Coffee Mug with Master Profit=0, Shipping=3 (cost=12, retail=12)
      const mugRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'Ceramic Coffee Mug',
          masterSku: 'MUG-710007',
          defaultCostPrice: 12,
          defaultProfit: 0,
          defaultRetailPrice: 12,
          shippingCharge: 3,
          variants: [
            {
              sku: 'MUG-710007',
              title: 'Default',
              costPrice: 12,
              profit: 0,
              retailPrice: 12,
              shippingCharge: 3,
              initialStock: 75,
            },
          ],
        });
      expect(mugRes.status).toBe(201);
      const mugId = mugRes.body.data._id;

      // Mock external services cleanly
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 7100071,
        title: 'Ceramic Coffee Mug',
        variants: [{ id: 7100072, sku: 'MUG-710007', price: '24.58', inventory_quantity: 75, inventory_item_id: 7100073 }],
      } as any);
      const shPriceUpdateSpy = vi.spyOn(ShopifyService, 'updateVariantPrice').mockResolvedValue(true);
      vi.spyOn(ShopifyService, 'fetchAllProducts').mockResolvedValue([]);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      const ebSetSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '710007999',
        offerId: 'offer-mug-1',
      });
      const ebPriceUpdateSpy = vi.spyOn(EbayService, 'updatePriceAndInventory').mockResolvedValue({
        success: true,
        listingId: '710007999',
      });
      vi.spyOn(EbayService, 'syncAllEbayProducts').mockResolvedValue({ syncedCount: 0 } as any);

      // Push eBay with Profit=5, Shipping=2, Fee=12%, No VAT -> (12+5+2)*1.12 = 21.28
      // Push Shopify with Profit=3.50, Shipping=4, Fee=5%, 20% VAT -> (12+3.50+4)*1.05*1.20 = 24.57
      const pubMugRes = await request(app)
        .post(`/api/v1/products/${mugId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [ebayConnId, shopifyConnId],
          channelMarkups: { [ebayConnId]: 12, [shopifyConnId]: 5 },
          channelConfigs: {
            [ebayConnId]: {
              costPrice: 12,
              profit: 5,
              retailPrice: 17,
              shippingCharge: 2,
              markupPercent: 12,
            },
            [shopifyConnId]: {
              costPrice: 12,
              profit: 3.5,
              retailPrice: 15.5,
              shippingCharge: 4,
              markupPercent: 5,
            },
          },
        });
      expect(pubMugRes.status).toBe(200);
      expect(ebSetSpy.mock.calls[ebSetSpy.mock.calls.length - 1][3].price).toBe(21.28);
      expect(shPubSpy.mock.calls[shPubSpy.mock.calls.length - 1][2].variants[0].retailPrice).toBe(24.58);

      // 1. Verify resolveMappingPricing preserves snapshot by default (preferVariantOverSnapshot: false)
      const mugVar = await ProductVariant.findOne({ organizationId: orgId, canonicalProductId: mugId }).lean();
      const mugProd = await CanonicalProduct.findById(mugId).lean();
      const ebayMap = await ProductMapping.findOne({
        organizationId: orgId,
        canonicalVariantId: mugVar!._id,
        channelConnectionId: ebayConnId,
      }).lean();
      const ebayConnDoc = await ChannelConnection.findById(ebayConnId).lean();

      const bgResolved = resolveMappingPricing({
        variant: mugVar,
        product: mugProd,
        mapping: ebayMap,
        connection: ebayConnDoc,
        channelType: ChannelType.EBAY,
      });
      expect(bgResolved.pricing.profit).toBe(5);
      expect(bgResolved.pricing.basePrice).toBe(17);
      expect(bgResolved.pricing.shippingCharge).toBe(2);
      expect(bgResolved.feePercent).toBe(12);
      expect(bgResolved.finalPrice).toBe(21.28);

      // 2. Run SyncSchedulerService.runSyncCycle() & PRICE_SYNC -> must NOT overwrite 21.28 / 24.57 back to Master (16.80)
      ebSetSpy.mockClear();
      shPriceUpdateSpy.mockClear();
      await SyncSchedulerService.runSyncCycle();
      const mugEbayOverwriteCalls = ebSetSpy.mock.calls.filter((call) => call[2] === 'MUG-710007');
      const mugShopifyOverwriteCalls = shPriceUpdateSpy.mock.calls.filter((call) => String(call[2]) === '7100072');
      expect(mugEbayOverwriteCalls).toHaveLength(0);
      expect(mugShopifyOverwriteCalls).toHaveLength(0);

      // Trigger manual PRICE_SYNC for eBay store -> preserves 21.28 (Profit=5, Shipping=2)
      ebPriceUpdateSpy.mockClear();
      const priceSyncRes = await request(app)
        .post('/api/v1/sync/trigger')
        .set('Authorization', `Bearer ${authToken}`)
        .send({ channelConnectionId: ebayConnId, jobType: 'PRICE_SYNC' });
      expect(priceSyncRes.status).toBe(202);
      const syncJobId = priceSyncRes.body.data._id || priceSyncRes.body.data.id || priceSyncRes.body.data.jobId;
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((r) => setTimeout(r, 100));
        const jobRes = await request(app)
          .get(`/api/v1/sync/jobs`)
          .set('Authorization', `Bearer ${authToken}`);
        const job = (jobRes.body.data || []).find((j: any) => String(j._id) === String(syncJobId));
        if (job && (job.status === 'COMPLETED' || job.status === 'FAILED')) break;
      }

      const mugPriceSyncCalls = ebPriceUpdateSpy.mock.calls.filter((call) => call[2]?.sku === 'MUG-710007');
      expect(mugPriceSyncCalls.length).toBeGreaterThanOrEqual(1);
      expect(mugPriceSyncCalls[mugPriceSyncCalls.length - 1][2].price).toBe(21.28);

      const refreshedEbayMap = await ProductMapping.findById(ebayMap!._id).lean();
      expect(refreshedEbayMap?.lastPricingSnapshot).toMatchObject({
        costPrice: 12,
        profit: 5,
        basePrice: 17,
        shippingCharge: 2,
        markupPercent: 12,
        vatEnabled: false,
        vatRate: 0,
        finalStorePrice: 21.28,
      });

      // 3. Toggle store VAT AFTER push (without recalculating) and edit title-only ->
      // Global GET /api/v1/products and Store-scoped GET /api/v1/products?channelConnectionId=... must return identical channelDetails
      await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });

      const globalRes = await request(app)
        .get('/api/v1/products?search=MUG-710007')
        .set('Authorization', `Bearer ${authToken}`);
      const ebayScopedRes = await request(app)
        .get(`/api/v1/products?channelConnectionId=${ebayConnId}&search=MUG-710007`)
        .set('Authorization', `Bearer ${authToken}`);
      const shopifyScopedRes = await request(app)
        .get(`/api/v1/products?channelConnectionId=${shopifyConnId}&search=MUG-710007`)
        .set('Authorization', `Bearer ${authToken}`);

      expect(globalRes.status).toBe(200);
      expect(ebayScopedRes.status).toBe(200);
      expect(shopifyScopedRes.status).toBe(200);

      const globalEbay = globalRes.body.data[0].channelDetails.find(
        (d: any) => String(d.channelConnectionId) === ebayConnId
      );
      const scopedEbay = ebayScopedRes.body.data[0].channelDetails[0];
      expect(scopedEbay).toEqual(globalEbay);
      expect(scopedEbay).toMatchObject({
        previousCostPrice: 12,
        previousProfit: 5,
        previousBasePrice: 17,
        previousShippingCharge: 2,
        previousMarkupPercent: 12,
        previousVatEnabled: false,
        previousVatRate: 0,
        previousFinalStorePrice: 21.28,
      });

      const globalShopify = globalRes.body.data[0].channelDetails.find(
        (d: any) => String(d.channelConnectionId) === shopifyConnId
      );
      const scopedShopify = shopifyScopedRes.body.data[0].channelDetails[0];
      expect(scopedShopify).toEqual(globalShopify);
      expect(scopedShopify).toMatchObject({
        previousCostPrice: 12,
        previousProfit: 3.5,
        previousBasePrice: 15.5,
        previousShippingCharge: 4,
        previousMarkupPercent: 5,
        previousVatEnabled: true,
        previousVatRate: 20,
        previousFinalStorePrice: 24.58,
      });
    });

    it('reports partial failures clearly when eBay succeeds and Shopify fails with 403 API Access has been disabled without marking Shopify as mapped', async () => {
      const partialRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'Dual Channel Partial Push Cable',
          masterSku: 'PARTIAL-PUSH-01',
          defaultCostPrice: 16,
          defaultProfit: 0,
          defaultRetailPrice: 16,
          variants: [
            {
              sku: 'PARTIAL-PUSH-01',
              title: 'Default',
              costPrice: 16,
              profit: 0,
              retailPrice: 16,
              initialStock: 20,
            },
          ],
        });
      expect(partialRes.status).toBe(201);
      const partialProdId = partialRes.body.data._id;

      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_disabled_token',
      });
      vi.spyOn(ShopifyService, 'publishProduct').mockRejectedValue({
        response: {
          status: 403,
          data: { errors: '[API] API Access has been disabled' },
        },
        message: 'Request failed with status code 403',
      });

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '9988112233',
        offerId: 'offer-partial-1',
      });

      const pubRes = await request(app)
        .post(`/api/v1/products/${partialProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [ebayConnId, shopifyConnId],
          channelMarkups: { [ebayConnId]: 12, [shopifyConnId]: 5 },
        });

      expect(pubRes.status).toBe(200);
      expect(pubRes.body.data.hasFailures).toBe(true);
      expect(pubRes.body.data.succeededChannels).toHaveLength(1);
      expect(String(pubRes.body.data.succeededChannels[0].channelId)).toBe(ebayConnId);
      expect(pubRes.body.data.failedChannels).toHaveLength(1);
      expect(String(pubRes.body.data.failedChannels[0].channelId)).toBe(shopifyConnId);
      expect(pubRes.body.data.failedChannels[0].error).toContain('API Access has been disabled');
      expect(pubRes.body.data.failedChannels[0].error).toContain('Channel Integrations');
      expect(pubRes.body.data.message).toContain('failed on');
      expect(pubRes.body.data.message).toContain('API Access has been disabled');

      // Only eBay should be MAPPED; Shopify must have 0 MAPPED records
      const ebayMapped = await ProductMapping.countDocuments({
        organizationId: orgId,
        canonicalProductId: partialProdId,
        channelConnectionId: ebayConnId,
        status: 'MAPPED',
      });
      const shopifyMapped = await ProductMapping.countDocuments({
        organizationId: orgId,
        canonicalProductId: partialProdId,
        channelConnectionId: shopifyConnId,
        status: 'MAPPED',
      });
      expect(ebayMapped).toBe(1);
      expect(shopifyMapped).toBe(0);
    });

    it('auto-enables Shopify inventory tracking on 422 and surfaces exact Shopify error details when inventory level update fails', async () => {
      vi.restoreAllMocks();
      // 1. Auto-enable tracking on 422 "Inventory item does not have inventory tracking enabled"
      const putSpy = vi.fn().mockResolvedValue({ data: { inventory_item: { id: 9001, tracked: true } } });
      let setCalls = 0;
      const postSpy = vi.fn().mockImplementation((url: string) => {
        if (url === '/inventory_levels/set.json') {
          setCalls++;
          if (setCalls === 1) {
            return Promise.reject({
              response: {
                status: 422,
                data: { errors: 'Inventory item does not have inventory tracking enabled' },
              },
            });
          }
          return Promise.resolve({ data: { inventory_level: { available: 90 } } });
        }
        return Promise.resolve({ data: {} });
      });
      const getSpy = vi.fn().mockImplementation((url: string) => {
        if (url.startsWith('/inventory_levels.json')) {
          return Promise.resolve({ data: { inventory_levels: [{ location_id: 777 }] } });
        }
        return Promise.resolve({ data: {} });
      });

      const clientSpy = vi.spyOn(ShopifyService, 'getClient').mockReturnValue({
        get: getSpy,
        post: postSpy,
        put: putSpy,
      } as any);

      const trackedOk = await ShopifyService.setInventoryLevel('test.myshopify.com', 'shpat_x', '9001', 90);
      expect(trackedOk).toBe(true);
      expect(putSpy).toHaveBeenCalledWith('/inventory_items/9001.json', {
        inventory_item: { id: '9001', tracked: true },
      });
      expect(setCalls).toBe(2);

      // 2. On 403 "[API] API Access has been disabled", record exact error so syncChannels includes it
      const disabledErr = {
        response: {
          status: 403,
          data: { errors: '[API] API Access has been disabled' },
        },
        message: 'Request failed with status code 403',
      };
      getSpy.mockRejectedValue(disabledErr);
      const disabledOk = await ShopifyService.setInventoryLevel('vat-test-store.myshopify.com', 'shpat_x', '551102', 15);
      expect(disabledOk).toBe(false);
      expect(ShopifyService.getLastInventoryError('vat-test-store.myshopify.com', '551102')).toContain(
        'API Access has been disabled'
      );
      clientSpy.mockRestore();
    });

    it('syncs ONLY stock & final price from Inventory permanently without touching platform master stock/price or pushing title/description/images', async () => {
      vi.restoreAllMocks();

      // Ensure Shopify = 20% VAT, eBay = No VAT
      await request(app)
        .patch(`/api/v1/channels/${shopifyConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: true, vatRate: 20, recalculatePrices: false });
      await request(app)
        .patch(`/api/v1/channels/${ebayConnId}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ vatEnabled: false, vatRate: 0, recalculatePrices: false });

      // Create Master Product with original stock=50, cost=20, profit=5, retail=25, shipping=1
      const prodRes = await request(app)
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          title: 'Inventory Isolation Headphones',
          description: 'Original platform description that Inventory must never push',
          masterSku: 'INV-ISO-900',
          defaultCostPrice: 20,
          defaultProfit: 5,
          defaultRetailPrice: 25,
          shippingCharge: 1,
          variants: [
            {
              sku: 'INV-ISO-900',
              title: 'Default',
              costPrice: 20,
              profit: 5,
              retailPrice: 25,
              shippingCharge: 1,
              initialStock: 50,
            },
          ],
        });
      expect(prodRes.status).toBe(201);
      const isoProdId = prodRes.body.data._id;
      const isoVarId = prodRes.body.data.variants[0]._id;

      // Publish from Products to Shopify & eBay (Custom Store A remains unmapped)
      vi.spyOn(ShopifyService, 'getCredentials').mockReturnValue({
        domain: 'vat-test-store.myshopify.com',
        token: 'shpat_mock_token',
      });
      const shPubSpy = vi.spyOn(ShopifyService, 'publishProduct').mockResolvedValue({
        id: 995511,
        title: 'Inventory Isolation Headphones',
        variants: [{ id: 995512, sku: 'INV-ISO-900', price: '32.76', inventory_quantity: 50, inventory_item_id: 995513 }],
      } as any);
      const shInvSpy = vi.spyOn(ShopifyService, 'setInventoryLevel').mockResolvedValue(true);
      const shPriceSpy = vi.spyOn(ShopifyService, 'updateVariantPrice').mockResolvedValue(true);
      vi.spyOn(ShopifyService, 'fetchAllProducts').mockResolvedValue([]);

      vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
        host: 'https://api.ebay.com',
        token: 'ebay_mock_token',
      });
      const ebSetSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
        success: true,
        listingId: '9955118877',
        offerId: 'offer-inv-iso-1',
      });
      const ebUpdateSpy = vi.spyOn(EbayService, 'updatePriceAndInventory').mockResolvedValue({
        success: true,
        listingId: '9955118877',
      });
      vi.spyOn(EbayService, 'syncAllEbayProducts').mockResolvedValue({ syncedCount: 0 } as any);

      const pubRes = await request(app)
        .post(`/api/v1/products/${isoProdId}/publish`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channelConnectionIds: [shopifyConnId, ebayConnId],
          channelMarkups: { [shopifyConnId]: 5, [ebayConnId]: 12 },
        });
      expect(pubRes.status).toBe(200);

      // Clear publish spies so we strictly assert Inventory sync behavior
      shPubSpy.mockClear();
      ebSetSpy.mockClear();
      shInvSpy.mockClear();
      shPriceSpy.mockClear();
      ebUpdateSpy.mockClear();

      // 1. Sync Inventory changes:
      // - Shopify: stock=75 (> platform 50!), cost=20, profit=10 (base=30), shipping=2, fee=5%, 20% VAT -> (30+2)*1.05*1.20 = 40.32
      // - eBay: stock=12 (< platform 50!), cost=20, profit=8 (base=28), shipping=3, fee=12%, No VAT -> (28+3)*1.12 = 34.72
      // - Unmapped Store B: must fail cleanly without calling publishProduct/setInventoryItem or creating a mapping
      const syncRes = await request(app)
        .post(`/api/v1/inventory/${isoVarId}/sync-channels`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({
          channels: [
            {
              channelConnectionId: shopifyConnId,
              stock: 75,
              costPrice: 20,
              profit: 10,
              basePrice: 30,
              shippingCharge: 2,
              markupPercent: 5,
            },
            {
              channelConnectionId: ebayConnId,
              stock: 12,
              costPrice: 20,
              profit: 8,
              basePrice: 28,
              shippingCharge: 3,
              markupPercent: 12,
            },
            {
              channelConnectionId: storeBId,
              stock: 10,
              costPrice: 20,
              profit: 5,
              basePrice: 25,
              shippingCharge: 0,
              markupPercent: 10,
            },
          ],
        });

      expect(syncRes.status).toBe(200);
      const syncResults = syncRes.body.data.results;
      const shResult = syncResults.find((r: any) => r.channelType === ChannelType.SHOPIFY);
      const ebResult = syncResults.find((r: any) => r.channelType === ChannelType.EBAY);
      const unmappedResult = syncResults.find((r: any) => r.channelType === ChannelType.CUSTOM_STORE);

      expect(shResult).toMatchObject({ status: 'SYNCED', stock: 75, price: 40.32, platformStock: 50, platformStockUpdated: false });
      expect(ebResult).toMatchObject({ status: 'SYNCED', stock: 12, price: 34.72, platformStock: 50, platformStockUpdated: false });
      expect(unmappedResult.status).toBe('FAILED');
      expect(unmappedResult.error).toContain('only syncs stock and price');

      // Full-listing push methods (title/description/images) MUST NEVER be called from Inventory
      expect(shPubSpy).not.toHaveBeenCalled();
      expect(ebSetSpy).not.toHaveBeenCalled();

      // Stock & price-only methods MUST be called with exact values
      expect(shInvSpy).toHaveBeenCalledWith('vat-test-store.myshopify.com', 'shpat_mock_token', '995513', 75);
      expect(shPriceSpy).toHaveBeenCalledWith('vat-test-store.myshopify.com', 'shpat_mock_token', '995512', 40.32);
      expect(ebUpdateSpy).toHaveBeenCalledWith(
        'https://api.ebay.com',
        'ebay_mock_token',
        expect.objectContaining({
          sku: 'INV-ISO-900',
          listingId: '9955118877',
          quantity: 12,
          price: 34.72,
        })
      );

      // Unmapped Store B must remain unmapped
      const storeBMap = await ProductMapping.findOne({
        organizationId: orgId,
        canonicalVariantId: isoVarId,
        channelConnectionId: storeBId,
      });
      expect(storeBMap).toBeNull();

      // 2. Platform original stock & price MUST stay completely untouched (50 units, cost 20, profit 5, retail 25, shipping 1)
      const invAfter = await InventoryItem.findOne({ organizationId: orgId, canonicalVariantId: isoVarId }).lean();
      const varAfter = await ProductVariant.findById(isoVarId).lean();
      const prodAfter = await CanonicalProduct.findById(isoProdId).lean();
      expect(invAfter?.trackedStock).toBe(50);
      expect(invAfter?.availableToAllocate).toBe(50);
      expect(varAfter?.costPrice).toBe(20);
      expect(varAfter?.profit).toBe(5);
      expect(varAfter?.retailPrice).toBe(25);
      expect(prodAfter?.defaultRetailPrice).toBe(25);
      expect(prodAfter?.defaultProfit).toBe(5);

      // 3. Running SyncSchedulerService (even if Shopify/eBay polling returns stale store stock/price) MUST preserve both store overrides & platform stock
      vi.spyOn(ShopifyService, 'fetchAllProducts').mockResolvedValue([
        {
          id: 995511,
          title: 'Inventory Isolation Headphones',
          variants: [{ id: 995512, sku: 'INV-ISO-900', price: '32.76', inventory_quantity: 50, inventory_item_id: 995513 }],
        },
      ]);
      shInvSpy.mockClear();
      shPriceSpy.mockClear();
      ebSetSpy.mockClear();
      ebUpdateSpy.mockClear();

      await SyncSchedulerService.runSyncCycle();

      // Must NOT push platform stock (50) over Shopify (75) or eBay (12), and must NEVER call setInventoryItem
      expect(ebSetSpy).not.toHaveBeenCalled();
      expect(shInvSpy).not.toHaveBeenCalledWith('vat-test-store.myshopify.com', 'shpat_mock_token', '995513', 50);
      expect(ebUpdateSpy).not.toHaveBeenCalledWith(
        'https://api.ebay.com',
        'ebay_mock_token',
        expect.objectContaining({ sku: 'INV-ISO-900', quantity: 50 })
      );

      // 4. Reloading Inventory (GET /api/v1/inventory) shows platform original (50 stock, 25 price) AND permanent store values (Shopify 75/40.32, eBay 12/34.72)
      const invReloadRes = await request(app)
        .get('/api/v1/inventory?search=INV-ISO-900')
        .set('Authorization', `Bearer ${authToken}`);
      expect(invReloadRes.status).toBe(200);
      expect(invReloadRes.body.data).toHaveLength(1);
      const reloaded = invReloadRes.body.data[0];
      expect(reloaded.trackedStock).toBe(50);
      expect(reloaded.availableToAllocate).toBe(50);
      expect(reloaded.retailPrice).toBe(25);
      expect(reloaded.profit).toBe(5);

      const reloadedShopify = reloaded.channels.find((c: any) => String(c.connectionId) === shopifyConnId);
      const reloadedEbay = reloaded.channels.find((c: any) => String(c.connectionId) === ebayConnId);
      expect(reloadedShopify).toMatchObject({
        previousStock: 75,
        channelStock: 75,
        previousFinalStorePrice: 40.32,
        channelPrice: 40.32,
      });
      expect(reloadedEbay).toMatchObject({
        previousStock: 12,
        channelStock: 12,
        previousFinalStorePrice: 34.72,
        channelPrice: 34.72,
      });
    });
  });
});
