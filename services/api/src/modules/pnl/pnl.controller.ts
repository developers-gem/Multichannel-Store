import { Request, Response } from 'express';
import {
  Order,
  OrderLine,
  FinancialTransaction,
  ProductVariant,
  ChannelConnection,
} from '../../database/models';
import { OrderFinancialStatus, OrderFulfillmentStatus, TransactionType } from '@multichannel/shared';
import { logger } from '../../utils/logger';

export class PnLController {
  // GET /api/v1/pnl/summary - Overall financial metrics with breakdown
  static async getSummary(req: Request, res: Response) {
    try {
      const channelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : new Date(Date.now() - 30 * 24 * 3600 * 1000);
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : new Date();
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid startDate or endDate parameter', code: 'INVALID_DATE' },
        });
      }

      const orderQuery: any = {
        organizationId: req.tenantId,
        placedAt: { $gte: startDate, $lte: endDate },
        fulfillmentStatus: { $ne: OrderFulfillmentStatus.CANCELLED },
        financialStatus: { $ne: OrderFinancialStatus.VOIDED },
      };
      if (channelId) {
        orderQuery.channelConnectionId = channelId;
      }

      const orders = await Order.find(orderQuery).lean();
      const orderIds = orders.map((o) => o._id);

      const lines = await OrderLine.find({ orderId: { $in: orderIds } }).lean();

      // Aggregate revenue & discounts
      const totalRevenue = orders.reduce((sum, o) => sum + (o.totalPrice || 0), 0);
      const totalDiscounts = orders.reduce((sum, o) => sum + (o.totalDiscount || 0), 0);
      const totalShippingRevenue = orders.reduce((sum, o) => sum + (o.totalShipping || 0), 0);

      // COGS from frozen historical unit costs on order lines
      const totalCOGS = lines.reduce((sum, l) => sum + (l.unitCost || 0) * (l.quantity || 1), 0);

      // Aggregate financial transactions (fees, shipping costs, refunds)
      const txQuery: any = {
        organizationId: req.tenantId,
        date: { $gte: startDate, $lte: endDate },
      };
      if (channelId) txQuery.channelConnectionId = channelId;

      const transactions = await FinancialTransaction.find(txQuery).lean();

      const refundTxs = transactions.filter((t) => t.type === TransactionType.REFUND);
      const refundOrderIds = refundTxs
        .map((t) => t.orderId?.toString())
        .filter((id): id is string => Boolean(id));

      const excludedRefundOrderIds = new Set<string>();
      if (refundOrderIds.length > 0) {
        const excludedOrders = await Order.find(
          {
            _id: { $in: refundOrderIds },
            organizationId: req.tenantId,
            $or: [
              { fulfillmentStatus: OrderFulfillmentStatus.CANCELLED },
              { financialStatus: OrderFinancialStatus.VOIDED },
            ],
          },
          { _id: 1 }
        ).lean();
        for (const eo of excludedOrders) {
          excludedRefundOrderIds.add(eo._id.toString());
        }
      }

      const txMarketplaceFees = transactions
        .filter((t) => t.type === TransactionType.MARKETPLACE_FEE)
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const orderIdsWithTxFees = new Set(
        transactions
          .filter((t) => t.type === TransactionType.MARKETPLACE_FEE && t.orderId)
          .map((t) => t.orderId!.toString())
      );
      const fallbackOrderFees = orders
        .filter((o) => !orderIdsWithTxFees.has(o._id.toString()))
        .reduce((sum, o) => sum + (o.channelFee || 0), 0);
      const totalMarketplaceFees = txMarketplaceFees + fallbackOrderFees;

      const totalPaymentFees = transactions
        .filter((t) => t.type === TransactionType.PAYMENT_PROCESSING_FEE)
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      const totalShippingExpenses = transactions
        .filter((t) => t.type === TransactionType.SHIPPING_COST)
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      const totalRefunds = refundTxs.reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const activeOrderRefunds = refundTxs
        .filter((t) => !t.orderId || !excludedRefundOrderIds.has(t.orderId.toString()))
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      const netRevenue = totalRevenue - activeOrderRefunds;
      const grossProfit = netRevenue - totalCOGS;
      const netContribution = grossProfit - totalMarketplaceFees - totalPaymentFees - totalShippingExpenses;

      const grossMargin = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
      const netMargin = netRevenue > 0 ? (netContribution / netRevenue) * 100 : 0;

      return res.json({
        success: true,
        data: {
          metrics: {
            totalRevenue: Math.round(totalRevenue * 100) / 100,
            totalDiscounts: Math.round(totalDiscounts * 100) / 100,
            totalRefunds: Math.round(totalRefunds * 100) / 100,
            netRevenue: Math.round(netRevenue * 100) / 100,
            totalCOGS: Math.round(totalCOGS * 100) / 100,
            totalMarketplaceFees: Math.round(totalMarketplaceFees * 100) / 100,
            totalPaymentFees: Math.round(totalPaymentFees * 100) / 100,
            totalShippingExpenses: Math.round(totalShippingExpenses * 100) / 100,
            grossProfit: Math.round(grossProfit * 100) / 100,
            netContribution: Math.round(netContribution * 100) / 100,
            grossMarginPercentage: Math.round(grossMargin * 10) / 10,
            netMarginPercentage: Math.round(netMargin * 10) / 10,
            orderCount: orders.length,
          },
          dateRange: { startDate, endDate },
        },
      });
    } catch (error: any) {
      logger.error('Failed to compute PnL summary:', error);
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to compute PnL summary' },
      });
    }
  }

  // GET /api/v1/pnl/products - Product-level profitability breakdown and loss-making identification
  static async getProductProfitability(req: Request, res: Response) {
    try {
      const channelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : new Date(Date.now() - 30 * 24 * 3600 * 1000);
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : new Date();
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid startDate or endDate parameter', code: 'INVALID_DATE' },
        });
      }

      const orderQuery: any = {
        organizationId: req.tenantId,
        placedAt: { $gte: startDate, $lte: endDate },
        fulfillmentStatus: { $ne: OrderFulfillmentStatus.CANCELLED },
        financialStatus: { $ne: OrderFinancialStatus.VOIDED },
      };
      if (channelId) {
        orderQuery.channelConnectionId = channelId;
      }

      const orders = await Order.find(orderQuery).lean();

      const orderIds = orders.map((o) => o._id);
      const lines = await OrderLine.find({ orderId: { $in: orderIds } }).lean();

      // Aggregate by SKU
      const skuStats: Record<string, { sku: string; title: string; unitsSold: number; revenue: number; cogs: number }> = {};

      for (const line of lines) {
        if (!skuStats[line.sku]) {
          skuStats[line.sku] = {
            sku: line.sku,
            title: line.title,
            unitsSold: 0,
            revenue: 0,
            cogs: 0,
          };
        }
        skuStats[line.sku].unitsSold += line.quantity;
        skuStats[line.sku].revenue += line.unitPrice * line.quantity;
        skuStats[line.sku].cogs += line.unitCost * line.quantity;
      }

      const productPerformance = Object.values(skuStats).map((item) => {
        const grossProfit = item.revenue - item.cogs;
        const grossMargin = item.revenue > 0 ? (grossProfit / item.revenue) * 100 : 0;
        return {
          sku: item.sku,
          title: item.title,
          unitsSold: item.unitsSold,
          revenue: Math.round(item.revenue * 100) / 100,
          cogs: Math.round(item.cogs * 100) / 100,
          grossProfit: Math.round(grossProfit * 100) / 100,
          grossMargin: Math.round(grossMargin * 10) / 10,
          isLossMaking: grossProfit < 0,
        };
      });

      productPerformance.sort((a, b) => b.revenue - a.revenue);

      return res.json({
        success: true,
        data: productPerformance,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch product profitability' },
      });
    }
  }

  // GET /api/v1/pnl/channels - Channel-level revenue and contribution margin breakdown
  static async getChannelProfitability(req: Request, res: Response) {
    try {
      const channelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      const startDate = req.query.startDate ? new Date(req.query.startDate as string) : new Date(Date.now() - 30 * 24 * 3600 * 1000);
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : new Date();
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid startDate or endDate parameter', code: 'INVALID_DATE' },
        });
      }

      const channelQuery: any = { organizationId: req.tenantId };
      if (channelId) {
        channelQuery._id = channelId;
      }
      const channels = await ChannelConnection.find(channelQuery).lean();
      const channelBreakdown = [];

      for (const ch of channels) {
        const orders = await Order.find({
          organizationId: req.tenantId,
          channelConnectionId: ch._id,
          placedAt: { $gte: startDate, $lte: endDate },
          fulfillmentStatus: { $ne: OrderFulfillmentStatus.CANCELLED },
          financialStatus: { $ne: OrderFinancialStatus.VOIDED },
        }).lean();

        const orderIds = orders.map((o) => o._id);
        const lines = await OrderLine.find({ orderId: { $in: orderIds } }).lean();
        const txs = await FinancialTransaction.find({
          organizationId: req.tenantId,
          channelConnectionId: ch._id,
          date: { $gte: startDate, $lte: endDate },
        }).lean();

        const txFees = txs
          .filter((t) =>
            t.type === TransactionType.MARKETPLACE_FEE ||
            t.type === TransactionType.PAYMENT_PROCESSING_FEE ||
            t.type === TransactionType.SHIPPING_COST
          )
          .reduce((sum, t) => sum + Math.abs(t.amount), 0);
        const orderIdsWithTx = new Set(
          txs
            .filter((t) => t.type === TransactionType.MARKETPLACE_FEE && t.orderId)
            .map((t) => t.orderId!.toString())
        );
        const fallbackFees = orders
          .filter((o) => !orderIdsWithTx.has(o._id.toString()))
          .reduce((sum, o) => sum + (o.channelFee || 0), 0);

        const revenue = orders.reduce((sum, o) => sum + (o.totalPrice || 0), 0);
        const cogs = lines.reduce((sum, l) => sum + (l.unitCost || 0) * (l.quantity || 1), 0);
        const fees = txFees + fallbackFees;
        const grossProfit = revenue - cogs;
        const netContribution = grossProfit - fees;

        channelBreakdown.push({
          channelId: ch._id,
          channelName: ch.name,
          channelType: ch.channelType,
          orderCount: orders.length,
          revenue: Math.round(revenue * 100) / 100,
          cogs: Math.round(cogs * 100) / 100,
          fees: Math.round(fees * 100) / 100,
          grossProfit: Math.round(grossProfit * 100) / 100,
          netContribution: Math.round(netContribution * 100) / 100,
        });
      }

      return res.json({
        success: true,
        data: channelBreakdown,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch channel profitability' },
      });
    }
  }

  // GET /api/v1/pnl/trends - Daily revenue and profit time series for Recharts
  static async getTrends(req: Request, res: Response) {
    try {
      const channelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      const days = Math.min(365, Math.max(1, parseInt(req.query.days as string) || 30));
      const endDate = req.query.endDate ? new Date(req.query.endDate as string) : new Date();
      const startDate = req.query.startDate
        ? new Date(req.query.startDate as string)
        : new Date(endDate.getTime() - days * 24 * 3600 * 1000);
      if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid startDate or endDate parameter', code: 'INVALID_DATE' },
        });
      }

      const orderQuery: any = {
        organizationId: req.tenantId,
        placedAt: { $gte: startDate, $lte: endDate },
        fulfillmentStatus: { $ne: OrderFulfillmentStatus.CANCELLED },
        financialStatus: { $ne: OrderFinancialStatus.VOIDED },
      };
      if (channelId) {
        orderQuery.channelConnectionId = channelId;
      }

      const orders = await Order.find(orderQuery)
        .sort({ placedAt: 1 })
        .lean();

      const orderIds = orders.map((o) => o._id);
      const lines = await OrderLine.find({ orderId: { $in: orderIds } }).lean();
      const txQuery: any = {
        organizationId: req.tenantId,
        date: { $gte: startDate, $lte: endDate },
      };
      if (channelId) txQuery.channelConnectionId = channelId;
      const txs = await FinancialTransaction.find(txQuery).lean();
      const orderIdsWithTxFees = new Set(
        txs
          .filter((t) => t.type === TransactionType.MARKETPLACE_FEE && t.orderId)
          .map((t) => t.orderId!.toString())
      );

      // Group by YYYY-MM-DD
      const dateMap: Record<string, { date: string; revenue: number; cogs: number; profit: number; orders: number }> = {};

      const totalDaySpan = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (24 * 3600 * 1000)));
      for (let i = 0; i <= Math.min(366, totalDaySpan); i++) {
        const d = new Date(startDate);
        d.setDate(d.getDate() + i);
        const key = d.toISOString().split('T')[0];
        dateMap[key] = { date: key, revenue: 0, cogs: 0, profit: 0, orders: 0 };
      }

      for (const order of orders) {
        const key = new Date(order.placedAt).toISOString().split('T')[0];
        if (dateMap[key]) {
          const orderLines = lines.filter((l) => l.orderId.toString() === order._id.toString());
          const orderCogs = orderLines.reduce((sum, l) => sum + (l.unitCost || 0) * (l.quantity || 1), 0);
          const fallbackFee = orderIdsWithTxFees.has(order._id.toString()) ? 0 : (order.channelFee || 0);

          dateMap[key].revenue += order.totalPrice;
          dateMap[key].cogs += orderCogs;
          dateMap[key].profit += order.totalPrice - orderCogs - fallbackFee;
          dateMap[key].orders += 1;
        }
      }

      for (const tx of txs) {
        if (
          tx.type === TransactionType.MARKETPLACE_FEE ||
          tx.type === TransactionType.PAYMENT_PROCESSING_FEE ||
          tx.type === TransactionType.SHIPPING_COST
        ) {
          const key = new Date(tx.date).toISOString().split('T')[0];
          if (dateMap[key]) {
            dateMap[key].profit -= Math.abs(tx.amount);
          }
        }
      }

      const result = Object.values(dateMap).map((d) => ({
        date: d.date,
        revenue: Math.round(d.revenue * 100) / 100,
        cogs: Math.round(d.cogs * 100) / 100,
        profit: Math.round(d.profit * 100) / 100,
        orders: d.orders,
      }));

      return res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch trends' },
      });
    }
  }
}
