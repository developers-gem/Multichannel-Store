'use client';

import React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { ArrowLeft, Store, RefreshCw, AlertCircle } from 'lucide-react';
import { ChannelType, ChannelStatus } from '@multichannel/shared';

export default function StoreLayout({ children }: { children: React.ReactNode }) {
  const params = useParams();
  const channelId = String(params?.channelId || '');

  const { data: channels, isLoading } = useQuery({
    queryKey: ['channel-connections'],
    queryFn: async () => {
      const res: any = await api.get('/channels');
      return res?.data || [];
    },
  });

  const channelList = Array.isArray(channels) ? channels : [];
  const activeStore = channelList.find((c: any) => String(c._id) === channelId);

  if (!isLoading && !activeStore) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-10 text-center max-w-lg mx-auto mt-10 space-y-4">
        <AlertCircle className="w-10 h-10 text-red-400 mx-auto" />
        <h2 className="text-lg font-bold text-white">Store Not Found</h2>
        <p className="text-xs text-slate-400">
          This store connection could not be found or has been disconnected from your organization.
        </p>
        <div className="flex items-center justify-center gap-3 pt-2">
          <Link
            href="/dashboard"
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white transition"
          >
            Back to Main Dashboard
          </Link>
          <Link
            href="/channels"
            className="px-4 py-2 rounded-xl bg-brand-600 hover:bg-brand-500 text-xs font-semibold text-white transition"
          >
            Channel Integrations
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Store Context Banner */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-brand-950/80 border border-brand-800/60 flex items-center justify-center text-base">
            {activeStore?.channelType === ChannelType.SHOPIFY
              ? '🛍️'
              : activeStore?.channelType === ChannelType.EBAY
              ? '🏷️'
              : '🌐'}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white">
                {activeStore?.name || 'Loading Store...'}
              </span>
              {activeStore?.channelType && (
                <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-slate-800 text-brand-300 border border-slate-700">
                  {activeStore.channelType}
                </span>
              )}
              {activeStore?.status && (
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                    activeStore.status === ChannelStatus.ACTIVE
                      ? 'bg-emerald-950 text-emerald-400 border border-emerald-800/60'
                      : 'bg-red-950 text-red-400 border border-red-800/60'
                  }`}
                >
                  {activeStore.status}
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-2">
              <Store className="w-3 h-3 text-slate-500" />
              <span>Isolated store workspace — imports, products, inventory & orders apply only to this store</span>
              {activeStore?.lastSyncAt && (
                <span className="text-slate-500 font-mono hidden md:inline">
                  &bull; Last sync: {new Date(activeStore.lastSyncAt).toLocaleString()}
                </span>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Link
            href="/channels"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold border border-slate-700 transition"
          >
            <RefreshCw className="w-3 h-3 text-brand-400" />
            <span>All Channels</span>
          </Link>
          <Link
            href="/dashboard"
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold border border-slate-700 transition"
          >
            <ArrowLeft className="w-3 h-3" />
            <span>Main Dashboard</span>
          </Link>
        </div>
      </div>

      {children}
    </div>
  );
}
