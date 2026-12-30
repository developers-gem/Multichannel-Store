import { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  Order,
  OrderLine,
  Fulfillment,
  FinancialTransaction,
  InventoryItem,
  InventoryMovement,
  ProductVariant,
} from '../../database/models';
import {
  OrderFinancialStatus,
  OrderFulfillmentStatus,
  TransactionType,
  InventoryChangeType,
} from '@multichannel/shared';
import { runInTransaction } from '../../database';
import { logger } from '../../utils/logger';
import { escapeRegex } from '../../utils/channel-pricing';
import { propagateEbayStockForVariant } from '../../utils/ebay-stock';

export class OrdersController {
  // GET /api/v1/orders - List centralized orders with filter by channel, status, search, and date
  static async list(req: Request, res: Response) {
    try {
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const channelType = req.query.channelType as string;
      const channelConnectionId = (req.query.channelConnectionId as string) || (req.query.channelId as string);
      const financialStatus = req.query.financialStatus as string;
      const fulfillmentStatus = req.query.fulfillmentStatus as string;
      const search = (req.query.search as string) || '';

      const query: any = { organizationId: req.tenantId };
      if (channelConnectionId) query.channelConnectionId = channelConnectionId;
      if (channelType) query.channelType = channelType;
      if (financialStatus) query.financialStatus = financialStatus;
      if (fulfillmentStatus) query.fulfillmentStatus = fulfillmentStatus;

      if (search) {
        const safeSearch = escapeRegex(search);
        query.$or = [
          { orderNumber: { $regex: safeSearch, $options: 'i' } },
          { externalOrderId: { $regex: safeSearch, $options: 'i' } },
          { 'customer.name': { $regex: safeSearch, $options: 'i' } },
          { 'customer.email': { $regex: safeSearch, $options: 'i' } },
        ];
      }

      const total = await Order.countDocuments(query);
      const orders = await Order.find(query)
        .populate('channelConnectionId', 'name channelType')
        .sort({ placedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      // Fetch order lines for these orders
      const orderIds = orders.map((o) => o._id);
      const lines = await OrderLine.find({ orderId: { $in: orderIds } }).lean();

      const enrichedOrders = orders.map((order) => {
        const orderLines = lines.filter((l) => l.orderId.toString() === order._id.toString());
        return {
          ...order,
          lines: orderLines,
          itemCount: orderLines.reduce((sum, l) => sum + l.quantity, 0),
        };
      });

      return res.json({
        success: true,
        data: enrichedOrders,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list orders' },
      });
    }
  }

  // GET /api/v1/orders/:id - Get single order details with lines, fulfillments, and transactions
  static async getById(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const order = await Order.findOne({
        _id: id,
        organizationId: req.tenantId,
      })
        .populate('channelConnectionId', 'name channelType')
        .lean();

      if (!order) {
        return res.status(404).json({
          success: false,
          error: { message: 'Order not found', code: 'NOT_FOUND' },
        });
      }

      const lines = await OrderLine.find({ orderId: order._id }).lean();
      const fulfillments = await Fulfillment.find({ orderId: order._id }).lean();
      const transactions = await FinancialTransaction.find({ orderId: order._id }).lean();

      return res.json({
        success: true,
        data: {
          ...order,
          lines,
          fulfillments,
          transactions,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch order details' },
      });
    }
  }

  // POST /api/v1/orders/:id/fulfill - Fulfill an order with tracking information
  static async fulfill(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { trackingCompany, trackingNumber, trackingUrl } = req.body;

      const result = await runInTransaction(async (session) => {
        const sessOpts = session ? { session } : {};
        const order = await Order.findOneAndUpdate(
          {
            _id: id,
            organizationId: req.tenantId,
            fulfillmentStatus: {
              $nin: [OrderFulfillmentStatus.FULFILLED, OrderFulfillmentStatus.CANCELLED],
            },
          },
          { $set: { fulfillmentStatus: OrderFulfillmentStatus.FULFILLED } },
          { new: true, ...sessOpts }
        );

        if (!order) {
          const existing = await Order.findOne({
            _id: id,
            organizationId: req.tenantId,
          }).session(session);

          if (!existing) {
            throw Object.assign(new Error('Order not found'), {
              status: 404,
              code: 'NOT_FOUND',
            });
          }
          if (existing.fulfillmentStatus === OrderFulfillmentStatus.FULFILLED) {
            throw Object.assign(new Error('Order is already fulfilled'), {
              status: 400,
              code: 'ALREADY_FULFILLED',
            });
          }
          if (existing.fulfillmentStatus === OrderFulfillmentStatus.CANCELLED) {
            throw Object.assign(new Error('Cannot fulfill a cancelled order'), {
              status: 400,
              code: 'ORDER_CANCELLED',
            });
          }
          throw Object.assign(new Error('Failed to lock order for fulfillment'), {
            status: 409,
            code: 'CONFLICT',
          });
        }

        const lines = await OrderLine.find({ orderId: order._id }).session(session);

        const [fulfillment] = await Fulfillment.create(
          [
            {
              organizationId: req.tenantId,
              orderId: order._id,
              trackingCompany,
              trackingNumber,
              trackingUrl,
              status: 'DELIVERED',
              lineItemIds: lines.map((l) => l._id),
            },
          ],
          sessOpts
        );

        const fulfilledVariantIds: string[] = [];
        // Deduct tracked stock and release reserved stock upon fulfillment
        for (const line of lines) {
          if (line.canonicalVariantId) {
            const invItem = await InventoryItem.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: line.canonicalVariantId,
            }).session(session);

            if (invItem) {
              const prevTracked = invItem.trackedStock;
              invItem.trackedStock = Math.max(0, invItem.trackedStock - line.quantity);
              invItem.reservedStock = Math.max(0, invItem.reservedStock - line.quantity);
              invItem.availableToAllocate = Math.max(
                0,
                invItem.trackedStock - invItem.reservedStock - invItem.safetyStock
              );
              await invItem.save(sessOpts);
              fulfilledVariantIds.push(line.canonicalVariantId.toString());

              await InventoryMovement.create(
                [
                  {
                    organizationId: req.tenantId,
                    canonicalVariantId: line.canonicalVariantId,
                    changeType: InventoryChangeType.ORDER_FULFILLED,
                    quantityChanged: -line.quantity,
                    previousTrackedStock: prevTracked,
                    newTrackedStock: invItem.trackedStock,
                    reason: `Order ${order.orderNumber} fulfilled with tracking ${trackingNumber}`,
                    referenceId: order.orderNumber,
                    performedBy: req.user?.userId,
                  },
                ],
                sessOpts
              );
            }
          }
        }

        logger.info(`Order ${order.orderNumber} marked as fulfilled with tracking ${trackingNumber}`);

        return { order, fulfillment, fulfilledVariantIds };
      });

      for (const vid of new Set(result.fulfilledVariantIds)) {
        await propagateEbayStockForVariant({
          organizationId: req.tenantId,
          canonicalVariantId: vid,
          reason: `Order ${result.order.orderNumber} fulfilled`,
        });
      }

      return res.json({
        success: true,
        data: { order: result.order, fulfillment: result.fulfillment },
      });
    } catch (error: any) {
      const status = error.status || 500;
      return res.status(status).json({
        success: false,
        error: { message: error.message || 'Failed to fulfill order', code: error.code },
      });
    }
  }

  // POST /api/v1/orders/:id/cancel - Cancel an order and release reserved stock
  static async cancel(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { reason } = req.body;

      const updatedOrder = await runInTransaction(async (session) => {
        const sessOpts = session ? { session } : {};
        const order = await Order.findOne({
          _id: id,
          organizationId: req.tenantId,
        }).session(session);

        if (!order) {
          throw new Error('Order not found');
        }

        if (order.fulfillmentStatus === OrderFulfillmentStatus.CANCELLED) {
          throw new Error('Order is already cancelled');
        }

        const lines = await OrderLine.find({ orderId: order._id }).session(session);
        const wasFulfilled = order.fulfillmentStatus === OrderFulfillmentStatus.FULFILLED;

        // Release reserved stock back into available pool if not yet fulfilled, OR restock trackedStock if already fulfilled
        for (const line of lines) {
          if (line.canonicalVariantId) {
            const invItem = await InventoryItem.findOne({
              organizationId: req.tenantId,
              canonicalVariantId: line.canonicalVariantId,
            }).session(session);

            if (invItem) {
              const prevTracked = invItem.trackedStock;
              if (wasFulfilled) {
                invItem.trackedStock += line.quantity;
              } else {
                invItem.reservedStock = Math.max(0, invItem.reservedStock - line.quantity);
              }
              invItem.availableToAllocate = Math.max(
                0,
                invItem.trackedStock - invItem.reservedStock - invItem.safetyStock
              );
              await invItem.save(sessOpts);

              await InventoryMovement.create(
                [
                  {
                    organizationId: req.tenantId,
                    canonicalVariantId: line.canonicalVariantId,
                    changeType: wasFulfilled ? InventoryChangeType.RETURN_RESTOCK : InventoryChangeType.ORDER_CANCELLED,
                    quantityChanged: line.quantity,
                    previousTrackedStock: prevTracked,
                    newTrackedStock: invItem.trackedStock,
                    reason: `Order ${order.orderNumber} cancelled (${reason || 'Merchant initiated'})`,
                    referenceId: order.orderNumber,
                    performedBy: req.user?.userId,
                  },
                ],
                sessOpts
              );
            }
          }
        }

        if (order.financialStatus === OrderFinancialStatus.PAID && (order.totalPrice || 0) > 0) {
          await FinancialTransaction.create(
            [
              {
                organizationId: req.tenantId,
                orderId: order._id,
                channelConnectionId: order.channelConnectionId,
                type: TransactionType.REFUND,
                amount: -Math.abs(order.totalPrice),
                currency: order.currency || 'USD',
                notes: `Refund recorded on cancellation of order ${order.orderNumber}`,
                date: new Date(),
              },
            ],
            sessOpts
          );
          order.financialStatus = OrderFinancialStatus.REFUNDED;
        } else {
          order.financialStatus = OrderFinancialStatus.VOIDED;
        }

        order.fulfillmentStatus = OrderFulfillmentStatus.CANCELLED;
        await order.save(sessOpts);

        logger.info(`Order ${order.orderNumber} cancelled successfully`);
        const cancelledVariantIds = lines
          .map((l) => l.canonicalVariantId?.toString())
          .filter((v): v is string => Boolean(v));
        return { order, cancelledVariantIds };
      });

      for (const vid of new Set(updatedOrder.cancelledVariantIds)) {
        await propagateEbayStockForVariant({
          organizationId: req.tenantId,
          canonicalVariantId: vid,
          reason: `Order ${updatedOrder.order.orderNumber} cancelled`,
        });
      }

      return res.json({
        success: true,
        data: updatedOrder.order,
      });
    } catch (error: any) {
      const status = error.message === 'Order not found' ? 404 : error.message === 'Order is already cancelled' ? 400 : 500;
      return res.status(status).json({
        success: false,
        error: { message: error.message || 'Failed to cancel order' },
      });
    }
  }
}
