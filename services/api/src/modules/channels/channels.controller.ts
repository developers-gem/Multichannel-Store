import { Request, Response } from 'express';
import mongoose from 'mongoose';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import { ChannelConnection, ChannelProduct, InventoryItem, ProductMapping } from '../../database/models';
import { ChannelType, ChannelStatus, ChannelProductStatus, MappingStatus, SyncStatus } from '@multichannel/shared';
import { encryptSecret, decryptSecret, redactSecrets } from '../../utils/crypto';
import { validateSafeUrl } from '../../utils/ssrf';
import { resolveMappingPricing } from '../../utils/channel-pricing';
import { logger } from '../../utils/logger';
import { EbayService } from '../../services/ebay.service';
import { ShopifyService } from '../../services/shopify.service';
import { config } from '../../config';

function resolveStoreVatSettings(
  rawVatEnabled: any,
  rawVatRate: any,
  existingConfig?: Record<string, any>
): { vatEnabled: boolean; vatRate: number } {
  const vatEnabled =
    rawVatEnabled !== undefined
      ? rawVatEnabled === true || rawVatEnabled === 'true'
      : Boolean(existingConfig?.vatEnabled);
  const candidateRate =
    rawVatRate !== undefined && rawVatRate !== '' && rawVatRate !== null
      ? Number(rawVatRate)
      : Number(existingConfig?.vatRate);
  const vatRate = vatEnabled
    ? Number.isFinite(candidateRate) && candidateRate >= 0
      ? Math.min(100, candidateRate)
      : 20
    : 0;
  return { vatEnabled, vatRate };
}

function serializeChannel(conn: any) {
  const idStr = conn._id.toString();
  const vatEnabled = Boolean(conn.config?.vatEnabled);
  const vatRate = vatEnabled && typeof conn.config?.vatRate === 'number' ? conn.config.vatRate : 0;
  const rawCap = conn.config?.ebayMaxDisplayQty;
  const ebayMaxDisplayQty =
    conn.channelType === ChannelType.EBAY && typeof rawCap === 'number' && rawCap > 0
      ? Math.floor(rawCap)
      : null;
  return {
    ...redactSecrets(conn),
    _id: idStr,
    id: idStr,
    vatEnabled,
    vatRate,
    ebayMaxDisplayQty,
  };
}

