import { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  InventoryMovement,
  ProductCostHistory,
  ProductMapping,
  ChannelProduct,
  ChannelConnection,
  Organization,
} from '../../database/models';
import {
  ProductStatus,
  InventoryChangeType,
  MappingConfidence,
  ChannelType,
  ChannelStatus,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  NotificationSeverity,
  NotificationCategory,
  calculateChannelPricing,
  resolveBaseCostAndProfit,
  roundCurrency,
} from '@multichannel/shared';
import { runInTransaction } from '../../database';
import { logger } from '../../utils/logger';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { NotificationService } from '../../services/notification.service';
import { escapeRegex, resolveMappingPricing } from '../../utils/channel-pricing';
import { resolveEbayStockAllocation } from '../../utils/ebay-stock';
import { summarizePricingForProduct, resolveDisplaySku, decodeHtmlEntities, formatCleanVariationTitle, formatVariationDisplayName, extractVariationSpecificsFromMappings } from '../../utils/listing-summary';

export class ProductsController {
  // GET /api/v1/products - List canonical products with pagination, search, and variant count
  static async list(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const search = (req.query.search as string) || '';
      const status = req.query.status as string;

      const query: any = { organizationId: req.tenantId };

      if (status) {
        query.status = status;
      }

      if (search) {
        const safeSearch = escapeRegex(search);
        query.$or = [
          { title: { $regex: safeSearch, $options: 'i' } },
          { masterSku: { $regex: safeSearch, $options: 'i' } },
          { displaySku: { $regex: safeSearch, $options: 'i' } },
          { brand: { $regex: safeSearch, $options: 'i' } },
          { category: { $regex: safeSearch, $options: 'i' } },
        ];
      }

      const channelConnectionId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      const unmappedForChannel = req.query.unmappedForChannel === 'true';

      const channelParam = (
        (req.query.channelType as string) ||
        (req.query.channel as string) ||
        ''
      )
        .toUpperCase()
        .trim();

      if (channelConnectionId) {
        const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
          organizationId: req.tenantId,
          channelConnectionId,
          status: MappingStatus.MAPPED,
        });
        query._id = unmappedForChannel ? { $nin: mappedProductIds } : { $in: mappedProductIds };
      } else if (channelParam && channelParam !== 'ALL') {
        if (
          channelParam === 'ZERO_MAPPED' ||
          channelParam === 'UNMAPPED' ||
          channelParam === '0_MAPPED'
        ) {
          const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            status: MappingStatus.MAPPED,
          });
          query._id = { $nin: mappedProductIds };
        } else {
          let resolvedChannelType = channelParam;
          if (
            channelParam === 'CUSTOM' ||
            channelParam === 'CUSTOM_WEBSITE' ||
            channelParam === 'CUSTOM_STORE'
          ) {
            resolvedChannelType = ChannelType.CUSTOM_STORE;
          } else if (channelParam === 'SHOPIFY') {
            resolvedChannelType = ChannelType.SHOPIFY;
          } else if (channelParam === 'EBAY') {
            resolvedChannelType = ChannelType.EBAY;
          }

          const mappedProductIds = await ProductMapping.distinct('canonicalProductId', {
            organizationId: req.tenantId,
            channelType: resolvedChannelType,
            status: MappingStatus.MAPPED,
          });
          query._id = { $in: mappedProductIds };
        }
      }

      const total = await CanonicalProduct.countDocuments(query);
      const products = await CanonicalProduct.find(query)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      // Enrich with variants and mapping count
      const productIds = products.map((p) => p._id);
      const variants = await ProductVariant.find({
        canonicalProductId: { $in: productIds },
      }).lean();

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
      }).lean();

      const mappingFilter: any = {
        canonicalProductId: { $in: productIds },
      };
      if (channelConnectionId) {
        mappingFilter.channelConnectionId = channelConnectionId;
      }
      const [mappings, activeConnections] = await Promise.all([
        ProductMapping.find(mappingFilter)
          .populate('channelProductId', 'price inventoryQuantity syncStatus lastSyncedAt rawPayload externalProductId externalListingId externalVariantId sku status')
          .populate('channelConnectionId', 'name channelType status config')
          .lean(),
        ChannelConnection.find({
          organizationId: req.tenantId,
          status: ChannelStatus.ACTIVE,
        })
          .select('name channelType status config')
          .lean(),
      ]);

      const enrichedProducts = products.map((prod) => {
        const prodVariants = variants.filter(
          (v) => v.canonicalProductId.toString() === prod._id.toString()
        );
        const prodMappings = mappings.filter(
          (m) => m.canonicalProductId.toString() === prod._id.toString()
        );
        const mappedCount = prodMappings.filter(
          (m) => m.status === MappingStatus.MAPPED
        ).length;
        const unmappedCount = prodMappings.filter(
          (m) => m.status === MappingStatus.UNMAPPED
        ).length;
        const mappedChannels = Array.from(
          new Set(
            prodMappings
              .filter((m) => m.status === MappingStatus.MAPPED)
              .map((m) => m.channelType)
          )
        );

        const totalStock = prodVariants.reduce((sum, v) => {
          const inv = inventoryItems.find(
            (i) => i.canonicalVariantId.toString() === v._id.toString()
          );
          return sum + (inv?.trackedStock || 0);
        }, 0);

        const rawBaseCost = typeof prod.defaultCostPrice === 'number' && prod.defaultCostPrice > 0
          ? prod.defaultCostPrice
          : (prodVariants[0]?.costPrice ?? 0);
        const rawBaseRetail = typeof prod.defaultRetailPrice === 'number' && prod.defaultRetailPrice > 0
          ? prod.defaultRetailPrice
          : (prodVariants[0]?.retailPrice ?? 0);
        const rawBaseProfit = typeof prod.defaultProfit === 'number'
          ? prod.defaultProfit
          : prodVariants[0]?.profit;
        const {
          costPrice: baseCost,
          profit: baseProfit,
          retailPrice: baseRetail,
        } = resolveBaseCostAndProfit({
          costPrice: rawBaseCost,
          profit: rawBaseProfit,
          retailPrice: rawBaseRetail,
        });
        const baseShipping = typeof prod.shippingCharge === 'number'
          ? prod.shippingCharge
          : (prodVariants[0]?.shippingCharge ?? 0);
        const baseVatEnabled = prod.vatEnabled !== undefined
          ? Boolean(prod.vatEnabled)
          : Boolean(prodVariants[0]?.vatEnabled);
        const baseVatRate = baseVatEnabled
          ? (typeof prod.vatRate === 'number' && prod.vatRate > 0
            ? prod.vatRate
            : (prodVariants[0]?.vatRate ?? 0))
          : 0;

        const channelDetails = prodMappings
          .filter((m: any) => m.status === MappingStatus.MAPPED)
          .map((m: any) => {
            const chProd: any = m.channelProductId;
            const chConn: any = m.channelConnectionId && typeof m.channelConnectionId === 'object' && m.channelConnectionId._id
              ? m.channelConnectionId
              : null;
            const snapshot: any = m.lastPricingSnapshot;
            const rawPayload: any = chProd?.rawPayload;
            const defaultFee = m.channelType === ChannelType.EBAY
              ? 15
              : (m.channelType === ChannelType.SHOPIFY ? 5 : 10);

            const resolvedPrev = snapshot
              ? resolveBaseCostAndProfit({
                  costPrice: typeof snapshot.costPrice === 'number' ? snapshot.costPrice : baseCost,
                  profit: typeof snapshot.profit === 'number' ? snapshot.profit : baseProfit,
                  retailPrice: typeof snapshot.basePrice === 'number' ? snapshot.basePrice : baseRetail,
                })
              : { costPrice: baseCost, profit: baseProfit, retailPrice: baseRetail };
            const previousCostPrice = roundCurrency(resolvedPrev.costPrice);
            const previousProfit = roundCurrency(resolvedPrev.profit);
            const previousBasePrice = roundCurrency(resolvedPrev.retailPrice);
            const previousShippingCharge = roundCurrency(
              typeof snapshot?.shippingCharge === 'number'
                ? snapshot.shippingCharge
                : (typeof rawPayload?.shippingCharge === 'number' ? rawPayload.shippingCharge : baseShipping)
            );
            const previousMarkupPercent = roundCurrency(
              typeof snapshot?.markupPercent === 'number'
                ? snapshot.markupPercent
                : (m.priceModifier?.type === 'PERCENTAGE' && typeof m.priceModifier.value === 'number'
                  ? m.priceModifier.value
                  : (typeof rawPayload?.markupPercent === 'number' ? rawPayload.markupPercent : defaultFee))
            );
            const storeVatEnabled = Boolean(chConn?.config?.vatEnabled);
            const storeVatRate = storeVatEnabled && typeof chConn?.config?.vatRate === 'number'
              ? roundCurrency(chConn.config.vatRate)
              : 0;
            // Preserve historical VAT that was actually pushed to this store before falling back to current store setting
            const previousVatEnabled =
              typeof snapshot?.vatEnabled === 'boolean'
                ? snapshot.vatEnabled
                : (typeof rawPayload?.vatEnabled === 'boolean'
                  ? rawPayload.vatEnabled
                  : (chConn ? storeVatEnabled : baseVatEnabled));
            const previousVatRate = previousVatEnabled
              ? roundCurrency(
                  typeof snapshot?.vatRate === 'number'
                    ? snapshot.vatRate
                    : (typeof rawPayload?.vatRate === 'number'
                      ? rawPayload.vatRate
                      : (chConn ? storeVatRate : baseVatRate))
                )
              : 0;
            const previousFinalStorePrice = typeof snapshot?.finalStorePrice === 'number'
              ? roundCurrency(snapshot.finalStorePrice)
              : (typeof chProd?.price === 'number' ? roundCurrency(chProd.price) : null);

            return {
              channelConnectionId: chConn ? chConn._id : m.channelConnectionId,
              channelType: m.channelType,
              status: m.status,
              storeVatEnabled: chConn ? storeVatEnabled : previousVatEnabled,
              storeVatRate: chConn ? storeVatRate : previousVatRate,
              priceModifier: m.priceModifier ?? null,
              lastPricingSnapshot: snapshot ?? null,
              channelPrice: typeof chProd?.price === 'number' ? roundCurrency(chProd.price) : null,
              channelStock: typeof chProd?.inventoryQuantity === 'number' ? chProd.inventoryQuantity : null,
              lastSyncedAt: snapshot?.syncedAt || chProd?.lastSyncedAt || m.updatedAt || null,
              previousStock: typeof chProd?.inventoryQuantity === 'number'
                ? chProd.inventoryQuantity
                : (typeof snapshot?.stock === 'number' ? snapshot.stock : totalStock),
              previousCostPrice,
              previousProfit,
              previousBasePrice,
              previousShippingCharge,
              previousMarkupPercent,
              previousVatEnabled,
              previousVatRate,
              previousFinalStorePrice,
            };
          });

        const pricingSummary = summarizePricingForProduct({
          variants: prodVariants,
          mappings: prodMappings,
          activeConnections,
          channelConnectionId: channelConnectionId || undefined,
          fallbackDefaultPrice: baseRetail,
        });

        const enrichedVariants = prodVariants.map((v: any) => {
          const vInv = inventoryItems.find(
            (i) => i.canonicalVariantId.toString() === v._id.toString()
          );
          const vMappings = prodMappings.filter(
            (m: any) => m.canonicalVariantId?.toString() === v._id.toString()
          );
          const vPricing = summarizePricingForProduct({
            variants: [v],
            mappings: vMappings,
            activeConnections,
            channelConnectionId: channelConnectionId || undefined,
            fallbackDefaultPrice: v.retailPrice ?? baseRetail,
          });
          const vSpecs = extractVariationSpecificsFromMappings(vMappings);
          return {
            ...v,
            title: prodVariants.length > 1
              ? formatVariationDisplayName({
                  parentTitle: prod.title || '',
                  variationTitle: v.title || '',
                  variationSpecifics: vSpecs,
                  sku: resolveDisplaySku(v),
                  isMultiVariant: true,
                })
              : formatCleanVariationTitle({
                  parentTitle: prod.title || '',
                  variationTitle: v.title || '',
                  sku: resolveDisplaySku(v),
                }),
            costPrice: roundCurrency(Number(v.costPrice) || 0),
            profit: roundCurrency(Number(v.profit) || 0),
            retailPrice: roundCurrency(Number(v.retailPrice) || 0),
            shippingCharge: roundCurrency(Number(v.shippingCharge) || 0),
            displaySku: resolveDisplaySku(v),
            trackedStock: vInv?.trackedStock ?? 0,
            availableToAllocate: vInv?.availableToAllocate ?? 0,
            storePrice: vPricing.storePrice,
            storePrices: vPricing.storePrices,
            primaryListingId: vPricing.primaryListingId,
            mappedCount: vMappings.filter((m: any) => m.status === MappingStatus.MAPPED).length,
          };
        });

        return {
          ...prod,
          title: decodeHtmlEntities(prod.title || ''),
          displaySku: resolveDisplaySku(prod),
          primaryListingId: pricingSummary.primaryListingId,
          defaultPriceMin: pricingSummary.defaultPriceMin,
          defaultPriceMax: pricingSummary.defaultPriceMax,
          storePrice: pricingSummary.storePrice,
          storePriceMin: pricingSummary.storePriceMin,
          storePriceMax: pricingSummary.storePriceMax,
          storePrices: pricingSummary.storePrices,
          defaultCostPrice: roundCurrency(baseCost),
          defaultProfit: roundCurrency(baseProfit),
          defaultRetailPrice: roundCurrency(baseRetail),
          shippingCharge: roundCurrency(baseShipping),
          vatEnabled: baseVatEnabled,
          vatRate: baseVatRate,
          variants: enrichedVariants,
          mappedCount,
          unmappedCount,
          totalStock,
          mappedChannels,
          channelDetails,
        };
      });

      return res.json({
        success: true,
        data: enrichedProducts,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      logger.error('Failed to list products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list products' },
      });
    }
  }

  // GET /api/v1/products/:id - Get single canonical product details with variants, inventory, and mapped channels
  static async getById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid product ID format', code: 'INVALID_ID' },
        });
      }
      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      }).lean();

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        canonicalProductId: product._id,
      }).lean();

      const variantIds = variants.map((v) => v._id);

      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
      }).lean();

      const mappings = await ProductMapping.find({
        canonicalProductId: product._id,
      })
        .populate('channelConnectionId', 'name channelType')
        .populate('channelProductId')
        .lean();

      const enrichedVariants = variants.map((v) => {
        const inv = inventoryItems.find(
          (i) => i.canonicalVariantId.toString() === v._id.toString()
        );
        const variantMappings = mappings.filter(
          (m) => m.canonicalVariantId.toString() === v._id.toString()
        );
        return {
          ...v,
          inventory: inv || {
            trackedStock: 0,
            reservedStock: 0,
            safetyStock: 0,
            availableToAllocate: 0,
          },
          mappings: variantMappings,
        };
      });

      return res.json({
        success: true,
        data: {
          ...product,
          variants: enrichedVariants,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch product' },
      });
    }
  }

  // POST /api/v1/products - Create a canonical product with variants and initial inventory
  static async create(req: Request, res: Response) {
    try {
      const {
        title,
        masterSku,
        description,
        brand,
        category,
        tags,
        images,
        defaultCostPrice,
        defaultProfit,
        profit,
        defaultRetailPrice,
        defaultShippingPrice,
        shippingCharge,
        defaultVatEnabled,
        vatEnabled,
        defaultVatRate,
        vatRate,
        variants,
      } = req.body;

      const masterShippingCharge = typeof shippingCharge === 'number' && !isNaN(shippingCharge) && shippingCharge > 0
        ? shippingCharge
        : (typeof defaultShippingPrice === 'number' && !isNaN(defaultShippingPrice) && defaultShippingPrice > 0
          ? defaultShippingPrice
          : (typeof req.body.shippingPrice === 'number' && !isNaN(req.body.shippingPrice) && req.body.shippingPrice > 0 ? req.body.shippingPrice : 0));

      const rawMasterCost = typeof defaultCostPrice === 'number' && !isNaN(defaultCostPrice) && defaultCostPrice >= 0 ? defaultCostPrice : 0;
      const rawMasterRetail = typeof defaultRetailPrice === 'number' && !isNaN(defaultRetailPrice) && defaultRetailPrice >= 0 ? defaultRetailPrice : 0;
      const explicitMasterProfit = typeof profit === 'number' && !isNaN(profit) && profit >= 0
        ? roundCurrency(profit)
        : (typeof defaultProfit === 'number' && !isNaN(defaultProfit) && defaultProfit >= 0
          ? roundCurrency(defaultProfit)
          : undefined);
      const {
        costPrice: masterCostPrice,
        profit: masterProfit,
        retailPrice: masterRetailPrice,
      } = resolveBaseCostAndProfit({
        costPrice: rawMasterCost,
        profit: explicitMasterProfit,
        retailPrice: rawMasterRetail,
      });

      const masterVatEnabled = Boolean(vatEnabled ?? defaultVatEnabled ?? false);
      const rawMasterVatRate = typeof vatRate === 'number' && !isNaN(vatRate) && vatRate >= 0
        ? vatRate
        : (typeof defaultVatRate === 'number' && !isNaN(defaultVatRate) && defaultVatRate >= 0 ? defaultVatRate : 20);
      const masterVatRate = masterVatEnabled ? roundCurrency(Math.min(100, rawMasterVatRate)) : 0;

      // Duplicate masterSku check
      const existingProduct = await CanonicalProduct.findOne({
        organizationId: req.tenantId,
        masterSku: masterSku.toUpperCase().trim(),
      });

      if (existingProduct) {
        return res.status(409).json({
          success: false,
          error: {
            message: `Product with master SKU ${masterSku} already exists`,
            code: 'DUPLICATE_SKU',
          },
        });
      }

      const { product, createdVariants } = await runInTransaction(async (session) => {
        const opts = session ? { session } : {};

        const effectiveVariants = Array.isArray(variants) && variants.length > 0
          ? variants
          : [
            {
              sku: masterSku.toUpperCase().trim(),
              title: title || 'Standard',
              barcode: undefined,
              options: [{ name: 'Option', value: 'Default' }],
              costPrice: masterCostPrice,
              profit: masterProfit,
              retailPrice: masterRetailPrice,
              shippingCharge: masterShippingCharge,
              vatEnabled: masterVatEnabled,
              vatRate: masterVatRate,
              initialStock: req.body.defaultInitialStock || 0,
            },
          ];

        // Create Canonical Product
        const [prod] = await CanonicalProduct.create(
          [
            {
              organizationId: req.tenantId,
              title,
              masterSku: masterSku.toUpperCase().trim(),
              description: description || '',
              brand: brand || '',
              category: category || '',
              tags: tags || [],
              images: images || [],
              defaultCostPrice: masterCostPrice,
              defaultProfit: masterProfit,
              defaultRetailPrice: masterRetailPrice,
              shippingCharge: masterShippingCharge,
              vatEnabled: masterVatEnabled,
              vatRate: masterVatRate,
              totalVariants: effectiveVariants.length,
              status: ProductStatus.ACTIVE,
            },
          ],
          opts
        );

        // Create Variants and Initial Inventory
        const variantList: any[] = [];

        for (const v of effectiveVariants) {
          const variantShipping = typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) && v.shippingCharge > 0
            ? v.shippingCharge
            : (typeof v.shippingPrice === 'number' && !isNaN(v.shippingPrice) && v.shippingPrice > 0
              ? v.shippingPrice
              : masterShippingCharge);

          const rawVCost = v.costPrice ?? masterCostPrice;
          const rawVRetail = v.retailPrice ?? masterRetailPrice;
          const rawVProfit = typeof v.profit === 'number' && !isNaN(v.profit) && v.profit >= 0
            ? roundCurrency(v.profit)
            : undefined;
          const {
            costPrice: vCost,
            profit: vProfit,
            retailPrice: vRetail,
          } = resolveBaseCostAndProfit({
            costPrice: rawVCost,
            profit: rawVProfit,
            retailPrice: rawVRetail,
          });
          const vVatEnabled = v.vatEnabled !== undefined ? Boolean(v.vatEnabled) : masterVatEnabled;
          const vVatRate = vVatEnabled
            ? roundCurrency(Math.min(100, typeof v.vatRate === 'number' && !isNaN(v.vatRate) && v.vatRate >= 0 ? v.vatRate : rawMasterVatRate))
            : 0;

          const [variant] = await ProductVariant.create(
            [
              {
                organizationId: req.tenantId,
                canonicalProductId: prod._id,
                sku: v.sku.toUpperCase().trim(),
                barcode: v.barcode?.trim() || undefined,
                title: v.title || title,
                options: v.options || [],
                costPrice: vCost,
                profit: vProfit,
                retailPrice: vRetail,
                shippingCharge: variantShipping,
                vatEnabled: vVatEnabled,
                vatRate: vVatRate,
                compareAtPrice: v.compareAtPrice,
                weight: v.weight,
                weightUnit: v.weightUnit || 'lb',
              },
            ],
            opts
          );

          // Cost History initial entry
          await ProductCostHistory.create(
            [
              {
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                costPrice: variant.costPrice,
                effectiveFrom: new Date(),
                reason: 'Initial creation',
              },
            ],
            opts
          );

          // Initial Inventory record
          const initialStock = v.initialStock || 0;
          const [invItem] = await InventoryItem.create(
            [
              {
                organizationId: req.tenantId,
                canonicalVariantId: variant._id,
                sku: variant.sku,
                trackedStock: initialStock,
                reservedStock: 0,
                safetyStock: 0,
                availableToAllocate: initialStock,
                lowStockThreshold: 5,
                shippingCharge: variantShipping,
              },
            ],
            opts
          );

          if (initialStock > 0) {
            await InventoryMovement.create(
              [
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: variant._id,
                  changeType: InventoryChangeType.RESTOCK,
                  quantityChanged: initialStock,
                  previousTrackedStock: 0,
                  newTrackedStock: initialStock,
                  reason: 'Initial stock intake upon product creation',
                  performedBy: req.user?.userId,
                },
              ],
              opts
            );
          }

          variantList.push({ ...variant.toObject(), inventory: invItem });
        }

        return { product: prod, createdVariants: variantList };
      });

      // Check for auto-mapping signals with existing unmapped channel products (exact SKU or Barcode)
      const scopedCreateChannelId = req.body.channelConnectionId as string | undefined;
      for (const variant of createdVariants) {
        const matchQuery: any = {
          organizationId: req.tenantId,
          sku: variant.sku,
          status: { $ne: ChannelProductStatus.ENDED },
        };
        if (scopedCreateChannelId) {
          matchQuery.channelConnectionId = scopedCreateChannelId;
        }
        const match = await ChannelProduct.findOne(matchQuery);

        if (match) {
          const alreadyMapped = await ProductMapping.findOne({
            organizationId: req.tenantId,
            $or: [
              { channelProductId: match._id },
              {
                canonicalVariantId: variant._id,
                channelConnectionId: match.channelConnectionId,
                status: MappingStatus.MAPPED,
              },
            ],
          });

          if (!alreadyMapped) {
            await ProductMapping.create({
              organizationId: req.tenantId,
              canonicalProductId: product._id,
              canonicalVariantId: variant._id,
              channelConnectionId: match.channelConnectionId,
              channelProductId: match._id,
              channelType: match.channelType,
              mappingConfidence: MappingConfidence.EXACT_SKU,
              syncPrice: true,
              syncInventory: true,
            });
            logger.info(`Auto-mapped variant SKU ${variant.sku} to channel product ${match._id}`);
          }
        }
      }

      logger.info(`Product created: ${product.title} (SKU: ${product.masterSku})`);

      return res.status(201).json({
        success: true,
        data: {
          ...product.toObject(),
          variants: createdVariants,
        },
      });
    } catch (error: any) {
      logger.error('Failed to create product:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to create product' },
      });
    }
  }

  // PUT /api/v1/products/:id - Update product details
  static async update(req: Request, res: Response) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid product ID format', code: 'INVALID_ID' },
        });
      }
      const {
        title,
        description,
        brand,
        category,
        tags,
        images,
        status,
        defaultCostPrice,
        defaultProfit,
        profit,
        defaultRetailPrice,
        shippingCharge,
        defaultShippingPrice,
        vatEnabled,
        defaultVatEnabled,
        vatRate,
        defaultVatRate,
      } = req.body;

      const updateData: any = {};
      if (title !== undefined) updateData.title = title;
      if (description !== undefined) updateData.description = description;
      if (brand !== undefined) updateData.brand = brand;
      if (category !== undefined) updateData.category = category;
      if (tags !== undefined) updateData.tags = tags;
      if (images !== undefined) updateData.images = images;
      if (status !== undefined) updateData.status = status;
      if (defaultCostPrice !== undefined) updateData.defaultCostPrice = defaultCostPrice;
      if (typeof profit === 'number' && !isNaN(profit)) {
        updateData.defaultProfit = Math.max(0, profit);
      } else if (typeof defaultProfit === 'number' && !isNaN(defaultProfit)) {
        updateData.defaultProfit = Math.max(0, defaultProfit);
      }
      if (defaultRetailPrice !== undefined) updateData.defaultRetailPrice = defaultRetailPrice;

      if (typeof shippingCharge === 'number' && !isNaN(shippingCharge)) {
        updateData.shippingCharge = Math.max(0, shippingCharge);
      } else if (typeof defaultShippingPrice === 'number' && !isNaN(defaultShippingPrice)) {
        updateData.shippingCharge = Math.max(0, defaultShippingPrice);
      }

      if (vatEnabled !== undefined || defaultVatEnabled !== undefined) {
        const nextVatEnabled = Boolean(vatEnabled ?? defaultVatEnabled);
        updateData.vatEnabled = nextVatEnabled;
        if (!nextVatEnabled) {
          updateData.vatRate = 0;
        }
      }
      if (typeof vatRate === 'number' && !isNaN(vatRate)) {
        updateData.vatRate = Math.max(0, Math.min(100, vatRate));
      } else if (typeof defaultVatRate === 'number' && !isNaN(defaultVatRate)) {
        updateData.vatRate = Math.max(0, Math.min(100, defaultVatRate));
      }

      const existingProduct = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      }).lean();

      if (!existingProduct) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const product = await CanonicalProduct.findOneAndUpdate(
        { _id: id, organizationId: req.tenantId },
        {
          $set: updateData,
        },
        { new: true }
      );

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        canonicalProductId: product._id,
        organizationId: req.tenantId,
      });

      const pricingTouched =
        defaultCostPrice !== undefined ||
        profit !== undefined ||
        defaultProfit !== undefined ||
        defaultRetailPrice !== undefined ||
        shippingCharge !== undefined ||
        defaultShippingPrice !== undefined ||
        vatEnabled !== undefined ||
        defaultVatEnabled !== undefined ||
        vatRate !== undefined ||
        defaultVatRate !== undefined;

      if (pricingTouched && variants.length === 1) {
        const singleVariant = variants[0];
        const prevVariantCost = Number(singleVariant.costPrice || 0);
        const variantUpdate: Record<string, any> = {};
        if (updateData.defaultCostPrice !== undefined) variantUpdate.costPrice = updateData.defaultCostPrice;
        if (updateData.defaultProfit !== undefined) variantUpdate.profit = updateData.defaultProfit;
        if (updateData.defaultRetailPrice !== undefined) variantUpdate.retailPrice = updateData.defaultRetailPrice;
        if (updateData.shippingCharge !== undefined) variantUpdate.shippingCharge = updateData.shippingCharge;
        if (updateData.vatEnabled !== undefined) variantUpdate.vatEnabled = updateData.vatEnabled;
        if (updateData.vatRate !== undefined) variantUpdate.vatRate = updateData.vatRate;

        if (Object.keys(variantUpdate).length > 0) {
          await ProductVariant.findByIdAndUpdate(singleVariant._id, { $set: variantUpdate });
          if (updateData.defaultCostPrice !== undefined && updateData.defaultCostPrice !== prevVariantCost) {
            await ProductCostHistory.create({
              organizationId: req.tenantId,
              canonicalVariantId: singleVariant._id,
              oldCost: prevVariantCost,
              newCost: updateData.defaultCostPrice,
              reason: 'Master Catalog product edit',
            });
          }
        }
      }

      await NotificationService.notifyProductModified({
        organizationId: req.tenantId,
        productTitle: product.title,
        source: 'Platform Catalog Editor',
        changesSummary: `Updated status: ${product.status}, default retail price: ${product.defaultRetailPrice}.`,
        link: '/products',
      });

      // Automatically propagate updates to mapped channels (eBay, Shopify) for real-time consistency
      try {
        const mappings = await ProductMapping.find({
          organizationId: req.tenantId,
          canonicalProductId: product._id,
          status: MappingStatus.MAPPED,
        })
          .populate('channelConnectionId')
          .populate('channelProductId')
          .populate('canonicalVariantId')
          .lean();

        const isMultiVariant = variants.length > 1;

        for (const m of mappings) {
          const conn: any = m.channelConnectionId;
          const chProd: any = m.channelProductId;
          const variant: any = m.canonicalVariantId;
          if (!conn || conn.status !== ChannelStatus.ACTIVE || !chProd) continue;
          if (chProd.status === ChannelProductStatus.ENDED) continue;

          const { pricing, feePercent, finalPrice } = resolveMappingPricing({
            mapping: m,
            product,
            variant,
            connection: conn,
            channelType: conn.channelType,
            preferVariantOverSnapshot: pricingTouched,
          });
          const targetTitle = isMultiVariant ? (chProd.title || product.title) : product.title;

          if (conn.channelType === ChannelType.EBAY && chProd?.sku) {
            try {
              const { host, token } = await EbayService.getValidCredentials(conn);
              const invItem = await InventoryItem.findOne({
                organizationId: req.tenantId,
                canonicalVariantId: m.canonicalVariantId?._id || m.canonicalVariantId,
              });
              const targetStock = invItem?.availableToAllocate ?? chProd.inventoryQuantity ?? 0;
              const existingListingId = chProd.externalListingId || (chProd.externalProductId && /^\d+$/.test(chProd.externalProductId) ? chProd.externalProductId : undefined);
              await EbayService.setInventoryItem(host, token, chProd.sku, {
                title: targetTitle,
                description: product.description || product.title,
                quantity: targetStock,
                price: finalPrice,
                images: (product.images || []).map((img: any) => typeof img === 'string' ? img : img.url).filter(Boolean),
                brand: product.brand,
                category: product.category,
                marketplaceId: conn.config?.marketplaceId || (conn.name.toLowerCase().includes('uk') || conn.name.toLowerCase().includes('gem') ? 'EBAY_GB' : undefined),
                listingId: existingListingId,
                allowRepublishIfEnded: true,
              });
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  title: targetTitle,
                  price: finalPrice,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                },
              });
              await ProductMapping.findByIdAndUpdate(m._id, {
                $set: {
                  lastPricingSnapshot: {
                    costPrice: pricing.costPrice,
                    profit: pricing.profit,
                    basePrice: pricing.basePrice,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: feePercent,
                    vatEnabled: pricing.vatEnabled,
                    vatRate: pricing.vatRate,
                    finalStorePrice: finalPrice,
                    stock: targetStock,
                    syncedAt: new Date(),
                  },
                },
              });
              logger.info(`Auto-propagated product update to eBay for SKU ${chProd.sku}`);
            } catch (ebayErr: any) {
              logger.warn(`Failed to auto-propagate product update to eBay for SKU ${chProd.sku}: ${ebayErr.message}`);
            }
          } else if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.updateProduct(domain, token, chProd.externalProductId, {
                title: product.title,
                description: product.description,
                brand: product.brand,
                category: product.category,
                tags: product.tags,
                images: (product.images || []).map((img: any) => typeof img === 'string' ? img : img.url),
              });
              if (chProd.externalVariantId && finalPrice > 0) {
                await ShopifyService.updateVariantPrice(
                  domain,
                  token,
                  chProd.externalVariantId,
                  finalPrice
                );
              }
              await ChannelProduct.findByIdAndUpdate(chProd._id, {
                $set: {
                  title: targetTitle,
                  price: finalPrice,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                },
              });
              await ProductMapping.findByIdAndUpdate(m._id, {
                $set: {
                  lastPricingSnapshot: {
                    costPrice: pricing.costPrice,
                    profit: pricing.profit,
                    basePrice: pricing.basePrice,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: feePercent,
                    vatEnabled: pricing.vatEnabled,
                    vatRate: pricing.vatRate,
                    finalStorePrice: finalPrice,
                    stock: chProd.inventoryQuantity ?? 0,
                    syncedAt: new Date(),
                  },
                },
              });
              logger.info(`Auto-propagated product update to Shopify for product ${chProd.externalProductId}`);
            } catch (shErr: any) {
              logger.warn(`Failed to auto-propagate product update to Shopify: ${shErr.message}`);
            }
          }
        }
      } catch (propErr: any) {
        logger.error(`Error auto-propagating product update to channels: ${propErr.message}`);
      }

      return res.json({
        success: true,
        data: product,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to update product' },
      });
    }
  }

  // DELETE /api/v1/products/:id - Unmap from all channels & permanently delete from platform
  static async delete(req: Request, res: Response) {
    return ProductsController.unmapAndDelete(req, res);
  }

  /**
   * Helper to execute deletion of a single product from connected external stores and platform database.
   */
  static async executeProductDeletion(
    productId: string,
    tenantId: string,
    deleteFromStores: boolean
  ): Promise<{
    success: boolean;
    productId: string;
    title: string;
    masterSku: string;
    unmappedCount: number;
    unmappedStores: string[];
    error?: string;
  }> {
    const product = await CanonicalProduct.findOne({
      _id: productId,
      organizationId: tenantId,
    });

    if (!product) {
      return {
        success: false,
        productId,
        title: '',
        masterSku: '',
        unmappedCount: 0,
        unmappedStores: [],
        error: 'Product not found',
      };
    }

    // 1. Find all variants of this canonical product
    const variants = await ProductVariant.find({
      organizationId: tenantId,
      canonicalProductId: product._id,
    });
    const variantIds = variants.map((v) => v._id);

    // 2. Find all mappings for this product or any of its variants
    const mappings = await ProductMapping.find({
      organizationId: tenantId,
      $or: [
        { canonicalProductId: product._id },
        { canonicalVariantId: { $in: variantIds } },
      ],
    })
      .populate('channelConnectionId')
      .populate('channelProductId');

    let unmappedCount = 0;
    const unmappedStores: string[] = [];

    // 3. For each mapping: un-map, and optionally delete on external channels if deleteFromStores is true
    for (const m of mappings) {
      const conn: any = m.channelConnectionId;
      const chProd: any = m.channelProductId;
      if (!conn) continue;

      if (deleteFromStores) {
        if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);
            const ok = await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
            if (ok) {
              unmappedStores.push(`Shopify (${conn.name})`);
              unmappedCount++;
            }
          } catch (shErr: any) {
            logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
          }
        } else if (conn.channelType === ChannelType.EBAY) {
          try {
            const sku =
              chProd?.sku ||
              variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
              product.masterSku;
            const rawListing =
              chProd?.externalListingId ||
              chProd?.externalProductId ||
              chProd?.rawPayload?.listingId ||
              chProd?.rawPayload?.itemId ||
              chProd?.rawPayload?.ebayItem?.listingId ||
              chProd?.rawPayload?.ebayItem?.itemId ||
              chProd?.sku;
            const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { siteId } = EbayService.resolveMarketplace(conn);
            const ok = await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
            if (ok) {
              unmappedStores.push(`eBay (${conn.name})`);
              unmappedCount++;
            }
          } catch (ebErr: any) {
            logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
          }
        } else if (conn.channelType === ChannelType.CUSTOM_STORE) {
          unmappedStores.push(`Custom Store (${conn.name})`);
          unmappedCount++;
        }

        if (chProd?._id) {
          await ChannelProduct.findByIdAndUpdate(chProd._id, {
            $set: {
              status: ChannelProductStatus.ENDED,
              syncStatus: SyncStatus.OUT_OF_SYNC,
              rawPayload: {
                ...(chProd.rawPayload || {}),
                storeListingPreserved: false,
                platformDeletedAt: new Date().toISOString(),
              },
            },
          });
        }
      } else {
        // Unmap only: keep store listing alive on eBay / Shopify, mark ENDED tombstone locally so background sync skips it
        if (conn.channelType === ChannelType.SHOPIFY) {
          unmappedStores.push(`Shopify (${conn.name})`);
        } else if (conn.channelType === ChannelType.EBAY) {
          unmappedStores.push(`eBay (${conn.name})`);
        } else {
          unmappedStores.push(`${conn.name}`);
        }
        unmappedCount++;

        if (chProd?._id) {
          await ChannelProduct.findByIdAndUpdate(chProd._id, {
            $set: {
              status: ChannelProductStatus.ENDED,
              syncStatus: SyncStatus.OUT_OF_SYNC,
              rawPayload: {
                ...(chProd.rawPayload || {}),
                storeListingPreserved: true,
                platformDeletedAt: new Date().toISOString(),
              },
            },
          });
        }
      }
    }

    // 4. Cascade delete database entities in a transaction
    await runInTransaction(async (session) => {
      const opts = session ? { session } : {};

      await ProductMapping.deleteMany(
        {
          organizationId: tenantId,
          $or: [
            { canonicalProductId: product._id },
            { canonicalVariantId: { $in: variantIds } },
          ],
        },
        opts
      );

      await InventoryMovement.deleteMany(
        {
          organizationId: tenantId,
          canonicalVariantId: { $in: variantIds },
        },
        opts
      );

      const allSkus = [product.masterSku, ...variants.map((v) => v.sku)].filter(Boolean);
      await InventoryItem.deleteMany(
        {
          organizationId: tenantId,
          $or: [
            { canonicalVariantId: { $in: variantIds } },
            { sku: { $in: allSkus } },
          ],
        },
        opts
      );

      await ProductCostHistory.deleteMany(
        {
          organizationId: tenantId,
          canonicalVariantId: { $in: variantIds },
        },
        opts
      );

      await ProductVariant.deleteMany(
        {
          organizationId: tenantId,
          canonicalProductId: product._id,
        },
        opts
      );

      await CanonicalProduct.deleteOne(
        {
          _id: product._id,
          organizationId: tenantId,
        },
        opts
      );
    });

    return {
      success: true,
      productId,
      title: product.title,
      masterSku: product.masterSku,
      unmappedCount,
      unmappedStores,
    };
  }

  // POST /api/v1/products/:id/unmap-channel
  // Unmaps a product from a single specific channel, strictly preserving canonical product & variants
  static async unmapChannel(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { channelConnectionId, deleteFromStore = false } = req.body;

      if (!channelConnectionId) {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide channelConnectionId to unmap', code: 'INVALID_INPUT' },
        });
      }

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        organizationId: req.tenantId,
        canonicalProductId: product._id,
      });
      const variantIds = variants.map((v) => v._id);

      const mappings = await ProductMapping.find({
        organizationId: req.tenantId,
        channelConnectionId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      })
        .populate('channelConnectionId')
        .populate('channelProductId');

      if (mappings.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Product is not mapped to this channel', code: 'NOT_MAPPED' },
        });
      }

      let storeName = 'Sales Channel';
      const doDeleteStoreListing =
        deleteFromStore === true ||
        deleteFromStore === 'true' ||
        req.query?.deleteFromStore === 'true';

      for (const m of mappings) {
        const conn: any = m.channelConnectionId;
        const chProd: any = m.channelProductId;
        if (!conn) continue;
        storeName = conn.name || storeName;

        if (doDeleteStoreListing) {
          if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
            } catch (shErr: any) {
              logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
            }
          } else if (conn.channelType === ChannelType.EBAY) {
            try {
              const sku =
                chProd?.sku ||
                variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
                product.masterSku;
              const rawListing =
                chProd?.externalListingId ||
                chProd?.externalProductId ||
                chProd?.rawPayload?.listingId ||
                chProd?.rawPayload?.itemId ||
                chProd?.rawPayload?.ebayItem?.listingId ||
                chProd?.rawPayload?.ebayItem?.itemId ||
                chProd?.sku;
              const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { siteId } = EbayService.resolveMarketplace(conn);
              await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
            } catch (ebErr: any) {
              logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
            }
          }

          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                status: ChannelProductStatus.ENDED,
                syncStatus: SyncStatus.OUT_OF_SYNC,
                rawPayload: {
                  ...(chProd.rawPayload || {}),
                  storeListingPreserved: false,
                  unmappedAt: new Date().toISOString(),
                },
              },
            });
          }
        } else {
          // Detach only: keep store listing active on Shopify/eBay and record ENDED tombstone locally
          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                status: ChannelProductStatus.ENDED,
                syncStatus: SyncStatus.OUT_OF_SYNC,
                rawPayload: {
                  ...(chProd.rawPayload || {}),
                  storeListingPreserved: true,
                  unmappedAt: new Date().toISOString(),
                },
              },
            });
          }
        }
      }

      // Mark ProductMapping as UNMAPPED (instead of deleting) so background sync never auto-remaps until explicitly imported/mapped
      await ProductMapping.updateMany(
        {
          organizationId: req.tenantId,
          channelConnectionId,
          $or: [
            { canonicalProductId: product._id },
            { canonicalVariantId: { $in: variantIds } },
          ],
        },
        {
          $set: {
            status: MappingStatus.UNMAPPED,
            unmappedAt: new Date(),
            unmappedReason: doDeleteStoreListing
              ? 'Unmapped and removed from store'
              : 'Unmapped from platform (store listing preserved)',
          },
        }
      );

      // Count remaining active mappings for this product
      const remainingMappings = await ProductMapping.countDocuments({
        organizationId: req.tenantId,
        status: MappingStatus.MAPPED,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      });

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Unmapped from ${storeName}`,
        message: `Product "${product.title}" was successfully unmapped from ${storeName}${doDeleteStoreListing ? ' (store listing removed)' : ''
          }. Platform master product preserved.`,
        severity: NotificationSeverity.INFO,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      return res.json({
        success: true,
        data: {
          message: `Product "${product.title}" successfully unmapped from ${storeName}. Master product preserved on platform.`,
          channelConnectionId,
          storeName,
          remainingMappedCount: remainingMappings,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap product from channel:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap product from channel' },
      });
    }
  }

  // POST /api/v1/products/:id/unmap-all-channels
  // Master unmap: detaches product from all connected channels, keeping master canonical product intact
  static async unmapAllChannels(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const deleteFromStores =
        req.body?.deleteFromStores === true ||
        req.body?.deleteFromStores === 'true' ||
        req.query?.deleteFromStores === 'true';

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        organizationId: req.tenantId,
        canonicalProductId: product._id,
      });
      const variantIds = variants.map((v) => v._id);

      const mappings = await ProductMapping.find({
        organizationId: req.tenantId,
        $or: [
          { canonicalProductId: product._id },
          { canonicalVariantId: { $in: variantIds } },
        ],
      })
        .populate('channelConnectionId')
        .populate('channelProductId');

      const unmappedStores: string[] = [];

      for (const m of mappings) {
        const conn: any = m.channelConnectionId;
        const chProd: any = m.channelProductId;
        if (!conn) continue;

        if (deleteFromStores) {
          if (conn.channelType === ChannelType.SHOPIFY && chProd?.externalProductId) {
            try {
              const { domain, token } = ShopifyService.getCredentials(conn);
              await ShopifyService.deleteProduct(domain, token, chProd.externalProductId);
              unmappedStores.push(`Shopify (${conn.name})`);
            } catch (shErr: any) {
              logger.warn(`Could not delete product ${chProd.externalProductId} from Shopify: ${shErr.message}`);
            }
          } else if (conn.channelType === ChannelType.EBAY) {
            try {
              const sku =
                chProd?.sku ||
                variants.find((v) => v._id.toString() === m.canonicalVariantId?.toString())?.sku ||
                product.masterSku;
              const rawListing =
                chProd?.externalListingId ||
                chProd?.externalProductId ||
                chProd?.rawPayload?.listingId ||
                chProd?.rawPayload?.itemId ||
                chProd?.rawPayload?.ebayItem?.listingId ||
                chProd?.rawPayload?.ebayItem?.itemId ||
                chProd?.sku;
              const listingId = String(rawListing || '').match(/\d{9,14}/)?.[0];
              const { host, token } = await EbayService.getValidCredentials(conn);
              const { siteId } = EbayService.resolveMarketplace(conn);
              await EbayService.deleteInventoryItem(host, token, sku, listingId, siteId);
              unmappedStores.push(`eBay (${conn.name})`);
            } catch (ebErr: any) {
              logger.warn(`Could not delete eBay item for product ${product.masterSku}: ${ebErr.message}`);
            }
          } else if (conn.channelType === ChannelType.CUSTOM_STORE) {
            unmappedStores.push(`Custom Store (${conn.name})`);
          }

          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                status: ChannelProductStatus.ENDED,
                syncStatus: SyncStatus.OUT_OF_SYNC,
                rawPayload: {
                  ...(chProd.rawPayload || {}),
                  storeListingPreserved: false,
                  unmappedAt: new Date().toISOString(),
                },
              },
            });
          }
        } else {
          unmappedStores.push(conn.name);
          if (chProd?._id) {
            await ChannelProduct.findByIdAndUpdate(chProd._id, {
              $set: {
                status: ChannelProductStatus.ENDED,
                syncStatus: SyncStatus.OUT_OF_SYNC,
                rawPayload: {
                  ...(chProd.rawPayload || {}),
                  storeListingPreserved: true,
                  unmappedAt: new Date().toISOString(),
                },
              },
            });
          }
        }
      }

      // Mark all ProductMapping records for this product as UNMAPPED so background sync skips them
      await ProductMapping.updateMany(
        {
          organizationId: req.tenantId,
          $or: [
            { canonicalProductId: product._id },
            { canonicalVariantId: { $in: variantIds } },
          ],
        },
        {
          $set: {
            status: MappingStatus.UNMAPPED,
            unmappedAt: new Date(),
            unmappedReason: deleteFromStores
              ? 'Unmapped from all stores and removed from stores'
              : 'Unmapped from all stores (store listings preserved)',
          },
        }
      );

      // DO NOT delete CanonicalProduct, ProductVariant, InventoryItem!
      const storeDetails =
        unmappedStores.length > 0
          ? `unmapped from ${Array.from(new Set(unmappedStores)).join(', ')}`
          : 'unmapped from all channels';

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Unmapped from All Stores: ${product.title}`,
        message: `Product "${product.title}" (${product.masterSku}) was successfully ${storeDetails}. Canonical master product is preserved.`,
        severity: NotificationSeverity.INFO,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      return res.json({
        success: true,
        data: {
          message: `Product "${product.title}" was ${storeDetails}. It remains active in your platform catalog as 0 Mapped.`,
          unmappedCount: mappings.length,
          remainingMappedCount: 0,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap product from all channels:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap product from all channels' },
      });
    }
  }

  // POST /api/v1/products/:id/unmap-and-delete
  static async unmapAndDelete(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const deleteFromStores =
        req.body?.deleteFromStores === true ||
        req.body?.deleteFromStores === 'true' ||
        req.query?.deleteFromStores === 'true';

      const result = await ProductsController.executeProductDeletion(
        id,
        req.tenantId!,
        deleteFromStores
      );

      if (!result.success) {
        return res.status(404).json({
          success: false,
          error: { message: result.error || 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const storeDetails =
        result.unmappedStores.length > 0
          ? deleteFromStores
            ? `unmapped & removed from ${Array.from(new Set(result.unmappedStores)).join(', ')}`
            : `unmapped from ${Array.from(new Set(result.unmappedStores)).join(', ')} (store listings kept active)`
          : 'unmapped from all channels';

      await NotificationService.create({
        organizationId: req.tenantId!,
        title: `Product Deleted and Unmapped: ${result.title}`,
        message: `Product "${result.title}" (${result.masterSku}) was successfully ${storeDetails} and deleted from the platform.`,
        severity: NotificationSeverity.WARNING,
        category: NotificationCategory.INTEGRATION,
        link: '/products',
      });

      logger.info(
        `[Product Unmap & Delete] Product "${result.title}" (${id}) unmapped from ${result.unmappedCount} channel listings and deleted from platform`
      );

      return res.json({
        success: true,
        data: {
          message: `Product "${result.title}" successfully ${storeDetails} and deleted from platform catalog.`,
          unmappedCount: result.unmappedCount,
        },
      });
    } catch (error: any) {
      logger.error('Failed to unmap and delete product:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to unmap and delete product' },
      });
    }
  }

  // POST /api/v1/products/bulk-delete
  static async bulkDelete(req: Request, res: Response) {
    try {
      const { productIds, deleteFromStores = false } = req.body;

      if (!Array.isArray(productIds) || productIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide an array of productIds to delete' },
        });
      }

      const uniqueIds = Array.from(new Set(productIds.map((id: any) => String(id)).filter(Boolean)));
      if (uniqueIds.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No valid productIds provided' },
        });
      }

      const succeeded: any[] = [];
      const failed: any[] = [];
      let totalUnmapped = 0;
      const allStores: string[] = [];

      for (const pId of uniqueIds) {
        try {
          const resDel = await ProductsController.executeProductDeletion(
            pId,
            req.tenantId!,
            deleteFromStores
          );
          if (resDel.success) {
            succeeded.push({
              id: resDel.productId,
              title: resDel.title,
              masterSku: resDel.masterSku,
            });
            totalUnmapped += resDel.unmappedCount;
            allStores.push(...resDel.unmappedStores);
          } else {
            failed.push({ id: pId, error: resDel.error || 'Failed to delete' });
          }
        } catch (err: any) {
          logger.error(`Error deleting product ${pId} in bulkDelete:`, err);
          failed.push({ id: pId, error: err.message || 'Unexpected deletion error' });
        }
      }

      const uniqueStores = Array.from(new Set(allStores));
      const storeDetails =
        uniqueStores.length > 0
          ? deleteFromStores
            ? `removed from ${uniqueStores.join(', ')}`
            : `unmapped from ${uniqueStores.join(', ')} (store listings kept active)`
          : 'unmapped from all channels';

      if (succeeded.length > 0) {
        await NotificationService.create({
          organizationId: req.tenantId!,
          title: `Bulk Deletion: ${succeeded.length} Product(s) Deleted`,
          message: `${succeeded.length} product(s) were successfully ${storeDetails} and removed from the platform.`,
          severity: NotificationSeverity.WARNING,
          category: NotificationCategory.INTEGRATION,
          link: '/products',
        });
      }

      return res.json({
        success: true,
        data: {
          message: `Successfully deleted ${succeeded.length} of ${uniqueIds.length} product(s)${uniqueStores.length > 0 ? ` (${storeDetails})` : ''}.`,
          deletedCount: succeeded.length,
          failedCount: failed.length,
          totalRequested: uniqueIds.length,
          succeeded,
          failed,
          unmappedCount: totalUnmapped,
          affectedStores: uniqueStores,
        },
      });
    } catch (error: any) {
      logger.error('Failed to perform bulk product deletion:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to perform bulk product deletion' },
      });
    }
  }

  // GET /api/v1/products/summary-counts - Returns unified catalog and multi-store channel statistics
  static async getSummaryCounts(req: Request, res: Response) {
    try {
      const tenantId = req.tenantId;
      const tenantOrgId = tenantId && mongoose.Types.ObjectId.isValid(tenantId)
        ? new mongoose.Types.ObjectId(tenantId)
        : tenantId;

      const scopedChannelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();

      // 1. Fetch active channels (preserve ENDED eBay tombstones so deleted listings never resurrect)
      const channelConnQuery: any = {
        organizationId: tenantId,
        status: ChannelStatus.ACTIVE,
      };
      if (scopedChannelId) {
        channelConnQuery._id = scopedChannelId;
      }
      const activeChannels = await ChannelConnection.find(channelConnQuery).lean();

      const activeChannelIds = activeChannels.map((c) => c._id);
      const activeChannelObjectIds = activeChannels
        .map((c) => (mongoose.Types.ObjectId.isValid(c._id) ? new mongoose.Types.ObjectId(c._id) : null))
        .filter(Boolean);

      const channelFilterList = Array.from(
        new Set([...activeChannelIds, ...activeChannelObjectIds])
      );
      const orgFilterList = [tenantId, tenantOrgId].filter(Boolean);

      const [
        totalMasterProducts,
        totalVariants,
        rawActiveMappings,
        storeProductCountsAgg,
        listingCountsAgg,
      ] = await Promise.all([
        CanonicalProduct.countDocuments({ organizationId: tenantId }),
        ProductVariant.countDocuments({ organizationId: tenantId }),
        ProductMapping.find(
          {
            organizationId: tenantId,
            channelConnectionId: { $in: activeChannelIds },
            status: MappingStatus.MAPPED,
          },
          { canonicalProductId: 1, channelConnectionId: 1, channelProductId: 1 }
        )
          .populate('channelProductId', 'status')
          .lean(),
        ChannelProduct.aggregate([
          {
            $match: {
              organizationId: { $in: orgFilterList },
              channelConnectionId: { $in: channelFilterList },
              status: ChannelProductStatus.ACTIVE,
            },
          },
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
              totalStoreProducts: { $sum: 1 },
            },
          },
        ]),
        ChannelProduct.aggregate([
          {
            $match: {
              organizationId: { $in: orgFilterList },
              channelConnectionId: { $in: channelFilterList },
              status: ChannelProductStatus.ACTIVE,
            },
          },
          { $group: { _id: '$channelConnectionId', totalListings: { $sum: 1 } } },
        ]),
      ]);

      // Only count mappings tied to currently ACTIVE ChannelProducts so coverage never exceeds 100%
      const activeMappings = rawActiveMappings.filter(
        (m: any) => m.channelProductId && m.channelProductId.status === ChannelProductStatus.ACTIVE
      );
      const mappedCountByChannel = new Map<string, number>();
      for (const m of activeMappings as any[]) {
        const chIdStr = m.channelConnectionId?.toString();
        if (chIdStr) {
          mappedCountByChannel.set(chIdStr, (mappedCountByChannel.get(chIdStr) || 0) + 1);
        }
      }

      const channelBreakdown: Record<
        string,
        {
          channelId: string;
          channelName: string;
          channelType: string;
          storeProductsCount: number;
          productsCount: number;
          listingsCount: number;
          mappedCount: number;
          mappedCanonicalCount: number;
          mappedPercentage: number;
        }
      > = {};

      const channelCanonicalProdsMap: Record<string, Set<string>> = {};

      for (const ch of activeChannels) {
        const chIdStr = ch._id.toString();
        const storeProds =
          storeProductCountsAgg.find((s) => s._id?.toString() === chIdStr)?.totalStoreProducts || 0;
        const listings =
          listingCountsAgg.find((l) => l._id?.toString() === chIdStr)?.totalListings || 0;
        const mapped = Math.min(listings, mappedCountByChannel.get(chIdStr) || 0);

        channelBreakdown[chIdStr] = {
          channelId: chIdStr,
          channelName: ch.name,
          channelType: ch.channelType,
          storeProductsCount: storeProds,
          productsCount: storeProds || listings,
          listingsCount: listings,
          mappedCount: mapped,
          mappedCanonicalCount: 0,
          mappedPercentage: listings > 0 ? Math.min(100, Math.round((mapped / listings) * 100)) : 0,
        };
        channelCanonicalProdsMap[chIdStr] = new Set();
      }

      const mappedCanonicalIds = new Set<string>();
      const prodToChannelMap = new Map<string, Set<string>>();

      for (const m of activeMappings) {
        const prodId = m.canonicalProductId?.toString();
        const chId = m.channelConnectionId?.toString();
        if (prodId) {
          mappedCanonicalIds.add(prodId);
          if (chId && channelCanonicalProdsMap[chId]) {
            channelCanonicalProdsMap[chId].add(prodId);
          }
          if (chId) {
            if (!prodToChannelMap.has(prodId)) {
              prodToChannelMap.set(prodId, new Set<string>());
            }
            prodToChannelMap.get(prodId)!.add(chId);
          }
        }
      }

      for (const chId in channelCanonicalProdsMap) {
        if (channelBreakdown[chId]) {
          channelBreakdown[chId].mappedCanonicalCount = channelCanonicalProdsMap[chId].size;
        }
      }

      // Products with strictly 0 active mappings (added in platform, not on any channel)
      const zeroMappedProducts = Math.max(0, totalMasterProducts - mappedCanonicalIds.size);

      // Incomplete mapped products (mapped to at least 1 channel, but missing at least 1 active channel)
      let incompleteMappedProducts = 0;
      if (activeChannels.length > 1) {
        for (const chSet of prodToChannelMap.values()) {
          if (chSet.size > 0 && chSet.size < activeChannels.length) {
            incompleteMappedProducts++;
          }
        }
      }

      const shopifyChannels = activeChannels.filter((c) => c.channelType === ChannelType.SHOPIFY);
      const ebayChannels = activeChannels.filter((c) => c.channelType === ChannelType.EBAY);
      const customChannels = activeChannels.filter((c) => c.channelType === ChannelType.CUSTOM_STORE);

      const buildChannelStats = (channels: typeof activeChannels, defaultName: string, channelTypeStr: string) => {
        if (channels.length === 0) {
          return {
            channelId: '',
            channelName: defaultName,
            channelType: channelTypeStr,
            storeProductsCount: 0,
            productsCount: 0,
            listingsCount: 0,
            mappedCount: 0,
            mappedCanonicalCount: 0,
            mappedPercentage: 0,
          };
        }

        let storeProductsCount = 0;
        let listingsCount = 0;
        let mappedCount = 0;
        const unionCanonicalProdIds = new Set<string>();

        for (const ch of channels) {
          const b = channelBreakdown[ch._id.toString()];
          if (b) {
            storeProductsCount += b.storeProductsCount;
            listingsCount += b.listingsCount;
            mappedCount += b.mappedCount;
          }
          for (const pid of channelCanonicalProdsMap[ch._id.toString()] || []) {
            unionCanonicalProdIds.add(pid);
          }
        }

        const mappedPercentage = listingsCount > 0 ? Math.min(100, Math.round((mappedCount / listingsCount) * 100)) : 0;

        return {
          channelId: channels[0]._id.toString(),
          channelName: channels.length > 1 ? `${defaultName} (${channels.length} Stores)` : channels[0].name,
          channelType: channelTypeStr,
          storeProductsCount,
          productsCount: storeProductsCount || listingsCount,
          listingsCount,
          mappedCount,
          mappedCanonicalCount: unionCanonicalProdIds.size,
          mappedPercentage,
        };
      };

      const shopifyStats = buildChannelStats(shopifyChannels, 'Shopify', 'SHOPIFY');
      const ebayStats = buildChannelStats(ebayChannels, 'eBay', 'EBAY');
      const customStats = buildChannelStats(customChannels, 'Custom Store', 'CUSTOM_STORE');

      return res.json({
        success: true,
        data: {
          totalMasterProducts,
          totalVariants,
          totalTrackedSkus: totalVariants,
          totalMappings: activeMappings.length,
          zeroMappedProducts,
          incompleteMappedProducts,
          totalNeedsMapping: zeroMappedProducts + incompleteMappedProducts,
          channelBreakdown,
          shopify: shopifyStats,
          ebay: ebayStats,
          custom: customStats,
          activeChannelsCount: activeChannels.length,
        },
      });
    } catch (error: any) {
      logger.error('Failed to get summary counts:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch catalog summary counts' },
      });
    }
  }

  // GET /api/v1/products/zero-mapped - List all canonical products with 0 active mappings or unmapped from channels
  static async listZeroMapped(req: Request, res: Response) {
    try {
      const search = (req.query.search as string) || '';
      const filter = (req.query.filter as string) || 'all';

      const activeChannels = await ChannelConnection.find({
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      }).lean();

      const prodQuery: any = { organizationId: req.tenantId };
      if (search) {
        const safeSearch = escapeRegex(search);
        prodQuery.$or = [
          { title: { $regex: safeSearch, $options: 'i' } },
          { masterSku: { $regex: safeSearch, $options: 'i' } },
          { brand: { $regex: safeSearch, $options: 'i' } },
        ];
      }

      const products = await CanonicalProduct.find(prodQuery)
        .sort({ createdAt: -1 })
        .lean();

      const productIds = products.map((p) => p._id);

      const variants = await ProductVariant.find({
        canonicalProductId: { $in: productIds },
        organizationId: req.tenantId,
      }).lean();

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
        organizationId: req.tenantId,
      }).lean();

      const mappings = await ProductMapping.find({
        canonicalProductId: { $in: productIds },
        organizationId: req.tenantId,
      })
        .populate('channelConnectionId', 'name channelType status')
        .lean();

      const enrichedList: any[] = [];

      for (const prod of products) {
        const prodVariants = variants.filter(
          (v) => v.canonicalProductId.toString() === prod._id.toString()
        );
        const prodMappings = mappings.filter(
          (m) => m.canonicalProductId.toString() === prod._id.toString()
        );

        const activeMapped = prodMappings.filter((m) => m.status === MappingStatus.MAPPED);
        const unmapped = prodMappings.filter((m) => m.status === MappingStatus.UNMAPPED);

        const totalStock = prodVariants.reduce((sum, v) => {
          const inv = inventoryItems.find(
            (i) => i.canonicalVariantId.toString() === v._id.toString()
          );
          return sum + (inv?.trackedStock || 0);
        }, 0);

        const unmappedFrom = unmapped.map((m: any) => ({
          channelConnectionId: m.channelConnectionId?._id || m.channelConnectionId,
          channelName: m.channelConnectionId?.name || 'Store',
          channelType: m.channelConnectionId?.channelType || m.channelType,
          unmappedAt: m.unmappedAt || m.updatedAt,
          unmappedReason: m.unmappedReason || 'Unmapped from product mapping page',
        }));

        const activeChannelsList = activeMapped.map((m: any) => ({
          channelConnectionId: m.channelConnectionId?._id || m.channelConnectionId,
          channelName: m.channelConnectionId?.name || 'Store',
          channelType: m.channelConnectionId?.channelType || m.channelType,
        }));

        const activeChannelIdSet = new Set(
          activeChannelsList.map((c) => String(c.channelConnectionId))
        );

        const availableChannels = activeChannels.map((c: any) => {
          const isMapped = activeChannelIdSet.has(String(c._id));
          const wasUnmapped = unmapped.some(
            (u: any) => String(u.channelConnectionId?._id || u.channelConnectionId) === String(c._id)
          );
          return {
            channelConnectionId: c._id,
            channelName: c.name,
            channelType: c.channelType,
            isMapped,
            isPreviouslyUnmapped: wasUnmapped,
          };
        });

        const isZeroMapped = activeMapped.length === 0;
        const missingChannels = availableChannels.filter((c) => !c.isMapped);
        const isPartiallyMapped = activeMapped.length > 0 && missingChannels.length > 0;

        // Include all products that have 0 active mappings OR have unmapped channel records OR missing channels
        if (isZeroMapped || isPartiallyMapped || unmapped.length > 0) {
          enrichedList.push({
            ...prod,
            variants: prodVariants,
            totalStock,
            activeMappedCount: activeMapped.length,
            isZeroMapped,
            isPartiallyMapped,
            missingChannels,
            unmappedFrom,
            activeChannels: activeChannelsList,
            availableChannels,
          });
        }
      }

      let finalList = enrichedList;
      if (filter === 'zero_only') {
        finalList = enrichedList.filter((p) => p.isZeroMapped);
      } else if (filter === 'missing_ebay') {
        finalList = enrichedList.filter((p) =>
          p.missingChannels?.some((c: any) => c.channelType === ChannelType.EBAY)
        );
      } else if (filter === 'missing_shopify') {
        finalList = enrichedList.filter((p) =>
          p.missingChannels?.some((c: any) => c.channelType === ChannelType.SHOPIFY)
        );
      } else if (filter === 'unmapped_only') {
        finalList = enrichedList.filter((p) => (p.unmappedFrom || []).length > 0);
      }

      return res.json({
        success: true,
        data: finalList,
        totalZeroMapped: enrichedList.filter((p) => p.isZeroMapped).length,
        totalPartiallyMapped: enrichedList.filter((p) => p.isPartiallyMapped).length,
        totalWithUnmappedChannels: enrichedList.length,
        activeChannels: activeChannels.map((c: any) => ({
          id: c._id,
          name: c.name,
          channelType: c.channelType,
        })),
      });
    } catch (error: any) {
      logger.error('Failed to list 0-mapped products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list 0-mapped products' },
      });
    }
  }

  // POST /api/v1/products/:id/publish - Push/publish a canonical product to connected channels (Shopify, etc.)
  static async publish(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        channelConnectionId,
        channelConnectionIds,
        forceRepublish,
        markupPercent,
        channelMarkups,
        channelShippingCharges,
        channelVatSettings,
        channelProfits,
        channelConfigs,
        costPrice: reqCostPrice,
        profit: reqProfit,
        retailPrice: reqRetailPrice,
        vatEnabled: reqVatEnabled,
        vatRate: reqVatRate,
      } = req.body;

      const product = await CanonicalProduct.findOne({
        _id: id,
        organizationId: req.tenantId,
      });

      if (!product) {
        return res.status(404).json({
          success: false,
          error: { message: 'Product not found', code: 'NOT_FOUND' },
        });
      }

      const variants = await ProductVariant.find({
        canonicalProductId: product._id,
        organizationId: req.tenantId,
      });

      if (variants.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'Product has no variants to publish' },
        });
      }

      const variantIds = variants.map((v) => v._id);
      const inventoryItems = await InventoryItem.find({
        canonicalVariantId: { $in: variantIds },
        organizationId: req.tenantId,
      });

      // Find channel connections
      const connQuery: any = {
        organizationId: req.tenantId,
        status: ChannelStatus.ACTIVE,
      };

      const targetIds = Array.isArray(channelConnectionIds) && channelConnectionIds.length > 0
        ? channelConnectionIds
        : (channelConnectionId ? (Array.isArray(channelConnectionId) ? channelConnectionId : [channelConnectionId]) : null);

      if (targetIds && targetIds.length > 0) {
        connQuery._id = { $in: targetIds };
      }
      const connections = await ChannelConnection.find(connQuery);

      if (connections.length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No active sales channels found to publish to' },
        });
      }

      // Guard against duplicate pushing when !forceRepublish (single or multi-channel)
      let targetConnections = connections;
      const skippedAlreadyMapped: any[] = [];

      if (!forceRepublish) {
        const existingMappings = await ProductMapping.find({
          organizationId: req.tenantId,
          canonicalProductId: product._id,
          channelConnectionId: { $in: connections.map((c) => c._id) },
          status: MappingStatus.MAPPED,
        }).lean();

        const mappedConnIds = new Set(
          existingMappings.map((m: any) => String(m.channelConnectionId))
        );
        const mappedConnections = connections.filter((c) => mappedConnIds.has(String(c._id)));
        const unmappedConnections = connections.filter((c) => !mappedConnIds.has(String(c._id)));

        if (unmappedConnections.length === 0 && mappedConnections.length > 0) {
          const primaryConn = mappedConnections[0];
          return res.json({
            success: true,
            data: {
              alreadyMapped: true,
              channelId: primaryConn._id,
              channelName: primaryConn.name,
              channelType: primaryConn.channelType,
              alreadyMappedChannelIds: mappedConnections.map((c) => c._id),
              existingMappingsCount: existingMappings.length,
              message:
                mappedConnections.length === 1
                  ? `Product "${product.title}" is already mapped to ${primaryConn.name} (${primaryConn.channelType}). Do you want to push again?`
                  : `Product "${product.title}" is already synced with all selected channels (${mappedConnections.map((c) => c.name).join(', ')}).`,
            },
          });
        }

        if (mappedConnections.length > 0) {
          for (const mc of mappedConnections) {
            skippedAlreadyMapped.push({
              channelId: mc._id,
              channelName: mc.name,
              channelType: mc.channelType,
              status: 'SKIPPED_ALREADY_MAPPED',
            });
          }
          targetConnections = unmappedConnections;
        }
      }

      const results: any[] = [];

      // Determine effective shipping charge from request body, product variants, or canonical product
      const requestShipping = typeof req.body.shippingCharge === 'number' && !isNaN(req.body.shippingCharge) && req.body.shippingCharge > 0
        ? req.body.shippingCharge
        : (typeof req.body.shippingPrice === 'number' && !isNaN(req.body.shippingPrice) && req.body.shippingPrice > 0
          ? req.body.shippingPrice
          : 0);

      const maxVariantShipping = variants.reduce((max, v) => {
        const sc = typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) ? v.shippingCharge : 0;
        return Math.max(max, sc);
      }, 0);

      const effectiveProductShipping = requestShipping > 0
        ? requestShipping
        : (typeof product.shippingCharge === 'number' && !isNaN(product.shippingCharge) && product.shippingCharge > 0
          ? product.shippingCharge
          : (maxVariantShipping > 0 ? maxVariantShipping : 0));

      if (effectiveProductShipping > 0 && (!product.shippingCharge || product.shippingCharge === 0)) {
        await CanonicalProduct.findByIdAndUpdate(product._id, { $set: { shippingCharge: effectiveProductShipping } }).catch(() => { });
      }

      const computeVariantPublishPricing = (v: any, feePercent: number, fallbackRetail = 0, chIdStr?: string) => {
        const chConf: any = (chIdStr && channelConfigs?.[chIdStr]) || {};
        const chVat: any = (chIdStr && channelVatSettings?.[chIdStr]) || {};
        const rawChProfit: any = chIdStr ? channelProfits?.[chIdStr] : undefined;
        const chProfitObj = rawChProfit && typeof rawChProfit === 'object'
          ? rawChProfit
          : (typeof rawChProfit === 'number' ? { profit: rawChProfit } : {});

        const resolvedBase = resolveBaseCostAndProfit({
          costPrice: typeof v.costPrice === 'number' && v.costPrice > 0 ? v.costPrice : (product.defaultCostPrice || 0),
          profit: typeof v.profit === 'number' ? v.profit : product.defaultProfit,
          retailPrice: typeof v.retailPrice === 'number' && !isNaN(v.retailPrice) && v.retailPrice > 0
            ? v.retailPrice
            : (typeof product.defaultRetailPrice === 'number' && product.defaultRetailPrice > 0 ? product.defaultRetailPrice : fallbackRetail),
        });

        const explicitCostOverride = typeof chConf.costPrice === 'number' && !isNaN(chConf.costPrice) && chConf.costPrice >= 0
          ? chConf.costPrice
          : (typeof chProfitObj.costPrice === 'number' && !isNaN(chProfitObj.costPrice) && chProfitObj.costPrice >= 0
            ? chProfitObj.costPrice
            : (typeof reqCostPrice === 'number' && !isNaN(reqCostPrice) && reqCostPrice >= 0
              ? reqCostPrice
              : undefined));

        const explicitProfitOverride = typeof chConf.profit === 'number' && !isNaN(chConf.profit) && chConf.profit >= 0
          ? chConf.profit
          : (typeof chProfitObj.profit === 'number' && !isNaN(chProfitObj.profit) && chProfitObj.profit >= 0
            ? chProfitObj.profit
            : (typeof reqProfit === 'number' && !isNaN(reqProfit) && reqProfit >= 0 ? reqProfit : undefined));

        const explicitRetailOverride = typeof chConf.retailPrice === 'number' && !isNaN(chConf.retailPrice) && chConf.retailPrice > 0
          ? chConf.retailPrice
          : (typeof chProfitObj.retailPrice === 'number' && !isNaN(chProfitObj.retailPrice) && chProfitObj.retailPrice > 0
            ? chProfitObj.retailPrice
            : (typeof reqRetailPrice === 'number' && !isNaN(reqRetailPrice) && reqRetailPrice > 0 ? reqRetailPrice : undefined));

        const resolvedCost = explicitCostOverride !== undefined && explicitCostOverride > 0
          ? explicitCostOverride
          : (explicitCostOverride === 0 && explicitProfitOverride !== undefined && explicitProfitOverride > 0 && explicitRetailOverride === explicitProfitOverride
            ? 0
            : resolvedBase.costPrice);

        const resolvedProfit = explicitProfitOverride !== undefined
          ? explicitProfitOverride
          : resolvedBase.profit;

        const basePrice = explicitProfitOverride !== undefined
          ? (explicitRetailOverride !== undefined && explicitCostOverride !== undefined && explicitCostOverride > 0
            ? explicitRetailOverride
            : roundCurrency(resolvedCost + explicitProfitOverride))
          : (explicitRetailOverride !== undefined
            ? explicitRetailOverride
            : resolvedBase.retailPrice);

        const chShippingOverride = typeof chConf.shippingCharge === 'number' && !isNaN(chConf.shippingCharge) && chConf.shippingCharge >= 0
          ? chConf.shippingCharge
          : (chIdStr && typeof channelShippingCharges?.[chIdStr] === 'number' && !isNaN(channelShippingCharges[chIdStr]) && channelShippingCharges[chIdStr] >= 0
            ? channelShippingCharges[chIdStr]
            : undefined);

        const variantShipping = chShippingOverride !== undefined
          ? chShippingOverride
          : ((typeof v.shippingCharge === 'number' && !isNaN(v.shippingCharge) && v.shippingCharge > 0)
            ? v.shippingCharge
            : effectiveProductShipping);

        const storeConn = chIdStr
          ? connections.find((c) => c._id.toString() === chIdStr)
          : undefined;
        const effectiveVatEnabled = storeConn
          ? Boolean(storeConn.config?.vatEnabled)
          : (chConf.vatEnabled !== undefined
            ? Boolean(chConf.vatEnabled)
            : (chVat.vatEnabled !== undefined
              ? Boolean(chVat.vatEnabled)
              : (reqVatEnabled !== undefined
                ? Boolean(reqVatEnabled)
                : (v.vatEnabled !== undefined ? Boolean(v.vatEnabled) : Boolean(product.vatEnabled)))));

        const effectiveVatRate = effectiveVatEnabled
          ? (storeConn
            ? (typeof storeConn.config?.vatRate === 'number' && !isNaN(storeConn.config.vatRate)
              ? Math.min(100, Math.max(0, storeConn.config.vatRate))
              : 0)
            : (typeof chConf.vatRate === 'number' && !isNaN(chConf.vatRate)
              ? chConf.vatRate
              : (typeof chVat.vatRate === 'number' && !isNaN(chVat.vatRate)
                ? chVat.vatRate
                : (typeof reqVatRate === 'number' && !isNaN(reqVatRate)
                  ? reqVatRate
                  : (typeof v.vatRate === 'number' && !isNaN(v.vatRate) && v.vatRate > 0
                    ? v.vatRate
                    : (typeof product.vatRate === 'number' && !isNaN(product.vatRate) ? product.vatRate : 0))))))
          : 0;

        return calculateChannelPricing({
          costPrice: resolvedCost,
          profit: resolvedProfit,
          retailPrice: basePrice,
          shippingCharge: variantShipping,
          platformFeePercent: feePercent,
          vatEnabled: effectiveVatEnabled,
          vatRate: effectiveVatRate,
        });
      };

      for (const conn of targetConnections) {
        const chIdStr = conn._id.toString();
        const defaultFee = conn.channelType === ChannelType.EBAY
          ? 15
          : (conn.channelType === ChannelType.SHOPIFY ? 5 : 10);
        const chFeeOverride = typeof channelConfigs?.[chIdStr]?.markupPercent === 'number'
          ? channelConfigs[chIdStr].markupPercent
          : undefined;
        const feePercent = typeof channelMarkups?.[chIdStr] === 'number'
          ? channelMarkups[chIdStr]
          : (chFeeOverride !== undefined
            ? chFeeOverride
            : (typeof markupPercent === 'number' ? markupPercent : defaultFee));

        if (conn.channelType === ChannelType.SHOPIFY) {
          try {
            const { domain, token } = ShopifyService.getCredentials(conn);

            // Format variants with current stock and adjusted retail price ((base + shipping) + platform fee + VAT)
            const variantPayload = variants.map((v) => {
              const inv = inventoryItems.find(
                (i) => i.canonicalVariantId.toString() === v._id.toString()
              );
              const pricing = computeVariantPublishPricing(v, feePercent, 0, chIdStr);

              return {
                title: v.title,
                sku: v.sku,
                barcode: v.barcode,
                retailPrice: pricing.finalStorePrice,
                compareAtPrice: v.compareAtPrice,
                weight: v.weight,
                stockQuantity: inv?.trackedStock || 0,
              };
            });

            // Check if existing mapping with Shopify product exists to update rather than create duplicate
            const existingMapping = await ProductMapping.findOne({
              organizationId: req.tenantId,
              canonicalProductId: product._id,
              channelConnectionId: conn._id,
            }).populate('channelProductId');

            const existingChProd: any = existingMapping?.channelProductId;
            let shopifyProduct: any = null;

            if (existingChProd?.externalProductId) {
              try {
                shopifyProduct = await ShopifyService.updateProduct(
                  domain,
                  token,
                  existingChProd.externalProductId,
                  {
                    title: product.title,
                    description: product.description,
                    brand: product.brand,
                    category: product.category,
                    tags: product.tags,
                    images: (product.images || []).map((img: any) =>
                      typeof img === 'string' ? img : img.url
                    ),
                  }
                );
              } catch (updErr: any) {
                logger.warn(
                  `Could not update existing Shopify product ${existingChProd.externalProductId}, falling back to publish: ${updErr.message}`
                );
              }
            }

            if (!shopifyProduct) {
              shopifyProduct = await ShopifyService.publishProduct(domain, token, {
                title: product.title,
                description: product.description,
                brand: product.brand,
                category: product.category,
                tags: product.tags,
                images: (product.images || []).map((img: any) =>
                  typeof img === 'string' ? img : img.url
                ),
                variants: variantPayload,
              });
            } else {
              // Also update variant price & inventory for existing Shopify product
              for (let i = 0; i < variants.length; i++) {
                const srcVariant = variants[i];
                const shVariant =
                  shopifyProduct.variants?.find(
                    (sv: any) => sv.sku && srcVariant.sku && sv.sku.toUpperCase() === srcVariant.sku.toUpperCase()
                  ) ||
                  shopifyProduct.variants?.[i] ||
                  (variants.length === 1 ? shopifyProduct.variants?.[0] : undefined);
                if (shVariant) {
                  const pricing = computeVariantPublishPricing(srcVariant, feePercent, 0, chIdStr);

                  await ShopifyService.updateVariantPrice(
                    domain,
                    token,
                    String(shVariant.id),
                    pricing.finalStorePrice
                  );
                  const inv = inventoryItems.find(
                    (invItem) =>
                      invItem.canonicalVariantId.toString() === srcVariant._id.toString()
                  );
                  if (shVariant.inventory_item_id && inv) {
                    await ShopifyService.setInventoryLevel(
                      domain,
                      token,
                      String(shVariant.inventory_item_id),
                      inv.trackedStock || 0
                    );
                  }
                }
              }
            }

            // For each created/updated variant on Shopify, create/update ChannelProduct and ProductMapping
            const createdMappings: any[] = [];
            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const shVariant =
                shopifyProduct.variants?.find(
                  (sv: any) => sv.sku && platformVariant.sku && sv.sku.toUpperCase() === platformVariant.sku.toUpperCase()
                ) ||
                shopifyProduct.variants?.[i] ||
                (variants.length === 1 ? shopifyProduct.variants?.[0] : undefined);

              if (shVariant) {
                const pricing = computeVariantPublishPricing(platformVariant, feePercent, 0, chIdStr);
                const inv = inventoryItems.find(
                  (invItem) => invItem.canonicalVariantId.toString() === platformVariant._id.toString()
                );
                const pushedStock = inv?.trackedStock ?? shVariant.inventory_quantity ?? 0;

                const channelProd = await ChannelProduct.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    channelConnectionId: conn._id,
                    externalProductId: String(shopifyProduct.id),
                    externalVariantId: String(shVariant.id),
                  },
                  {
                    channelType: ChannelType.SHOPIFY,
                    title: `${shopifyProduct.title} - ${shVariant.title}`,
                    sku: shVariant.sku || platformVariant.sku,
                    barcode: shVariant.barcode || platformVariant.barcode || '',
                    price: parseFloat(shVariant.price) || pricing.finalStorePrice,
                    inventoryQuantity: pushedStock,
                    status: ChannelProductStatus.ACTIVE,
                    syncStatus: SyncStatus.SYNCED,
                    lastSyncedAt: new Date(),
                    rawPayload: {
                      product: shopifyProduct,
                      variant: shVariant,
                      shippingCharge: pricing.shippingCharge,
                      markupPercent: feePercent,
                      vatEnabled: pricing.vatEnabled,
                      vatRate: pricing.vatRate,
                    },
                  },
                  { upsert: true, new: true }
                );

                const mapping = await ProductMapping.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                  },
                  {
                    $set: {
                      canonicalProductId: product._id,
                      canonicalVariantId: platformVariant._id,
                      channelConnectionId: conn._id,
                      channelProductId: channelProd._id,
                      channelType: ChannelType.SHOPIFY,
                      mappingConfidence: MappingConfidence.EXACT_SKU,
                      syncPrice: true,
                      syncInventory: true,
                      priceModifier: {
                        type: 'PERCENTAGE',
                        value: feePercent,
                      },
                      lastPricingSnapshot: {
                        costPrice: pricing.costPrice,
                        profit: pricing.profit,
                        basePrice: pricing.basePrice,
                        shippingCharge: pricing.shippingCharge,
                        markupPercent: feePercent,
                        vatEnabled: pricing.vatEnabled,
                        vatRate: pricing.vatRate,
                        finalStorePrice: pricing.finalStorePrice,
                        stock: pushedStock,
                        syncedAt: new Date(),
                      },
                      status: MappingStatus.MAPPED,
                    },
                    $unset: {
                      unmappedAt: 1,
                      unmappedReason: 1,
                    },
                  },
                  { upsert: true, new: true }
                );

                createdMappings.push(mapping);
              }
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => { });

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              externalProductId: shopifyProduct.id,
              mappingsCount: createdMappings.length,
            });
          } catch (pubErr: any) {
            const rawErrors = pubErr.response?.data?.errors;
            let rawMsg = pubErr.message || 'Publishing failed';
            if (rawErrors) {
              if (typeof rawErrors === 'string') {
                rawMsg = rawErrors;
              } else if (typeof rawErrors === 'object') {
                rawMsg = JSON.stringify(rawErrors);
              }
            } else if (pubErr.response?.data?.message) {
              rawMsg = pubErr.response.data.message;
            }

            const statusCode = pubErr.response?.status;
            const lowerMsg = String(rawMsg).toLowerCase();
            let errorMsg = rawMsg;
            if (
              statusCode === 401 ||
              statusCode === 403 ||
              lowerMsg.includes('api access has been disabled') ||
              lowerMsg.includes('invalid api key') ||
              lowerMsg.includes('access token')
            ) {
              errorMsg = `Shopify API error (${rawMsg}): Re-enable Admin API access (with write_products & write_inventory scopes) in Shopify Admin or reconnect "${conn.name}" in Channel Integrations.`;
            }

            logger.error(`Failed to publish product ${product.masterSku} to ${conn.name}: ${errorMsg}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: errorMsg,
            });
          }
        } else if (conn.channelType === ChannelType.EBAY) {
          try {
            const { host, token } = await EbayService.getValidCredentials(conn);
            const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
            const orgDoc = await Organization.findById(req.tenantId).select('settings').lean();
            const createdMappings: any[] = [];

            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const inv = inventoryItems.find(
                (invItem) =>
                  invItem.canonicalVariantId.toString() === platformVariant._id.toString()
              );
              const variantTitle =
                variants.length === 1
                  ? product.title
                  : `${product.title} - ${platformVariant.title}`;
              const stockAlloc = resolveEbayStockAllocation({
                trackedStock: inv?.trackedStock ?? inv?.availableToAllocate ?? 0,
                reservedStock: inv?.reservedStock ?? 0,
                itemSafetyStock: inv?.safetyStock ?? 0,
                orgSettings: orgDoc?.settings,
                connectionConfig: conn.config,
              });
              const stock = stockAlloc.pushQuantity;
              const images = (product.images || [])
                .map((img: any) => (typeof img === 'string' ? img : img.url))
                .filter(Boolean);

              const pricing = computeVariantPublishPricing(platformVariant, feePercent, 0.99, chIdStr);
              const finalPrice = Math.max(0.99, pricing.finalStorePrice);

              const existingChProd = await ChannelProduct.findOne({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                $or: [{ sku: platformVariant.sku }, { externalVariantId: platformVariant.sku }],
              });

              const candidateListingId =
                existingChProd?.externalListingId ||
                (existingChProd?.externalProductId && /^\d+$/.test(existingChProd.externalProductId)
                  ? existingChProd.externalProductId
                  : undefined);
              const existingListingId =
                existingChProd &&
                existingChProd.status !== ChannelProductStatus.ENDED &&
                existingChProd.status !== ChannelProductStatus.ERROR
                  ? candidateListingId
                  : undefined;
              const endedListingId =
                existingChProd &&
                (existingChProd.status === ChannelProductStatus.ENDED ||
                  existingChProd.status === ChannelProductStatus.ERROR)
                  ? candidateListingId
                  : undefined;

              // If no DB ChannelProduct exists yet, check if SKU ALREADY exists live on eBay Seller Hub
              // so we update/link it instead of publishing a duplicate standalone listing.
              let setResult: { success: boolean; listingId?: string; offerId?: string; isEnded?: boolean; error?: string } | null = null;
              if (!existingChProd && typeof EbayService.findActiveItemDetails === 'function') {
                const liveSellerHubItem = await EbayService.findActiveItemDetails(host, token, {
                  sku: platformVariant.sku,
                  connectionOrMarketplace: conn,
                });
                if (liveSellerHubItem?.listingId) {
                  const updRes = await EbayService.updatePriceAndInventory(host, token, {
                    sku: liveSellerHubItem.sku || platformVariant.sku,
                    listingId: String(liveSellerHubItem.listingId),
                    quantity: stock,
                    price: finalPrice,
                    marketplaceId,
                    currency,
                    siteId,
                  });
                  if (updRes.success) {
                    setResult = { success: true, listingId: String(liveSellerHubItem.listingId) };
                  }
                }
              }

              if (!setResult) {
                setResult = await EbayService.setInventoryItem(host, token, platformVariant.sku, {
                  title: variantTitle,
                  description: product.description || product.title,
                  quantity: stock,
                  price: finalPrice,
                  images,
                  brand: product.brand || 'Generic',
                  category: product.category,
                  marketplaceId: conn.config?.marketplaceId || (conn.name.toLowerCase().includes('uk') || conn.name.toLowerCase().includes('gem') ? 'EBAY_GB' : undefined),
                  listingId: existingListingId,
                  endedListingId,
                  allowRepublishIfEnded: true,
                });
              }

              if (!setResult.success || (!setResult.listingId && !existingListingId)) {
                const failReason = setResult.error || `Publishing to eBay failed for SKU ${platformVariant.sku}: no confirmed ItemID returned from eBay`;
                logger.error(`[eBay Outbound Sync Failed] ${failReason}`);

                // Update ChannelProduct with failed status; DO NOT create or assume mapping
                await ChannelProduct.findOneAndUpdate(
                  {
                    organizationId: req.tenantId,
                    channelConnectionId: conn._id,
                    sku: platformVariant.sku,
                  },
                  {
                    channelType: ChannelType.EBAY,
                    externalProductId: setResult.offerId || platformVariant.sku,
                    externalVariantId: platformVariant.sku,
                    title: variantTitle,
                    sku: platformVariant.sku,
                    price: finalPrice,
                    inventoryQuantity: stock,
                    status: ChannelProductStatus.ERROR,
                    syncStatus: SyncStatus.FAILED,
                    lastSyncedAt: new Date(),
                    rawPayload: {
                      sku: platformVariant.sku,
                      error: failReason,
                      offerId: setResult.offerId,
                    },
                  },
                  { upsert: true, new: true }
                );

                throw new Error(failReason);
              }

              const listingId = setResult.listingId || existingListingId!;
              const channelProd = await ChannelProduct.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [{ sku: platformVariant.sku }, { externalProductId: listingId }],
                },
                {
                  channelType: ChannelType.EBAY,
                  externalProductId: listingId,
                  externalVariantId: platformVariant.sku,
                  externalListingId: listingId,
                  title: variantTitle,
                  sku: platformVariant.sku,
                  barcode: platformVariant.barcode || '',
                  price: finalPrice,
                  inventoryQuantity: stock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    sku: platformVariant.sku,
                    title: variantTitle,
                    price: finalPrice,
                    quantity: stock,
                    listingId,
                    offerId: setResult.offerId,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: feePercent,
                    vatEnabled: pricing.vatEnabled,
                    vatRate: pricing.vatRate,
                  },
                },
                { upsert: true, new: true }
              );

              // Clear any stale ENDED/ERROR tombstones for this SKU/listing so background sync never skips or treats it as ended
              const cleanSku = platformVariant.sku.toUpperCase().trim();
              await ChannelProduct.deleteMany({
                organizationId: req.tenantId,
                channelConnectionId: conn._id,
                _id: { $ne: channelProd._id },
                status: { $in: [ChannelProductStatus.ENDED, ChannelProductStatus.ERROR] },
                $or: [
                  { sku: cleanSku },
                  { externalVariantId: cleanSku },
                  ...(listingId ? [{ externalProductId: listingId }, { externalListingId: listingId }] : []),
                ],
              });

              // Update mapping record strictly after receiving confirmed success response and ItemID from eBay
              const mapping = await ProductMapping.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: platformVariant._id,
                  channelConnectionId: conn._id,
                },
                {
                  $set: {
                    canonicalProductId: product._id,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                    channelProductId: channelProd._id,
                    channelType: ChannelType.EBAY,
                    mappingConfidence: MappingConfidence.EXACT_SKU,
                    syncPrice: true,
                    syncInventory: true,
                    priceModifier: {
                      type: 'PERCENTAGE',
                      value: feePercent,
                    },
                    lastPricingSnapshot: {
                      costPrice: pricing.costPrice,
                      profit: pricing.profit,
                      basePrice: pricing.basePrice,
                      shippingCharge: pricing.shippingCharge,
                      markupPercent: feePercent,
                      vatEnabled: pricing.vatEnabled,
                      vatRate: pricing.vatRate,
                      finalStorePrice: finalPrice,
                      stock,
                      syncedAt: new Date(),
                    },
                    status: MappingStatus.MAPPED,
                    updatedAt: new Date(),
                  },
                  $unset: {
                    unmappedAt: 1,
                    unmappedReason: 1,
                  },
                },
                { upsert: true, new: true }
              );

              createdMappings.push(mapping);
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => { });

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              mappingsCount: createdMappings.length,
            });
          } catch (pubErr: any) {
            const rawErrors = pubErr.response?.data?.errors;
            let rawMsg = pubErr.message || 'Publishing failed';
            if (rawErrors) {
              if (typeof rawErrors === 'string') {
                rawMsg = rawErrors;
              } else if (typeof rawErrors === 'object') {
                rawMsg = JSON.stringify(rawErrors);
              }
            } else if (pubErr.response?.data?.message) {
              rawMsg = pubErr.response.data.message;
            }

            const statusCode = pubErr.response?.status;
            const lowerMsg = String(rawMsg).toLowerCase();
            let errorMsg = rawMsg;
            if (
              statusCode === 401 ||
              statusCode === 403 ||
              lowerMsg.includes('api access has been disabled') ||
              lowerMsg.includes('invalid api key') ||
              lowerMsg.includes('access token')
            ) {
              errorMsg = `Shopify API error (${rawMsg}): Re-enable Admin API access (with write_products & write_inventory scopes) in Shopify Admin or reconnect "${conn.name}" in Channel Integrations.`;
            }

            logger.error(`Failed to publish product ${product.masterSku} to ${conn.name}: ${errorMsg}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: errorMsg,
            });
          }
        } else if (conn.channelType === ChannelType.CUSTOM_STORE || String(conn.channelType).toUpperCase().includes('CUSTOM')) {
          try {
            const createdMappings: any[] = [];
            for (let i = 0; i < variants.length; i++) {
              const platformVariant = variants[i];
              const inv = inventoryItems.find(
                (invItem) =>
                  invItem.canonicalVariantId.toString() === platformVariant._id.toString()
              );
              const variantTitle =
                variants.length === 1
                  ? product.title
                  : `${product.title} - ${platformVariant.title}`;
              const stock = inv?.trackedStock || 0;

              const pricing = computeVariantPublishPricing(platformVariant, feePercent, 0.99, chIdStr);
              const finalPrice = Math.max(0.01, pricing.finalStorePrice);

              const channelProd = await ChannelProduct.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  channelConnectionId: conn._id,
                  $or: [{ sku: platformVariant.sku }, { externalVariantId: platformVariant.sku }],
                },
                {
                  channelType: conn.channelType,
                  externalProductId: String(product._id),
                  externalVariantId: platformVariant.sku,
                  title: variantTitle,
                  sku: platformVariant.sku,
                  barcode: platformVariant.barcode || '',
                  price: finalPrice,
                  inventoryQuantity: stock,
                  status: ChannelProductStatus.ACTIVE,
                  syncStatus: SyncStatus.SYNCED,
                  lastSyncedAt: new Date(),
                  rawPayload: {
                    sku: platformVariant.sku,
                    title: variantTitle,
                    price: finalPrice,
                    quantity: stock,
                    shippingCharge: pricing.shippingCharge,
                    markupPercent: feePercent,
                    vatEnabled: pricing.vatEnabled,
                    vatRate: pricing.vatRate,
                    vatAmount: pricing.vatAmount,
                  },
                },
                { upsert: true, new: true }
              );

              const mapping = await ProductMapping.findOneAndUpdate(
                {
                  organizationId: req.tenantId,
                  canonicalVariantId: platformVariant._id,
                  channelConnectionId: conn._id,
                },
                {
                  $set: {
                    canonicalProductId: product._id,
                    canonicalVariantId: platformVariant._id,
                    channelConnectionId: conn._id,
                    channelProductId: channelProd._id,
                    channelType: conn.channelType,
                    mappingConfidence: MappingConfidence.EXACT_SKU,
                    syncPrice: true,
                    syncInventory: true,
                    priceModifier: {
                      type: 'PERCENTAGE',
                      value: feePercent,
                    },
                    lastPricingSnapshot: {
                      costPrice: pricing.costPrice,
                      profit: pricing.profit,
                      basePrice: pricing.basePrice,
                      shippingCharge: pricing.shippingCharge,
                      markupPercent: feePercent,
                      vatEnabled: pricing.vatEnabled,
                      vatRate: pricing.vatRate,
                      finalStorePrice: finalPrice,
                      stock,
                      syncedAt: new Date(),
                    },
                    status: MappingStatus.MAPPED,
                    updatedAt: new Date(),
                  },
                  $unset: {
                    unmappedAt: 1,
                    unmappedReason: 1,
                  },
                },
                { upsert: true, new: true }
              );

              createdMappings.push(mapping);
            }

            await ChannelConnection.findByIdAndUpdate(conn._id, {
              $set: { lastSyncAt: new Date() },
            }).catch(() => { });

            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'SUCCESS',
              mappingsCount: createdMappings.length,
            });
          } catch (customErr: any) {
            logger.error(`Failed to publish product ${product.masterSku} to custom store ${conn.name}: ${customErr.message}`);
            results.push({
              channelId: conn._id,
              channelName: conn.name,
              channelType: conn.channelType,
              status: 'FAILED',
              error: customErr.message || 'Failed to publish to custom store',
            });
          }
        }
      }

      const succeededChannels = results.filter((r) => r.status === 'SUCCESS');
      const failedChannels = results.filter((r) => r.status === 'FAILED');
      const allFailed = results.length > 0 && failedChannels.length === results.length;
      const hasFailures = failedChannels.length > 0;

      if (allFailed) {
        return res.status(400).json({
          success: false,
          error: {
            message: failedChannels.map((r) => `${r.channelName}: ${r.error}`).join('; '),
            code: 'PUBLISH_FAILED',
          },
          data: {
            hasFailures: true,
            succeededChannels: [],
            failedChannels,
            results,
          },
        });
      }

      for (const resItem of succeededChannels) {
        await NotificationService.notifyProductUploaded({
          organizationId: req.tenantId,
          productTitle: product.title,
          channelName: resItem.channelName,
          channelType: resItem.channelType,
          sku: product.masterSku,
        });
      }

      const summaryMessage = hasFailures
        ? `Pushed "${product.title}" to ${succeededChannels
            .map((r) => r.channelName)
            .join(', ')}, but failed on ${failedChannels
            .map((r) => `${r.channelName}: ${r.error}`)
            .join('; ')}`
        : `Successfully pushed "${product.title}" to ${succeededChannels
            .map((r) => r.channelName)
            .join(', ')}!`;

      return res.json({
        success: true,
        data: {
          alreadyMapped: false,
          hasFailures,
          succeededChannels,
          failedChannels,
          productId: product._id,
          title: product.title,
          results,
          ...(skippedAlreadyMapped.length > 0 ? { skippedAlreadyMapped } : {}),
          message: summaryMessage,
        },
      });
    } catch (error: any) {
      logger.error('Failed to publish product:', error?.message || String(error));
      return res.status(500).json({
        success: false,
        error: { message: error?.message || 'Failed to publish product' },
      });
    }
  }

  // POST /api/v1/products/:id/link-channel - Link an existing live eBay listing without creating a duplicate listing
  static async linkChannel(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        channelConnectionId,
        itemIdOrSku,
        externalListingId,
        sku,
        channelProductId,
        variantId,
        markupPercent,
        shippingCharge,
        profit,
        costPrice,
        maxDisplayQty,
      } = req.body;

      if (!mongoose.Types.ObjectId.isValid(id) || !channelConnectionId || !mongoose.Types.ObjectId.isValid(channelConnectionId)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Valid product ID and channelConnectionId are required' },
        });
      }

      const product = await CanonicalProduct.findOne({ _id: id, organizationId: req.tenantId });
      if (!product) {
        return res.status(404).json({ success: false, error: { message: 'Product not found' } });
      }

      const conn = await ChannelConnection.findOne({ _id: channelConnectionId, organizationId: req.tenantId });
      if (!conn || conn.channelType !== ChannelType.EBAY) {
        return res.status(400).json({
          success: false,
          error: { message: 'Existing listing linking from this modal is supported for active eBay channels' },
        });
      }

      const variants = await ProductVariant.find({ organizationId: req.tenantId, canonicalProductId: product._id });
      const targetVariant = variantId
        ? variants.find((v) => v._id.toString() === String(variantId))
        : variants[0];
      if (!targetVariant) {
        return res.status(404).json({ success: false, error: { message: 'No variant found for this product' } });
      }

      const invItem = await InventoryItem.findOne({
        organizationId: req.tenantId,
        canonicalVariantId: targetVariant._id,
      }).lean();
      const orgDoc = await Organization.findById(req.tenantId).select('settings').lean();

      const lookupInput = String(itemIdOrSku || externalListingId || sku || '').trim();
      const upperInput = lookupInput.toUpperCase();
      let channelProd: any = null;

      if (channelProductId && mongoose.Types.ObjectId.isValid(channelProductId)) {
        channelProd = await ChannelProduct.findOne({
          _id: channelProductId,
          organizationId: req.tenantId,
          channelConnectionId: conn._id,
        });
      }

      if (!channelProd && lookupInput) {
        const ebSkuVariant = /^\d+$/.test(lookupInput) ? `EBAY-${lookupInput}` : undefined;
        channelProd = await ChannelProduct.findOne({
          organizationId: req.tenantId,
          channelConnectionId: conn._id,
          channelType: ChannelType.EBAY,
          $or: [
            { externalListingId: lookupInput },
            { externalProductId: lookupInput },
            { sku: upperInput },
            { sku: lookupInput },
            ...(ebSkuVariant ? [{ sku: ebSkuVariant }] : []),
          ],
        }).sort({ status: 1, updatedAt: -1 });
      }

      // Query live eBay Seller Hub (read-only) to verify/import existing listing if not found locally
      const { host, token } = await EbayService.getValidCredentials(conn);
      const { marketplaceId, currency, siteId } = EbayService.resolveMarketplace(conn);
      let liveItem: any = null;
      if (typeof EbayService.findActiveItemDetails === 'function') {
        const queryListingId = channelProd?.externalListingId ||
          (channelProd?.externalProductId && /^\d+$/.test(channelProd.externalProductId) ? channelProd.externalProductId : undefined) ||
          (/^\d+$/.test(lookupInput) ? lookupInput : undefined);
        const querySku = !queryListingId ? (lookupInput || targetVariant.sku) : undefined;
        liveItem = await EbayService.findActiveItemDetails(host, token, {
          listingId: queryListingId,
          sku: querySku,
          connectionOrMarketplace: conn,
        });
      }

      if (!channelProd && !liveItem) {
        return res.status(404).json({
          success: false,
          error: {
            message: `No active eBay listing found matching "${lookupInput || targetVariant.sku}". Enter the exact eBay Item ID or Seller Hub SKU.`,
          },
        });
      }

      const resolvedListingId = String(
        liveItem?.listingId ||
          channelProd?.externalListingId ||
          (channelProd?.externalProductId && /^\d+$/.test(channelProd.externalProductId) ? channelProd.externalProductId : '') ||
          (/^\d+$/.test(lookupInput) ? lookupInput : '')
      ).trim();

      const resolvedSku = (
        liveItem?.sku ||
        channelProd?.sku ||
        targetVariant.sku
      ).toUpperCase().trim();

      const feePercent = typeof markupPercent === 'number'
        ? markupPercent
        : (typeof conn.config?.markupPercent === 'number' ? conn.config.markupPercent : 15);
      const resolvedBase = resolveBaseCostAndProfit({
        costPrice: costPrice !== undefined ? Number(costPrice) : targetVariant.costPrice,
        profit: profit !== undefined ? Number(profit) : targetVariant.profit,
        retailPrice: targetVariant.retailPrice,
      });
      const ship = shippingCharge !== undefined ? Number(shippingCharge) : (targetVariant.shippingCharge || 0);
      const storeVatEnabled = Boolean(conn.config?.vatEnabled);
      const storeVatRate = storeVatEnabled && typeof conn.config?.vatRate === 'number' ? conn.config.vatRate : 0;

      const pricing = calculateChannelPricing({
        costPrice: resolvedBase.costPrice,
        profit: resolvedBase.profit,
        retailPrice: resolvedBase.retailPrice,
        shippingCharge: ship,
        platformFeePercent: feePercent,
        vatEnabled: storeVatEnabled,
        vatRate: storeVatRate,
      });
      const finalPrice = Math.max(0.99, pricing.finalStorePrice);

      const effectiveCap =
        typeof maxDisplayQty === 'number' && maxDisplayQty > 0
          ? Math.floor(maxDisplayQty)
          : (typeof conn.config?.ebayMaxDisplayQty === 'number' && conn.config.ebayMaxDisplayQty > 0
            ? Math.floor(conn.config.ebayMaxDisplayQty)
            : null);

      const stockAlloc = resolveEbayStockAllocation({
        trackedStock: invItem?.trackedStock ?? invItem?.availableToAllocate ?? 0,
        reservedStock: invItem?.reservedStock ?? 0,
        itemSafetyStock: invItem?.safetyStock ?? 0,
        orgSettings: orgDoc?.settings,
        connectionConfig: conn.config,
        mappingMaxDisplayQty: effectiveCap,
      });

      if (!channelProd && (resolvedListingId || resolvedSku)) {
        channelProd = await ChannelProduct.findOne({
          organizationId: req.tenantId,
          channelConnectionId: conn._id,
          channelType: ChannelType.EBAY,
          $or: [
            ...(resolvedListingId
              ? [{ externalListingId: resolvedListingId }, { externalProductId: resolvedListingId }]
              : []),
            ...(resolvedSku ? [{ sku: resolvedSku }, { externalVariantId: resolvedSku }] : []),
          ],
        });
      }

      // Optionally sync our stock/price onto the already-live listing (never creating a new listing!)
      if (resolvedListingId && typeof EbayService.updatePriceAndInventory === 'function') {
        await EbayService.updatePriceAndInventory(host, token, {
          sku: resolvedSku,
          listingId: resolvedListingId,
          quantity: stockAlloc.pushQuantity,
          price: finalPrice,
          marketplaceId,
          currency,
          siteId,
        }).catch(() => {});
      }

      if (channelProd) {
        if (resolvedListingId) {
          channelProd.externalProductId = resolvedListingId;
          channelProd.externalListingId = resolvedListingId;
        }
        channelProd.status = ChannelProductStatus.ACTIVE;
        channelProd.syncStatus = SyncStatus.SYNCED;
        channelProd.price = finalPrice;
        channelProd.inventoryQuantity = stockAlloc.pushQuantity;
        channelProd.lastSyncedAt = new Date();
        channelProd.rawPayload = {
          ...(channelProd.rawPayload || {}),
          listingId: resolvedListingId || channelProd.rawPayload?.listingId,
          linkedToExisting: true,
          shippingCharge: ship,
          markupPercent: feePercent,
          vatEnabled: storeVatEnabled,
          vatRate: storeVatRate,
        };
        delete channelProd.rawPayload.unmappedAt;
        delete channelProd.rawPayload.platformDeletedAt;
        await channelProd.save();
      } else {
        channelProd = await ChannelProduct.create({
          organizationId: req.tenantId,
          channelConnectionId: conn._id,
          channelType: ChannelType.EBAY,
          externalProductId: resolvedListingId || resolvedSku,
          externalVariantId: resolvedSku,
          externalListingId: resolvedListingId || undefined,
          title: liveItem?.title || product.title,
          sku: resolvedSku,
          barcode: targetVariant.barcode || '',
          price: finalPrice,
          inventoryQuantity: stockAlloc.pushQuantity,
          status: ChannelProductStatus.ACTIVE,
          syncStatus: SyncStatus.SYNCED,
          lastSyncedAt: new Date(),
          rawPayload: {
            listingId: resolvedListingId,
            linkedToExisting: true,
            ebayItem: liveItem?.raw || liveItem,
            shippingCharge: ship,
            markupPercent: feePercent,
            vatEnabled: storeVatEnabled,
            vatRate: storeVatRate,
          },
        });
      }

      // Clean up conflicting ProductMapping rows cleanly (and orphan auto-generated EBAY-<id> stub if replaced)
      const previousMappings = await ProductMapping.find({
        organizationId: req.tenantId,
        channelProductId: channelProd._id,
      }).lean();
      for (const prevMap of previousMappings) {
        if (String(prevMap.canonicalProductId) !== product._id.toString()) {
          const orphanProd = await CanonicalProduct.findOne({
            _id: prevMap.canonicalProductId,
            organizationId: req.tenantId,
          }).lean();
          const remainingOtherMaps = await ProductMapping.countDocuments({
            organizationId: req.tenantId,
            canonicalProductId: prevMap.canonicalProductId,
            _id: { $ne: prevMap._id },
          });
          if (orphanProd && remainingOtherMaps === 0 && /^EBAY-\d+$/i.test(orphanProd.masterSku || '')) {
            await ProductVariant.deleteMany({ organizationId: req.tenantId, canonicalProductId: orphanProd._id });
            await InventoryItem.deleteMany({ organizationId: req.tenantId, sku: orphanProd.masterSku });
            await CanonicalProduct.deleteOne({ _id: orphanProd._id });
          }
          await ProductMapping.deleteOne({ _id: prevMap._id });
        }
      }

      const snapshotPayload = {
        costPrice: pricing.costPrice,
        profit: pricing.profit,
        basePrice: pricing.basePrice,
        shippingCharge: pricing.shippingCharge,
        markupPercent: feePercent,
        vatEnabled: pricing.vatEnabled,
        vatRate: pricing.vatRate,
        finalStorePrice: finalPrice,
        stock: stockAlloc.pushQuantity,
        syncedAt: new Date(),
      };

      const mapping = await ProductMapping.findOneAndUpdate(
        {
          organizationId: req.tenantId,
          canonicalVariantId: targetVariant._id,
          channelConnectionId: conn._id,
        },
        {
          $set: {
            canonicalProductId: product._id,
            canonicalVariantId: targetVariant._id,
            channelConnectionId: conn._id,
            channelProductId: channelProd._id,
            channelType: ChannelType.EBAY,
            mappingConfidence: MappingConfidence.MANUAL,
            syncPrice: true,
            syncInventory: true,
            priceModifier: { type: 'PERCENTAGE', value: feePercent },
            lastPricingSnapshot: snapshotPayload,
            ...(maxDisplayQty !== undefined ? { ebayMaxDisplayQty: effectiveCap } : {}),
            status: MappingStatus.MAPPED,
            updatedAt: new Date(),
          },
          $unset: { unmappedAt: 1, unmappedReason: 1 },
        },
        { upsert: true, new: true }
      );

      return res.json({
        success: true,
        data: {
          mapping,
          channelProduct: channelProd,
          listingId: resolvedListingId,
          message: `Linked "${product.title}" directly to existing eBay listing ${resolvedListingId || resolvedSku} without creating a duplicate listing.`,
        },
      });
    } catch (error: any) {
      logger.error('Failed to link product to existing eBay listing:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to link to existing eBay listing' },
      });
    }
  }

  // POST /api/v1/products/bulk-publish - Bulk map/push multiple products to selected channels
  static async bulkPublish(req: Request, res: Response) {
    try {
      const { items, productIds, channelConnectionIds, forceRepublish = true } = req.body;

      let tasks: { productId: string; targetChannelIds?: string[] }[] = [];

      if (Array.isArray(items) && items.length > 0) {
        tasks = items.map((item: any) => ({
          productId: String(item.productId),
          targetChannelIds:
            Array.isArray(item.channelConnectionIds) && item.channelConnectionIds.length > 0
              ? item.channelConnectionIds
              : Array.isArray(channelConnectionIds)
                ? channelConnectionIds
                : undefined,
        }));
      } else if (Array.isArray(productIds) && productIds.length > 0) {
        const defaultTargets =
          Array.isArray(channelConnectionIds) && channelConnectionIds.length > 0
            ? channelConnectionIds
            : undefined;
        tasks = productIds.map((pId: string) => ({
          productId: String(pId),
          targetChannelIds: defaultTargets,
        }));
      } else {
        return res.status(400).json({
          success: false,
          error: { message: 'Must provide either "items" or "productIds"' },
        });
      }

      const overallResults: any[] = [];
      let successfulCount = 0;
      let failedCount = 0;

      for (const task of tasks) {
        try {
          const fakeReq: any = {
            params: { id: task.productId },
            body: {
              channelConnectionIds: task.targetChannelIds,
              channelMarkups: req.body.channelMarkups,
              channelConfigs: req.body.channelConfigs,
              channelShippingCharges: req.body.channelShippingCharges,
              channelVatSettings: req.body.channelVatSettings,
              channelProfits: req.body.channelProfits,
              markupPercent: req.body.markupPercent,
              shippingCharge: req.body.shippingCharge,
              costPrice: req.body.costPrice,
              profit: req.body.profit,
              retailPrice: req.body.retailPrice,
              vatEnabled: req.body.vatEnabled,
              vatRate: req.body.vatRate,
              forceRepublish,
            },
            tenantId: req.tenantId,
          };

          let capturedData: any = null;
          let capturedError: any = null;
          let capturedStatus = 200;

          const fakeRes: any = {
            status: (st: number) => {
              capturedStatus = st;
              return fakeRes;
            },
            json: (payload: any) => {
              if (payload.success) {
                capturedData = payload.data;
              } else {
                capturedError = payload.error;
              }
              return fakeRes;
            },
          };

          await ProductsController.publish(fakeReq, fakeRes);

          if (capturedData && capturedStatus < 400 && !capturedData.alreadyMapped) {
            successfulCount++;
            overallResults.push({
              productId: task.productId,
              title: capturedData.title,
              success: true,
              results: capturedData.results,
            });
          } else {
            failedCount++;
            overallResults.push({
              productId: task.productId,
              success: false,
              error: capturedError?.message || capturedData?.message || 'Publishing failed',
            });
          }
        } catch (err: any) {
          failedCount++;
          overallResults.push({
            productId: task.productId,
            success: false,
            error: err.message || 'Publishing failed',
          });
        }
      }

      return res.json({
        success: true,
        data: {
          totalProcessed: tasks.length,
          successfulCount,
          failedCount,
          results: overallResults,
          message: `Successfully mapped and pushed ${successfulCount} products!${failedCount > 0 ? ` (${failedCount} had errors or missing channels)` : ''
            }`,
        },
      });
    } catch (error: any) {
      logger.error('Failed to bulk publish products:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to bulk publish products' },
      });
    }
  }
}

