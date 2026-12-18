'use client';

import React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import {
  LayoutDashboard,
  Share2,
  Package,
  PlusCircle,
  GitMerge,
  Boxes,
  ShoppingCart,
  FileSpreadsheet,
  TrendingUp,
  RefreshCw,
  Bell,
  Users,
  Settings,
  ChevronRight,
  Layers,
  Unlink,
  ArrowLeft,
  Store,
  ExternalLink,
} from 'lucide-react';
import { ChannelType, ChannelStatus } from '@multichannel/shared';

const globalNavigation = [
  { name: 'Main Dashboard', href: '/dashboard', icon: LayoutDashboard },
  { name: 'Channel Integrations', href: '/channels', icon: Share2 },
  { name: 'All Products', href: '/products', icon: Package },
  { name: 'Add Product', href: '/products/new', icon: PlusCircle },
  { name: 'CSV Import / Export', href: '/csv', icon: FileSpreadsheet },
  { name: 'Notifications', href: '/notifications', icon: Bell },
  { name: 'Team & Permissions', href: '/teams', icon: Users },
  { name: 'Settings', href: '/settings', icon: Settings },
];

export function Sidebar() {
  const pathname = usePathname();
  const { isAuthenticated } = useAuthStore();

  const storeMatch = pathname?.match(/^\/stores\/([^/]+)/);
  const activeStoreId = storeMatch?.[1] || null;

  const { data: channels } = useQuery({
    queryKey: ['channel-connections'],
    queryFn: async () => {
      const res: any = await api.get('/channels');
      return res?.data || [];
    },
    enabled: isAuthenticated || (typeof window !== 'undefined' && !!localStorage.getItem('auth_access_token')),
    staleTime: 30 * 1000,
  });

  const channelList = Array.isArray(channels) ? channels : [];
  const activeStore = activeStoreId
    ? channelList.find((c: any) => String(c._id) === String(activeStoreId))
    : null;

  const storeNavigation = activeStoreId
    ? [
        { name: 'Store Overview', href: `/stores/${activeStoreId}`, icon: LayoutDashboard, exact: true },
        { name: 'Store Products', href: `/stores/${activeStoreId}/products`, icon: Package, exact: true },
        { name: 'Add / Publish Product', href: `/stores/${activeStoreId}/products/new`, icon: PlusCircle },
        { name: 'Store Inventory', href: `/stores/${activeStoreId}/inventory`, icon: Boxes },
        { name: 'Product Mapping', href: `/stores/${activeStoreId}/mappings`, icon: GitMerge },
        { name: 'Unmapped Products', href: `/stores/${activeStoreId}/unmapped-products`, icon: Unlink },
        { name: 'Store Orders', href: `/stores/${activeStoreId}/orders`, icon: ShoppingCart },
        { name: 'Store Profit & Loss', href: `/stores/${activeStoreId}/pnl`, icon: TrendingUp },
        { name: 'Store Sync Jobs', href: `/stores/${activeStoreId}/sync-jobs`, icon: RefreshCw },
      ]
    : [];

  const getChannelBadge = (channelType?: string) => {
    if (channelType === ChannelType.SHOPIFY) return { icon: '🛍️', label: 'Shopify' };
    if (channelType === ChannelType.EBAY) return { icon: '🏷️', label: 'eBay' };
    return { icon: '🌐', label: 'Custom Store' };
  };

  return (
    <aside className="w-64 bg-slate-900 border-r border-slate-800 flex flex-col h-screen fixed left-0 top-0 z-30 select-none">
      {/* Platform Branding */}
      <Link
        href="/dashboard"
        className="h-16 flex items-center px-6 border-b border-slate-800 gap-3 hover:bg-slate-800/40 transition"
      >
        <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-brand-600 to-brand-400 flex items-center justify-center shadow-lg shadow-brand-500/20">
          <Layers className="w-5 h-5 text-white" />
        </div>
        <div>
          <span className="font-bold text-base tracking-tight text-white block">OmniChannel</span>
          <span className="text-[10px] text-slate-400 tracking-wider font-semibold uppercase block">
            {activeStoreId ? 'Store Workspace' : 'Commerce Hub'}
          </span>
        </div>
      </Link>

      {/* Nav List */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-4">
        {activeStoreId ? (
          <>
            {/* Back to Main Dashboard */}
            <Link
              href="/dashboard"
              className="flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-800/80 hover:bg-slate-800 text-slate-300 hover:text-white border border-slate-700/70 transition"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-brand-400" />
              <span>Back to Main Dashboard</span>
            </Link>

            {/* Active Store Summary Box */}
            <div className="px-3.5 py-3 rounded-xl bg-brand-950/40 border border-brand-800/50">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-base shrink-0">
                    {getChannelBadge(activeStore?.channelType).icon}
                  </span>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-white block truncate">
                      {activeStore?.name || 'Store Workspace'}
                    </span>
                    <span className="text-[10px] font-mono text-brand-300 uppercase tracking-wider block">
                      {activeStore?.channelType || 'STORE'}
                    </span>
                  </div>
                </div>
                <span
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    activeStore?.status === ChannelStatus.ACTIVE ? 'bg-emerald-400' : 'bg-amber-400'
                  }`}
                />
              </div>
            </div>

            {/* Store-Scoped Menu */}
            <div className="space-y-1">
              <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Store Operations
              </div>
              {storeNavigation.map((item) => {
                const isActive = item.exact
                  ? pathname === item.href
                  : pathname === item.href || pathname?.startsWith(`${item.href}/`);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.name}
                    href={item.href}
                    className={`flex items-center justify-between px-3.5 py-2.5 rounded-lg text-sm font-medium transition-all group ${
                      isActive
                        ? 'bg-brand-600 text-white shadow-md shadow-brand-600/30 font-semibold'
                        : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Icon
                        className={`w-4 h-4 transition-transform group-hover:scale-110 ${
                          isActive ? 'text-white' : 'text-slate-400 group-hover:text-slate-200'
                        }`}
                      />
                      <span>{item.name}</span>
                    </div>
                    {isActive && <ChevronRight className="w-3.5 h-3.5 opacity-80" />}
                  </Link>
                );
              })}
            </div>

            {/* Quick Store Switcher */}
            {channelList.length > 1 && (
              <div className="pt-3 border-t border-slate-800/80 space-y-1">
                <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  Switch Store
                </div>
                {channelList.map((ch: any) => {
                  const id = String(ch._id);
                  const isCurrent = id === String(activeStoreId);
                  const badge = getChannelBadge(ch.channelType);
                  return (
                    <Link
                      key={id}
                      href={`/stores/${id}`}
                      className={`flex items-center justify-between px-3 py-2 rounded-lg text-xs transition ${
                        isCurrent
                          ? 'bg-slate-800 text-white font-semibold border border-slate-700'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span>{badge.icon}</span>
                        <span className="truncate">{ch.name}</span>
                      </div>
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          ch.status === ChannelStatus.ACTIVE ? 'bg-emerald-400' : 'bg-slate-500'
                        }`}
                      />
                    </Link>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <>
            {/* Global Main Workspace Navigation */}
            <div className="space-y-1">
              <div className="px-3 pb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                All Stores Workspace
              </div>
              {globalNavigation.map((item) => {
                const isActive =
                  item.href === '/products'
                    ? pathname === '/products'
                    : pathname === item.href || pathname?.startsWith(`${item.href}/`);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.name}
                    href={item.href}
                    className={`flex items-center justify-between px-3.5 py-2.5 rounded-lg text-sm font-medium transition-all group ${
                      isActive
                        ? 'bg-brand-600 text-white shadow-md shadow-brand-600/30 font-semibold'
                        : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Icon
                        className={`w-4 h-4 transition-transform group-hover:scale-110 ${
                          isActive ? 'text-white' : 'text-slate-400 group-hover:text-slate-200'
                        }`}
                      />
                      <span>{item.name}</span>
                    </div>
                    {isActive && <ChevronRight className="w-3.5 h-3.5 opacity-80" />}
                  </Link>
                );
              })}
            </div>

            {/* Connected Stores Quick Access */}
            <div className="pt-3 border-t border-slate-800/80 space-y-1.5">
              <div className="px-3 flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  Connected Stores
                </span>
                <Link
                  href="/channels"
                  className="text-[10px] text-brand-400 hover:text-brand-300 font-semibold"
                >
                  + Connect
                </Link>
              </div>

              {channelList.length > 0 ? (
                channelList.map((ch: any) => {
                  const id = String(ch._id);
                  const badge = getChannelBadge(ch.channelType);
                  return (
                    <Link
                      key={id}
                      href={`/stores/${id}`}
                      className="flex items-center justify-between px-3 py-2 rounded-lg text-xs text-slate-300 hover:text-white hover:bg-slate-800/70 border border-transparent hover:border-slate-700/60 transition group"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="text-sm shrink-0">{badge.icon}</span>
                        <div className="min-w-0">
                          <span className="font-semibold block truncate">{ch.name}</span>
                          <span className="text-[10px] text-slate-500 block">{badge.label}</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            ch.status === ChannelStatus.ACTIVE ? 'bg-emerald-400' : 'bg-amber-400'
                          }`}
                        />
                        <ExternalLink className="w-3 h-3 text-slate-500 group-hover:text-brand-400 transition" />
                      </div>
                    </Link>
                  );
                })
              ) : (
                <Link
                  href="/channels"
                  className="flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs text-slate-400 hover:text-white bg-slate-800/40 border border-dashed border-slate-700/70 transition"
                >
                  <Store className="w-3.5 h-3.5 text-brand-400 shrink-0" />
                  <span>Connect your first store</span>
                </Link>
              )}
            </div>
          </>
        )}
      </nav>

      {/* Bottom system status indicator */}
      <div className="p-4 border-t border-slate-800/80 bg-slate-900/50">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            <span>Cluster Healthy</span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">v1.0.0</span>
        </div>
      </div>
    </aside>
  );
}