function normalizeShopifyDomain(raw: string): string | null {
  let domain = (raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!domain || domain.includes('@') || domain.includes('/') || domain.includes('?') || domain.includes('#')) {
    return null;
  }
  if (!domain.endsWith('.myshopify.com')) {
    if (domain.includes('.')) {
      return null;
    }
    domain = `${domain}.myshopify.com`;
  }
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain) ? domain : null;
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class ChannelsController {
  // GET /api/v1/channels - List all store connections with status and listing counts
  static async list(req: Request, res: Response) {
    try {
      const connections = await ChannelConnection.find({
        organizationId: req.tenantId,
      }).lean();

      const connectionIds = connections.map((c) => c._id);

      const listingCounts = await ChannelProduct.aggregate([
        { $match: { channelConnectionId: { $in: connectionIds }, status: ChannelProductStatus.ACTIVE } },
        { $group: { _id: '$channelConnectionId', totalListings: { $sum: 1 } } },
      ]);

      const productCounts = await ChannelProduct.aggregate([
        { $match: { channelConnectionId: { $in: connectionIds }, status: ChannelProductStatus.ACTIVE } },
        {
          $group: {
            _id: {
              channelConnectionId: '$channelConnectionId',
              externalProductId: '$externalProductId',
            },
          },
        },
        {
          $group: {
            _id: '$_id.channelConnectionId',
            totalProducts: { $sum: 1 },
          },
        },
      ]);

      const mappedCounts = await ProductMapping.aggregate([
        { $match: { channelConnectionId: { $in: connectionIds }, status: 'MAPPED' } },
        {
          $lookup: {
            from: 'channelproducts',
            localField: 'channelProductId',
            foreignField: '_id',
            as: 'channelProd',
          },
        },
        {
          $match: {
            'channelProd.status': ChannelProductStatus.ACTIVE,
          },
        },
        { $group: { _id: '$channelConnectionId', totalMapped: { $sum: 1 } } },
      ]);

      const data = connections.map((conn) => {
        const idStr = conn._id.toString();
        const listings =
          listingCounts.find((l) => l._id.toString() === idStr)?.totalListings || 0;
        const products =
          productCounts.find((p) => p._id.toString() === idStr)?.totalProducts || listings;
        const mapped =
          mappedCounts.find((m) => m._id.toString() === idStr)?.totalMapped || 0;

        const vatEnabled = Boolean(conn.config?.vatEnabled);
        const vatRate = vatEnabled && typeof conn.config?.vatRate === 'number' ? conn.config.vatRate : 0;
        const rawCap = conn.config?.ebayMaxDisplayQty;
        const ebayMaxDisplayQty =
          conn.channelType === ChannelType.EBAY && typeof rawCap === 'number' && rawCap > 0
            ? Math.floor(rawCap)
            : null;

        return {
          ...redactSecrets(conn),
          _id: idStr,
          id: idStr,
          vatEnabled,
          vatRate,
          ebayMaxDisplayQty,
          totalListings: listings,
          totalProducts: products,
          totalMapped: mapped,
        };
      });

      return res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list channels' },
      });
    }
  }

  // POST /api/v1/channels - Connect a new store with live credential validation
  static async create(req: Request, res: Response) {
    try {
      const { channelType, name, config = {}, credentials = {}, vatEnabled: topVatEnabled, vatRate: topVatRate } = req.body;

      if (!name || name.trim().length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Store nickname is required' },
        });
      }

      const normalizedVat = resolveStoreVatSettings(
        topVatEnabled ?? config?.vatEnabled,
        topVatRate ?? config?.vatRate
      );
      config.vatEnabled = normalizedVat.vatEnabled;
      config.vatRate = normalizedVat.vatRate;

      // Validate Shopify stores
      if (channelType === ChannelType.SHOPIFY) {
        const domain = normalizeShopifyDomain(config?.storeDomain || config?.shopDomain || '');

        if (!domain) {
          return res.status(400).json({
            success: false,
            error: {
              message: 'Invalid Shopify domain. Please enter a valid *.myshopify.com store domain.',
            },
          });
        }

        config.storeDomain = domain;
        config.shopDomain = domain;

        const token = credentials?.accessToken || credentials?.apiKey;
        if (!token || token.trim().length < 5) {
          return res.status(400).json({
            success: false,
            error: { message: 'A valid Shopify Admin Access Token is required.' },
          });
        }

        // Live handshake with Shopify Admin API
        try {
          const shopRes = await axios.get(`https://${domain}/admin/api/2024-01/shop.json`, {
            headers: {
              'X-Shopify-Access-Token': token.trim(),
              'Content-Type': 'application/json',
            },
            timeout: 8000,
          });

          if (shopRes.status === 200 && shopRes.data?.shop) {
            config.shopName = shopRes.data.shop.name;
            config.currency = shopRes.data.shop.currency;
            logger.info(`Shopify handshake verified for store ${domain} (${shopRes.data.shop.name})`);
          }
        } catch (shopErr: any) {
          const status = shopErr.response?.status;
          if (status === 401) {
            return res.status(400).json({
              success: false,
              error: {
                message: `Shopify Authentication Failed (401 Unauthorized): The Access Token is invalid for '${domain}'.`,
              },
            });
          } else if (status === 404 || shopErr.code === 'ENOTFOUND') {
            return res.status(400).json({
              success: false,
              error: {
                message: `Shopify Store '${domain}' could not be reached. Please check the spelling of your myshopify.com domain.`,
              },
            });
          } else {
            return res.status(400).json({
              success: false,
              error: {
                message: `Shopify Connection Error: ${shopErr.response?.data?.errors || shopErr.message}`,
              },
            });
          }
        }
      }

      // Validate eBay stores live with OAuth Authorization Code / Refresh Token / Access Token
      if (channelType === ChannelType.EBAY) {
        const domain = config?.storeDomain || config?.baseUrl || 'api.sandbox.ebay.com';
        const host = EbayService.resolveHost(domain);
        config.storeDomain = host;
        config.baseUrl = host;

        let workingAccessToken: string | null = null;

        // If authorization code is provided, exchange for tokens
        if (credentials?.code && typeof credentials.code === 'string' && credentials.code.trim().length > 5) {
          try {
            const tokens = await EbayService.exchangeCodeForTokens(credentials.code.trim(), host, {
              clientId: config.clientId,
              clientSecret: config.clientSecret,
              ruName: config.ruName,
            });
            credentials.accessToken = tokens.accessToken;
            credentials.refreshToken = tokens.refreshToken;
            credentials.expiresAt = new Date(Date.now() + (tokens.expiresIn || 7200) * 1000);
            credentials.tokenType = tokens.tokenType || 'User Access Token';
            delete credentials.code;
            workingAccessToken = tokens.accessToken;
          } catch (codeErr: any) {
            return res.status(400).json({
              success: false,
              error: { message: codeErr.message || 'Failed to exchange authorization code with eBay' },
            });
          }
        } else if (credentials?.refreshToken && typeof credentials.refreshToken === 'string' && credentials.refreshToken.trim().length > 5) {
          // If refresh token is provided, verify it by generating a fresh access token
          try {
            const refreshed = await EbayService.refreshAccessToken(credentials.refreshToken.trim(), host, {
              clientId: config.clientId,
              clientSecret: config.clientSecret,
            });
            credentials.accessToken = refreshed.accessToken;
            credentials.expiresAt = new Date(Date.now() + (refreshed.expiresIn || 7200) * 1000);
            if (refreshed.refreshToken) {
              credentials.refreshToken = refreshed.refreshToken;
            }
            credentials.tokenType = refreshed.tokenType || 'User Access Token';
            workingAccessToken = refreshed.accessToken;
          } catch (refreshErr: any) {
            return res.status(400).json({
              success: false,
              error: { message: `eBay Refresh Token verification failed: ${refreshErr.message}` },
            });
          }
        } else if (credentials?.accessToken || credentials?.apiKey) {
          workingAccessToken = (credentials.accessToken || credentials.apiKey).trim();
        }

        if (!workingAccessToken || workingAccessToken.length < 10) {
          return res.status(400).json({
            success: false,
            error: { message: 'A valid eBay Refresh Token, Authorization Code, or User OAuth Token is required.' },
          });
        }

        try {
          await EbayService.validateCredentials(host, workingAccessToken);
          logger.info(`eBay handshake verified for store ${name} on ${host}`);
        } catch (ebayErr: any) {
          return res.status(400).json({
            success: false,
            error: {
              message: ebayErr.message || 'eBay Authentication Failed: The provided OAuth User Token is invalid or expired.',
            },
          });
        }
      }

      // Validate Custom REST stores
      if (channelType === ChannelType.CUSTOM_STORE) {
        const baseUrl = config?.baseUrl;
        if (!baseUrl) {
          return res.status(400).json({
            success: false,
            error: { message: 'Missing base API URL in store configuration' },
          });
        }
        const ssrfCheck = await validateSafeUrl(baseUrl);
        if (!ssrfCheck.valid) {
          return res.status(400).json({
            success: false,
            error: { message: `SSRF Security Error: ${ssrfCheck.error}` },
          });
        }
      }

      // Encrypt sensitive credential fields
      const encryptedCreds: Record<string, any> = {};
      if (credentials) {
        for (const [key, val] of Object.entries(credentials)) {
          if (typeof val === 'string' && val.length > 0) {
            encryptedCreds[key] = encryptSecret(val);
          } else {
            encryptedCreds[key] = val;
          }
        }
      }

      const connection = await ChannelConnection.create({
        organizationId: req.tenantId,
        channelType,
        name,
        config: config || {},
        credentials: encryptedCreds,
        status: ChannelStatus.ACTIVE,
      });

      logger.info(`Channel connection established: ${name} (${channelType}) for tenant ${req.tenantId}`);

      if (channelType === ChannelType.SHOPIFY) {
        try {
          const { domain, token } = ShopifyService.getCredentials(connection);
          // Auto-register webhooks asynchronously
          ShopifyService.registerWebhooks(domain, token, connection._id.toString()).catch((err) =>
            logger.warn(`Could not auto-register Shopify webhooks for ${domain}: ${err.message}`)
          );

          // Initial catalog import in background
          (async () => {
            try {
              const products = await ShopifyService.fetchAllProducts(domain, token);
              for (const prod of products) {
                await ShopifyService.ingestShopifyProduct({
                  organizationId: req.tenantId,
                  connection,
                  shopifyProduct: prod,
                });
              }
              logger.info(`Initial catalog auto-import finished for ${domain}: ${products.length} products`);
            } catch (impErr: any) {
              logger.warn(`Initial catalog import failed for ${domain}: ${impErr.message}`);
            }
          })();
        } catch (initErr: any) {
          logger.warn(`Could not start Shopify background initialization: ${initErr.message}`);
        }
      }

      if (channelType === ChannelType.EBAY) {
        (async () => {
          try {
            const { syncedCount } = await EbayService.syncAllEbayProducts(connection, req.tenantId);
            logger.info(`Initial eBay catalog auto-import finished for ${name}: ${syncedCount} products`);
          } catch (impErr: any) {
            logger.warn(`Initial eBay catalog import failed for ${name}: ${impErr.message}`);
          }
        })();
      }

      const connObj = connection.toObject();
      return res.status(201).json({
        success: true,
        data: serializeChannel(connObj),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to create channel connection' },
      });
    }
  }

  // GET /api/v1/channels/:id - Get channel connection details
  static async getById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid channel ID', code: 'INVALID_ID' },
        });
      }
      const connection = await ChannelConnection.findOne({
        _id: id,
        organizationId: req.tenantId,
      }).lean();

      if (!connection) {
        return res.status(404).json({
          success: false,
          error: { message: 'Channel not found', code: 'NOT_FOUND' },
        });
      }

      return res.json({
        success: true,
        data: serializeChannel(connection),
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch channel' },
      });
    }
  }

  // PATCH /api/v1/channels/:id - Update store settings (Store VAT, name) and recalculate mapped channel prices
  static async updateSettings(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid channel ID', code: 'INVALID_ID' },
        });
      }

      const connection = await ChannelConnection.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!connection) {
        return res.status(404).json({
          success: false,
          error: { message: 'Channel not found', code: 'NOT_FOUND' },
        });
      }

      const { name, vatEnabled: rawVatEnabled, vatRate: rawVatRate, ebayMaxDisplayQty: rawMaxCap, config: extraConfig, recalculatePrices = true } = req.body;

      if (typeof name === 'string' && name.trim()) {
        connection.name = name.trim();
      }

      const prevVatEnabled = Boolean(connection.config?.vatEnabled);
      const prevVatRate = prevVatEnabled ? Number(connection.config?.vatRate ?? 0) : 0;

      const mergedConfig = {
        ...(connection.config || {}),
        ...(extraConfig && typeof extraConfig === 'object' ? extraConfig : {}),
      };

      const { vatEnabled, vatRate } = resolveStoreVatSettings(
        rawVatEnabled ?? extraConfig?.vatEnabled,
        rawVatRate ?? extraConfig?.vatRate,
        connection.config
      );

      mergedConfig.vatEnabled = vatEnabled;
      mergedConfig.vatRate = vatRate;
      if (connection.channelType === ChannelType.EBAY && rawMaxCap !== undefined) {
        mergedConfig.ebayMaxDisplayQty =
          rawMaxCap === null || Number(rawMaxCap) <= 0 ? null : Math.floor(Number(rawMaxCap));
      }
      connection.config = mergedConfig;
      connection.markModified('config');
      await connection.save();

      const vatChanged = prevVatEnabled !== vatEnabled || prevVatRate !== vatRate;
      let totalMapped = 0;
      let updatedCount = 0;
      let failedCount = 0;
      const failures: Array<{ sku: string; error: string }> = [];

      if (recalculatePrices && (vatChanged || rawVatEnabled !== undefined || rawVatRate !== undefined)) {
        const mappings = await ProductMapping.find({
          organizationId: req.tenantId,
          channelConnectionId: connection._id,
          status: MappingStatus.MAPPED,
        })
          .populate('canonicalProductId')
          .populate('canonicalVariantId')
          .populate('channelProductId');

        let shopifyCreds: { domain: string; token: string } | null = null;
        let ebayCreds: { host: string; token: string; marketplaceId: string; currency: string; siteId: string } | null = null;

        if (connection.status === ChannelStatus.ACTIVE && mappings.length > 0) {
          try {
            if (connection.channelType === ChannelType.SHOPIFY) {
              shopifyCreds = ShopifyService.getCredentials(connection);
            } else if (connection.channelType === ChannelType.EBAY) {
              const { host, token } = await EbayService.getValidCredentials(connection);
              const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(connection);
              ebayCreds = { host, token, marketplaceId, currency, siteId };
            }
          } catch (credErr: any) {
            logger.warn(`[Store VAT Recalculate] Could not initialize credentials for ${connection.name}: ${credErr.message}`);
          }
        }

        for (const m of mappings) {
          const chProd: any = m.channelProductId;
          const variant: any = m.canonicalVariantId;
          const product: any = m.canonicalProductId;
          if (!chProd || chProd.status === ChannelProductStatus.ENDED) continue;

          totalMapped++;
          const { pricing, feePercent, finalPrice } = resolveMappingPricing({
            mapping: m,
            product,
            variant,
            connection,
            channelType: connection.channelType,
            defaultMarkupPercent: typeof connection.config?.markupPercent === 'number' ? connection.config.markupPercent : undefined,
          });

          const skuLabel = chProd.sku || variant?.sku || product?.masterSku || String(chProd._id);
          let pushedOk = true;
          let errMsg = '';

          if (connection.channelType === ChannelType.SHOPIFY && shopifyCreds && chProd.externalVariantId) {
            try {
              const ok = await ShopifyService.updateVariantPrice(
                shopifyCreds.domain,
                shopifyCreds.token,
                chProd.externalVariantId,
                finalPrice
              );
              if (!ok) {
                pushedOk = false;
                errMsg = 'Shopify variant price update failed';
              }
            } catch (err: any) {
              pushedOk = false;
              errMsg = err.message || 'Shopify push failed';
            }
          } else if (connection.channelType === ChannelType.EBAY && ebayCreds && skuLabel) {
            try {
              const existingListingId =
                chProd.externalListingId ||
                (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
              const ebayRes = await EbayService.updatePriceAndInventory(ebayCreds.host, ebayCreds.token, {
                sku: skuLabel,
                listingId: existingListingId,
                price: finalPrice,
                marketplaceId: ebayCreds.marketplaceId,
                currency: ebayCreds.currency,
                siteId: ebayCreds.siteId,
              });
              if (!ebayRes.success) {
                pushedOk = false;
                errMsg = ebayRes.error || 'eBay price update failed';
              }
            } catch (err: any) {
              pushedOk = false;
              errMsg = err.message || 'eBay push failed';
            }
          }

          if (pushedOk) {
            const invItem = variant?._id
              ? await InventoryItem.findOne({ organizationId: req.tenantId, canonicalVariantId: variant._id }).lean()
              : null;
            const currentStock = invItem?.availableToAllocate ?? chProd.inventoryQuantity ?? m.lastPricingSnapshot?.stock ?? 0;

            chProd.price = finalPrice;
            chProd.syncStatus = SyncStatus.SYNCED;
            chProd.lastSyncedAt = new Date();
            chProd.rawPayload = {
              ...(chProd.rawPayload || {}),
              vatEnabled: pricing.vatEnabled,
              vatRate: pricing.vatRate,
              shippingCharge: pricing.shippingCharge,
              markupPercent: feePercent,
            };
            await chProd.save();

            m.lastPricingSnapshot = {
              costPrice: pricing.costPrice,
              profit: pricing.profit,
              basePrice: pricing.basePrice,
              shippingCharge: pricing.shippingCharge,
              markupPercent: feePercent,
              vatEnabled: pricing.vatEnabled,
              vatRate: pricing.vatRate,
              finalStorePrice: finalPrice,
              stock: currentStock,
              syncedAt: new Date(),
            };
            await m.save();
            updatedCount++;
          } else {
            chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
            await chProd.save();
            failedCount++;
            failures.push({ sku: skuLabel, error: errMsg });
          }
        }
      }

      return res.json({
        success: true,
        data: {
          ...serializeChannel(connection.toObject()),
          priceRecalculation: {
            totalMapped,
            updatedCount,
            failedCount,
            failures,
          },
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to update channel settings' },
      });
    }
  }

  // POST /api/v1/channels/:id/test - Test connection health with live provider ping
  static async testConnection(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid channel ID', code: 'INVALID_ID' },
        });
      }
      const connection = await ChannelConnection.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!connection) {
        return res.status(404).json({
          success: false,
          error: { message: 'Channel not found', code: 'NOT_FOUND' },
        });
      }

      const channelType = connection.channelType;
      let isHealthy = true;
      let message = 'Connection verified successfully';

      if (channelType === ChannelType.SHOPIFY) {
        let domain = connection.config?.storeDomain || connection.config?.shopDomain || '';
        domain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '');
        if (!domain.includes('.myshopify.com')) {
          domain = `${domain}.myshopify.com`;
        }

        const rawTokenEnc = connection.credentials?.accessToken || connection.credentials?.apiKey;
        const token = rawTokenEnc ? decryptSecret(rawTokenEnc) : null;

        if (!token) {
          isHealthy = false;
          message = 'No Shopify access token configured';
        } else {
          try {
            const shopRes = await axios.get(`https://${domain}/admin/api/2024-01/shop.json`, {
              headers: {
                'X-Shopify-Access-Token': token.trim(),
                'Content-Type': 'application/json',
              },
              timeout: 8000,
            });

            if (shopRes.status === 200 && shopRes.data?.shop) {
              isHealthy = true;
              message = `Connected to: ${shopRes.data.shop.name} (${shopRes.data.shop.myshopify_domain})`;
            } else {
              isHealthy = false;
              message = 'Shopify returned an unexpected status code';
            }
          } catch (shopErr: any) {
            isHealthy = false;
            const status = shopErr.response?.status;
            if (status === 401) {
              message = `Authentication Failed (401 Unauthorized): Invalid Access Token for '${domain}'`;
            } else if (status === 404 || shopErr.code === 'ENOTFOUND') {
              message = `Shopify Store '${domain}' not found`;
            } else {
              message = `Shopify Error: ${shopErr.response?.data?.errors || shopErr.message}`;
            }
          }
        }
      } else if (channelType === ChannelType.EBAY) {
        try {
          const { host, token } = await EbayService.getValidCredentials(connection);
          await EbayService.validateCredentials(host, token);
          isHealthy = true;
          message = `Connected & verified with eBay API (${host})`;
        } catch (ebayErr: any) {
          isHealthy = false;
          message = ebayErr.message || 'eBay token is invalid or expired';
        }
      } else if (channelType === ChannelType.CUSTOM_STORE) {
        const baseUrl = connection.config?.baseUrl;
        if (!baseUrl) {
          isHealthy = false;
          message = 'Missing base API URL in store configuration';
        } else {
          const ssrfCheck = await validateSafeUrl(baseUrl);
          if (!ssrfCheck.valid) {
            isHealthy = false;
            message = `SSRF Security Check Failed: ${ssrfCheck.error}`;
          }
        }
      }

      connection.status = isHealthy ? ChannelStatus.ACTIVE : ChannelStatus.ERROR;
      connection.lastSyncAt = new Date();
      await connection.save();

      return res.json({
        success: true,
        data: {
          healthy: isHealthy,
          status: connection.status,
          message,
          lastChecked: connection.lastSyncAt,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to test connection' },
      });
    }
  }

  // DELETE /api/v1/channels/:id - Disconnect store and clean mappings safely
  static async delete(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid channel ID', code: 'INVALID_ID' },
        });
      }

      const connection = await ChannelConnection.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!connection) {
        return res.status(404).json({
          success: false,
          error: { message: 'Channel not found', code: 'NOT_FOUND' },
        });
      }

      // Mark connection disconnected
      connection.status = ChannelStatus.DISCONNECTED;
      await connection.save();

      // Safely delete mappings & channel listings associated with this channel
      await Promise.all([
        ProductMapping.deleteMany({
          organizationId: req.tenantId,
          channelConnectionId: connection._id,
        }),
        ChannelProduct.deleteMany({
          organizationId: req.tenantId,
          channelConnectionId: connection._id,
        }),
      ]);

      // Remove channel connection document
      await ChannelConnection.findByIdAndDelete(connection._id);

      logger.info(`Channel ${id} disconnected and purged for tenant ${req.tenantId}`);

      return res.json({
        success: true,
        data: { message: 'Channel disconnected and mappings safely cleared' },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to delete channel' },
      });
    }
  }

  // GET /api/v1/channels/ebay/auth-url - Generate eBay Consent Screen URL
  static async getEbayAuthUrl(req: Request, res: Response) {
    try {
      const name = (req.query.name as string) || 'eBay Store';
      const environment = ((req.query.environment as string) || 'SANDBOX').toUpperCase();
      const host = environment === 'PRODUCTION' ? 'api.ebay.com' : 'api.sandbox.ebay.com';
      const vatConfig = resolveStoreVatSettings(req.query.vatEnabled, req.query.vatRate);

      const statePayload = {
        organizationId: req.tenantId,
        userId: (req as any).user?.userId || (req as any).user?._id || (req as any).user?.id,
        name,
        environment,
        vatEnabled: vatConfig.vatEnabled,
        vatRate: vatConfig.vatRate,
      };

      const stateToken = jwt.sign(statePayload, config.jwt.secret, { expiresIn: '30m' });

      const authUrl = EbayService.generateConsentUrl({
        hostOrEnv: host,
        state: stateToken,
      });

      return res.json({
        success: true,
        data: {
          url: authUrl,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to generate eBay authorization URL' },
      });
    }
  }

  // Helper to render HTML with popup postMessage or direct redirect
  private static renderEbayCallbackHtml(res: Response, success: boolean, message?: string) {
    const targetUrl = success
      ? `${config.webBaseUrl}/channels?ebay_connected=true`
      : `${config.webBaseUrl}/channels?ebay_error=${encodeURIComponent(message || 'Authorization failed')}`;
    const eventType = success ? 'EBAY_AUTH_SUCCESS' : 'EBAY_AUTH_ERROR';

    const safeMessage = escapeHtml(message || '');
    const safeTargetUrl = escapeHtml(targetUrl);

    return res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>eBay Authorization</title>
  <meta http-equiv="refresh" content="2;url=${safeTargetUrl}">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; padding: 32px; border-radius: 16px; text-align: center; max-width: 420px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
    h2 { margin-top: 0; color: ${success ? '#34d399' : '#f87171'}; font-size: 20px; }
    p { font-size: 14px; color: #94a3b8; line-height: 1.5; }
    .btn { display: inline-block; margin-top: 16px; padding: 8px 16px; background: #2563eb; color: #fff; text-decoration: none; border-radius: 8px; font-size: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${success ? '✓ Authorization Successful!' : '✕ Authorization Failed'}</h2>
    <p>${success ? 'Your eBay store has been successfully connected to the platform. This window will close automatically...' : (safeMessage || 'Authorization was cancelled or encountered an error.')}</p>
    <a href="${safeTargetUrl}" class="btn">Return to Platform</a>
  </div>
  <script>
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: '${eventType}', success: ${success}, error: ${JSON.stringify(message || '')} }, '*');
        setTimeout(function() { window.close(); }, 800);
      } else {
        setTimeout(function() { window.location.href = ${JSON.stringify(targetUrl)}; }, 1200);
      }
    } catch (e) {
      setTimeout(function() { window.location.href = ${JSON.stringify(targetUrl)}; }, 1200);
    }
  </script>
