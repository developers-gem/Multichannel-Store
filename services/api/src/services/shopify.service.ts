import axios from 'axios';
import { decryptSecret } from '../utils/crypto';
import { logger } from '../utils/logger';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ChannelProduct,
  ProductMapping,
} from '../database/models';
import {
  ProductStatus,
  ChannelType,
  ChannelProductStatus,
  SyncStatus,
  MappingConfidence,
  MappingStatus,
} from '@multichannel/shared';
import { NotificationService } from './notification.service';

export interface ShopifyCredentials {
  domain: string;
  token: string;
}

export class ShopifyService {
  private static lastInventoryErrors = new Map<string, string>();

  /**
   * Retrieve last recorded inventory update error for a store + inventory item (if any)
   */
  static getLastInventoryError(domain: string, inventoryItemId: string): string | undefined {
    return this.lastInventoryErrors.get(`${domain}:${inventoryItemId}`);
  }

  private static formatShopifyApiError(error: any): string {
    const rawErrors = error?.response?.data?.errors;
    if (typeof rawErrors === 'string' && rawErrors.trim()) return rawErrors.trim();
    if (rawErrors && typeof rawErrors === 'object') return JSON.stringify(rawErrors);
    if (typeof error?.response?.data?.message === 'string') return error.response.data.message;
    return error?.message || 'Unknown Shopify API error';
  }
  /**
   * Extract and decrypt domain and access token from a ChannelConnection
   */
  static getCredentials(connection: any): ShopifyCredentials {
    let domain = connection.config?.storeDomain || connection.config?.shopDomain || '';
    domain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (!domain.includes('.myshopify.com')) {
      domain = `${domain}.myshopify.com`;
    }

    const rawTokenEnc = connection.credentials?.accessToken || connection.credentials?.apiKey;
    if (!rawTokenEnc) {
      throw new Error(`No access token found for Shopify connection: ${connection.name || connection._id}`);
    }

    const token = decryptSecret(rawTokenEnc).trim();
    return { domain, token };
  }

  /**
   * Get an authorized axios instance for the store
   */
  static getClient(domain: string, token: string) {
    return axios.create({
      baseURL: `https://${domain}/admin/api/2024-01`,
      headers: {
        'X-Shopify-Access-Token': token,
        'Content-Type': 'application/json',
      },
      timeout: 25000,
    });
  }

  /**
   * Fetch ALL products from a Shopify store using cursor-based pagination (Link header)
   */
  static async fetchAllProducts(domain: string, token: string): Promise<any[]> {
    const client = this.getClient(domain, token);
    const allProducts: any[] = [];
    let nextUrl: string | null = '/products.json?limit=250';
    let pageCount = 0;

    while (nextUrl) {
      pageCount++;
      logger.info(`[ShopifyService] Fetching products page ${pageCount} from ${domain} (${nextUrl})`);
      const res: any = await client.get(nextUrl);
      const prods: any[] = res.data?.products || [];
      allProducts.push(...prods);

      const linkHeader: any = res.headers?.['link'] || res.headers?.['Link'];
      nextUrl = null;

      if (linkHeader && typeof linkHeader === 'string') {
        const links: string[] = linkHeader.split(',');
        for (const link of links) {
          const match: RegExpMatchArray | null = link.match(/<([^>]+)>;\s*rel="([^"]+)"/);
          if (match && match[2] === 'next') {
            nextUrl = match[1];
            break;
          }
        }
      }
    }

