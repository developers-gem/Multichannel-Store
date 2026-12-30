import { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  CanonicalProduct,
  ProductVariant,
  ChannelProduct,
  ProductMapping,
  ChannelConnection,
  Order,
  InventoryItem,
  SyncJob,
} from '../../database/models';
import { ChannelProductStatus, ChannelStatus, OrderFinancialStatus, OrderFulfillmentStatus } from '@multichannel/shared';
import { logger } from '../../utils/logger';

export class DashboardController {
  // GET /api/v1/dashboard/metrics - Aggregates genuine real-time metrics across the tenant's catalog, sales, and inventory
  static async getMetrics(req: Request, res: Response) {
    try {
      const tenantId = req.tenantId;
      const tenantOrgId = tenantId && mongoose.Types.ObjectId.isValid(tenantId)
        ? new mongoose.Types.ObjectId(tenantId)
        : tenantId;

      const rawChannelId = ((req.query.channelConnectionId as string) || (req.query.channelId as string) || '').trim();
      let scopedChannel: any = null;
      let scopedChannelObjId: mongoose.Types.ObjectId | null = null;

      if (rawChannelId) {
        if (!mongoose.Types.ObjectId.isValid(rawChannelId)) {
          return res.status(400).json({
            success: false,
            error: { message: 'Invalid channelConnectionId', code: 'INVALID_CHANNEL_ID' },
          });
        }
        scopedChannel = await ChannelConnection.findOne({
          _id: rawChannelId,
          organizationId: tenantId,
        }).lean();

        if (!scopedChannel) {
          return res.status(404).json({
            success: false,
            error: { message: 'Channel connection not found', code: 'CHANNEL_NOT_FOUND' },
          });
        }
        scopedChannelObjId = new mongoose.Types.ObjectId(rawChannelId);
      }

      const channelListingMatch: any = {
        organizationId: tenantOrgId || tenantId,
        status: { $ne: ChannelProductStatus.ENDED },
      };
      if (scopedChannelObjId) {
        channelListingMatch.channelConnectionId = scopedChannelObjId;
      } else {
        const activeConnIds = await ChannelConnection.find(
          { organizationId: tenantId, status: ChannelStatus.ACTIVE },
          { _id: 1 }
        ).lean();
        channelListingMatch.channelConnectionId = { $in: activeConnIds.map((c) => c._id) };
      }

      const mappingFilter: any = { organizationId: tenantId, status: 'MAPPED' };
      if (rawChannelId) {
        mappingFilter.channelConnectionId = rawChannelId;
      }

      const channelConnFilter: any = { organizationId: tenantId, status: ChannelStatus.ACTIVE };
      if (rawChannelId) {
        channelConnFilter._id = rawChannelId;
      }

      const [
        totalMasterProducts,
        totalMasterVariants,
        channelListingsAgg,
        activeMappings,
        activeChannels,
      ] = await Promise.all([
        CanonicalProduct.countDocuments({ organizationId: tenantId }),
        ProductVariant.countDocuments({ organizationId: tenantId }),
        ChannelProduct.aggregate([
          { $match: channelListingMatch },
          { $group: { _id: '$channelConnectionId', totalListings: { $sum: 1 } } },
        ]),
        ProductMapping.find(
          mappingFilter,
          { canonicalProductId: 1, canonicalVariantId: 1, channelConnectionId: 1, channelProductId: 1 }
        )
          .populate('channelProductId', 'status')
          .lean(),
        ChannelConnection.find(channelConnFilter).lean(),
      ]);

      const validMappings = activeMappings.filter(
        (m: any) => !m.channelProductId || m.channelProductId.status !== ChannelProductStatus.ENDED
      );

      const mappedVariantObjIds = Array.from(
        new Set(
          validMappings
            .map((m: any) => m.canonicalVariantId?.toString())
            .filter((id: any) => id && mongoose.Types.ObjectId.isValid(id))
        )
      ).map((id) => new mongoose.Types.ObjectId(id));

      const inventoryMatch: any = { organizationId: tenantOrgId || tenantId };
      if (rawChannelId) {
        inventoryMatch.canonicalVariantId = { $in: mappedVariantObjIds };
      }

      const inventoryAgg = await InventoryItem.aggregate([
        { $match: inventoryMatch },
        {
          $group: {
            _id: null,
            totalStock: { $sum: '$trackedStock' },
            lowStockCount: {
              $sum: {
                $cond: [{ $lte: ['$availableToAllocate', '$lowStockThreshold'] }, 1, 0],
              },
            },
          },
        },
      ]);

      const totalListings = channelListingsAgg.reduce((sum, c) => sum + (c.totalListings || 0), 0);
      const totalMapped = validMappings.filter(
        (m: any) => m.channelProductId && m.channelProductId.status === ChannelProductStatus.ACTIVE
      ).length;

      // Calculate distinct canonical products mapped per channel
      const mappedCanonicalIds = new Set<string>();
      const shopifyProdSet = new Set<string>();
      const ebayProdSet = new Set<string>();

      const shopifyConnIds = new Set(
        activeChannels
          .filter((c) => c.channelType === 'SHOPIFY')
          .map((c) => c._id?.toString())
          .filter(Boolean)
      );
      const ebayConnIds = new Set(
        activeChannels
          .filter((c) => c.channelType === 'EBAY')
          .map((c) => c._id?.toString())
          .filter(Boolean)
      );

      // Map to track which channels each canonical product is mapped to
      const prodToChannelMap = new Map<string, Set<string>>();

      for (const m of validMappings) {
        const pId = m.canonicalProductId?.toString();
        const chId = m.channelConnectionId?.toString();
        if (pId) {
          mappedCanonicalIds.add(pId);
          if (chId && shopifyConnIds.has(chId)) shopifyProdSet.add(pId);
          if (chId && ebayConnIds.has(chId)) ebayProdSet.add(pId);

          if (chId) {
            if (!prodToChannelMap.has(pId)) {
              prodToChannelMap.set(pId, new Set<string>());
            }
            prodToChannelMap.get(pId)!.add(chId);
          }
        }
      }

      const totalProducts = rawChannelId ? mappedCanonicalIds.size : totalMasterProducts;
      const totalVariants = rawChannelId ? mappedVariantObjIds.length : totalMasterVariants;
      const zeroMappedCount = rawChannelId ? 0 : Math.max(0, totalMasterProducts - mappedCanonicalIds.size);

      let incompleteMappedCount = 0;
      if (!rawChannelId && activeChannels.length > 1) {
        for (const chSet of prodToChannelMap.values()) {
          if (chSet.size > 0 && chSet.size < activeChannels.length) {
            incompleteMappedCount++;
          }
        }
      }

      const shopifyListings = channelListingsAgg
        .filter((c) => shopifyConnIds.has(c._id?.toString() || ''))
        .reduce((sum, c) => sum + (c.totalListings || 0), 0);
      const ebayListings = channelListingsAgg
        .filter((c) => ebayConnIds.has(c._id?.toString() || ''))
        .reduce((sum, c) => sum + (c.totalListings || 0), 0);

      const totalStockOnHand = inventoryAgg[0]?.totalStock || 0;
      const lowStockCount = inventoryAgg[0]?.lowStockCount || 0;

      // 30-day and 24-hour order metrics
      const oneDayAgo = new Date(Date.now() - 24 * 3600 * 1000);
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 3600 * 1000);

      const orderScopeFilter: any = { organizationId: tenantId };
      const syncJobScopeFilter: any = { organizationId: tenantId };
      if (rawChannelId) {
        orderScopeFilter.channelConnectionId = rawChannelId;
        syncJobScopeFilter.channelConnectionId = rawChannelId;
      }

      const orderRevenueScopeFilter: any = {
        ...orderScopeFilter,
        fulfillmentStatus: { $ne: OrderFulfillmentStatus.CANCELLED },
        financialStatus: { $ne: OrderFinancialStatus.VOIDED },
      };

      const [recentOrders24h, recentOrders30d, recentOrdersList, recentSyncJobs] = await Promise.all([
        Order.find({ ...orderRevenueScopeFilter, placedAt: { $gte: oneDayAgo } }).lean(),
        Order.find({ ...orderRevenueScopeFilter, placedAt: { $gte: thirtyDaysAgo } }).lean(),
        Order.find(orderScopeFilter)
          .populate('channelConnectionId', 'name channelType')
          .sort({ placedAt: -1 })
          .limit(5)
          .lean(),
        SyncJob.find(syncJobScopeFilter)
          .populate('channelConnectionId', 'name channelType')
          .sort({ createdAt: -1 })
          .limit(5)
          .lean(),
      ]);

      const revenue24h = recentOrders24h.reduce((sum, o) => sum + (o.totalPrice || 0), 0);
      const revenue30d = recentOrders30d.reduce((sum, o) => sum + (o.totalPrice || 0), 0);

      return res.json({
        success: true,
        data: {
          scopedChannel: scopedChannel
            ? {
                _id: scopedChannel._id,
                name: scopedChannel.name,
                channelType: scopedChannel.channelType,
                status: scopedChannel.status,
                lastSyncAt: scopedChannel.lastSyncAt,
                vatEnabled: Boolean(scopedChannel.config?.vatEnabled),
                vatRate:
                  scopedChannel.config?.vatEnabled && typeof scopedChannel.config?.vatRate === 'number'
                    ? scopedChannel.config.vatRate
                    : 0,
              }
            : null,
          catalog: {
            totalProducts,
            totalVariants,
            totalMasterProducts,
            totalListings,
            totalMapped: Math.min(totalListings, totalMapped),
            mappingPercentage: totalListings > 0 ? Math.min(100, Math.round((totalMapped / totalListings) * 100)) : 0,
            shopifyProducts: shopifyProdSet.size,
            shopifyListings,
            ebayProducts: ebayProdSet.size,
            ebayListings,
            zeroMappedCount,
            incompleteMappedCount,
          },
          inventory: {
            totalStockOnHand,
            lowStockCount,
          },
          sales: {
            orders24h: recentOrders24h.length,
            revenue24h: Math.round(revenue24h * 100) / 100,
            orders30d: recentOrders30d.length,
            revenue30d: Math.round(revenue30d * 100) / 100,
          },
          channels: {
            activeCount: activeChannels.length,
          },
          recentOrders: recentOrdersList,
          recentSyncJobs,
        },
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to fetch dashboard metrics' },
      });
    }
  }
}
