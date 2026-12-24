import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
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
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
} from '@multichannel/shared';
import { EbayService } from '../services/api/src/services/ebay.service';
import { SyncSchedulerService } from '../services/api/src/services/sync-scheduler.service';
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

  it('imports ONLY genuinely live eBay store listings from ActiveList, blocks stale REST offers/DB leftovers, and resolves mapping conflicts', async () => {
    const staleSku = 'TECH-SAMPLE-02';
    const liveSku = 'LIVE-EBAY-UK-01';
    const liveListingId = '227699112233';

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-persist',
      isSandbox: false,
    });

    // Mock REST API having BOTH a stale ended offer (TECH-SAMPLE-02) and the live item
    vi.spyOn(EbayService, 'getClient').mockReturnValue({
      get: vi.fn().mockImplementation((url: string) => {
        if (url.startsWith('/sell/inventory/v1/inventory_item')) {
          return Promise.resolve({
            data: {
              inventoryItems: [
                {
                  sku: staleSku,
                  product: { title: 'Mechanical Gaming Keyboard', description: 'Stale REST item', imageUrls: [] },
                  availability: { shipToLocationAvailability: { quantity: 8 } },
                },
                {
                  sku: liveSku,
                  product: { title: 'Live HP 305 Ink', description: 'Real live store listing', imageUrls: [] },
                  availability: { shipToLocationAvailability: { quantity: 10 } },
                },
              ],
              total: 2,
            },
          });
        }
        if (url.startsWith('/sell/inventory/v1/offer')) {
          return Promise.resolve({
            data: {
              offers: [
                {
                  sku: staleSku,
                  offerId: 'stale-rest-offer-1',
                  marketplaceId: 'EBAY_GB',
                  status: 'PUBLISHED',
                  listing: { listingId: '999888777666' },
                  pricingSummary: { price: { value: '103.49', currency: 'GBP' } },
                },
                {
                  sku: liveSku,
                  offerId: 'live-rest-offer-2',
                  marketplaceId: 'EBAY_GB',
                  status: 'PUBLISHED',
                  listing: { listingId: liveListingId },
                  pricingSummary: { price: { value: '24.99', currency: 'GBP' } },
                },
              ],
              total: 2,
            },
          });
        }
        return Promise.resolve({ data: {} });
      }),
    } as any);

    // Mock GetMyeBaySelling ActiveList returning ONLY liveSku (TECH-SAMPLE-02 is NOT on the live store!)
    vi.spyOn(EbayService, 'fetchActiveListingsFromTradingApiWithStatus').mockResolvedValue({
      hadError: false,
      items: [
        {
          sku: liveSku,
          title: 'Live HP 305 Ink',
          description: 'Real live store listing',
          price: 24.99,
          currency: 'GBP',
          listingId: liveListingId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 10,
          images: [],
          aspects: {},
        },
      ],
    });

    // Also plant a stale ERROR leftover in MongoDB and a conflicting stale UNMAPPED ProductMapping for liveSku
    await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '888777666555',
      externalVariantId: 'STALE-ERR-SKU',
      title: 'Stale Errored Leftover',
      sku: 'STALE-ERR-SKU',
      price: 50,
      inventoryQuantity: 1,
      status: ChannelProductStatus.ERROR,
      syncStatus: SyncStatus.FAILED,
    });

    const liveCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: liveListingId,
      externalVariantId: liveSku,
      externalListingId: liveListingId,
      title: 'Live HP 305 Ink',
      sku: liveSku,
      price: 24.99,
      inventoryQuantity: 10,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    const dummyProd = await CanonicalProduct.create({
      organizationId,
      title: 'Live HP 305 Ink',
      masterSku: liveSku,
      defaultRetailPrice: 24.99,
    });
    const liveVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: dummyProd._id,
      title: 'Live HP 305 Ink',
      sku: liveSku,
      costPrice: 24.99,
      profit: 0,
      retailPrice: 24.99,
    });
    // Stale UNMAPPED mapping occupying channelProductId while a second conflict could exist
    await ProductMapping.create({
      organizationId,
      canonicalProductId: dummyProd._id,
      canonicalVariantId: liveVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: liveCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.UNMAPPED,
      unmappedReason: 'Old stale unmap',
    });

    const importRes = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: ebayConnection._id.toString() });

    expect(importRes.status).toBe(200);

    // 1. Stale REST offer TECH-SAMPLE-02 and STALE-ERR-SKU must NOT be imported into Master Catalog
    expect(await CanonicalProduct.findOne({ organizationId, masterSku: staleSku })).toBeNull();
    expect(await CanonicalProduct.findOne({ organizationId, masterSku: 'STALE-ERR-SKU' })).toBeNull();

    // 2. Live store product MUST be present AND cleanly MAPPED to the eBay channel
    const liveMap = await ProductMapping.findOne({
      organizationId,
      canonicalVariantId: liveVar._id,
      channelConnectionId: ebayConnection._id,
    }).lean();
    expect(liveMap?.status).toBe(MappingStatus.MAPPED);
    expect(String(liveMap?.channelProductId)).toBe(liveCp._id.toString());
  });

  it('does NOT falsely mark live eBay listings as ENDED/UNMAPPED if importToCanonical receives hadError: true', async () => {
    const activeSku = 'SAFE-ACTIVE-DURING-ERR';
    const activeProd = await CanonicalProduct.create({
      organizationId,
      title: 'Protected Live eBay Product',
      masterSku: activeSku,
      defaultRetailPrice: 39.99,
    });
    const activeVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: activeProd._id,
      title: 'Protected Live eBay Product',
      sku: activeSku,
      costPrice: 39.99,
      profit: 0,
      retailPrice: 39.99,
    });
    const activeCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227611223344',
      externalVariantId: activeSku,
      externalListingId: '227611223344',
      title: 'Protected Live eBay Product',
      sku: activeSku,
      price: 39.99,
      inventoryQuantity: 5,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    const activeMap = await ProductMapping.create({
      organizationId,
      canonicalProductId: activeProd._id,
      canonicalVariantId: activeVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: activeCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-persist',
      isSandbox: false,
    });
    vi.spyOn(EbayService, 'getInventoryItemsWithStatus').mockResolvedValue({
      hadError: true,
      items: [],
    });

    const res = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: ebayConnection._id.toString() });

    expect(res.status).toBe(200);
    expect((await ChannelProduct.findById(activeCp._id).lean())?.status).toBe(ChannelProductStatus.ACTIVE);
    expect((await ProductMapping.findById(activeMap._id).lean())?.status).toBe(MappingStatus.MAPPED);
  });

  it('Option B eBay self-healing: swaps to active Seller Hub ItemID by SKU, never auto-relists on normal sync or deleted items, and relists ONLY when relistIfEnded is true', async () => {
    vi.restoreAllMocks();

    const sku = '4562385';
    const oldEndedId = '227633003950';
    const liveSellerHubId = '227675972609';
    const explicitRelistId = '227699991111';
    const connIdStr = ebayConnection._id.toString();

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Hp-laptop',
        masterSku: sku,
        defaultCostPrice: 149.49,
        defaultProfit: 0,
        defaultRetailPrice: 149.49,
        variants: [
          {
            sku,
            title: 'Default',
            costPrice: 149.49,
            profit: 0,
            retailPrice: 149.49,
            initialStock: 100,
          },
        ],
      });
    expect(prodRes.status).toBe(201);
    const prodId = prodRes.body.data._id;
    const varId = prodRes.body.data.variants[0]._id;

    const chProd = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: oldEndedId,
      externalListingId: oldEndedId,
      externalVariantId: sku,
      title: 'Hp-laptop',
      sku,
      price: 149.49,
      inventoryQuantity: 100,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    await ProductMapping.create({
      organizationId,
      canonicalProductId: prodId,
      canonicalVariantId: varId,
      channelConnectionId: ebayConnection._id,
      channelProductId: chProd._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-persist',
      isSandbox: false,
    });

    const relistSpy = vi.spyOn(EbayService, 'relistTradingItem').mockResolvedValue({
      success: true,
      listingId: explicitRelistId,
    });
    const setItemSpy = vi.spyOn(EbayService, 'setInventoryItem').mockResolvedValue({
      success: true,
      listingId: explicitRelistId,
    });

    // 1. Live replacement exists in Seller Hub ActiveList -> silently swaps old 227633003950 -> 227675972609 & syncs!
    const updateSpy = vi
      .spyOn(EbayService, 'updatePriceAndInventory')
      .mockImplementation(async (_h, _t, p) => {
        if (p.listingId === oldEndedId) {
          return {
            success: false,
            listingId: oldEndedId,
            isEnded: true,
            error: `You are not allowed to revise an ended item "${oldEndedId}".`,
          };
        }
        return { success: true, listingId: p.listingId };
      });
    const tradSpy = vi
      .spyOn(EbayService, 'fetchActiveListingsFromTradingApiWithStatus')
      .mockResolvedValue({
        hadError: false,
        items: [
          {
            sku,
            title: 'Hp-laptop',
            listingId: liveSellerHubId,
            isPublished: true,
            offerStatus: 'PUBLISHED',
            price: 171.91,
            quantity: 10,
          },
        ],
      });

    const swapRes = await request(app)
      .post(`/api/v1/inventory/${varId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channels: [
          {
            channelConnectionId: connIdStr,
            stock: 10,
            costPrice: 149.49,
            profit: 0,
            basePrice: 149.49,
            shippingCharge: 0,
            markupPercent: 15,
          },
        ],
      });

    expect(swapRes.status).toBe(200);
    expect(swapRes.body.data.results[0]).toMatchObject({
      status: 'SYNCED',
      listingId: liveSellerHubId,
      relisted: false,
    });
    expect(relistSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect((await ChannelProduct.findById(chProd._id).lean())?.externalListingId).toBe(liveSellerHubId);

    // 2. Truly ended on eBay (no live replacement in ActiveList):
    //    - Normal sync MUST NOT call relistTradingItem and MUST return needsRelist: true while keeping row visible!
    updateSpy.mockResolvedValue({
      success: false,
      listingId: liveSellerHubId,
      isEnded: true,
      error: `You are not allowed to revise an ended item "${liveSellerHubId}".`,
    });
    tradSpy.mockResolvedValue({ hadError: false, items: [] });
    vi.spyOn(EbayService, 'getInventoryItemsWithStatus').mockResolvedValue({ hadError: false, items: [] });

    const normalEndedRes = await request(app)
      .post(`/api/v1/inventory/${varId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channels: [
          {
            channelConnectionId: connIdStr,
            stock: 15,
            costPrice: 149.49,
            profit: 0,
            basePrice: 149.49,
            shippingCharge: 0,
            markupPercent: 15,
          },
        ],
      });

    expect(normalEndedRes.status).toBe(200);
    expect(normalEndedRes.body.data.results[0].status).toBe('FAILED');
    expect(normalEndedRes.body.data.results[0].needsRelist).toBe(true);
    expect(relistSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();

    // Row remains visible in Store Inventory with isEndedOnChannel: true
    const listEndedRes = await request(app)
      .get(`/api/v1/inventory?channelConnectionId=${connIdStr}&search=${sku}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(listEndedRes.status).toBe(200);
    expect(listEndedRes.body.data).toHaveLength(1);
    expect(listEndedRes.body.data[0].channels[0].isEndedOnChannel).toBe(true);
    expect(listEndedRes.body.data[0].channels[0].externalListingId).toBe(liveSellerHubId);

    // 3. Explicit "Relist & Sync" (`relistIfEnded: true`) calls relistTradingItem and restores ACTIVE + SYNCED!
    const relistActionRes = await request(app)
      .post(`/api/v1/inventory/${varId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channels: [
          {
            channelConnectionId: connIdStr,
            stock: 15,
            costPrice: 149.49,
            profit: 0,
            basePrice: 149.49,
            shippingCharge: 0,
            markupPercent: 15,
            relistIfEnded: true,
          },
        ],
      });

    expect(relistActionRes.status).toBe(200);
    expect(relistActionRes.body.data.results[0]).toMatchObject({
      status: 'SYNCED',
      listingId: explicitRelistId,
      relisted: true,
    });
    expect(relistSpy).toHaveBeenCalledTimes(1);
    const cpAfterRelist = await ChannelProduct.findById(chProd._id).lean();
    expect(cpAfterRelist?.status).toBe(ChannelProductStatus.ACTIVE);
    expect(cpAfterRelist?.externalListingId).toBe(explicitRelistId);

    // 4. Safety check: Manually deleted/unmapped items NEVER relist even with relistIfEnded: true
    relistSpy.mockClear();
    await ChannelProduct.findByIdAndUpdate(chProd._id, {
      $set: {
        status: ChannelProductStatus.ENDED,
        'rawPayload.platformDeletedAt': new Date().toISOString(),
      },
    });
    const blockedDeletedRes = await request(app)
      .post(`/api/v1/inventory/${varId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channels: [
          {
            channelConnectionId: connIdStr,
            stock: 5,
            costPrice: 149.49,
            profit: 0,
            basePrice: 149.49,
            shippingCharge: 0,
            markupPercent: 15,
            relistIfEnded: true,
          },
        ],
      });
    expect(blockedDeletedRes.status).toBe(200);
    expect(blockedDeletedRes.body.data.results[0].status).toBe('FAILED');
    expect(relistSpy).not.toHaveBeenCalled();

    // 5. Background SyncSchedulerService: never auto-relists ended items in background
    await ChannelProduct.findByIdAndUpdate(chProd._id, {
      $set: { status: ChannelProductStatus.ACTIVE, syncStatus: SyncStatus.SYNCED, inventoryQuantity: 99 },
      $unset: { 'rawPayload.platformDeletedAt': 1 },
    });
    await InventoryItem.findOneAndUpdate(
      { organizationId, canonicalVariantId: varId },
      { $set: { trackedStock: 10, availableToAllocate: 10, isDataChanged: false } }
    );
    await ProductMapping.findOneAndUpdate(
      { organizationId, canonicalVariantId: varId, channelConnectionId: ebayConnection._id },
      { $set: { status: MappingStatus.MAPPED, 'lastPricingSnapshot.stock': 10 } }
    );
    await SyncSchedulerService.runSyncCycle();
    expect(relistSpy).not.toHaveBeenCalled();
  });
});