</body>
</html>`);
  }

  // GET /api/v1/channels/ebay/callback - Public OAuth redirect handler from eBay
  static async handleEbayCallback(req: Request, res: Response) {
    const { code, state, error, error_description } = req.query;

    if (error || error_description) {
      const errMsg = (error_description || error || 'Authorization was cancelled') as string;
      logger.warn(`[eBay OAuth Callback] Error returned by eBay: ${errMsg}`);
      return ChannelsController.renderEbayCallbackHtml(res, false, errMsg);
    }

    if (!code || !state) {
      return ChannelsController.renderEbayCallbackHtml(res, false, 'Missing authorization code or state parameter');
    }

    let decodedState: any;
    try {
      decodedState = jwt.verify(state as string, config.jwt.secret);
    } catch (err: any) {
      logger.error(`[eBay OAuth Callback] Invalid state verification: ${err.message}`);
      return ChannelsController.renderEbayCallbackHtml(res, false, 'OAuth session expired or invalid state token');
    }

    try {
      const host = decodedState.environment === 'PRODUCTION' ? 'api.ebay.com' : 'api.sandbox.ebay.com';
      const cleanCode = EbayService.extractAuthCode(code as string);
      const tokens = await EbayService.exchangeCodeForTokens(cleanCode, host);

      await EbayService.validateCredentials(host, tokens.accessToken);

      const expiresAt = new Date(Date.now() + (tokens.expiresIn || 7200) * 1000);
      const encryptedCreds: Record<string, any> = {
        accessToken: encryptSecret(tokens.accessToken),
        refreshToken: encryptSecret(tokens.refreshToken),
        expiresAt,
        tokenType: tokens.tokenType || 'User Access Token',
      };

      const existing = decodedState.name
        ? await ChannelConnection.findOne({
            organizationId: decodedState.organizationId,
            channelType: ChannelType.EBAY,
            name: decodedState.name,
          })
        : null;

      const cbVat = resolveStoreVatSettings(decodedState?.vatEnabled, decodedState?.vatRate, existing?.config);
      if (existing) {
        existing.name = decodedState.name || existing.name;
        existing.config = {
          ...(existing.config || {}),
          storeDomain: host,
          baseUrl: host,
          environment: decodedState.environment || 'SANDBOX',
          vatEnabled: cbVat.vatEnabled,
          vatRate: cbVat.vatRate,
        };
        existing.credentials = encryptedCreds;
        existing.status = ChannelStatus.ACTIVE;
        existing.lastSyncAt = new Date();
        await existing.save();
        logger.info(`[eBay OAuth] Successfully reconnected store ${existing.name} via OAuth`);
      } else {
        await ChannelConnection.create({
          organizationId: decodedState.organizationId,
          channelType: ChannelType.EBAY,
          name: decodedState.name || 'eBay Store',
          config: {
            storeDomain: host,
            baseUrl: host,
            environment: decodedState.environment || 'SANDBOX',
            vatEnabled: cbVat.vatEnabled,
            vatRate: cbVat.vatRate,
          },
          credentials: encryptedCreds,
          status: ChannelStatus.ACTIVE,
        });
        logger.info(`[eBay OAuth] Created new eBay channel connection via OAuth`);
      }

      return ChannelsController.renderEbayCallbackHtml(res, true);
    } catch (err: any) {
      logger.error(`[eBay OAuth Callback] Token exchange failed: ${err.message}`);
      return ChannelsController.renderEbayCallbackHtml(res, false, err.message || 'Failed to exchange authorization code with eBay');
    }
  }

  // POST /api/v1/channels/ebay/exchange-code - Exchange authorization code directly
  static async exchangeEbayCode(req: Request, res: Response) {
    try {
      const { code, name = 'eBay Store', environment = 'SANDBOX', config: extraConfig = {}, vatEnabled: topVatEnabled, vatRate: topVatRate } = req.body;
      const cleanCode = EbayService.extractAuthCode(code);
      if (!cleanCode || cleanCode.length < 5) {
        return res.status(400).json({
          success: false,
          error: { message: 'A valid authorization code or eBay redirect URL is required' },
        });
      }

      const host = environment.toUpperCase() === 'PRODUCTION' ? 'api.ebay.com' : 'api.sandbox.ebay.com';
      const tokens = await EbayService.exchangeCodeForTokens(cleanCode, host);
      await EbayService.validateCredentials(host, tokens.accessToken);

      const expiresAt = new Date(Date.now() + (tokens.expiresIn || 7200) * 1000);
      const encryptedCreds: Record<string, any> = {
        accessToken: encryptSecret(tokens.accessToken),
        refreshToken: encryptSecret(tokens.refreshToken),
        expiresAt,
        tokenType: tokens.tokenType || 'User Access Token',
      };

      const trimmedName = name?.trim();
      const existing = trimmedName
        ? await ChannelConnection.findOne({
            organizationId: req.tenantId,
            channelType: ChannelType.EBAY,
            name: trimmedName,
          })
        : null;

      const exVat = resolveStoreVatSettings(
        topVatEnabled ?? extraConfig?.vatEnabled,
        topVatRate ?? extraConfig?.vatRate,
        existing?.config
      );
      let connection;
      if (existing) {
        existing.name = name.trim() || existing.name;
        existing.config = {
          ...(existing.config || {}),
          ...extraConfig,
          storeDomain: host,
          baseUrl: host,
          environment: environment.toUpperCase(),
          vatEnabled: exVat.vatEnabled,
          vatRate: exVat.vatRate,
        };
        existing.credentials = encryptedCreds;
        existing.status = ChannelStatus.ACTIVE;
        existing.lastSyncAt = new Date();
        connection = await existing.save();
        logger.info(`[eBay OAuth] Successfully reconnected store ${existing.name} via exchange-code`);
      } else {
        connection = await ChannelConnection.create({
          organizationId: req.tenantId,
          channelType: ChannelType.EBAY,
          name: name.trim() || 'eBay Store',
          config: {
            ...extraConfig,
            storeDomain: host,
            baseUrl: host,
            environment: environment.toUpperCase(),
            vatEnabled: exVat.vatEnabled,
            vatRate: exVat.vatRate,
          },
          credentials: encryptedCreds,
          status: ChannelStatus.ACTIVE,
        });
        logger.info(`[eBay OAuth] Created new eBay channel connection via exchange-code`);
      }

      return res.status(200).json({
        success: true,
        data: serializeChannel(connection.toObject()),
      });
    } catch (err: any) {
      logger.error(`[eBay OAuth exchange-code] Token exchange failed: ${err.message}`);
      return res.status(400).json({
        success: false,
        error: { message: err.message || 'Failed to exchange authorization code' },
      });
    }
  }

  // Helper to render HTML with popup postMessage or direct redirect for Shopify
  private static renderShopifyCallbackHtml(res: Response, success: boolean, message?: string, storeName?: string) {
    const targetUrl = success
      ? `${config.webBaseUrl}/channels?shopify_connected=true`
      : `${config.webBaseUrl}/channels?shopify_error=${encodeURIComponent(message || 'Authorization failed')}`;
    const eventType = success ? 'SHOPIFY_AUTH_SUCCESS' : 'SHOPIFY_AUTH_ERROR';

    const safeMessage = escapeHtml(message || '');
    const safeStoreName = escapeHtml(storeName || '');
    const safeTargetUrl = escapeHtml(targetUrl);

    return res.status(200).send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Shopify Authorization</title>
  <meta http-equiv="refresh" content="2;url=${safeTargetUrl}">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: #1e293b; border: 1px solid #334155; padding: 32px; border-radius: 16px; text-align: center; max-width: 440px; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); }
    h2 { margin-top: 0; color: ${success ? '#34d399' : '#f87171'}; font-size: 20px; }
    p { font-size: 14px; color: #94a3b8; line-height: 1.5; }
    .store-badge { display: inline-block; margin: 8px 0; padding: 4px 12px; background: rgba(52, 211, 153, 0.15); color: #34d399; border-radius: 9999px; font-size: 12px; font-weight: 600; }
    .btn { display: inline-block; margin-top: 16px; padding: 8px 16px; background: #2563eb; color: #fff; text-decoration: none; border-radius: 8px; font-size: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${success ? '✓ Shopify Store Connected!' : '✕ Shopify Authorization Failed'}</h2>
    ${safeStoreName ? `<div class="store-badge">🛍️ ${safeStoreName}</div>` : ''}
    <p>${success ? 'Your Shopify store has been successfully connected with a permanent offline access token. This window will close automatically...' : (safeMessage || 'Authorization was cancelled or encountered an error.')}</p>
    <a href="${safeTargetUrl}" class="btn">Return to Platform</a>
  </div>
  <script>
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: '${eventType}', success: ${success}, error: ${JSON.stringify(message || '')}, storeName: ${JSON.stringify(storeName || '')} }, '*');
        setTimeout(function() { window.close(); }, 800);
      } else {
        setTimeout(function() { window.location.href = ${JSON.stringify(targetUrl)}; }, 1200);
      }
    } catch (e) {
      setTimeout(function() { window.location.href = ${JSON.stringify(targetUrl)}; }, 1200);
    }
  </script>
</body>
</html>`);
  }

  // GET /api/v1/channels/shopify/auth-url - Generate Shopify OAuth Authorization URL
  static async getShopifyAuthUrl(req: Request, res: Response) {
    try {
      const { shop, name, clientId, clientSecret, redirectUri } = req.query;

      if (!shop || typeof shop !== 'string') {
        return res.status(400).json({
          success: false,
          error: { message: 'Shop domain is required (e.g., your-store.myshopify.com)' },
        });
      }

      const cleanDomain = normalizeShopifyDomain(shop);
      if (!cleanDomain) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid Shopify domain. Must be a valid *.myshopify.com domain.' },
        });
      }

      const effectiveClientId = (clientId as string)?.trim() || config.shopify.apiKey;
      const effectiveClientSecret = (clientSecret as string)?.trim() || config.shopify.apiSecret;
      const effectiveRedirectUri = (redirectUri as string)?.trim() || config.shopify.redirectUri;

      if (!effectiveClientId || !effectiveClientSecret) {
        return res.status(400).json({
          success: false,
          error: { message: 'Shopify Client ID and Client Secret are required' },
        });
      }

      const shopVat = resolveStoreVatSettings(req.query.vatEnabled, req.query.vatRate);
      const statePayload = {
        organizationId: req.tenantId,
        userId: (req as any).user?.userId || (req as any).user?._id || (req as any).user?.id,
        name: (name as string)?.trim() || cleanDomain.replace('.myshopify.com', ''),
        shop: cleanDomain,
        clientId: effectiveClientId,
        encryptedClientSecret: encryptSecret(effectiveClientSecret),
        vatEnabled: shopVat.vatEnabled,
        vatRate: shopVat.vatRate,
        redirectUri: effectiveRedirectUri,
      };

      const stateToken = jwt.sign(statePayload, config.jwt.secret, { expiresIn: '30m' });
      const scopes = encodeURIComponent(config.shopify.scopes);
      const encodedRedirectUri = encodeURIComponent(effectiveRedirectUri);

      // Omitting grant_options ensures Shopify issues a permanent offline access token
      const authUrl = `https://${cleanDomain}/admin/oauth/authorize?client_id=${effectiveClientId}&scope=${scopes}&redirect_uri=${encodedRedirectUri}&state=${stateToken}`;

      return res.json({
        success: true,
        data: {
          url: authUrl,
          domain: cleanDomain,
          redirectUri: effectiveRedirectUri,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to generate Shopify authorization URL' },
      });
    }
  }

  // GET /api/v1/channels/shopify/callback - Public OAuth redirect handler from Shopify
  static async handleShopifyCallback(req: Request, res: Response) {
    const { code, shop, state, error, error_description } = req.query;

    if (error || error_description) {
      const errMsg = (error_description || error || 'Authorization was cancelled') as string;
      logger.warn(`[Shopify OAuth Callback] Error: ${errMsg}`);
      return ChannelsController.renderShopifyCallbackHtml(res, false, errMsg);
    }

    if (!code || !shop || !state || typeof state !== 'string') {
      return ChannelsController.renderShopifyCallbackHtml(res, false, 'Missing authorization code, shop, or state parameter');
    }

    let decodedState: any = null;
    try {
      decodedState = jwt.verify(state, config.jwt.secret);
    } catch (err: any) {
      logger.warn(`[Shopify OAuth Callback] Invalid state token: ${err.message}`);
      return ChannelsController.renderShopifyCallbackHtml(res, false, 'OAuth session expired or invalid state token');
    }

    const organizationId = decodedState?.organizationId;
    if (!organizationId) {
      return ChannelsController.renderShopifyCallbackHtml(res, false, 'Missing organization context in OAuth state');
    }

    const cleanShop = normalizeShopifyDomain(shop as string);
    if (!cleanShop || (decodedState?.shop && decodedState.shop !== cleanShop)) {
      return ChannelsController.renderShopifyCallbackHtml(res, false, 'Invalid or mismatched Shopify store domain');
    }

    const clientId = decodedState?.clientId || config.shopify.apiKey;
    const clientSecret = decodedState?.encryptedClientSecret
      ? decryptSecret(decodedState.encryptedClientSecret)
      : config.shopify.apiSecret;

    if (!clientId || !clientSecret) {
      return ChannelsController.renderShopifyCallbackHtml(res, false, 'Missing Client ID or Secret for token exchange');
    }

    try {
      // Exchange authorization code for permanent offline access token
      const tokenRes = await axios.post(
        `https://${cleanShop}/admin/oauth/access_token`,
        {
          client_id: clientId,
          client_secret: clientSecret,
          code: (code as string).trim(),
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 15000,
        }
      );

      const { access_token, scope } = tokenRes.data;
      if (!access_token) {
        throw new Error('Shopify did not return an access token');
      }

      // Verify connection and retrieve store metadata
      const shopRes = await axios.get(`https://${cleanShop}/admin/api/2024-01/shop.json`, {
        headers: {
          'X-Shopify-Access-Token': access_token,
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      });

      const shopData = shopRes.data?.shop || {};
      const storeDisplayName = shopData.name || decodedState?.name || cleanShop.replace('.myshopify.com', '');

      const encryptedCreds: Record<string, any> = {
        accessToken: encryptSecret(access_token),
        clientId: encryptSecret(clientId),
        clientSecret: encryptSecret(clientSecret),
        scope: scope || config.shopify.scopes,
        tokenType: 'Offline Access Token',
      };

      const existing = await ChannelConnection.findOne({
        organizationId,
        channelType: ChannelType.SHOPIFY,
        $or: [
          { 'config.storeDomain': cleanShop },
          { 'config.shopDomain': cleanShop },
        ],
      });

      const cbShopVat = resolveStoreVatSettings(decodedState?.vatEnabled, decodedState?.vatRate, existing?.config);
      if (existing) {
        existing.name = decodedState?.name || existing.name;
        existing.config = {
          ...(existing.config || {}),
          storeDomain: cleanShop,
          shopDomain: cleanShop,
          shopName: shopData.name || existing.config?.shopName,
          currency: shopData.currency || existing.config?.currency,
          vatEnabled: cbShopVat.vatEnabled,
          vatRate: cbShopVat.vatRate,
        };
        existing.credentials = encryptedCreds;
        existing.status = ChannelStatus.ACTIVE;
        existing.lastSyncAt = new Date();
        await existing.save();
        logger.info(`[Shopify OAuth] Successfully updated store connection ${existing.name} (${cleanShop})`);
      } else {
        await ChannelConnection.create({
          organizationId,
          channelType: ChannelType.SHOPIFY,
          name: decodedState?.name || storeDisplayName,
          config: {
            storeDomain: cleanShop,
            shopDomain: cleanShop,
            shopName: shopData.name,
            currency: shopData.currency || 'USD',
            vatEnabled: cbShopVat.vatEnabled,
            vatRate: cbShopVat.vatRate,
          },
          credentials: encryptedCreds,
          status: ChannelStatus.ACTIVE,
        });
        logger.info(`[Shopify OAuth] Created new permanent Shopify connection for ${cleanShop}`);
      }

      return ChannelsController.renderShopifyCallbackHtml(res, true, undefined, storeDisplayName);
    } catch (err: any) {
      const errDetail = err.response?.data?.error_description || err.response?.data?.errors || err.message;
      logger.error(`[Shopify OAuth Callback] Token exchange failed: ${errDetail}`);
      return ChannelsController.renderShopifyCallbackHtml(res, false, errDetail);
    }
  }

  // POST /api/v1/channels/shopify/exchange-code - Exchange authorization code directly
  static async exchangeShopifyCode(req: Request, res: Response) {
    try {
      const { code, shop, name, clientId, clientSecret, vatEnabled: topVatEnabled, vatRate: topVatRate } = req.body;

      if (!code || !shop) {
        return res.status(400).json({
          success: false,
          error: { message: 'Authorization code and shop domain are required' },
        });
      }

      const cleanShop = normalizeShopifyDomain(shop as string);
      if (!cleanShop) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid Shopify domain. Must be a valid *.myshopify.com domain.' },
        });
      }

      const effectiveClientId = clientId?.trim() || config.shopify.apiKey;
      const effectiveClientSecret = clientSecret?.trim() || config.shopify.apiSecret;

      const tokenRes = await axios.post(
        `https://${cleanShop}/admin/oauth/access_token`,
        {
          client_id: effectiveClientId,
          client_secret: effectiveClientSecret,
          code: (code as string).trim(),
        },
        {
          headers: { 'Content-Type': 'application/json' },
          timeout: 15000,
        }
      );

      const { access_token, scope } = tokenRes.data;
      if (!access_token) {
        throw new Error('Shopify did not return an access token');
      }

      const shopRes = await axios.get(`https://${cleanShop}/admin/api/2024-01/shop.json`, {
        headers: {
          'X-Shopify-Access-Token': access_token,
          'Content-Type': 'application/json',
        },
        timeout: 10000,
      });

      const shopData = shopRes.data?.shop || {};
      const storeDisplayName = name?.trim() || shopData.name || cleanShop.replace('.myshopify.com', '');

      const encryptedCreds: Record<string, any> = {
        accessToken: encryptSecret(access_token),
        clientId: encryptSecret(effectiveClientId),
        clientSecret: encryptSecret(effectiveClientSecret),
        scope: scope || config.shopify.scopes,
        tokenType: 'Offline Access Token',
      };

      const existing = await ChannelConnection.findOne({
        organizationId: req.tenantId,
        channelType: ChannelType.SHOPIFY,
        $or: [
          { 'config.storeDomain': cleanShop },
          { 'config.shopDomain': cleanShop },
        ],
      });

      const exShopVat = resolveStoreVatSettings(topVatEnabled, topVatRate, existing?.config);
      let connection: any;
      if (existing) {
        existing.name = storeDisplayName;
        existing.config = {
          ...(existing.config || {}),
          storeDomain: cleanShop,
          shopDomain: cleanShop,
          shopName: shopData.name,
          currency: shopData.currency,
          vatEnabled: exShopVat.vatEnabled,
          vatRate: exShopVat.vatRate,
        };
        existing.credentials = encryptedCreds;
        existing.status = ChannelStatus.ACTIVE;
        existing.lastSyncAt = new Date();
        connection = await existing.save();
      } else {
        connection = await ChannelConnection.create({
          organizationId: req.tenantId,
          channelType: ChannelType.SHOPIFY,
          name: storeDisplayName,
          config: {
            storeDomain: cleanShop,
            shopDomain: cleanShop,
            shopName: shopData.name,
            currency: shopData.currency || 'USD',
            vatEnabled: exShopVat.vatEnabled,
            vatRate: exShopVat.vatRate,
          },
          credentials: encryptedCreds,
          status: ChannelStatus.ACTIVE,
        });
      }

      return res.status(200).json({
        success: true,
        data: serializeChannel(connection.toObject()),
      });
    } catch (err: any) {
      const errDetail = err.response?.data?.error_description || err.response?.data?.errors || err.message;
      return res.status(400).json({
        success: false,
        error: { message: errDetail || 'Failed to exchange Shopify authorization code' },
      });
    }
  }
}


