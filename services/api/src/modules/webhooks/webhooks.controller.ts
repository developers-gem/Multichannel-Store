import { Request, Response } from 'express';
import crypto from 'crypto';
import {
  ChannelConnection,
  WebhookEvent,
  Order,
  OrderLine,
  InventoryItem,
  InventoryMovement,
  ChannelProduct,
  ProductMapping,
  ProductVariant,
  Organization,
} from '../../database/models';
import {
  ChannelType,
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  InventoryChangeType,
  ChannelProductStatus,
  SyncStatus,
  NotificationSeverity,
  NotificationCategory,
} from '@multichannel/shared';
import { decryptSecret } from '../../utils/crypto';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { NotificationService } from '../../services/notification.service';
import { ShopifyService } from '../../services/shopify.service';
import { EbayService } from '../../services/ebay.service';
import { EbayIngestionService } from '../../services/ebay-ingestion.service';
import { propagateEbayStockForVariant, reconcileEbayDripFeedSale } from '../../utils/ebay-stock';

export class WebhooksController {
  /**
   * POST /api/v1/webhooks/shopify/:connectionId
   * Handles Shopify webhook notifications (orders/create, inventory_levels/update, products/update)
   */
  static async handleShopify(req: any, res: Response) {
    try {
      const { connectionId } = req.params;
      const hmacHeader = req.headers['x-shopify-hmac-sha256'] as string;
      const topic = req.headers['x-shopify-topic'] as string;
      const eventId = (req.headers['x-shopify-webhook-id'] as string) || req.body?.id?.toString() || `sh_${Date.now()}`;
      const shopDomain = req.headers['x-shopify-shop-domain'] as string;

      const connection = await ChannelConnection.findById(connectionId);
      if (!connection || connection.channelType !== ChannelType.SHOPIFY) {
        return res.status(404).json({ success: false, error: 'Shopify channel connection not found' });
      }

      // Verify HMAC if shared secret exists on connection, or if signature header is supplied
      const webhookSecretEnc =
        connection.credentials?.webhookSecret ||
        connection.credentials?.apiSecret ||
        connection.credentials?.clientSecret;
      if (webhookSecretEnc) {
        if (!hmacHeader) {
          logger.warn(`Shopify webhook missing HMAC signature for connection ${connectionId}`);
          return res.status(401).json({ success: false, error: 'Missing HMAC signature' });
        }
        const secret = decryptSecret(webhookSecretEnc);
        const generatedHash = crypto
          .createHmac('sha256', secret)
          .update(req.rawBody || JSON.stringify(req.body))
          .digest('base64');

        if (generatedHash !== hmacHeader) {
          logger.warn(`Shopify webhook HMAC mismatch for connection ${connectionId}`);
          return res.status(401).json({ success: false, error: 'Invalid HMAC signature' });
        }
      } else if (hmacHeader && config.shopify.apiSecret) {
        const generatedHash = crypto
          .createHmac('sha256', config.shopify.apiSecret)
          .update(req.rawBody || JSON.stringify(req.body))
          .digest('base64');

        if (generatedHash !== hmacHeader) {
          logger.warn(`Shopify webhook HMAC mismatch for connection ${connectionId}`);
          return res.status(401).json({ success: false, error: 'Invalid HMAC signature' });
        }
      }

      // Idempotency: Deduplicate event
      const existing = await WebhookEvent.findOne({
        organizationId: connection.organizationId,
        channelType: ChannelType.SHOPIFY,
        eventId,
      });

      if (existing) {
        return res.status(200).json({ status: 'ignored_duplicate', eventId });
      }

      // Persist event
      const eventDoc = await WebhookEvent.create({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        channelType: ChannelType.SHOPIFY,
        topic: topic || 'shopify/generic',
        eventId,
        status: 'RECEIVED',
        payload: req.body,
      });

      // Handle specific topics
      if (topic === 'orders/create' || topic === 'orders/paid') {
        await WebhooksController.processShopifyOrder(connection, req.body);
      } else if (topic === 'inventory_levels/update') {
        await WebhooksController.processShopifyInventoryUpdate(connection, req.body);
      } else if (topic === 'products/update') {
        await WebhooksController.processShopifyProductUpdate(connection, req.body);
      } else if (topic === 'products/create') {
        await WebhooksController.processShopifyProductCreate(connection, req.body);
      }

      eventDoc.status = 'PROCESSED';
      eventDoc.processedAt = new Date();
      await eventDoc.save();

      return res.status(200).json({ status: 'processed', eventId });
    } catch (err: any) {
      logger.error('Shopify webhook processing error:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/v1/webhooks/ebay/:connectionId
   * Handles eBay marketplace notifications
   */
  /**
   * GET /api/v1/webhooks/ebay/:connectionId
   * Handles eBay marketplace notification endpoint verification challenge
   */
  static async handleEbayChallenge(req: any, res: Response) {
    try {
      const { connectionId } = req.params;
      const challengeCode = req.query.challenge_code as string;
      if (!challengeCode) {
        return res.status(400).json({ error: 'Missing challenge_code query parameter' });
      }

      const connection = await ChannelConnection.findById(connectionId);
      const verificationToken = connection?.credentials?.webhookSecret
        ? decryptSecret(connection.credentials.webhookSecret)
        : (connection?.credentials?.apiSecret ? decryptSecret(connection.credentials.apiSecret) : 'multichannel_verification_token');

      const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const host = req.get('host');
      const endpoint = `${protocol}://${host}/api/v1/webhooks/ebay/${connectionId}`;

      const challengeResponse = crypto
        .createHash('sha256')
        .update(challengeCode + verificationToken + endpoint)
        .digest('hex');

      res.setHeader('Content-Type', 'application/json');
      return res.status(200).json({ challengeResponse });
    } catch (err: any) {
      logger.error('eBay challenge verification error:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/v1/webhooks/ebay/:connectionId
   * Handles eBay marketplace notifications
   */
  static async handleEbay(req: any, res: Response) {
    try {
      const { connectionId } = req.params;
      const eventId =
        (req.headers['x-ebay-notification-id'] as string) ||
        req.body?.notification?.notificationId ||
        req.body?.notification?.eventId ||
        `ebay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const topic = req.body?.metadata?.topic || (req.headers['x-ebay-topic'] as string) || 'ebay/notification';

      const connection = await ChannelConnection.findById(connectionId);
      if (!connection || connection.channelType !== ChannelType.EBAY) {
        return res.status(404).json({ success: false, error: 'eBay channel connection not found' });
      }

      // Deduplicate event
      const existing = await WebhookEvent.findOne({
        organizationId: connection.organizationId,
        channelType: ChannelType.EBAY,
        eventId,
      });

      if (existing) {
        return res.status(200).json({ status: 'ignored_duplicate', eventId });
      }

      const eventDoc = await WebhookEvent.create({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        channelType: ChannelType.EBAY,
        topic,
        eventId,
        status: 'RECEIVED',
        payload: req.body,
      });

      // Dispatch notification for eBay events
      try {
        const upperTopic = (topic || '').toUpperCase();
        let notifTitle = 'eBay Notification';
        let notifMsg = `Received notification "${topic}" from eBay (${connection.name || 'Store'}).`;
        let notifSeverity = NotificationSeverity.INFO;

        if (upperTopic.includes('ITEM_CREATED') || upperTopic.includes('LISTING_CREATED') || upperTopic.includes('CREATE')) {
          notifTitle = 'Product Uploaded on eBay';
          notifMsg = `A new product or listing was uploaded to eBay (${connection.name || 'Store'}).`;
          notifSeverity = NotificationSeverity.SUCCESS;
        } else if (upperTopic.includes('REVISED') || upperTopic.includes('UPDATE') || upperTopic.includes('MODIFIED')) {
          notifTitle = 'Product Modified on eBay';
          notifMsg = `A product or listing was updated/modified on eBay (${connection.name || 'Store'}).`;
        }

        await NotificationService.create({
          organizationId: connection.organizationId,
          title: notifTitle,
          message: notifMsg,
          severity: notifSeverity,
          category: NotificationCategory.INTEGRATION,
          channelType: ChannelType.EBAY,
          link: '/mappings',
        });
      } catch (notifErr: any) {
        logger.warn(`Could not dispatch eBay notification: ${notifErr.message}`);
      }

      // Ingest and synchronize eBay product in real time
      await WebhooksController.processEbayNotification(connection, req.body);

      eventDoc.status = 'PROCESSED';
      eventDoc.processedAt = new Date();
      await eventDoc.save();

      return res.status(200).json({ status: 'processed', eventId });
    } catch (err: any) {
      logger.error('eBay webhook processing error:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async handleCustom(req: any, res: Response) {
    try {
      const { connectionId } = req.params;
      const signatureHeader = req.headers['x-webhook-signature'] as string;
      const topic = req.headers['x-webhook-topic'] as string || 'custom/event';
      const eventId = req.headers['x-webhook-id'] as string || req.body?.id?.toString() || `custom_${Date.now()}`;

      const connection = await ChannelConnection.findById(connectionId);
      if (!connection || connection.channelType !== ChannelType.CUSTOM_STORE) {
        return res.status(404).json({ success: false, error: 'Custom store connection not found' });
      }

      // Verify signature if secret configured
      const secretEnc = connection.credentials?.webhookSecret || connection.credentials?.apiKey;
      if (secretEnc) {
        if (!signatureHeader) {
          return res.status(401).json({ success: false, error: 'Missing HMAC signature' });
        }
        const secret = decryptSecret(secretEnc);
        const computed = crypto
          .createHmac('sha256', secret)
          .update(req.rawBody || JSON.stringify(req.body))
          .digest('hex');

        if (computed !== signatureHeader) {
          return res.status(401).json({ success: false, error: 'Invalid HMAC signature' });
        }
      }

      // Deduplicate event
      const existing = await WebhookEvent.findOne({
        organizationId: connection.organizationId,
        channelType: ChannelType.CUSTOM_STORE,
        eventId,
      });

      if (existing) {
        return res.status(200).json({ status: 'ignored_duplicate', eventId });
      }

      await WebhookEvent.create({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        channelType: ChannelType.CUSTOM_STORE,
        topic,
        eventId,
        status: 'PROCESSED',
        payload: req.body,
        processedAt: new Date(),
      });

      return res.status(200).json({ status: 'processed', eventId });
    } catch (err: any) {
      logger.error('Custom webhook processing error:', err);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  private static async processShopifyOrder(connection: any, payload: any) {
    try {
      const externalOrderId = payload.id?.toString() || payload.order_number?.toString();
      if (!externalOrderId) return;

      const existingOrder = await Order.findOne({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        externalOrderId,
      });

      if (existingOrder) {
        logger.info(`Shopify order ${externalOrderId} already imported, skipping.`);
        return;
      }

      const totalAmount = parseFloat(payload.total_price || '0');
      const currency = payload.currency || 'USD';

      const order = await Order.create({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        channelType: ChannelType.SHOPIFY,
        externalOrderId,
        orderNumber: payload.name || `#${payload.order_number}`,
        customer: {
          name: `${payload.customer?.first_name || 'Guest'} ${payload.customer?.last_name || 'Customer'}`.trim(),
          email: payload.customer?.email || payload.email || 'customer@example.com',
          phone: payload.customer?.phone || '',
        },
        shippingAddress: {
          name: payload.shipping_address?.name || 'Customer',
          address1: payload.shipping_address?.address1 || '123 Main St',
          city: payload.shipping_address?.city || 'City',
          state: payload.shipping_address?.province || 'State',
          postalCode: payload.shipping_address?.zip || '00000',
          country: payload.shipping_address?.country || 'US',
        },
        subtotalPrice: totalAmount,
        totalPrice: totalAmount,
        currency,
        financialStatus: payload.financial_status === 'paid' ? OrderFinancialStatus.PAID : OrderFinancialStatus.PENDING,
        fulfillmentStatus: OrderFulfillmentStatus.UNFULFILLED,
        placedAt: new Date(payload.created_at || Date.now()),
      });

      // Line items
      const touchedVariantIds: string[] = [];
      if (Array.isArray(payload.line_items)) {
        for (const item of payload.line_items) {
          const itemSku = item.sku?.trim();
          let canonicalVariantId: any = undefined;
          let unitCost = 0;

          if (itemSku) {
            const variant = await ProductVariant.findOne({
              organizationId: connection.organizationId,
              sku: itemSku.toUpperCase(),
            });

            if (variant) {
              canonicalVariantId = variant._id;
              unitCost = variant.costPrice || 0;

              // Reserve inventory
              const invItem = await InventoryItem.findOne({
                organizationId: connection.organizationId,
                canonicalVariantId: variant._id,
              });

              if (invItem) {
                const prevTracked = invItem.trackedStock;
                const orderQty = item.quantity || 1;
                invItem.reservedStock += orderQty;
                invItem.availableToAllocate = Math.max(
                  0,
                  invItem.trackedStock - invItem.reservedStock - invItem.safetyStock
                );
                await invItem.save();
                touchedVariantIds.push(variant._id.toString());

                await InventoryMovement.create({
                  organizationId: connection.organizationId,
                  canonicalVariantId: variant._id,
                  changeType: InventoryChangeType.ORDER_RESERVED,
                  quantityChanged: orderQty,
                  previousTrackedStock: prevTracked,
                  newTrackedStock: invItem.trackedStock,
                  reason: `Reserved for Shopify order ${order.orderNumber}`,
                  referenceId: order.orderNumber,
                });
              }
            }
          }

          await OrderLine.create({
            organizationId: connection.organizationId,
            orderId: order._id,
            externalLineId: item.id?.toString() || `line_${Date.now()}`,
            canonicalVariantId,
            sku: item.sku || 'UNKNOWN-SKU',
            title: item.title || 'Product Item',
            quantity: item.quantity || 1,
            unitPrice: parseFloat(item.price || '0'),
            unitCost,
            totalDiscount: 0,
            taxAmount: 0,
          });
        }
      }

      for (const vid of new Set(touchedVariantIds)) {
        await propagateEbayStockForVariant({
          organizationId: connection.organizationId,
          canonicalVariantId: vid,
          reason: `Shopify order ${order.orderNumber} stock reservation`,
        });
      }

      logger.info(`Shopify order ${order.orderNumber} successfully processed from webhook`);
    } catch (err: any) {
      logger.error('Failed to process Shopify order from webhook:', err);
    }
  }

  private static async processShopifyInventoryUpdate(connection: any, payload: any) {
    try {
      const inventoryItemId = String(payload.inventory_item_id);
      const available = typeof payload.available === 'number' ? payload.available : parseInt(payload.available);

      if (!inventoryItemId || isNaN(available)) return;

      const chProd = await ChannelProduct.findOne({
        organizationId: connection.organizationId,
        channelConnectionId: connection._id,
        $or: [
          { 'rawPayload.variant.inventory_item_id': inventoryItemId },
          { externalVariantId: inventoryItemId },
        ],
      });

      if (!chProd) return;

      chProd.inventoryQuantity = available;
      chProd.lastSyncedAt = new Date();
      await chProd.save();

      const mapping = await ProductMapping.findOne({
        organizationId: connection.organizationId,
        channelProductId: chProd._id,
        status: 'MAPPED',
        syncInventory: true,
      });

      if (mapping) {
        const item = await InventoryItem.findOne({
          organizationId: connection.organizationId,
          canonicalVariantId: mapping.canonicalVariantId,
        });

        if (item && !item.isDataChanged) {
          const previousStock = item.trackedStock;
          item.trackedStock = available;
          item.availableToAllocate = Math.max(0, available - item.reservedStock - item.safetyStock);
          item.version += 1;
          await item.save();

          await InventoryMovement.create({
            organizationId: connection.organizationId,
            canonicalVariantId: item.canonicalVariantId,
            changeType: InventoryChangeType.RECONCILIATION,
            quantityChanged: available - previousStock,
            previousTrackedStock: previousStock,
            newTrackedStock: available,
            reason: 'Webhook: Shopify inventory_levels/update',
          });

          await NotificationService.create({
            organizationId: connection.organizationId,
            title: `Shopify Inventory Modified`,
            message: `Inventory stock updated for SKU "${item.sku}": now ${available} units available on Shopify (${connection.name || 'Store'}).`,
            severity: NotificationSeverity.INFO,
            category: NotificationCategory.INVENTORY,
            channelType: ChannelType.SHOPIFY,
            link: '/inventory',
          });

          logger.info(`Updated canonical stock for SKU ${item.sku} from Shopify webhook: ${available}`);
        }
      }
    } catch (err: any) {
      logger.error('Failed to process Shopify inventory webhook:', err);
    }
  }

  private static async processShopifyProductCreate(connection: any, payload: any) {
    try {
      const productId = String(payload.id);
      if (!productId || !Array.isArray(payload.variants)) return;

      const { mappedCount } = await ShopifyService.ingestShopifyProduct({
        organizationId: connection.organizationId,
        connection,
        shopifyProduct: payload,
      });

      if (mappedCount > 0) {
        await NotificationService.notifyProductUploaded({
          organizationId: connection.organizationId,
          productTitle: payload.title || `Product #${productId}`,
          channelName: connection.name || 'Shopify',
          channelType: ChannelType.SHOPIFY,
          sku: payload.variants[0]?.sku,
        });
      }

      logger.info(
        `Processed new Shopify product ${productId} from products/create webhook (${mappedCount} variants ingested & mapped)`
      );
    } catch (err: any) {
      logger.error('Failed to process Shopify product create webhook:', err);
    }
  }

  private static async processShopifyProductUpdate(connection: any, payload: any) {
    try {
      const productId = String(payload.id);
      if (!productId || !Array.isArray(payload.variants)) return;

      // Ingest updated attributes (title, description, tags, images, stock) while preserving master base prices
      const { canonicalProductId } = await ShopifyService.ingestShopifyProduct({
        organizationId: connection.organizationId,
        connection,
        shopifyProduct: payload,
      });

      if (!canonicalProductId) return;

      await NotificationService.notifyProductModified({
        organizationId: connection.organizationId,
        productTitle: payload.title || `Product #${productId}`,
        source: `Shopify (${connection.name || 'Store'})`,
        channelType: ChannelType.SHOPIFY,
        changesSummary: `Synchronized product updates and stock levels from Shopify.`,
        link: '/products',
      });

      logger.info(`Synchronized Shopify product ${productId} updates to platform catalog via webhook`);
    } catch (err: any) {
      logger.error('Failed to process Shopify product webhook:', err);
    }
  }

  private static async processEbayNotification(connection: any, payload: any) {
    try {
      const topic = payload?.metadata?.topic || (payload?.topic as string) || '';
      const data = payload?.notification?.data || payload?.Item || payload;

      logger.info(`Processing eBay notification: topic=${topic} for connection=${connection.name}`);

      const sku = (data.sku || data.SKU || data.customLabel || '').trim();
      const listingId = String(data.listingId || data.itemId || data.ItemID || data.offerId || '').trim();

      if (sku || listingId) {
        let fetchedItem: any = null;
        try {
          const { host, token } = await EbayService.getValidCredentials(connection);
          if (sku) {
            fetchedItem = await EbayService.getInventoryItem(host, token, sku);
          }
        } catch (fetchErr: any) {
          logger.warn(`Could not fetch live eBay details for SKU ${sku}: ${fetchErr.message}`);
        }

        const rawPrice = data.price?.value || data.price || data.SellingStatus?.CurrentPrice?.Value || 0;
        const rawQty = data.quantity ?? data.availableQuantity ?? data.Quantity;

        const ingested = await EbayIngestionService.ingestItem({
          organizationId: connection.organizationId,
          connection,
          ebayItem: {
            ...(fetchedItem || {}),
            sku: sku || fetchedItem?.sku,
            listingId: listingId || fetchedItem?.listingId,
            title: data.title || data.Title || fetchedItem?.title || sku || `eBay Item ${listingId}`,
            description: data.description || fetchedItem?.description || '',
            price: rawPrice || fetchedItem?.price || 0,
            quantity: rawQty ?? fetchedItem?.quantity ?? 0,
            raw: data,
          },
        });
        logger.info(`Successfully ingested/updated eBay item (SKU: ${sku || 'N/A'}, ItemID: ${listingId}) via webhook`);

        const observedLiveQty =
          rawQty !== undefined && rawQty !== null && !isNaN(Number(rawQty))
            ? Number(rawQty)
            : (typeof fetchedItem?.quantity === 'number' ? fetchedItem.quantity : undefined);
        if (ingested?.mappingId && ingested?.canonicalVariantId && typeof observedLiveQty === 'number') {
          const [mapDoc, cpDoc, orgDoc] = await Promise.all([
            ProductMapping.findById(ingested.mappingId),
            ChannelProduct.findById(ingested.channelProductId),
            Organization.findById(connection.organizationId).select('settings').lean(),
          ]);
          if (mapDoc && cpDoc) {
            const { soldDelta } = await reconcileEbayDripFeedSale({
              organizationId: connection.organizationId,
              mapping: mapDoc,
              chProd: cpDoc,
              conn: connection,
              liveEbayQty: observedLiveQty,
              orgSettings: (orgDoc as any)?.settings,
            });
            if (soldDelta > 0) {
              await propagateEbayStockForVariant({
                organizationId: connection.organizationId,
                canonicalVariantId: ingested.canonicalVariantId,
                reason: 'eBay drip-feed sale webhook auto-refill',
              });
            }
          }
        }
      } else {
        const upperTopic = topic.toUpperCase();
        if (
          upperTopic.includes('ITEM') ||
          upperTopic.includes('LISTING') ||
          upperTopic.includes('INVENTORY') ||
          upperTopic.includes('OFFER')
        ) {
          logger.info(`Triggering store catalog sync for connection ${connection.name} from webhook`);
          await EbayService.syncAllEbayProducts(connection, connection.organizationId);
        }
      }
    } catch (err: any) {
      logger.error(`Error processing eBay notification for ${connection.name}: ${err.message}`);
    }
  }
}

