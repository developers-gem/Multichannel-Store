'use client';

import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import Link from 'next/link';
import {
  Package,
  Boxes,
  ShoppingCart,
  TrendingUp,
  Share2,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ExternalLink,
  Store,
  RefreshCw,
} from 'lucide-react';
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { useCurrency } from '@/lib/currency';
import { ChannelType, ChannelStatus } from '@multichannel/shared';

interface DashboardViewProps {
  channelId?: string;
}

export function DashboardView({ channelId }: DashboardViewProps) {
  const { format, symbol } = useCurrency();

  const { data: metricsData } = useQuery({
    queryKey: ['dashboard-metrics', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `?channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/dashboard/metrics${qs}`);
      return res?.data?.catalog ? res.data : (res?.catalog ? res : (res?.data || res || {}));
    },
  });

  const { data: trendsData, isLoading: trendsLoading } = useQuery({
    queryKey: ['pnl-trends', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `&channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/pnl/trends?days=14${qs}`);
      return res?.data || res || [];
    },
  });

  const { data: channelsData } = useQuery({
    queryKey: ['channel-connections'],
    queryFn: async () => {
      const res: any = await api.get('/channels');
      return res?.data || [];
    },
  });

  const channelsList = Array.isArray(channelsData) ? channelsData : [];
  const activeStore = channelId
    ? channelsList.find((c: any) => String(c._id) === String(channelId)) || metricsData?.scopedChannel
    : null;

  const metrics = metricsData?.catalog
    ? metricsData
    : metricsData?.data?.catalog
    ? metricsData.data
    : metricsData || {};

  const catalog = metrics?.catalog || {
    totalProducts: 0,
    totalVariants: 0,
    totalListings: 0,
    totalMapped: 0,
    mappingPercentage: 0,
    shopifyProducts: 0,
    ebayProducts: 0,
    zeroMappedCount: 0,
  };
  const inventory = metrics?.inventory || { totalStockOnHand: 0, lowStockCount: 0 };
  const sales = metrics?.sales || { orders24h: 0, revenue24h: 0, orders30d: 0, revenue30d: 0 };
  const recentOrders = metrics?.recentOrders || [];

  const pnlHref = channelId ? `/stores/${channelId}/pnl` : '/pnl';
  const ordersHref = channelId ? `/stores/${channelId}/orders` : '/orders';
  const addProductHref = channelId ? `/stores/${channelId}/products/new` : '/products/new';

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white">
            {channelId
              ? `${activeStore?.name || 'Store'} Dashboard`
              : 'Operations Command Center'}
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            {channelId
              ? `Dedicated store metrics, inventory, and orders for ${activeStore?.name || 'this store'} (${activeStore?.channelType || 'STORE'})`
              : 'Real-time synchronization metrics across all connected sales channels'}
          </p>
        </div>

        <div className="flex items-center gap-3">
          {channelId ? (
            <Link
              href={`/stores/${channelId}/products`}
              className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold px-3.5 py-2 rounded-xl border border-slate-700 transition"
            >
              <Package className="w-3.5 h-3.5 text-brand-400" />
              <span>Store Products & Import</span>
            </Link>
          ) : (
            <Link
              href="/channels"
              className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold px-3.5 py-2 rounded-xl border border-slate-700 transition"
            >
              <Share2 className="w-3.5 h-3.5 text-brand-400" />
              <span>Manage Channels</span>
            </Link>
          )}
          <Link
            href={addProductHref}
            className="flex items-center gap-2 bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold px-3.5 py-2 rounded-xl shadow-lg shadow-brand-600/30 transition"
          >
            <span>{channelId ? 'Add Product to Store' : 'Add New Product'}</span>
            <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>

      {/* KPI Cards Row */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Total Revenue */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between text-slate-400 mb-3">
            <span className="text-xs font-semibold uppercase tracking-wider">30-Day Revenue</span>
            <div className="p-2 rounded-xl bg-emerald-500/10 text-emerald-400">
              <TrendingUp className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-extrabold text-white">
            {format(sales.revenue30d)}
          </div>
          <div className="mt-2 flex items-center gap-2 text-xs text-slate-400">
            <span className="text-emerald-400 font-semibold">{sales.orders30d} orders</span>
            <span>in last 30 days</span>
          </div>
        </div>

        {/* 24h Orders */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between text-slate-400 mb-3">
            <span className="text-xs font-semibold uppercase tracking-wider">Today&apos;s Orders</span>
            <div className="p-2 rounded-xl bg-blue-500/10 text-blue-400">
              <ShoppingCart className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-extrabold text-white">{sales.orders24h}</div>
          <div className="mt-2 flex items-center gap-2 text-xs text-slate-400">
            <span className="text-blue-400 font-semibold">{format(sales.revenue24h)}</span>
            <span>gross sales today</span>
          </div>
        </div>

        {/* Total Products & Distribution */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between text-slate-400 mb-2">
              <span className="text-xs font-semibold uppercase tracking-wider">
                {channelId ? 'Store Products' : 'Total Catalog Products'}
              </span>
              <div className="p-2 rounded-xl bg-purple-500/10 text-purple-400">
                <Package className="w-4 h-4" />
              </div>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-2xl font-extrabold text-white">{catalog.totalProducts}</span>
              <span className="text-xs font-medium text-slate-400">
                {channelId ? 'Mapped Products' : 'Master Products'}
              </span>
            </div>
            <div className="text-[11px] text-purple-400 font-medium mt-0.5">
              {catalog.totalVariants} SKUs {channelId ? 'in this store' : 'across all variants'}
            </div>
          </div>

          {channelId ? (
            <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center gap-1.5 text-[10px]">
              <span className="px-2 py-0.5 rounded-md bg-brand-950/80 text-brand-300 border border-brand-800/60 font-semibold">
                Listings: {catalog.totalListings ?? 0}
              </span>
              <span className="px-2 py-0.5 rounded-md bg-emerald-950/80 text-emerald-400 border border-emerald-800/60 font-semibold">
                Sync Coverage: {catalog.mappingPercentage ?? 0}%
              </span>
            </div>
          ) : (
            <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex flex-wrap items-center gap-1.5 text-[10px]">
              <span className="px-2 py-0.5 rounded-md bg-emerald-950/80 text-emerald-400 border border-emerald-800/60 font-semibold">
                🛍️ Shopify: {catalog.shopifyProducts ?? 0}
              </span>
              <span className="px-2 py-0.5 rounded-md bg-amber-950/80 text-amber-400 border border-amber-800/60 font-semibold">
                🏷️ eBay: {catalog.ebayProducts ?? 0}
              </span>
              <span
                className={`px-2 py-0.5 rounded-md font-semibold border ${
                  (catalog.zeroMappedCount || 0) > 0
                    ? 'bg-red-950 text-red-300 border-red-800'
                    : 'bg-slate-800 text-slate-400 border-slate-700'
                }`}
              >
                ⚡ 0-Mapped: {catalog.zeroMappedCount || 0}
              </span>
            </div>
          )}
        </div>

        {/* Inventory Stock */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
          <div className="flex items-center justify-between text-slate-400 mb-3">
            <span className="text-xs font-semibold uppercase tracking-wider">Stock On Hand</span>
            <div className="p-2 rounded-xl bg-amber-500/10 text-amber-400">
              <Boxes className="w-4 h-4" />
            </div>
          </div>
          <div className="text-2xl font-extrabold text-white">{inventory.totalStockOnHand}</div>
          <div className="mt-2 flex items-center gap-2 text-xs text-slate-400">
            {inventory.lowStockCount > 0 ? (
              <span className="text-amber-400 font-semibold flex items-center gap-1">
                <AlertTriangle className="w-3.5 h-3.5" />
                {inventory.lowStockCount} items low stock
              </span>
            ) : (
              <span className="text-emerald-400 font-semibold flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Stock levels optimal
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Connected Storefronts (Global Main Dashboard Only) */}
      {!channelId && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-lg">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
            <div>
              <h2 className="text-base font-bold text-white flex items-center gap-2">
                <Store className="w-4 h-4 text-brand-400" />
                <span>Connected Stores — Individual Store Dashboards</span>
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Click any connected store to open its dedicated dashboard, product imports, inventory, and orders
              </p>
            </div>
            <Link
              href="/channels"
              className="text-xs font-semibold text-brand-400 hover:text-brand-300 flex items-center gap-1"
            >
              <span>Channel Integrations</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </Link>
          </div>

          {channelsList.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {channelsList.map((ch: any) => {
                const id = String(ch._id);
                return (
                  <Link
                    key={id}
                    href={`/stores/${id}`}
                    className="group bg-slate-800/50 hover:bg-slate-800 border border-slate-700/70 hover:border-brand-500/60 rounded-xl p-4 transition flex flex-col justify-between gap-3"
                  >
                    <div className="flex items-start justify-between">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-9 h-9 rounded-lg bg-slate-900 border border-slate-700 flex items-center justify-center text-base shrink-0">
                          {ch.channelType === ChannelType.SHOPIFY
                            ? '🛍️'
                            : ch.channelType === ChannelType.EBAY
                            ? '🏷️'
                            : '🌐'}
                        </div>
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-white group-hover:text-brand-300 transition truncate">
                            {ch.name}
                          </div>
                          <div className="text-[10px] font-mono text-slate-400 uppercase">
                            {ch.channelType}
                          </div>
                        </div>
                      </div>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                          ch.status === ChannelStatus.ACTIVE
                            ? 'bg-emerald-950 text-emerald-400 border border-emerald-800/60'
                            : 'bg-red-950 text-red-400 border border-red-800/60'
                        }`}
                      >
                        {ch.status}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-xs pt-2 border-t border-slate-700/50">
                      <div>
                        <span className="text-[10px] text-slate-500 block">Store Products</span>
                        <span className="font-bold text-white">
                          {ch.totalProducts || ch.totalListings || 0}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500 block">Mapped SKUs</span>
                        <span className="font-bold text-brand-400">{ch.totalMapped || 0}</span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[11px] font-semibold text-brand-400 group-hover:text-brand-300 pt-1">
                      <span>Open Store Dashboard</span>
                      <ArrowUpRight className="w-3.5 h-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                    </div>
                  </Link>
                );
              })}
            </div>
          ) : (
            <div className="p-6 rounded-xl border border-dashed border-slate-700 text-center text-xs text-slate-400">
              No stores connected yet.{' '}
              <Link href="/channels" className="text-brand-400 hover:underline font-semibold">
                Connect Shopify, eBay, or a Custom Store
              </Link>{' '}
              to launch its dedicated store dashboard.
            </div>
          )}
        </div>
      )}

      {/* Revenue & Profit Trends Chart */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-lg">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-base font-bold text-white">Sales & Gross Profit Trajectory</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              14-day chronological performance timeline {channelId ? 'for this store' : ''}
            </p>
          </div>
          <Link
            href={pnlHref}
            className="text-xs font-semibold text-brand-400 hover:text-brand-300 flex items-center gap-1"
          >
            <span>View Full PnL</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        </div>

        <div className="h-64 w-full">
          {trendsLoading ? (
            <div className="h-full flex items-center justify-center text-xs text-slate-500">
              Loading sales chart...
            </div>
          ) : trendsData && trendsData.length > 0 ? (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendsData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <defs>
                  <linearGradient id="colorRevenue" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#22c55e" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
                  </linearGradient>
                  <linearGradient id="colorProfit" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="date" stroke="#64748b" fontSize={11} tickLine={false} />
                <YAxis stroke="#64748b" fontSize={11} tickLine={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '12px',
                    fontSize: '12px',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="revenue"
                  stroke="#22c55e"
                  strokeWidth={2}
                  fillOpacity={1}
                  fill="url(#colorRevenue)"
                  name={`Revenue (${symbol})`}
                />
                <Area
                  type="monotone"
                  dataKey="profit"
                  stroke="#3b82f6"
                  strokeWidth={2}
                  fillOpacity={1}
                  fill="url(#colorProfit)"
                  name={`Gross Profit (${symbol})`}
                />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-slate-500 text-xs">
              <TrendingUp className="w-8 h-8 text-slate-700 mb-2" />
              <span>No order transaction data recorded in this period yet.</span>
            </div>
          )}
        </div>
      </div>

      {/* Recent Orders Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-lg">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h2 className="text-base font-bold text-white">Recent Customer Orders</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {channelId
                ? `Orders synchronized for ${activeStore?.name || 'this store'}`
                : 'Centralized order stream across all connected stores'}
            </p>
          </div>
          <Link
            href={ordersHref}
            className="text-xs font-semibold text-brand-400 hover:text-brand-300 flex items-center gap-1"
          >
            <span>View All Orders</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </Link>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-800/60 text-slate-400 uppercase text-[10px] tracking-wider font-semibold">
              <tr>
                <th className="py-3 px-4 rounded-l-xl">Order #</th>
                <th className="py-3 px-4">Sales Channel</th>
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Payment</th>
                <th className="py-3 px-4">Fulfillment</th>
                <th className="py-3 px-4 text-right rounded-r-xl">Total Price</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {recentOrders.length > 0 ? (
                recentOrders.map((o: any) => (
                  <tr key={o._id} className="hover:bg-slate-800/40 transition">
                    <td className="py-3 px-4 font-mono font-semibold text-slate-200">
                      <Link href={ordersHref} className="hover:text-brand-400 underline">
                        {o.orderNumber}
                      </Link>
                    </td>
                    <td className="py-3 px-4">
                      <span className="bg-slate-800 text-slate-300 px-2 py-0.5 rounded text-[10px] font-semibold">
                        {o.channelType}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-300">{o.customer?.name || 'Customer'}</td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          o.financialStatus === 'PAID'
                            ? 'bg-emerald-950 text-emerald-400 border border-emerald-800/60'
                            : 'bg-amber-950 text-amber-400 border border-amber-800/60'
                        }`}
                      >
                        {o.financialStatus}
                      </span>
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          o.fulfillmentStatus === 'FULFILLED'
                            ? 'bg-blue-950 text-blue-400 border border-blue-800/60'
                            : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {o.fulfillmentStatus}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right font-semibold text-white">
                      {format(o.totalPrice)}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No orders have been synchronized yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
