'use client';

import React, { useState, useRef, useEffect } from 'react';
import { useAuthStore } from '@/lib/store';
import { useThemeStore, THEMES } from '@/lib/theme';
import { useCurrencyStore, SUPPORTED_CURRENCIES, getCurrencyInfo } from '@/lib/currency';
import { api } from '@/lib/api';
import {
  Bell,
  LogOut,
  Building2,
  UserCircle,
  RefreshCw,
  Palette,
  Check,
  Settings,
  Coins,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Store, ChevronDown, LayoutDashboard } from 'lucide-react';
import { ChannelType } from '@multichannel/shared';

export function TopNav() {
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, organization, logout, isAuthenticated } = useAuthStore();
  const { theme: currentTheme, setTheme } = useThemeStore();
  const { currency: currentCurrency, setCurrency } = useCurrencyStore();

  const [isThemeMenuOpen, setIsThemeMenuOpen] = useState(false);
  const [isCurrencyMenuOpen, setIsCurrencyMenuOpen] = useState(false);
  const [isStoreMenuOpen, setIsStoreMenuOpen] = useState(false);

  const themeMenuRef = useRef<HTMLDivElement>(null);
  const currencyMenuRef = useRef<HTMLDivElement>(null);
  const storeMenuRef = useRef<HTMLDivElement>(null);

  const storeMatch = pathname?.match(/^\/stores\/([^/]+)(\/.*)?$/);
  const activeStoreId = storeMatch?.[1] || null;
  const activeStoreSubpath = storeMatch?.[2] || '';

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

  // Close dropdown on click outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (themeMenuRef.current && !themeMenuRef.current.contains(event.target as Node)) {
        setIsThemeMenuOpen(false);
      }
      if (currencyMenuRef.current && !currencyMenuRef.current.contains(event.target as Node)) {
        setIsCurrencyMenuOpen(false);
      }
      if (storeMenuRef.current && !storeMenuRef.current.contains(event.target as Node)) {
        setIsStoreMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleSelectCurrency = async (code: string) => {
    setCurrency(code);
    setIsCurrencyMenuOpen(false);
    try {
      await api.put('/settings', { defaultCurrency: code });
      queryClient.invalidateQueries({ queryKey: ['org-settings'] });
    } catch (e) {
      console.warn('Could not persist currency to backend:', e);
    }
  };

  const activeCurrencyInfo = getCurrencyInfo(currentCurrency);

  return (
    <header className="h-16 bg-slate-900/80 backdrop-blur-md border-b border-slate-800 sticky top-0 z-20 flex items-center justify-between px-8 ml-64">
      {/* Organization & Active Store Switcher */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 bg-slate-800/80 border border-slate-700/60 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-300">
          <Building2 className="w-3.5 h-3.5 text-brand-500" />
          <span>{organization?.name || 'Default Organization'}</span>
          <span className="bg-slate-700 text-slate-300 px-1.5 py-0.5 rounded text-[10px] font-semibold">
            {organization?.role || 'OWNER'}
          </span>
        </div>

        {/* Store Context Switcher */}
        <div className="relative" ref={storeMenuRef}>
          <button
            type="button"
            onClick={() => {
              setIsStoreMenuOpen(!isStoreMenuOpen);
              setIsCurrencyMenuOpen(false);
              setIsThemeMenuOpen(false);
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-semibold transition cursor-pointer ${
              activeStoreId
                ? 'bg-brand-950/60 border-brand-700/70 text-brand-300 hover:bg-brand-900/60'
                : 'bg-slate-800/80 border-slate-700/60 text-slate-300 hover:text-white hover:bg-slate-800'
            }`}
          >
            <Store className="w-3.5 h-3.5 text-brand-400" />
            <span>
              {activeStore
                ? `${activeStore.name} (${activeStore.channelType})`
                : activeStoreId
                ? 'Selected Store'
                : 'All Stores (Main)'}
            </span>
            {activeStore && (
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                  activeStore.vatEnabled || activeStore.config?.vatEnabled
                    ? 'bg-violet-950/80 text-violet-300 border border-violet-700/70'
                    : 'bg-slate-800 text-slate-400 border border-slate-700'
                }`}
              >
                {activeStore.vatEnabled || activeStore.config?.vatEnabled
                  ? `VAT ${activeStore.vatRate ?? activeStore.config?.vatRate ?? 0}%`
                  : 'No VAT'}
              </span>
            )}
            <ChevronDown className="w-3.5 h-3.5 opacity-70" />
          </button>

          {isStoreMenuOpen && (
            <div className="absolute left-0 mt-2 w-72 bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-2 z-50 space-y-1">
              <div className="px-3 py-2 border-b border-slate-800/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                  Workspace Context
                </span>
                <span className="text-xs text-slate-300 font-semibold block mt-0.5">
                  Switch between All Stores or an Individual Store
                </span>
              </div>

              <button
                type="button"
                onClick={() => {
                  setIsStoreMenuOpen(false);
                  router.push('/dashboard');
                }}
                className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs transition cursor-pointer text-left ${
                  !activeStoreId
                    ? 'bg-brand-950/60 text-brand-300 font-semibold border border-brand-800/60'
                    : 'text-slate-300 hover:bg-slate-800/80 hover:text-white border border-transparent'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <LayoutDashboard className="w-4 h-4 text-brand-400" />
                  <div>
                    <div className="font-semibold text-white">Main Dashboard (All Stores)</div>
                    <div className="text-[10px] text-slate-400">Master catalog, CSV & global settings</div>
                  </div>
                </div>
                {!activeStoreId && <Check className="w-4 h-4 text-brand-400 shrink-0" />}
              </button>

              {channelList.length > 0 && (
                <div className="pt-1 border-t border-slate-800/80 space-y-1 max-h-60 overflow-y-auto">
                  {channelList.map((ch: any) => {
                    const id = String(ch._id);
                    const isCurrent = id === String(activeStoreId);
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setIsStoreMenuOpen(false);
                          const targetPath = activeStoreId
                            ? `/stores/${id}${activeStoreSubpath}`
                            : `/stores/${id}`;
                          router.push(targetPath);
                        }}
                        className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs transition cursor-pointer text-left ${
                          isCurrent
                            ? 'bg-brand-950/60 text-brand-300 font-semibold border border-brand-800/60'
                            : 'text-slate-300 hover:bg-slate-800/80 hover:text-white border border-transparent'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span className="text-sm shrink-0">
                            {ch.channelType === ChannelType.SHOPIFY
                              ? '🛍️'
                              : ch.channelType === ChannelType.EBAY
                              ? '🏷️'
                              : '🌐'}
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold text-white truncate">{ch.name}</div>
                            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                              <span>{ch.channelType}</span>
                              {(ch.vatEnabled || ch.config?.vatEnabled) && (
                                <span className="px-1 py-0.5 rounded bg-violet-950/70 text-violet-300 font-mono">
                                  VAT {ch.vatRate ?? ch.config?.vatRate ?? 0}%
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        {isCurrent && <Check className="w-4 h-4 text-brand-400 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right controls */}
      <div className="flex items-center gap-3">
        {/* Quick Sync shortcut */}
        <Link
          href={activeStoreId ? `/stores/${activeStoreId}/sync-jobs` : '/sync-jobs'}
          className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs px-3 py-1.5 rounded-lg border border-slate-700 transition"
        >
          <RefreshCw className="w-3.5 h-3.5 text-brand-400" />
          <span>Sync Status</span>
        </Link>

        {/* Quick Currency Selector */}
        <div className="relative" ref={currencyMenuRef}>
          <button
            type="button"
            onClick={() => {
              setIsCurrencyMenuOpen(!isCurrencyMenuOpen);
              setIsThemeMenuOpen(false);
            }}
            title="Change Platform Currency"
            className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer ${
              isCurrencyMenuOpen
                ? 'bg-slate-800 text-brand-400 border-brand-500/40 shadow-sm'
                : 'bg-slate-850/80 text-slate-300 hover:text-white hover:bg-slate-800 border-slate-700/80'
            }`}
          >
            <span className="text-sm">{activeCurrencyInfo.flag}</span>
            <span className="font-mono text-white">{activeCurrencyInfo.code}</span>
            <span className="text-slate-400 text-[11px] font-bold">({activeCurrencyInfo.symbol})</span>
          </button>

          {isCurrencyMenuOpen && (
            <div className="absolute right-0 mt-2 w-64 bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-2 z-50 animate-scale-up space-y-1">
              <div className="px-3 py-2 border-b border-slate-800/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                  Select Currency
                </span>
                <span className="text-xs text-slate-300 font-semibold block mt-0.5">
                  Platform Display Currency
                </span>
              </div>

              <div className="space-y-1 py-1 max-h-64 overflow-y-auto pr-1">
                {SUPPORTED_CURRENCIES.map((c) => {
                  const isActive = currentCurrency === c.code;
                  return (
                    <button
                      key={c.code}
                      type="button"
                      onClick={() => handleSelectCurrency(c.code)}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs transition cursor-pointer text-left ${
                        isActive
                          ? 'bg-brand-950/60 text-brand-300 font-semibold border border-brand-800/60'
                          : 'text-slate-300 hover:bg-slate-800/80 hover:text-white border border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="text-base">{c.flag}</span>
                        <div>
                          <div className="font-semibold text-xs text-white">
                            {c.code} ({c.symbol})
                          </div>
                          <div className="text-[10px] text-slate-400">{c.name}</div>
                        </div>
                      </div>

                      {isActive && <Check className="w-4 h-4 text-brand-400 shrink-0" />}
                    </button>
                  );
                })}
              </div>

              <div className="pt-1.5 border-t border-slate-800/80 px-2 pb-1">
                <Link
                  href="/settings"
                  onClick={() => setIsCurrencyMenuOpen(false)}
                  className="flex items-center justify-between text-[11px] text-slate-400 hover:text-brand-300 py-1 font-medium transition"
                >
                  <span>Configure in Settings</span>
                  <Settings className="w-3.5 h-3.5" />
                </Link>
              </div>
            </div>
          )}
        </div>

        {/* Quick Theme Switcher */}
        <div className="relative" ref={themeMenuRef}>
          <button
            type="button"
            onClick={() => {
              setIsThemeMenuOpen(!isThemeMenuOpen);
              setIsCurrencyMenuOpen(false);
            }}
            title="Change Visual Theme"
            className={`p-2 rounded-lg border transition flex items-center gap-1.5 cursor-pointer ${
              isThemeMenuOpen
                ? 'bg-slate-800 text-brand-400 border-brand-500/40'
                : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800 border-transparent hover:border-slate-700'
            }`}
          >
            <Palette className="w-4 h-4 text-brand-400" />
          </button>

          {isThemeMenuOpen && (
            <div className="absolute right-0 mt-2 w-64 bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl p-2 z-50 animate-scale-up space-y-1">
              <div className="px-3 py-2 border-b border-slate-800/80">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">
                  Select Theme
                </span>
                <span className="text-xs text-slate-300 font-semibold block mt-0.5">
                  Visual Dashboard Palette
                </span>
              </div>

              <div className="space-y-1 py-1">
                {THEMES.map((t) => {
                  const isActive = currentTheme === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        setTheme(t.id);
                        setIsThemeMenuOpen(false);
                      }}
                      className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs transition cursor-pointer text-left ${
                        isActive
                          ? 'bg-brand-950/60 text-brand-300 font-semibold border border-brand-800/60'
                          : 'text-slate-300 hover:bg-slate-800/80 hover:text-white border border-transparent'
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-white/20 shrink-0 shadow-sm"
                          style={{ backgroundColor: t.accentHex }}
                        ></span>
                        <div>
                          <div className="font-semibold text-xs text-white">{t.name}</div>
                          <div className="text-[10px] text-slate-400">{t.badge}</div>
                        </div>
                      </div>

                      {isActive && <Check className="w-4 h-4 text-brand-400 shrink-0" />}
                    </button>
                  );
                })}
              </div>

              <div className="pt-1.5 border-t border-slate-800/80 px-2 pb-1">
                <Link
                  href="/settings"
                  onClick={() => setIsThemeMenuOpen(false)}
                  className="flex items-center justify-between text-[11px] text-slate-400 hover:text-brand-300 py-1 font-medium transition"
                >
                  <span>More Theme Settings</span>
                  <Settings className="w-3.5 h-3.5" />
                </Link>
              </div>
            </div>
          )}
        </div>

        {/* Notification Bell */}
        <Link
          href="/notifications"
          className="relative p-2 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded-lg transition"
        >
          <Bell className="w-4 h-4" />
          <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-brand-500"></span>
        </Link>

        {/* User profile & Logout */}
        <div className="flex items-center gap-3 pl-3 border-l border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-bold text-brand-500">
              {user?.firstName ? user.firstName[0].toUpperCase() : 'U'}
            </div>
            <div className="hidden md:block">
              <span className="text-xs font-semibold text-slate-200 block">
                {user ? `${user.firstName} ${user.lastName}` : 'Merchant Admin'}
              </span>
              <span className="text-[10px] text-slate-400 block">{user?.email || 'admin@merchant.com'}</span>
            </div>
          </div>

          <button
            onClick={logout}
            title="Log out"
            className="p-2 text-slate-400 hover:text-red-400 hover:bg-slate-800/80 rounded-lg transition ml-1 cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </div>
    </header>
  );
}