    logger.info(`[ShopifyService] Finished pagination for ${domain}. Fetched ${allProducts.length} total products across ${pageCount} pages.`);
    return allProducts;
  }


  /**
   * Retrieve location ID with fallback strategies
   */
  static async getLocationId(domain: string, token: string, inventoryItemId?: string): Promise<string | null> {
    const client = this.getClient(domain, token);
    const locErrKey = `${domain}:loc:${inventoryItemId || ''}`;
    this.lastInventoryErrors.delete(locErrKey);

    // Strategy 1: If inventoryItemId is provided, check its existing inventory levels
    if (inventoryItemId) {
      try {
        const invRes = await client.get(`/inventory_levels.json?inventory_item_ids=${inventoryItemId}`);
        const levels = invRes.data?.inventory_levels;
        if (levels && levels.length > 0 && levels[0].location_id) {
          return String(levels[0].location_id);
        }
      } catch (e: any) {
        const errMsg = this.formatShopifyApiError(e);
        this.lastInventoryErrors.set(locErrKey, errMsg);
        logger.debug(`Could not get location from inventory_item ${inventoryItemId}: ${errMsg}`);
      }
    }

    // Strategy 2: Query /locations.json (requires read_locations scope)
    try {
      const locRes = await client.get('/locations.json');
      const locations = locRes.data?.locations || [];
      const primary = locations.find((l: any) => l.active) || locations[0];
      if (primary?.id) {
        this.lastInventoryErrors.delete(locErrKey);
        return String(primary.id);
      }
    } catch (e: any) {
      const errMsg = this.formatShopifyApiError(e);
      this.lastInventoryErrors.set(locErrKey, errMsg);
      logger.debug(`Could not fetch locations from /locations.json: ${errMsg}`);
    }

    return null;
  }

  /**
   * Fetch inventory_item_id for a Shopify variant if missing from stored rawPayload
   */
  static async getVariantInventoryItemId(domain: string, token: string, variantId: string): Promise<string | null> {
    try {
      const client = this.getClient(domain, token);
      const res = await client.get(`/variants/${variantId}.json`);
      const invItemId = res.data?.variant?.inventory_item_id;
      return invItemId ? String(invItemId) : null;
    } catch (error: any) {
      logger.debug(`Could not fetch inventory_item_id for Shopify variant ${variantId}: ${error.message}`);
      return null;
    }
  }

  /**
   * Set inventory quantity for an inventory item on Shopify
   */
  static async setInventoryLevel(
    domain: string,
    token: string,
    inventoryItemId: string,
    quantity: number,
    cachedLocationId?: string
  ): Promise<boolean> {
    const errKey = `${domain}:${inventoryItemId}`;
    this.lastInventoryErrors.delete(errKey);
    const available = Math.max(0, Math.floor(quantity));

    try {
      const client = this.getClient(domain, token);
      const locationId = cachedLocationId || (await this.getLocationId(domain, token, inventoryItemId));

      if (!locationId) {
        const locErr =
          this.lastInventoryErrors.get(`${domain}:loc:${inventoryItemId}`) ||
          'No location ID found for store (check read_locations / read_inventory permissions)';
        this.lastInventoryErrors.set(errKey, locErr);
        logger.warn(`Cannot set Shopify inventory on ${domain}: ${locErr}`);
        return false;
      }

      const postSetLevel = () =>
        client.post('/inventory_levels/set.json', {
          location_id: locationId,
          inventory_item_id: inventoryItemId,
          available,
        });

      try {
        await postSetLevel();
      } catch (setErr: any) {
        const errMsg = this.formatShopifyApiError(setErr);
        const lower = errMsg.toLowerCase();
        const status = setErr?.response?.status;

        // Auto-enable inventory tracking on the Shopify inventory item if disabled (422)
        if (status === 422 && (lower.includes('tracking') || lower.includes('tracked'))) {
          await client.put(`/inventory_items/${inventoryItemId}.json`, {
            inventory_item: { id: inventoryItemId, tracked: true },
          });
          await postSetLevel();
        }
        // Auto-connect inventory item to the location if not yet stocked there (404/422)
        else if (
          (status === 404 || status === 422) &&
          (lower.includes('inventory level') || lower.includes('location') || lower.includes('not found'))
        ) {
          await client.post('/inventory_levels/connect.json', {
            location_id: locationId,
            inventory_item_id: inventoryItemId,
          });
          await postSetLevel();
        } else {
          throw setErr;
        }
      }

      logger.info(`Updated Shopify inventory for item ${inventoryItemId} on ${domain} to ${quantity}`);
      return true;
    } catch (error: any) {
      const errMsg = this.formatShopifyApiError(error);
      this.lastInventoryErrors.set(errKey, errMsg);
      logger.error(`Failed to set Shopify inventory for item ${inventoryItemId}: ${errMsg}`);
      return false;
    }
  }

  /**
   * Update price for a variant on Shopify
   */
  static async updateVariantPrice(
    domain: string,
    token: string,
    variantId: string,
    price: number
  ): Promise<boolean> {
    try {
      const client = this.getClient(domain, token);
      await client.put(`/variants/${variantId}.json`, {
        variant: {
          id: variantId,
          price: price.toFixed(2),
        },
      });

      logger.info(`Updated Shopify price for variant ${variantId} on ${domain} to $${price}`);
      return true;
    } catch (error: any) {
      logger.error(`Failed to update Shopify variant price ${variantId}: ${error.response?.data?.errors || error.message}`);
      return false;
    }
  }

  /**
   * Update an existing product on Shopify
   */
  static async updateProduct(
    domain: string,
    token: string,
    shopifyProductId: string,
    product: {
      title?: string;
      description?: string;
      brand?: string;
      category?: string;
      tags?: string[];
      images?: string[];
    }
  ): Promise<any> {
    const client = this.getClient(domain, token);
    const payload: any = {
      product: {
        id: shopifyProductId,
        ...(product.title ? { title: product.title } : {}),
        ...(product.description !== undefined ? { body_html: product.description } : {}),
        ...(product.brand ? { vendor: product.brand } : {}),
        ...(product.category ? { product_type: product.category } : {}),
        ...(product.tags ? { tags: product.tags.join(', ') } : {}),
      },
    };
    if (product.images && product.images.length > 0) {
      payload.product.images = product.images.map((src) => ({ src }));
    }
    const res = await client.put(`/products/${shopifyProductId}.json`, payload);
    return res.data?.product;
  }

  /**
   * Push and publish a new canonical product to Shopify
   */
  static async publishProduct(
    domain: string,
    token: string,
    product: {
      title: string;
      description?: string;
      brand?: string;
      category?: string;
      tags?: string[];
      images?: string[];
      variants: Array<{
        title?: string;
        sku: string;
        barcode?: string;
        retailPrice: number;
        compareAtPrice?: number;
        weight?: number;
        stockQuantity?: number;
      }>;
    }
  ): Promise<any> {
    const client = this.getClient(domain, token);

    // Format variants for Shopify REST API
    const isSingleVariant = product.variants.length === 1;
    const shopifyVariants = product.variants.map((v, idx) => {
      const optionVal =
        v.title && v.title.trim()
          ? v.title.trim()
          : isSingleVariant
          ? 'Default Title'
          : `Variant ${idx + 1}`;

      const item: any = {
        option1: optionVal,
        sku: (v.sku && v.sku.trim()) || `SKU-${Date.now()}-${idx + 1}`,
        price: typeof v.retailPrice === 'number' && !isNaN(v.retailPrice) ? v.retailPrice.toFixed(2) : '0.00',
        inventory_management: 'shopify',
      };

      if (v.barcode && v.barcode.trim()) {
        item.barcode = v.barcode.trim();
      }
      if (typeof v.compareAtPrice === 'number' && v.compareAtPrice > 0 && !isNaN(v.compareAtPrice)) {
        item.compare_at_price = v.compareAtPrice.toFixed(2);
      }
      if (typeof v.weight === 'number' && v.weight > 0 && !isNaN(v.weight)) {
        item.weight = v.weight;
      }

      return item;
    });

    const payload: any = {
      product: {
        title: product.title || 'Untitled Product',
        body_html: product.description || '',
        vendor: product.brand || '',
        product_type: product.category || '',
        tags: product.tags && product.tags.length > 0 ? product.tags.join(', ') : '',
        options: [
          {
            name: isSingleVariant ? 'Title' : 'Option',
            values: shopifyVariants.map((v) => v.option1),
          },
        ],
        variants: shopifyVariants,
      },
    };

    if (product.images && product.images.length > 0) {
      payload.product.images = product.images.map((src) => ({ src }));
    }

    logger.info(`Publishing product "${product.title}" to Shopify store ${domain}...`);
    let res: any;
    try {
      res = await client.post('/products.json', payload);
    } catch (apiErr: any) {
      const rawErrors = apiErr.response?.data?.errors;
      const errorMsg =
        typeof rawErrors === 'string'
          ? rawErrors
          : typeof rawErrors === 'object'
          ? JSON.stringify(rawErrors)
          : apiErr.response?.data?.message || apiErr.message || 'Product creation failed';
      logger.error(`Shopify product creation failed on ${domain}: ${errorMsg}`);
      throw new Error(`Shopify API error: ${errorMsg}`);
    }

    const createdProduct = res.data?.product;
    if (!createdProduct || !createdProduct.id) {
      throw new Error('Shopify returned an empty product creation response');
    }

    logger.info(`Successfully created product ${createdProduct.id} on Shopify (${createdProduct.title})`);

    // Now set initial inventory levels for each variant
    for (let i = 0; i < product.variants.length; i++) {
      const srcVariant = product.variants[i];
      const createdVariant = createdProduct.variants?.[i];

      if (
        createdVariant?.inventory_item_id &&
        typeof srcVariant.stockQuantity === 'number' &&
        srcVariant.stockQuantity > 0
      ) {
        try {
          await this.setInventoryLevel(
            domain,
            token,
            String(createdVariant.inventory_item_id),
            srcVariant.stockQuantity
          );
        } catch (invErr: any) {
          logger.warn(`Could not set initial inventory for published variant ${createdVariant.id}: ${invErr.message}`);
        }
      }
    }

    return createdProduct;
  }

  /**
   * Delete a product from Shopify store
   */
  static async deleteProduct(domain: string, token: string, shopifyProductId: string): Promise<boolean> {
    try {
      const client = this.getClient(domain, token);
      const cleanId = String(shopifyProductId).replace(/\D/g, '');
      if (!cleanId) return false;

      await client.delete(`/products/${cleanId}.json`);
      logger.info(`Successfully deleted product ${cleanId} from Shopify store ${domain}`);
      return true;
    } catch (error: any) {
      if (error.response?.status === 404) {
        logger.info(`Product ${shopifyProductId} was already deleted or not found on Shopify store ${domain}`);
        return true;
      }
      logger.error(
        `Failed to delete Shopify product ${shopifyProductId} on ${domain}: ${error.response?.data?.errors || error.message}`
      );
      return false;
    }
  }

  /**
   * Register essential webhooks on a Shopify store
   */
  static async registerWebhooks(domain: string, token: string, connectionId: string): Promise<void> {
    try {
      const client = this.getClient(domain, token);
      const apiBase = (
        process.env.SHOPIFY_WEBHOOK_BASE_URL ||
        (process.env.API_BASE_URL && process.env.API_BASE_URL.startsWith('https://')
          ? process.env.API_BASE_URL
          : 'https://omnichannel-api-m9hx.onrender.com')
      ).replace(/\/$/, '');

      // Shopify only delivers webhooks to https endpoints
      if (!apiBase.startsWith('https://')) {
        logger.warn(`Skipping Shopify webhook registration: API_BASE_URL is not HTTPS (${apiBase})`);
        return;
      }

      const webhookUrl = `${apiBase}/api/v1/webhooks/shopify/${connectionId}`;
      const topics = [
        'products/create',
        'products/update',
        'products/delete',
        'inventory_levels/update',
        'orders/create',
      ];

      // Retrieve existing webhooks to update or create
      let existingWebhooks: any[] = [];
      try {
        const whRes = await client.get('/webhooks.json');
        existingWebhooks = whRes.data?.webhooks || [];
      } catch (getErr: any) {
        logger.warn(`Could not list existing Shopify webhooks: ${getErr.message}`);
      }

      for (const topic of topics) {
        try {
          const match = existingWebhooks.find((w: any) => w.topic === topic);
          if (match) {
            if (match.address !== webhookUrl) {
              await client.put(`/webhooks/${match.id}.json`, {
                webhook: { id: match.id, address: webhookUrl },
              });
              logger.info(`Updated existing Shopify webhook [${topic}] -> ${webhookUrl}`);
            } else {
              logger.debug(`Shopify webhook [${topic}] already up-to-date at ${webhookUrl}`);
            }
          } else {
            await client.post('/webhooks.json', {
              webhook: {
                topic,
                address: webhookUrl,
                format: 'json',
              },
            });
            logger.info(`Registered Shopify webhook [${topic}] -> ${webhookUrl}`);
          }
        } catch (regErr: any) {
          if (regErr.response?.status === 422) {
            logger.debug(`Shopify webhook [${topic}] already registered.`);
          } else {
            logger.warn(
              `Could not register Shopify webhook [${topic}]: ${regErr.response?.data?.errors ? JSON.stringify(regErr.response.data.errors) : regErr.message}`
            );
          }
        }
      }
    } catch (err: any) {
      logger.warn(`Failed during Shopify webhook registration: ${err.message}`);
    }
  }

  /**
   * Ingest a product from Shopify into ChannelProduct, CanonicalProduct, ProductVariant, and ProductMapping
   */
  static async ingestShopifyProduct(params: {
    organizationId: any;
    connection: any;
    shopifyProduct: any;
  }): Promise<{ canonicalProductId: any; mappedCount: number }> {
    const { organizationId, connection, shopifyProduct } = params;
    const productId = String(shopifyProduct.id);
    const variants = Array.isArray(shopifyProduct.variants) ? shopifyProduct.variants : [];

    let mappedCount = 0;
    let canonicalProduct: any = null;

    const variantSkus = variants
      .map((v: any) => (v.sku && String(v.sku).trim().toUpperCase()) || '')
      .filter(Boolean);

    // 0. Check if this Shopify product was already mapped or tombstoned (ENDED)
    const existingChannelProducts = await ChannelProduct.find({
      organizationId,
      channelConnectionId: connection._id,
      $or: [
        { externalProductId: productId },
        { externalListingId: productId },
        ...(variants.map((v: any) => ({ externalVariantId: String(v.id) }))),
        ...(variantSkus.length > 0 ? [{ sku: { $in: variantSkus } }] : []),
      ],
    });

    if (existingChannelProducts.length > 0) {
      // Respect ENDED tombstone: never resurrect an explicitly deleted/ended listing via background ingestion
      if (existingChannelProducts.every((cp) => cp.status === ChannelProductStatus.ENDED)) {
        return { canonicalProductId: null, mappedCount: 0 };
      }

      const channelProductIds = existingChannelProducts.map((cp) => cp._id);
      const mapping = await ProductMapping.findOne({
        organizationId,
        channelProductId: { $in: channelProductIds },
      });
      if (mapping?.canonicalProductId) {
        canonicalProduct = await CanonicalProduct.findOne({
          _id: mapping.canonicalProductId,
          organizationId,
        });
      }
    }

    // Check if canonical product already exists for any variant SKU
    const primarySku = (variants[0]?.sku && variants[0].sku.trim()) || `SHOPIFY-${productId}`;
    const cleanPrimarySku = primarySku.toUpperCase();

    // 1. Try to find existing canonical product by variant SKUs if not found via mapping
    if (!canonicalProduct) {
      for (const v of variants) {
        const sku = (v.sku && v.sku.trim()) || '';
        if (sku) {
          const existingVariant = await ProductVariant.findOne({
            organizationId,
            sku: sku.toUpperCase(),
          });
          if (existingVariant) {
            canonicalProduct = await CanonicalProduct.findOne({
              _id: existingVariant.canonicalProductId,
              organizationId,
            });
            if (canonicalProduct) break;
          }
        }
      }
    }

    const rawTitle = typeof shopifyProduct.title === 'string' ? shopifyProduct.title.trim() : '';
    const safeTitle = rawTitle || cleanPrimarySku;

    if (!canonicalProduct) {
      const canonicalOr: any[] = [{ masterSku: cleanPrimarySku }];
      if (rawTitle) {
        canonicalOr.push({
          title: { $regex: `^${rawTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
        });
      }
      canonicalProduct = await CanonicalProduct.findOne({
        organizationId,
        $or: canonicalOr,
      });
    }

    // 2. Create or Update Canonical Product
    const images = (shopifyProduct.images || []).map((img: any, idx: number) => ({
      url: typeof img === 'string' ? img : img.src,
      altText: typeof img === 'object' ? img.alt : '',
      position: idx + 1,
      isPrimary: idx === 0,
    }));

    const tags = typeof shopifyProduct.tags === 'string'
      ? shopifyProduct.tags.split(',').map((t: string) => t.trim()).filter(Boolean)
      : Array.isArray(shopifyProduct.tags)
      ? shopifyProduct.tags
      : [];

    if (!canonicalProduct) {
      if (shopifyProduct.status && String(shopifyProduct.status).toLowerCase() === 'archived') {
        return { canonicalProductId: null, mappedCount: 0 };
      }
      canonicalProduct = await CanonicalProduct.create({
        organizationId,
        masterSku: cleanPrimarySku,
        title: safeTitle || 'Untitled Product',
        description: shopifyProduct.body_html || '',
        brand: shopifyProduct.vendor || '',
        category: shopifyProduct.product_type || 'General',
        tags,
        images,
        status: ProductStatus.ACTIVE,
        defaultRetailPrice: parseFloat(variants[0]?.price) || 0,
        defaultCostPrice: parseFloat(variants[0]?.price) || 0,
        defaultProfit: 0,
        totalVariants: variants.length || 1,
      });
      logger.info(`Auto-created Canonical Product "${canonicalProduct.title}" (SKU: ${cleanPrimarySku}) from Shopify`);
    } else {
      const hasOutOfSyncChannel = existingChannelProducts.some((cp: any) => cp.syncStatus === SyncStatus.OUT_OF_SYNC);
      const hasDirtyVariant = await ProductVariant.exists({
        organizationId,
        canonicalProductId: canonicalProduct._id,
        isDataChanged: true,
      });

      // Preserve existing Master Catalog product details (title, description, brand, images, base price).
      // Only backfill missing empty fields so background polling never overwrites Master Catalog data.
      if (!hasOutOfSyncChannel && !hasDirtyVariant) {
        let canonicalChanged = false;
        if ((!canonicalProduct.title || canonicalProduct.title === 'Untitled Product') && shopifyProduct.title && shopifyProduct.title.trim()) {
          canonicalProduct.title = shopifyProduct.title.trim();
          canonicalChanged = true;
        }
        if (!canonicalProduct.description && shopifyProduct.body_html) {
          canonicalProduct.description = shopifyProduct.body_html;
          canonicalChanged = true;
        }
        if (!canonicalProduct.brand && shopifyProduct.vendor) {
          canonicalProduct.brand = shopifyProduct.vendor;
          canonicalChanged = true;
        }
        if ((!canonicalProduct.category || canonicalProduct.category === 'General') && shopifyProduct.product_type) {
          canonicalProduct.category = shopifyProduct.product_type;
          canonicalChanged = true;
        }
        if ((!canonicalProduct.defaultRetailPrice || canonicalProduct.defaultRetailPrice <= 0) && variants[0]?.price) {
          canonicalProduct.defaultRetailPrice = parseFloat(variants[0].price) || 0;
          canonicalChanged = true;
        }
        if ((!canonicalProduct.images || canonicalProduct.images.length === 0) && images.length > 0) {
          canonicalProduct.images = images;
          canonicalChanged = true;
        }
        if ((!canonicalProduct.tags || canonicalProduct.tags.length === 0) && tags.length > 0) {
          canonicalProduct.tags = tags;
          canonicalChanged = true;
        }
        if (canonicalChanged) {
          await canonicalProduct.save();
        }
      }
    }

    // 3. Process each variant
    for (let idx = 0; idx < variants.length; idx++) {
      const v = variants[idx];
      const variantId = String(v.id);
      const price = parseFloat(v.price) || 0;
      const qty = typeof v.inventory_quantity === 'number' ? v.inventory_quantity : 0;
      const vSku = ((v.sku && v.sku.trim()) || `SHOPIFY-${v.id}`).toUpperCase();

      const existingChProd = existingChannelProducts.find(
        (cp: any) => String(cp.externalVariantId) === variantId || cp.sku === vSku
      );
      if (existingChProd?.status === ChannelProductStatus.ENDED) {
        continue;
      }

      let existingMapping: any = null;
      let canonicalVariant: any = null;
      if (existingChProd) {
        existingMapping = await ProductMapping.findOne({
          organizationId,
          channelProductId: existingChProd._id,
        });
        if (existingMapping?.canonicalVariantId) {
          canonicalVariant = await ProductVariant.findOne({
            _id: existingMapping.canonicalVariantId,
            organizationId,
          });
        }
      }

      if (!canonicalVariant) {
        canonicalVariant = await ProductVariant.findOne({
          organizationId,
          sku: vSku,
        });
      }

      // If still not matched and both canonical product and shopify have 1 variant, resolve to existing variant
      if (!canonicalVariant && variants.length === 1) {
        const existingVariants = await ProductVariant.find({
          organizationId,
          canonicalProductId: canonicalProduct._id,
        });
        if (existingVariants.length === 1) {
          canonicalVariant = existingVariants[0];
        }
      }

      // Respect explicit UNMAPPED status even if looked up by (canonicalVariantId, channelConnectionId) instead of channelProductId
      if (!existingMapping && canonicalVariant) {
        existingMapping = await ProductMapping.findOne({
          organizationId,
          canonicalVariantId: canonicalVariant._id,
          channelConnectionId: connection._id,
        });
      }

      if (existingMapping?.status === MappingStatus.UNMAPPED) {
        continue;
      }

      const existingInv = canonicalVariant
        ? await InventoryItem.findOne({
            organizationId,
            canonicalVariantId: canonicalVariant._id,
          })
        : null;

      const hasPendingLocalChanges = Boolean(
        canonicalVariant?.isDataChanged ||
        existingInv?.isDataChanged ||
        existingChProd?.syncStatus === SyncStatus.OUT_OF_SYNC
      );

      // Respect recent store-level pricing/stock snapshots so eventual-consistency Shopify reads do not revert recent Inventory pushes
      const priorSnap = (existingMapping as any)?.lastPricingSnapshot;
      const withinSnapGrace = Boolean(
        priorSnap?.syncedAt && Date.now() - new Date(priorSnap.syncedAt).getTime() < 5 * 60 * 1000
      );
      const effectiveChannelPrice =
        withinSnapGrace && typeof priorSnap?.finalStorePrice === 'number'
          ? priorSnap.finalStorePrice
          : price;
      const effectiveChannelQty =
        withinSnapGrace && typeof priorSnap?.stock === 'number'
          ? priorSnap.stock
          : qty;

      // Upsert ChannelProduct while preserving saved pricing metadata inside rawPayload
      const channelProd = await ChannelProduct.findOneAndUpdate(
        {
          organizationId,
          channelConnectionId: connection._id,
          externalProductId: productId,
          externalVariantId: variantId,
        },
        {
          channelType: ChannelType.SHOPIFY,
          title: `${safeTitle}${variants.length > 1 && v.title && v.title !== 'Default Title' ? ` - ${v.title}` : ''}`,
          sku: vSku,
          barcode: v.barcode || '',
          price: effectiveChannelPrice,
          inventoryQuantity: effectiveChannelQty,
          status: ChannelProductStatus.ACTIVE,
          syncStatus: hasPendingLocalChanges ? SyncStatus.OUT_OF_SYNC : SyncStatus.SYNCED,
          lastSyncedAt: new Date(),
          rawPayload: {
            ...(existingChProd?.rawPayload || {}),
            product: shopifyProduct,
            variant: v,
          },
        },
        { upsert: true, new: true }
      );

      if (!canonicalVariant) {
        canonicalVariant = await ProductVariant.create({
          organizationId,
          canonicalProductId: canonicalProduct._id,
          sku: vSku,
          title: v.title && v.title !== 'Default Title' ? v.title : canonicalProduct.title,
          barcode: v.barcode || '',
          options: [{ name: 'Title', value: v.title || 'Default Title' }],
          retailPrice: price,
          costPrice: price,
          profit: 0,
          weight: typeof v.weight === 'number' ? v.weight : 0,
        });
      } else if (!hasPendingLocalChanges) {
        // Preserve existing platform Master variant retailPrice, costPrice, profit, and shippingCharge.
        let varUpdated = false;
        if ((!canonicalVariant.retailPrice || canonicalVariant.retailPrice <= 0) && price > 0) {
          canonicalVariant.retailPrice = price;
          varUpdated = true;
        }
        if (!canonicalVariant.barcode && v.barcode) {
          canonicalVariant.barcode = v.barcode;
          varUpdated = true;
        }
        if (!canonicalVariant.title && v.title && v.title !== 'Default Title') {
          canonicalVariant.title = v.title;
          varUpdated = true;
        }
        if (varUpdated) {
          await canonicalVariant.save();
        }
      }

      // Create InventoryItem ONLY if missing; never overwrite existing platform Master trackedStock during background polling
      if (!existingInv) {
        await InventoryItem.findOneAndUpdate(
          {
            organizationId,
            canonicalVariantId: canonicalVariant._id,
          },
          {
            sku: canonicalVariant.sku,
            trackedStock: qty,
            availableToAllocate: Math.max(0, qty),
            reorderPoint: 5,
          },
          { upsert: true, new: true }
        );
      }


      // Create / update ProductMapping (skip re-mapping if explicitly UNMAPPED, and guard duplicate variant-channel mappings)
      if (existingMapping?.status === MappingStatus.UNMAPPED) {
        continue;
      }

      const conflictingVariantMapping = await ProductMapping.findOne({
        organizationId,
        canonicalVariantId: canonicalVariant._id,
        channelConnectionId: connection._id,
        status: MappingStatus.MAPPED,
        channelProductId: { $ne: channelProd._id },
      });

      if (!conflictingVariantMapping) {
        await ProductMapping.findOneAndUpdate(
          {
            organizationId,
            channelProductId: channelProd._id,
          },
          {
            canonicalProductId: canonicalProduct._id,
            canonicalVariantId: canonicalVariant._id,
            channelConnectionId: connection._id,
            channelProductId: channelProd._id,
            channelType: ChannelType.SHOPIFY,
            mappingConfidence: MappingConfidence.EXACT_SKU,
            syncPrice: true,
            syncInventory: true,
            status: MappingStatus.MAPPED,
          },
          { upsert: true, new: true }
        );

        mappedCount++;
      }
    }

    return { canonicalProductId: canonicalProduct._id, mappedCount };
  }
}
