import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../services/api/src/index';
import {
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
} from '../services/api/src/database/models';
import {
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
} from '@multichannel/shared';
import { EbayService } from '../services/api/src/services/ebay.service';
import { encryptSecret } from '../services/api/src/utils/crypto';

describe('eBay Push Persistence & No Auto-Deletion Safeguards', () => {
  let authToken = '';
  let organizationId = '';
  let ebayConnection: any;

  beforeAll(async () => {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect('mongodb://127.0.0.1:27017/multichannel_test_ebay_no_auto_delete');
    }

    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `ebay_persist_${Date.now()}@example.com`,
        password: 'Password123!',
        firstName: 'Persist',
        lastName: 'Tester',
        organizationName: 'eBay Persist Org',
      });

    authToken = res.body.data.tokens.accessToken;
    organizationId =
      res.body.data.organization?.id ||
      res.body.data.organization?._id ||
      res.body.data.user?.organizationId;

    ebayConnection = await ChannelConnection.create({
      organizationId,
      channelType: ChannelType.EBAY,
      name: 'eBay UK Persist Store',
      status: ChannelStatus.ACTIVE,
      config: {
        storeDomain: 'api.ebay.com',
        marketplaceId: 'EBAY_GB',
      },
      credentials: {
        accessToken: encryptSecret('mock-ebay-token-persist'),
      },
    });

    await ProductMapping.init();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    try {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    } catch (_) {}
  });

  it('should NEVER call deleteInventoryItem during syncAllEbayProducts even if an ENDED tombstone exists', async () => {
    const sku = `TOMB-SKU-${Date.now()}`;
    const listingId = '220001112223';

    await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: listingId,
      externalVariantId: sku,
      externalListingId: listingId,
      title: 'Tombstoned Product',
      sku,
      price: 24.99,
      inventoryQuantity: 5,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-token',
      isSandbox: false,
    });

    vi.spyOn(EbayService, 'getInventoryItemsWithStatus').mockResolvedValue({
      hadError: false,
      items: [
        {
          sku,
          title: 'Tombstoned Product',
          price: 24.99,
          quantity: 5,
          listingId,
          offerId: 'offer-1',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          images: [],
          aspects: {},
        },
      ],
    });

    const deleteSpy = vi.spyOn(EbayService, 'deleteInventoryItem').mockResolvedValue(true);

    const result = await EbayService.syncAllEbayProducts(ebayConnection, organizationId);

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(result.syncedCount).toBe(0);
  });

  it('should clear stale ENDED tombstones on publish, ignore dead listingIds, and survive subsequent sync cycles', async () => {
    const sku = `REPUBLISH-SKU-${Date.now()}`;
    const oldDeadListingId = '110000000001';
    const newLiveListingId = '110000000999';

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Re-published eBay Product',
        masterSku: sku,
        brand: 'TestBrand',
        category: 'Electronics',
        defaultCostPrice: 10,
        defaultRetailPrice: 29.99,
        variants: [
          {
            sku,
            title: 'Default',
            costPrice: 10,
            retailPrice: 29.99,
            initialStock: 12,
          },
        ],
      });

    expect(prodRes.status).toBe(201);
    const productId = prodRes.body.data._id;

    await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: oldDeadListingId,
      externalVariantId: sku,
      externalListingId: oldDeadListingId,
      title: 'Old Deleted Listing',
      sku,
      price: 29.99,
      inventoryQuantity: 0,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });

    await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '110000000002',
      externalVariantId: '',
      externalListingId: '110000000002',
      title: 'Old Duplicate Listing',
      sku,
      price: 29.99,
      inventoryQuantity: 0,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-token',
      isSandbox: false,
    });

    const setInvSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
      success: true,
      listingId: newLiveListingId,
      offerId: 'offer-new-999',
    });

    const publishRes = await request(app)
      .post(`/api/v1/products/${productId}/publish`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channelConnectionId: ebayConnection._id.toString(),
        forceRepublish: true,
      });

    expect(publishRes.status).toBe(200);
    expect(publishRes.body.success).toBe(true);

    expect(setInvSpy).toHaveBeenCalledWith(
      'api.ebay.com',
      'mock-token',
      sku,
      expect.objectContaining({
        listingId: undefined,
        allowRepublishIfEnded: true,
      })
    );

    const endedLeftovers = await ChannelProduct.find({
      organizationId,
      channelConnectionId: ebayConnection._id,
      sku,
      status: ChannelProductStatus.ENDED,
    });
    expect(endedLeftovers.length).toBe(0);

    const activeRecord = await ChannelProduct.findOne({
      organizationId,
      channelConnectionId: ebayConnection._id,
      sku,
      status: ChannelProductStatus.ACTIVE,
    });
    expect(activeRecord).not.toBeNull();
    expect(activeRecord?.externalListingId).toBe(newLiveListingId);

    const deleteSpy = vi.spyOn(EbayService, 'deleteInventoryItem').mockResolvedValue(true);
    vi.spyOn(EbayService, 'getInventoryItemsWithStatus').mockResolvedValue({
      hadError: false,
      items: [],
    });

    await EbayService.syncAllEbayProducts(ebayConnection, organizationId);

    expect(deleteSpy).not.toHaveBeenCalled();
    const afterSyncChProd = await ChannelProduct.findById(activeRecord?._id);
    expect(afterSyncChProd?.status).toBe(ChannelProductStatus.ACTIVE);

    const afterSyncMapping = await ProductMapping.findOne({
      organizationId,
      channelProductId: activeRecord?._id,
    });
    expect(afterSyncMapping?.status).toBe(MappingStatus.MAPPED);
  });

  it('should NOT mark active eBay listings as ENDED when getInventoryItems encounters an API error', async () => {
    const sku = `ERR-SAFE-SKU-${Date.now()}`;
    const chProd = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '330001112223',
      externalVariantId: sku,
      externalListingId: '330001112223',
      title: 'Older Active Product',
      sku,
      price: 19.99,
      inventoryQuantity: 4,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
      lastSyncedAt: new Date(Date.now() - 10 * 60 * 1000),
    });

    const mapping = await ProductMapping.create({
      organizationId,
      canonicalProductId: new mongoose.Types.ObjectId(),
      canonicalVariantId: new mongoose.Types.ObjectId(),
      channelConnectionId: ebayConnection._id,
      channelProductId: chProd._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-token',
      isSandbox: false,
    });
    vi.spyOn(EbayService, 'getInventoryItemsWithStatus').mockResolvedValue({
      hadError: true,
      items: [],
    });

    const result = await EbayService.syncAllEbayProducts(ebayConnection, organizationId);
    expect(result.endedCount).toBe(0);

    const updatedChProd = await ChannelProduct.findById(chProd._id);
    const updatedMapping = await ProductMapping.findById(mapping._id);
    expect(updatedChProd?.status).toBe(ChannelProductStatus.ACTIVE);
    expect(updatedMapping?.status).toBe(MappingStatus.MAPPED);
  });

  it('should paginate getInventoryItems beyond 100 items on eBay REST Inventory API', async () => {
    const page1Items = Array.from({ length: 100 }, (_, i) => ({
      sku: `PAGED-SKU-${i + 1}`,
      product: { title: `Item ${i + 1}`, imageUrls: [], aspects: {} },
      availability: { shipToLocationAvailability: { quantity: 2 } },
    }));
    const page2Items = Array.from({ length: 25 }, (_, i) => ({
      sku: `PAGED-SKU-${101 + i}`,
      product: { title: `Item ${101 + i}`, imageUrls: [], aspects: {} },
      availability: { shipToLocationAvailability: { quantity: 3 } },
    }));

    vi.spyOn(EbayService, 'getClient').mockReturnValue({
      get: vi.fn().mockImplementation((url: string) => {
        if (url.startsWith('/sell/inventory/v1/inventory_item')) {
          if (url.includes('offset=0')) {
            return Promise.resolve({
              data: { inventoryItems: page1Items, total: 125, next: '/sell/inventory/v1/inventory_item?limit=100&offset=100' },
            });
          }
          if (url.includes('offset=100')) {
            return Promise.resolve({
              data: { inventoryItems: page2Items, total: 125 },
            });
          }
        }
        if (url.startsWith('/sell/inventory/v1/offer?limit=')) {
          return Promise.resolve({ data: { offers: [] } });
        }
        return Promise.resolve({ data: { offers: [{ offerId: 'o1', status: 'PUBLISHED', listing: { listingId: '999' }, pricingSummary: { price: { value: '10.00' } } }] } });
      }),
    } as any);

    vi.spyOn(EbayService, 'fetchActiveListingsFromTradingApiWithStatus').mockResolvedValue({
      items: [],
      hadError: false,
    });

    const { items, hadError } = await EbayService.getInventoryItemsWithStatus('api.ebay.com', 'mock-token', 100, ebayConnection);

    expect(hadError).toBe(false);
    expect(items.length).toBe(125);
    expect(items.some((i) => i.sku === 'PAGED-SKU-125')).toBe(true);
  });

  it('should replace stale ended listing/offer and publish a new listing when allowRepublishIfEnded is true', async () => {
    const sku = `ENDED-RECOVER-${Date.now()}`;
    const endedListingId = '227653866011';
    const newListingId = '227653999999';

    vi.spyOn(EbayService, 'reviseTradingListing').mockResolvedValue({
      success: false,
      isEnded: true,
      error: `You are not allowed to revise an ended item &quot;${endedListingId}&quot;.`,
    });

    vi.spyOn(EbayService, 'suggestLeafCategory').mockResolvedValue('112529');
    vi.spyOn(EbayService, 'enrichRequiredAspects').mockImplementation(async (_c, _cat, _m, aspects) => aspects);
    vi.spyOn(EbayService, 'ensureMerchantLocation').mockResolvedValue('uk-warehouse-1');
    vi.spyOn(EbayService, 'ensureListingPolicies').mockResolvedValue({
      fulfillmentPolicyId: 'fp-1',
      paymentPolicyId: 'pp-1',
      returnPolicyId: 'rp-1',
    });

    const deletedCalls: string[] = [];
    vi.spyOn(EbayService, 'getClient').mockReturnValue({
      put: vi.fn().mockResolvedValue({ status: 204 }),
      get: vi.fn().mockImplementation((url: string) => {
        if (url.startsWith('/sell/inventory/v1/offer?sku=')) {
          return Promise.resolve({
            data: {
              offers: [
                {
                  offerId: 'stale-offer-1',
                  marketplaceId: 'EBAY_GB',
                  status: 'PUBLISHED',
                  listing: { listingId: endedListingId },
                },
              ],
            },
          });
        }
        return Promise.resolve({ data: {} });
      }),
      post: vi.fn().mockImplementation((url: string) => {
        if (url === '/sell/inventory/v1/offer/stale-offer-1/withdraw') {
          return Promise.resolve({ status: 204 });
        }
        if (url === '/sell/inventory/v1/offer') {
          return Promise.resolve({ data: { offerId: 'fresh-offer-2' } });
        }
        if (url === '/sell/inventory/v1/offer/fresh-offer-2/publish') {
          return Promise.resolve({ data: { listingId: newListingId } });
        }
        return Promise.resolve({ data: {} });
      }),
      delete: vi.fn().mockImplementation((url: string) => {
        deletedCalls.push(url);
        return Promise.resolve({ status: 204 });
      }),
    } as any);

    const res = await EbayService.setInventoryItem('api.ebay.com', 'mock-token', sku, {
      title: 'Recovered Product',
      description: 'Recovered Product Desc',
      quantity: 5,
      price: 19.99,
      marketplaceId: 'EBAY_GB',
      listingId: endedListingId,
      allowRepublishIfEnded: true,
    });

    expect(res.success).toBe(true);
    expect(res.listingId).toBe(newListingId);
    expect(deletedCalls).toContain('/sell/inventory/v1/offer/stale-offer-1');
  });
});

