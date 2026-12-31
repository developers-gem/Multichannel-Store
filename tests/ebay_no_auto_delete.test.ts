import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import axios from 'axios';
import mongoose from 'mongoose';
import app from '../services/api/src/index';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ChannelConnection,
  ChannelProduct,
  ProductMapping,
  Organization,
  InventoryMovement,
  Membership,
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
import { EbayIngestionService } from '../services/api/src/services/ebay-ingestion.service';
import { SyncSchedulerService } from '../services/api/src/services/sync-scheduler.service';
import { reconcileEbayDripFeedSale, propagateEbayStockForVariant } from '../services/api/src/utils/ebay-stock';
import {
  buildStableVariationSku,
  formatCleanVariationTitle,
  decodeHtmlEntities,
} from '../services/api/src/utils/listing-summary';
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

  it('groups multi-variation eBay items sharing the same listingId into 1 CanonicalProduct with multiple ProductVariants', async () => {
    vi.restoreAllMocks();
    const sharedListingId = '227688001122';

    const firstRes = await EbayIngestionService.ingestItem({
      organizationId,
      connection: ebayConnection,
      ebayItem: {
        sku: 'VAR-INK-BLACK',
        listingId: sharedListingId,
        title: 'HP 305 Ink Cartridges [Color=Black]',
        parentTitle: 'HP 305 Ink Cartridges',
        description: 'Original HP 305 Ink',
        isVariation: true,
        price: 15.99,
        quantity: 6,
        offerStatus: 'PUBLISHED',
        isPublished: true,
        raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'HP 305 Ink Cartridges' },
      },
    });

    const secondRes = await EbayIngestionService.ingestItem({
      organizationId,
      connection: ebayConnection,
      ebayItem: {
        sku: 'VAR-INK-COLOR',
        listingId: sharedListingId,
        title: 'HP 305 Ink Cartridges [Color=Tri-Colour]',
        parentTitle: 'HP 305 Ink Cartridges',
        description: 'Original HP 305 Ink',
        isVariation: true,
        price: 18.49,
        quantity: 4,
        offerStatus: 'PUBLISHED',
        isPublished: true,
        raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'HP 305 Ink Cartridges' },
      },
    });

    expect(firstRes).toBeTruthy();
    expect(secondRes).toBeTruthy();
    expect(String(secondRes!.canonicalProductId)).toBe(String(firstRes!.canonicalProductId));

    const parentProd = await CanonicalProduct.findById(firstRes!.canonicalProductId).lean();
    expect(parentProd?.title).toBe('HP 305 Ink Cartridges');
    expect(parentProd?.totalVariants).toBe(2);

    const groupedVariants = await ProductVariant.find({
      organizationId,
      canonicalProductId: firstRes!.canonicalProductId,
    }).lean();
    expect(groupedVariants.map((v: any) => v.sku).sort()).toEqual(['VAR-INK-BLACK', 'VAR-INK-COLOR']);
  });

  it('links a 0-Mapped Master Product to an existing live eBay listing via link-channel without calling setInventoryItem', async () => {
    vi.restoreAllMocks();
    const targetListingId = '227679014617';
    const liveEbaySku = 'EBAY-305-LIVE';

    // Simulate an orphan eBay stub product from earlier ingestion
    const orphanStub = await CanonicalProduct.create({
      organizationId,
      title: 'Existing Live Ink Pack',
      masterSku: `EBAY-${targetListingId}`,
      brand: 'eBay',
      totalVariants: 1,
    });
    const orphanVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: orphanStub._id,
      sku: liveEbaySku,
      title: 'Existing Live Ink Pack',
      costPrice: 12,
      profit: 0,
      retailPrice: 12,
    });
    const existingCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: targetListingId,
      externalListingId: targetListingId,
      externalVariantId: liveEbaySku,
      title: 'Existing Live Ink Pack',
      sku: liveEbaySku,
      price: 22.5,
      inventoryQuantity: 2,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    await ProductMapping.create({
      organizationId,
      canonicalProductId: orphanStub._id,
      canonicalVariantId: orphanVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: existingCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    // Create a fresh 0-Mapped Master Product
    const masterRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Master HP 305 Ink Pack',
        masterSku: 'MASTER-HP305-PACK',
        defaultCostPrice: 10,
        defaultProfit: 4,
        defaultRetailPrice: 14,
        variants: [
          {
            sku: 'MASTER-HP305-PACK',
            title: 'Default',
            costPrice: 10,
            profit: 4,
            retailPrice: 14,
            initialStock: 12,
          },
        ],
      });
    expect(masterRes.status).toBe(201);
    const masterId = masterRes.body.data._id;
    const masterVarId = masterRes.body.data.variants[0]._id;

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-link',
      isSandbox: false,
    });
    const createListingSpy = vi.spyOn(EbayService, 'setInventoryItem');
    const findLiveSpy = vi.spyOn(EbayService, 'findActiveItemDetails').mockResolvedValue({
      listingId: targetListingId,
      sku: liveEbaySku,
      title: 'Existing Live Ink Pack',
      quantity: 2,
      price: 22.5,
    });

    const linkRes = await request(app)
      .post(`/api/v1/products/${masterId}/link-channel`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channelConnectionId: ebayConnection._id.toString(),
        externalListingId: targetListingId,
        markupPercent: 15,
        shippingCharge: 2,
        maxDisplayQty: 2,
      });

    expect(linkRes.status).toBe(200);
    expect(findLiveSpy).toHaveBeenCalled();
    expect(createListingSpy).not.toHaveBeenCalled();
    expect(linkRes.body.data.listingId).toBe(targetListingId);

    const remapped = await ProductMapping.findOne({
      organizationId,
      canonicalVariantId: masterVarId,
      channelConnectionId: ebayConnection._id,
      status: MappingStatus.MAPPED,
    }).lean();
    expect(remapped).toBeTruthy();
    expect((remapped as any)?.ebayMaxDisplayQty).toBe(2);
    expect(await CanonicalProduct.findById(orphanStub._id).lean()).toBeNull();
  });

  it('enforces safetyStockDefault, preventOversell, and eBay drip-feed maxDisplayQty + auto-refill without affecting Shopify', async () => {
    vi.restoreAllMocks();
    const sku = 'DRIP-FEED-3YM';
    const listingId = '227688776655';

    // Configure organization settings: hold back 2 units, prevent oversell, enable autoSyncInventory
    await Organization.findByIdAndUpdate(organizationId, {
      $set: {
        settings: {
          safetyStockDefault: 2,
          preventOversell: true,
          autoSyncInventory: true,
          autoSyncPrices: true,
        },
      },
    });

    const prodRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Drip-Feed Protected Ink',
        masterSku: sku,
        defaultCostPrice: 12,
        defaultProfit: 3,
        defaultRetailPrice: 15,
        variants: [
          {
            sku,
            title: 'Default',
            costPrice: 12,
            profit: 3,
            retailPrice: 15,
            initialStock: 10,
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
      externalProductId: listingId,
      externalListingId: listingId,
      externalVariantId: sku,
      title: 'Drip-Feed Protected Ink',
      sku,
      price: 17.25,
      inventoryQuantity: 2,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    const mapping = await ProductMapping.create({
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
      token: 'mock-ebay-token-drip',
      isSandbox: false,
    });
    const pushedQuantities: number[] = [];
    vi.spyOn(EbayService, 'updatePriceAndInventory').mockImplementation(async (_h, _t, params: any) => {
      pushedQuantities.push(params.quantity);
      return { success: true, listingId };
    });

    // 1) Sync with warehouse=10, safetyBuffer=2 (Safe Max=8), requested=10, drip-feed cap=2 -> pushes 2!
    const dripSyncRes = await request(app)
      .post(`/api/v1/inventory/${varId}/sync-channels`)
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        channels: [
          {
            channelConnectionId: ebayConnection._id.toString(),
            stock: 10,
            maxDisplayQty: 2,
            costPrice: 12,
            profit: 3,
            basePrice: 15,
            shippingCharge: 0,
            markupPercent: 15,
          },
        ],
      });
    expect(dripSyncRes.status).toBe(200);
    expect(dripSyncRes.body.data.results[0].status).toBe('SYNCED');
    expect(dripSyncRes.body.data.results[0].stock).toBe(2);
    expect(dripSyncRes.body.data.results[0].clampedByDripFeed).toBe(true);
    expect(dripSyncRes.body.data.results[0].safetyBufferApplied).toBe(2);
    expect(pushedQuantities[pushedQuantities.length - 1]).toBe(2);

    // 2) Simulate an eBay sale dropping live qty from 2 -> 1 -> reconcile deducts 1 from warehouse (10->9) and refills eBay back to 2!
    const freshMapping = await ProductMapping.findById(mapping._id);
    const freshChProd = await ChannelProduct.findById(chProd._id);
    const orgDoc = await Organization.findById(organizationId).select('settings').lean();

    const saleRec = await reconcileEbayDripFeedSale({
      organizationId,
      mapping: freshMapping,
      chProd: freshChProd,
      conn: ebayConnection,
      liveEbayQty: 1,
      orgSettings: (orgDoc as any)?.settings,
    });
    expect(saleRec.soldDelta).toBe(1);
    expect(saleRec.refilledQty).toBe(2);

    await propagateEbayStockForVariant({
      organizationId,
      canonicalVariantId: varId,
      reason: 'test eBay drip-feed sale refill',
    });

    const updatedInv = await InventoryItem.findOne({ organizationId, canonicalVariantId: varId }).lean();
    expect(updatedInv?.trackedStock).toBe(9);
    expect(pushedQuantities[pushedQuantities.length - 1]).toBe(2);

    // 3) Simulate remaining warehouse dropping to 3 (3 - 2 safety = 1 safe max < drip-feed cap 2) -> oversell clamping pushes 1!
    await InventoryItem.findOneAndUpdate(
      { organizationId, canonicalVariantId: varId },
      { $set: { trackedStock: 3, reservedStock: 0, availableToAllocate: 3 } }
    );
    await propagateEbayStockForVariant({
      organizationId,
      canonicalVariantId: varId,
      reason: 'low stock oversell protection test',
    });
    expect(pushedQuantities[pushedQuantities.length - 1]).toBe(1);
  });

  it('blocks unverified REST inventory/offers when Trading API fails, preserves multi-variations, and removes non-listed eBay-imported products on sync/import', async () => {
    vi.restoreAllMocks();
    const unlistedSku = 'SKU-KLH009';
    const deadMultiVarSku = 'EBAY-227681449617-VAR-1';
    const liveSingleSku = 'LC3213VAL';
    const liveSingleId = '227681612411';
    const liveMultiId = '227681610415';

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-strict',
      isSandbox: false,
    });

    // Plant previously imported eBay products that are no longer listed on Seller Hub (SKU-KLH009 & EBAY-227681449617-VAR-1)
    const deadRestProd = await CanonicalProduct.create({
      organizationId,
      title: 'Story Book',
      masterSku: unlistedSku,
      brand: 'eBay',
      totalVariants: 1,
    });
    const deadRestVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: deadRestProd._id,
      sku: unlistedSku,
      title: 'Story Book',
      costPrice: 55.54,
      retailPrice: 55.54,
    });
    const deadRestCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '999000111222',
      externalListingId: '999000111222',
      externalVariantId: unlistedSku,
      title: 'Story Book',
      sku: unlistedSku,
      price: 55.54,
      inventoryQuantity: 100,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    await ProductMapping.create({
      organizationId,
      canonicalProductId: deadRestProd._id,
      canonicalVariantId: deadRestVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: deadRestCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    const deadMultiProd = await CanonicalProduct.create({
      organizationId,
      title: 'Ended MultiVar Item',
      masterSku: deadMultiVarSku,
      brand: 'eBay',
      totalVariants: 1,
    });
    const deadMultiVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: deadMultiProd._id,
      sku: deadMultiVarSku,
      title: 'Ended MultiVar Item',
      costPrice: 24.66,
      retailPrice: 24.66,
    });
    const deadMultiCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227681449617',
      externalListingId: '227681449617',
      externalVariantId: deadMultiVarSku,
      title: 'Ended MultiVar Item',
      sku: deadMultiVarSku,
      price: 24.66,
      inventoryQuantity: 10,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    await ProductMapping.create({
      organizationId,
      canonicalProductId: deadMultiProd._id,
      canonicalVariantId: deadMultiVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: deadMultiCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    // Also create a user's own Master Catalog product (0 Mapped, non-eBay brand) that must NEVER be deleted
    const merchantRes = await request(app)
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        title: 'Merchant Owned Local Keyboard',
        masterSku: 'OWN-KB-001',
        brand: 'Logitech',
        defaultCostPrice: 40,
        defaultRetailPrice: 60,
        variants: [{ sku: 'OWN-KB-001', title: 'Default', costPrice: 40, retailPrice: 60, initialStock: 5 }],
      });
    expect(merchantRes.status).toBe(201);

    // 1. Mock REST returning SKU-KLH009 + multiVar listingId collision, while Trading API fails once -> hadError MUST be true
    vi.spyOn(EbayService, 'getClient').mockReturnValue({
      get: vi.fn().mockImplementation((url: string) => {
        if (url.startsWith('/sell/inventory/v1/inventory_item')) {
          return Promise.resolve({
            data: {
              inventoryItems: [
                { sku: unlistedSku, product: { title: 'Story Book', imageUrls: [] }, availability: { shipToLocationAvailability: { quantity: 100 } } },
              ],
              total: 1,
            },
          });
        }
        if (url.startsWith('/sell/inventory/v1/offer')) {
          return Promise.resolve({
            data: {
              offers: [
                { sku: unlistedSku, offerId: 'off-klh', status: 'PUBLISHED', listing: { listingId: '999000111222' }, pricingSummary: { price: { value: '55.54', currency: 'GBP' } } },
              ],
              total: 1,
            },
          });
        }
        return Promise.resolve({ data: {} });
      }),
    } as any);

    const tradingSpy = vi
      .spyOn(EbayService, 'fetchActiveListingsFromTradingApiWithStatus')
      .mockResolvedValueOnce({ items: [], hadError: true });

    const errCheck = await EbayService.getInventoryItemsWithStatus('api.ebay.com', 'mock-ebay-token-strict', 100, ebayConnection);
    expect(errCheck.hadError).toBe(true);

    // 2. Now Trading API succeeds cleanly with ONLY the live Seller Hub listings (including 2 variations under 1 multi-var ItemID)
    tradingSpy.mockResolvedValue({
      hadError: false,
      items: [
        {
          sku: liveSingleSku,
          title: 'Brother LC3213 VAL Ink',
          description: 'Brother LC3213 VAL Ink',
          price: 113.27,
          currency: 'GBP',
          listingId: liveSingleId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 10,
          images: [],
          aspects: {},
        },
        {
          sku: `EBAY-${liveMultiId}-VAR-1`,
          title: 'Genuine Canon PG-595 [Color=Black]',
          parentTitle: 'Genuine Canon PG-595',
          isVariation: true,
          description: 'Genuine Canon PG-595',
          price: 46.63,
          currency: 'GBP',
          listingId: liveMultiId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 44,
          images: [],
          aspects: {},
          raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'Genuine Canon PG-595' },
        },
        {
          sku: `EBAY-${liveMultiId}-VAR-2`,
          title: 'Genuine Canon PG-595 [Color=Colour]',
          parentTitle: 'Genuine Canon PG-595',
          isVariation: true,
          description: 'Genuine Canon PG-595',
          price: 59.85,
          currency: 'GBP',
          listingId: liveMultiId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 44,
          images: [],
          aspects: {},
          raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'Genuine Canon PG-595' },
        },
      ],
    });

    const importRes = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: ebayConnection._id.toString() });
    expect(importRes.status).toBe(200);

    // Non-listed eBay-imported products MUST be removed from CanonicalProduct so they do not appear in platform
    expect(await CanonicalProduct.findById(deadRestProd._id).lean()).toBeNull();
    expect(await CanonicalProduct.findById(deadMultiProd._id).lean()).toBeNull();
    // Their ENDED ChannelProduct tombstones stay preserved so REST offers never resurrect them
    expect((await ChannelProduct.findById(deadRestCp._id).lean())?.status).toBe(ChannelProductStatus.ENDED);

    // Merchant-owned Master Catalog product MUST remain safe
    expect(await CanonicalProduct.findOne({ organizationId, masterSku: 'OWN-KB-001' }).lean()).not.toBeNull();

    // Live single listing and grouped 2-variation listing MUST exist cleanly
    expect(await CanonicalProduct.findOne({ organizationId, masterSku: liveSingleSku }).lean()).not.toBeNull();
    const multiParent = await CanonicalProduct.findOne({ organizationId, masterSku: `EBAY-${liveMultiId}` }).lean();
    expect(multiParent).not.toBeNull();
    expect(multiParent?.title).toBe('Genuine Canon PG-595');
    expect(multiParent?.totalVariants).toBe(2);
  });

  it('imports distinct active eBay listings sharing SKU 6ZD17AE#LS1 separately, skips ended tombstone by listingId, and exposes Store Price + grouped variations in Products & Inventory APIs', async () => {
    vi.restoreAllMocks();
    const dupSku = '6ZD17AE#LS1';
    const endedDeadId = '227600000001';
    const liveDupIds = ['227681479392', '227679941465', '227679209374'];
    const canonMultiId = '227681672029';

    vi.spyOn(EbayService, 'getValidCredentials').mockResolvedValue({
      host: 'api.ebay.com',
      token: 'mock-ebay-token-dup-sku',
      isSandbox: false,
    });

    // Plant an OLD ended tombstone that ALSO shared SKU 6ZD17AE#LS1 (under dead listingId 227600000001)
    await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: endedDeadId,
      externalListingId: endedDeadId,
      externalVariantId: dupSku,
      title: 'Old Ended HP 305',
      sku: dupSku,
      price: 29.99,
      inventoryQuantity: 0,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });

    vi.spyOn(EbayService, 'getClient').mockReturnValue({
      get: vi.fn().mockResolvedValue({ data: { inventoryItems: [], offers: [], total: 0 } }),
    } as any);

    vi.spyOn(EbayService, 'fetchActiveListingsFromTradingApiWithStatus').mockResolvedValue({
      hadError: false,
      items: [
        {
          sku: dupSku,
          title: 'HP 305 Black & Colour Ink Cartridge For ENVY 6032',
          description: 'Listing 1',
          price: 45.53,
          currency: 'GBP',
          listingId: liveDupIds[0],
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 5,
          images: [],
          aspects: {},
        },
        {
          sku: dupSku,
          title: 'Original HP 305 Multipack Ink Cartridge 6ZD17AE For HP Envy 6030',
          description: 'Listing 2',
          price: 32.99,
          currency: 'GBP',
          listingId: liveDupIds[1],
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 11,
          images: [],
          aspects: {},
        },
        {
          sku: dupSku,
          title: 'HP 305 Black & Colour Ink Cartridge For ENVY 6032 Printer',
          description: 'Listing 3',
          price: 32.99,
          currency: 'GBP',
          listingId: liveDupIds[2],
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 11,
          images: [],
          aspects: {},
        },
        {
          sku: `EBAY-${canonMultiId}-BLACK`,
          title: 'Genuine Canon PG-595 - Black',
          parentTitle: 'Genuine Canon PG-595',
          isVariation: true,
          description: 'Canon Black',
          price: 53.27,
          currency: 'GBP',
          listingId: canonMultiId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 40,
          images: [],
          aspects: {},
          raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'Genuine Canon PG-595' },
        },
        {
          sku: `EBAY-${canonMultiId}-COLOR`,
          title: 'Genuine Canon PG-595 - Colour',
          parentTitle: 'Genuine Canon PG-595',
          isVariation: true,
          description: 'Canon Colour',
          price: 192.19,
          currency: 'GBP',
          listingId: canonMultiId,
          offerId: '',
          offerStatus: 'PUBLISHED',
          isPublished: true,
          quantity: 36,
          images: [],
          aspects: {},
          raw: { source: 'TRADING_API_VARIATION', isVariation: true, parentTitle: 'Genuine Canon PG-595' },
        },
      ],
    });

    // 1. Tombstone matcher MUST block the dead ID (227600000001) while allowing all 3 live IDs sharing 6ZD17AE#LS1
    const isTombstoned = await EbayService.getEndedTombstoneMatcher(organizationId, ebayConnection._id);
    expect(isTombstoned(dupSku, endedDeadId)).toBe(true);
    expect(isTombstoned(dupSku, liveDupIds[0])).toBe(false);
    expect(isTombstoned(dupSku, liveDupIds[1])).toBe(false);

    // 2. Import into Master Catalog
    const importRes = await request(app)
      .post('/api/v1/sync/import-to-canonical')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ channelConnectionId: ebayConnection._id.toString() });
    expect(importRes.status).toBe(200);

    // Verify all 3 separate listings sharing 6ZD17AE#LS1 appear in GET /products with displaySku === 6ZD17AE#LS1
    const productsRes = await request(app)
      .get(`/api/v1/products?channelConnectionId=${ebayConnection._id.toString()}&search=${encodeURIComponent(dupSku)}&limit=20`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(productsRes.status).toBe(200);
    const dupProducts = productsRes.body.data.filter((p: any) => (p.displaySku || p.masterSku) === dupSku);
    expect(dupProducts.length).toBe(3);
    expect(dupProducts.map((p: any) => p.primaryListingId).sort()).toEqual([...liveDupIds].sort());
    expect(dupProducts.every((p: any) => typeof p.storePrice === 'number' && p.storePrice > 0)).toBe(true);

    // Verify grouped inventory returns Canon parent with 2 variations, totalStock=76, and live storePriceMin..Max
    const invRes = await request(app)
      .get(`/api/v1/inventory?grouped=true&channelConnectionId=${ebayConnection._id.toString()}&search=Canon&limit=20`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(invRes.status).toBe(200);
    expect(invRes.body.grouped).toBe(true);
    const canonGroup = invRes.body.data.find((g: any) => String(g.masterSku) === `EBAY-${canonMultiId}`);
    expect(canonGroup).toBeTruthy();
    expect(canonGroup.variants.length).toBe(2);
    expect(canonGroup.trackedStock).toBe(76);
    expect(canonGroup.storePriceMin).toBe(53.27);
    expect(canonGroup.storePriceMax).toBe(192.19);
  });

  it('prevents variation SKU collisions on long/prefixed titles, cleans variation titles & HTML entities, caps coverage at 100%, and self-heals Settings/Teams', async () => {
    vi.restoreAllMocks();

    // 1. Collision-free buildStableVariationSku when >28 chars or empty specifics with parent-prefixed VariationTitle
    const parentTitle = 'Genuine Canon PG-595 PG-595XL Black &amp;amp; CL-586 CL-586XL Colour Ink Cartridges LO';
    const skuA = buildStableVariationSku({
      parentSku: 'EBAY-227681672029',
      variationTitle: `${parentTitle} [PG-595XL Black + CL-586XL Colour Pack]`,
      variationSpecifics: { Cartridge: 'PG-595XL Black + CL-586XL Colour Pack of 2 Ink Cartridges' },
      index: 1,
    });
    const skuB = buildStableVariationSku({
      parentSku: 'EBAY-227681672029',
      variationTitle: `${parentTitle} [PG-595XL Black + CL-586 Colour Standard Pack]`,
      variationSpecifics: { Cartridge: 'PG-595XL Black + CL-586 Colour Standard Pack of 2 Ink Cartridges' },
      index: 2,
    });
    expect(skuA).not.toBe(skuB);
    expect(skuA).toMatch(/^EBAY-227681672029-[A-Z0-9-]+-[A-F0-9]{6}$/);
    expect(skuB).toMatch(/^EBAY-227681672029-[A-Z0-9-]+-[A-F0-9]{6}$/);

    const fallbackSku1 = buildStableVariationSku({
      parentSku: 'EBAY-227681672029',
      variationTitle: 'Genuine Canon PG-595 Ink [PG-595+CL-586]',
      variationSpecifics: {},
      index: 3,
    });
    const fallbackSku2 = buildStableVariationSku({
      parentSku: 'EBAY-227681672029',
      variationTitle: 'Genuine Canon PG-595 Ink [PG-595XL+CL-586]',
      variationSpecifics: {},
      index: 4,
    });
    expect(fallbackSku1).not.toBe(fallbackSku2);

    // 2. Clean variation title deduplication + double HTML entity decoding
    expect(decodeHtmlEntities('Black &amp;amp; Colour &#39;Original&#39;')).toBe("Black & Colour 'Original'");
    const cleanVarTitle = formatCleanVariationTitle({
      parentTitle,
      variationTitle: `${decodeHtmlEntities(parentTitle)} [PG-595+CL-586]`,
      variationSpecifics: { Pack: 'PG-595+CL-586' },
      sku: fallbackSku1,
    });
    expect(cleanVarTitle).toBe('Genuine Canon PG-595 PG-595XL Black & CL-586 CL-586XL Colour Ink Cartridges LO - PG-595+CL-586');

    // 3. Stale MAPPED mappings pointing to ENDED ChannelProducts never push coverage > 100%
    const prod = await CanonicalProduct.create({
      organizationId,
      title: 'Coverage Test Product',
      masterSku: 'COV-FLOAT-01',
      defaultCostPrice: 62.83000183105469,
      defaultProfit: 0,
      defaultRetailPrice: 62.83000183105469,
    });
    const covVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: prod._id,
      sku: 'COV-FLOAT-01',
      title: 'Coverage Test Product',
      costPrice: 62.83000183105469,
      profit: 0,
      retailPrice: 62.83000183105469,
    });
    await InventoryItem.create({
      organizationId,
      canonicalVariantId: covVar._id,
      sku: 'COV-FLOAT-01',
      trackedStock: 5,
      availableToAllocate: 5,
    });
    const deadCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '999000111222',
      externalVariantId: 'COV-FLOAT-01',
      sku: 'COV-FLOAT-01',
      title: 'Ended Coverage Item',
      price: 38.599998474121094,
      inventoryQuantity: 0,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });
    await ProductMapping.create({
      organizationId,
      canonicalProductId: prod._id,
      canonicalVariantId: covVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: deadCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
    });

    const [countsRes, dashRes, chListRes, prodListRes, invListRes] = await Promise.all([
      request(app).get('/api/v1/products/summary-counts').set('Authorization', `Bearer ${authToken}`),
      request(app).get('/api/v1/dashboard/metrics').set('Authorization', `Bearer ${authToken}`),
      request(app).get('/api/v1/channels').set('Authorization', `Bearer ${authToken}`),
      request(app).get('/api/v1/products?search=COV-FLOAT-01').set('Authorization', `Bearer ${authToken}`),
      request(app).get('/api/v1/inventory?search=COV-FLOAT-01').set('Authorization', `Bearer ${authToken}`),
    ]);

    expect(countsRes.status).toBe(200);
    expect(countsRes.body.data.ebay.mappedPercentage).toBeLessThanOrEqual(100);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data.catalog.mappingPercentage).toBeLessThanOrEqual(100);
    expect(chListRes.status).toBe(200);
    const ebaySummary = chListRes.body.data.find((c: any) => String(c._id) === String(ebayConnection._id));
    expect(ebaySummary.totalMapped).toBeLessThanOrEqual(ebaySummary.totalListings);

    // Float32 values are rounded to 2 decimal places
    expect(prodListRes.body.data[0].defaultCostPrice).toBe(62.83);
    expect(prodListRes.body.data[0].variants[0].costPrice).toBe(62.83);
    expect(invListRes.body.data[0].costPrice).toBe(62.83);

    // 4. Settings & Teams self-heal if Organization or Membership doc is missing for an authenticated valid user
    await Organization.deleteOne({ _id: organizationId });
    await Membership.deleteMany({ organizationId });

    const healedSettingsRes = await request(app)
      .get('/api/v1/settings')
      .set('Authorization', `Bearer ${authToken}`);
    expect(healedSettingsRes.status).toBe(200);
    expect(healedSettingsRes.body.data.name).toBeTruthy();

    const healedTeamsRes = await request(app)
      .get('/api/v1/teams')
      .set('Authorization', `Bearer ${authToken}`);
    expect(healedTeamsRes.status).toBe(200);
    expect(Array.isArray(healedTeamsRes.body.data)).toBe(true);
    expect(healedTeamsRes.body.data.length).toBeGreaterThanOrEqual(1);
    expect(healedTeamsRes.body.data[0].userId?.email).toBeTruthy();
  });

  it('disables background polling by default, permanently preserves lastPricingSnapshot on ingestion, excludes ENDED suggestions, and revises blank-SKU multi-variations via VariationSpecifics', async () => {
    vi.restoreAllMocks();

    // 1. SyncSchedulerService.start() must NOT schedule automatic polling unless ENABLE_BACKGROUND_SYNC_SCHEDULER=true
    const origFlag = process.env.ENABLE_BACKGROUND_SYNC_SCHEDULER;
    delete process.env.ENABLE_BACKGROUND_SYNC_SCHEDULER;
    SyncSchedulerService.stop();
    const intervalSpy = vi.spyOn(global, 'setInterval');
    SyncSchedulerService.start();
    expect(intervalSpy).not.toHaveBeenCalled();
    intervalSpy.mockRestore();
    if (origFlag !== undefined) process.env.ENABLE_BACKGROUND_SYNC_SCHEDULER = origFlag;

    // 2. Permanent snapshot protection (> 5 minutes old): ingestItem does NOT overwrite explicit lastPricingSnapshot
    const permSku = 'PERM-SNAP-01';
    const permListingId = '227690001111';
    const permProd = await CanonicalProduct.create({
      organizationId,
      title: 'Permanent Price Stock Test',
      masterSku: permSku,
      defaultCostPrice: 20,
      defaultProfit: 5,
      defaultRetailPrice: 25,
    });
    const permVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: permProd._id,
      sku: permSku,
      title: 'Permanent Price Stock Test',
      costPrice: 20,
      profit: 5,
      retailPrice: 25,
    });
    await InventoryItem.create({
      organizationId,
      canonicalVariantId: permVar._id,
      sku: permSku,
      trackedStock: 20,
      availableToAllocate: 20,
    });
    const permCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: permListingId,
      externalListingId: permListingId,
      externalVariantId: permSku,
      title: 'Permanent Price Stock Test',
      sku: permSku,
      price: 34.5,
      inventoryQuantity: 12,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    const tenHoursAgo = new Date(Date.now() - 10 * 3600 * 1000);
    await ProductMapping.create({
      organizationId,
      canonicalProductId: permProd._id,
      canonicalVariantId: permVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: permCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.MAPPED,
      lastPricingSnapshot: {
        costPrice: 20,
        profit: 5,
        basePrice: 25,
        shippingCharge: 0,
        markupPercent: 15,
        vatEnabled: true,
        vatRate: 20,
        finalStorePrice: 34.5,
        stock: 12,
        syncedAt: tenHoursAgo,
      },
    });

    await EbayIngestionService.ingestItem({
      organizationId,
      connection: ebayConnection,
      ebayItem: {
        sku: permSku,
        listingId: permListingId,
        title: 'Permanent Price Stock Test',
        price: 20.0,
        quantity: 99,
        offerStatus: 'PUBLISHED',
        isPublished: true,
      },
    });

    const refreshedPermCp = await ChannelProduct.findById(permCp._id).lean();
    expect(refreshedPermCp?.price).toBe(34.5);
    expect(refreshedPermCp?.inventoryQuantity).toBe(12);

    // 3. MappingsController.getSuggestions must exclude ENDED ChannelProduct tombstones
    const deadEndedCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227683249883',
      externalListingId: '227683249883',
      externalVariantId: permSku,
      title: 'Ended Duplicate Suggestion Item',
      sku: permSku,
      price: 55.87,
      inventoryQuantity: 2,
      status: ChannelProductStatus.ENDED,
      syncStatus: SyncStatus.OUT_OF_SYNC,
    });
    const sugRes = await request(app)
      .get(`/api/v1/mappings/suggestions?channelConnectionId=${ebayConnection._id.toString()}`)
      .set('Authorization', `Bearer ${authToken}`);
    expect(sugRes.status).toBe(200);
    expect(
      (sugRes.body.data || []).some((s: any) => String(s.channelProduct?._id) === String(deadEndedCp._id))
    ).toBe(false);

    // 4. Multi-variation listing without Seller Hub <SKU> falls back to ReviseFixedPriceItem using <VariationSpecifics>
    const axiosPostSpy = vi.spyOn(axios, 'post').mockImplementation(
      async (_url: string, body: any, config: any) => {
        const callName = config?.headers?.['X-EBAY-API-CALL-NAME'];
        if (callName === 'ReviseInventoryStatus') {
          return {
            data: '<ReviseInventoryStatusResponse><Ack>Failure</Ack><ErrorCode>21916585</ErrorCode><LongMessage>SKU does not exist on variation.</LongMessage></ReviseInventoryStatusResponse>',
          };
        }
        if (callName === 'ReviseFixedPriceItem') {
          expect(String(body)).toContain('<VariationSpecifics>');
          expect(String(body)).toContain('<Name>Pack</Name><Value>C13T17G14010</Value>');
          expect(String(body)).toContain('<Quantity>6</Quantity>');
          expect(String(body)).toContain('<StartPrice currencyID="GBP">49.67</StartPrice>');
          return {
            data: '<ReviseFixedPriceItemResponse><Ack>Success</Ack><ItemID>227683310232</ItemID></ReviseFixedPriceItemResponse>',
          };
        }
        return { data: '' };
      }
    );

    const varUpdateRes = await EbayService.updatePriceAndInventory('api.ebay.com', 'mock-token', {
      sku: 'EBAY-227683310232-C13T17G14010',
      listingId: '227683310232',
      quantity: 6,
      price: 49.67,
      siteId: '3',
      currency: 'GBP',
      variationSpecifics: { Pack: 'C13T17G14010' },
    });
    expect(varUpdateRes.success).toBe(true);
    expect(axiosPostSpy).toHaveBeenCalledTimes(3); // ReviseInventoryStatus(no sku), ReviseInventoryStatus(with sku), ReviseFixedPriceItem(VariationSpecifics)
  });

  it('formats multi-variation display names like eBay Seller Hub ("Key: Value; ...") without repeating the parent listing title', async () => {
    vi.restoreAllMocks();
    const { formatVariationDisplayName } = await import('../services/api/src/utils/listing-summary');
    expect(
      formatVariationDisplayName({
        parentTitle: 'Epson 406 / 406XL Umbrella Ink Cartridge For WorkForce Pro WF-3920 WF-3925 LOT',
        variationTitle: 'Epson 406 / 406XL Umbrella Ink Cartridge For WorkForce Pro WF-3920 WF-3925 LOT - Standard Capacity / Epson 406 Black – T17G1',
        variationSpecifics: {
          Capacity: 'Standard Capacity',
          'Pack Size': 'Epson 406 Black – T17G1',
        },
        sku: 'C13T17G14010',
        isMultiVariant: true,
      })
    ).toBe('Capacity: Standard Capacity; Pack Size: Epson 406 Black – T17G1');

    // Without specifics fallback, still strips parent title prefix
    expect(
      formatVariationDisplayName({
        parentTitle: 'Genuine Canon PG-595 LO',
        variationTitle: 'Genuine Canon PG-595 LO - Standard Capacity / Canon PG-595 / CL-586 Ink Multipack',
        sku: 'PG-595+CL-586',
        isMultiVariant: true,
      })
    ).toBe('Standard Capacity / Canon PG-595 / CL-586 Ink Multipack');

    // Integration check on GET /api/v1/products & GET /api/v1/inventory?grouped=true
    const pMulti = await CanonicalProduct.create({
      organizationId,
      title: 'Epson 406 / 406XL Umbrella Ink Cartridge LOT',
      masterSku: 'EBAY-227683310232-TEST',
      brand: 'eBay',
      totalVariants: 2,
    });
    const v1 = await ProductVariant.create({
      organizationId,
      canonicalProductId: pMulti._id,
      sku: 'C13T17G14010-T',
      title: 'Epson 406 / 406XL Umbrella Ink Cartridge LOT - Standard Capacity / Epson 406 Black',
      costPrice: 49.67,
      profit: 0,
      retailPrice: 49.67,
    });
    const v2 = await ProductVariant.create({
      organizationId,
      canonicalProductId: pMulti._id,
      sku: 'C13T17G24010-T',
      title: 'Epson 406 / 406XL Umbrella Ink Cartridge LOT - Standard Capacity / Epson 406 Cyan',
      costPrice: 33.79,
      profit: 0,
      retailPrice: 33.79,
    });
    await InventoryItem.create([
      { organizationId, canonicalVariantId: v1._id, sku: 'C13T17G14010-T', trackedStock: 6, availableToAllocate: 6 },
      { organizationId, canonicalVariantId: v2._id, sku: 'C13T17G24010-T', trackedStock: 6, availableToAllocate: 6 },
    ]);
    const cp1 = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227683310232-T',
      externalListingId: '227683310232-T',
      externalVariantId: 'C13T17G14010-T',
      title: v1.title,
      sku: 'C13T17G14010-T',
      price: 68.54,
      inventoryQuantity: 6,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
      rawPayload: {
        variationSpecifics: { Capacity: 'Standard Capacity', 'Pack Size': 'Epson 406 Black – T17G1' },
      },
    });
    const cp2 = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227683310232-T',
      externalListingId: '227683310232-T',
      externalVariantId: 'C13T17G24010-T',
      title: v2.title,
      sku: 'C13T17G24010-T',
      price: 46.63,
      inventoryQuantity: 6,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
      rawPayload: {
        variationSpecifics: { Capacity: 'Standard Capacity', 'Pack Size': 'Epson 406 Cyan – T17G2' },
      },
    });
    await ProductMapping.create([
      {
        organizationId,
        canonicalProductId: pMulti._id,
        canonicalVariantId: v1._id,
        channelConnectionId: ebayConnection._id,
        channelProductId: cp1._id,
        channelType: ChannelType.EBAY,
        mappingConfidence: MappingConfidence.EXACT_SKU,
        status: MappingStatus.MAPPED,
      },
      {
        organizationId,
        canonicalProductId: pMulti._id,
        canonicalVariantId: v2._id,
        channelConnectionId: ebayConnection._id,
        channelProductId: cp2._id,
        channelType: ChannelType.EBAY,
        mappingConfidence: MappingConfidence.EXACT_SKU,
        status: MappingStatus.MAPPED,
      },
    ]);

    const [pRes, iRes] = await Promise.all([
      request(app).get('/api/v1/products?search=EBAY-227683310232-TEST').set('Authorization', `Bearer ${authToken}`),
      request(app).get('/api/v1/inventory?grouped=true&search=EBAY-227683310232-TEST').set('Authorization', `Bearer ${authToken}`),
    ]);

    expect(pRes.status).toBe(200);
    expect(pRes.body.data[0].variants.map((v: any) => v.title).sort()).toEqual([
      'Capacity: Standard Capacity; Pack Size: Epson 406 Black – T17G1',
      'Capacity: Standard Capacity; Pack Size: Epson 406 Cyan – T17G2',
    ]);
    expect(iRes.status).toBe(200);
    expect(iRes.body.data[0].variants.map((v: any) => v.variantTitle).sort()).toEqual([
      'Capacity: Standard Capacity; Pack Size: Epson 406 Black – T17G1',
      'Capacity: Standard Capacity; Pack Size: Epson 406 Cyan – T17G2',
    ]);
  });

  it('re-maps auto-reconciled UNMAPPED eBay mappings when confirmed live on eBay while preserving manual unmaps', async () => {
    vi.restoreAllMocks();

    // 1. Auto-reconciled stale mapping recovers when confirmed live in Seller Hub
    const autoProd = await CanonicalProduct.create({
      organizationId,
      title: 'Auto Recover Canon Var',
      masterSku: 'PG-595+CL-586-REC',
      defaultCostPrice: 51.98,
      defaultProfit: 0,
      defaultRetailPrice: 51.98,
    });
    const autoVar = await ProductVariant.create({
      organizationId,
      canonicalProductId: autoProd._id,
      sku: 'PG-595+CL-586-REC',
      title: 'Auto Recover Canon Var',
      costPrice: 51.98,
      profit: 0,
      retailPrice: 51.98,
    });
    const autoCp = await ChannelProduct.create({
      organizationId,
      channelConnectionId: ebayConnection._id,
      channelType: ChannelType.EBAY,
      externalProductId: '227681672029',
      externalListingId: '227681672029',
      externalVariantId: 'PG-595+CL-586-REC',
      title: 'Auto Recover Canon Var',
      sku: 'PG-595+CL-586-REC',
      price: 71.74,
      inventoryQuantity: 5,
      status: ChannelProductStatus.ACTIVE,
      syncStatus: SyncStatus.SYNCED,
    });
    const autoMap = await ProductMapping.create({
      organizationId,
      canonicalProductId: autoProd._id,
      canonicalVariantId: autoVar._id,
      channelConnectionId: ebayConnection._id,
      channelProductId: autoCp._id,
      channelType: ChannelType.EBAY,
      mappingConfidence: MappingConfidence.EXACT_SKU,
      status: MappingStatus.UNMAPPED,
      unmappedReason: 'Stale mapping reconciled: listing not active on eBay',
    });

    await EbayIngestionService.ingestItem({
      organizationId,
      connection: ebayConnection,
      ebayItem: {
        sku: 'PG-595+CL-586-REC',
        listingId: '227681672029',
        title: 'Auto Recover Canon Var',
        price: 71.74,
        quantity: 5,
        offerStatus: 'PUBLISHED',
        isPublished: true,
      },
    });
    expect((await ProductMapping.findById(autoMap._id).lean())?.status).toBe(MappingStatus.MAPPED);

    // 2. Manual unmap stays UNMAPPED even when item is live on eBay
    await ChannelProduct.findByIdAndUpdate(autoCp._id, {
      $set: { 'rawPayload.unmappedAt': new Date().toISOString() },
    });
    await ProductMapping.findByIdAndUpdate(autoMap._id, {
      $set: { status: MappingStatus.UNMAPPED, unmappedReason: 'Manually unmapped by user' },
    });
    await EbayIngestionService.ingestItem({
      organizationId,
      connection: ebayConnection,
      ebayItem: {
        sku: 'PG-595+CL-586-REC',
        listingId: '227681672029',
        title: 'Auto Recover Canon Var',
        price: 71.74,
        quantity: 5,
        offerStatus: 'PUBLISHED',
        isPublished: true,
      },
    });
    expect((await ProductMapping.findById(autoMap._id).lean())?.status).toBe(MappingStatus.UNMAPPED);
  });
});

