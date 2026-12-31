'use client';

import React, { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import {
  Boxes,
  AlertTriangle,
  CheckCircle2,
  Sliders,
  History,
  ArrowUpDown,
  Search,
  Filter,
  RefreshCw,
  Edit3,
  Globe,
  DollarSign,
  Truck,
  Tag,
  ExternalLink,
  Check,
  X,
  ShieldAlert,
  Sparkles,
  ShoppingBag,
  ArrowRight,
  Layers,
  HelpCircle,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Percent,
  UploadCloud,
} from 'lucide-react';

import { useCurrency } from '@/lib/currency';
import { calculateChannelPricing, syncPriceAndProfit } from '@multichannel/shared';
import { formatChannelSyncError } from '@/lib/format-error';

interface ChannelDetail {
  connectionId: string;
  name: string;
  channelType: string;
  isMapped: boolean;
  syncStatus: string;
  channelPrice: number | null;
  channelStock: number | null;
  externalProductId: string | null;
  externalListingId?: string | null;
  externalVariantId: string | null;
  channelProductStatus?: string | null;
  mappingStatus?: string | null;
  isEndedOnChannel?: boolean;
  lastSyncedAt: string | null;
  storeVatEnabled?: boolean;
  storeVatRate?: number;
  priceModifier?: { type: 'FIXED' | 'PERCENTAGE'; value: number } | null;
  lastPricingSnapshot?: any;
  previousStock?: number;
  previousCostPrice?: number;
  previousProfit?: number;
  previousBasePrice?: number;
  previousShippingCharge?: number;
  previousMarkupPercent?: number;
  previousVatEnabled?: boolean;
  previousVatRate?: number;
  previousFinalStorePrice?: number | null;
  ebayMaxDisplayQty?: number | null;
  storeMaxDisplayQty?: number | null;
  ebaySafetyBuffer?: number;
  ebaySafeMaxAvailable?: number;
  preventOversell?: boolean;
}

interface StorePriceSummary {
  channelConnectionId: string;
  channelName: string;
  channelType: string;
  price: number;
  priceMin: number;
  priceMax: number;
  listingId: string | null;
  sku: string | null;
  isOutOfSync: boolean;
}

interface InventoryRecord {
  _id: string;
  sku: string;
  displaySku?: string;
  variantTitle: string;
  productTitle: string;
  canonicalProductId?: string | null;
  brand: string;
  category: string;
  trackedStock: number;
  reservedStock: number;
  safetyStock: number;
  availableToAllocate: number;
  lowStockThreshold: number;
  retailPrice: number;
  costPrice: number;
  profit?: number;
  shippingCharge: number;
  vatEnabled?: boolean;
  vatRate?: number;
  primaryListingId?: string | null;
  storePrice?: number | null;
  storePrices?: StorePriceSummary[];
  status: string;
  healthStatus: 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';
  isLowStock: boolean;
  isOutOfStock: boolean;
  isDataChanged: boolean;
  isNeverSynced: boolean;
  canonicalVariantId: any;
  channels: ChannelDetail[];
  mappings: any[];
  allocations: any[];
  updatedAt: string;
  lastSyncedAt?: string;
}

interface GroupedInventoryRow {
  _id: string;
  canonicalProductId: string;
  title: string;
  productTitle: string;
  masterSku: string;
  displaySku?: string;
  sku: string;
  brand: string;
  category: string;
  status: string;
  totalVariants: number;
  trackedStock: number;
  availableToAllocate: number;
  totalTrackedStock: number;
  totalAvailableToAllocate: number;
  healthStatus: 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';
  isLowStock: boolean;
  isOutOfStock: boolean;
  isDataChanged: boolean;
  shippingCharge: number;
  defaultCostPrice: number;
  defaultProfit: number;
  retailPrice: number;
  costPrice: number;
  profit: number;
  defaultPriceMin: number;
  defaultPriceMax: number;
  storePrice: number | null;
  storePriceMin: number | null;
  storePriceMax: number | null;
  storePrices: StorePriceSummary[];
  primaryListingId?: string | null;
  channels: ChannelDetail[];
  variants: InventoryRecord[];
}

const roundTo2 = (val: number): number => Math.round((Number(val) + Number.EPSILON) * 100) / 100;

const decodeHtmlText = (input?: string): string => {
  let out = String(input || '');
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)));
    if (next === out) break;
    out = next;
  }
  return out;
};

export function InventoryView({ channelId }: { channelId?: string }) {
  const queryClient = useQueryClient();
  const { format, symbol } = useCurrency();

  // Navigation tab: Stock Levels vs Audit Ledger
  const [activeTab, setActiveTab] = useState<'levels' | 'movements'>('levels');

  // Filters & Search
  const [searchQuery, setSearchQuery] = useState('');
  const [healthFilter, setHealthFilter] = useState<'ALL' | 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK'>('ALL');
  const [syncFilter, setSyncFilter] = useState<'ALL' | 'DATA_CHANGED' | 'IN_SYNC'>('ALL');

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  // Adjust / Edit modal state
  const [adjustItem, setAdjustItem] = useState<InventoryRecord | null>(null);
  const [adjustForm, setAdjustForm] = useState<{
    trackedStock: number;
    safetyStock: number;
    retailPrice: number;
    costPrice: number;
    shippingCharge: number;
    status: string;
    reason: string;
  }>({
    trackedStock: 0,
    safetyStock: 0,
    retailPrice: 0,
    costPrice: 0,
    shippingCharge: 0,
    status: 'ACTIVE',
    reason: 'Inventory & details update',
  });

  // Channel Sync / "Data Changed Sync Again" modal state
  const [syncItem, setSyncItem] = useState<InventoryRecord | null>(null);
  const [variationModalGroupId, setVariationModalGroupId] = useState<string | null>(null);
  const [syncSuccessBanner, setSyncSuccessBanner] = useState<string | null>(null);
  const [syncErrorBanner, setSyncErrorBanner] = useState<string | null>(null);

  // Store-level adjustment configurations for the Adjust modal
  const [storeAdjustConfigs, setStoreAdjustConfigs] = useState<
    Record<
      string,
      {
        enabled: boolean;
        stock: number;
        maxDisplayQty?: string;
        costPrice: number;
        profit: number;
        basePrice: number;
        shippingCharge: number;
        markupPercent: number;
        customMarkup: string;
        vatEnabled: boolean;
        vatRate: number;
        isPriceModified: boolean;
      }
    >
  >({});
  const [syncingStoreId, setSyncingStoreId] = useState<string | null>(null);
  const [relistRequiredMap, setRelistRequiredMap] = useState<Record<string, string>>({});

  const getChannelBadge = (type: string) => {
    switch (type?.toUpperCase()) {
      case 'SHOPIFY':
        return {
          label: 'Shopify',
          icon: '🛍️',
          bg: 'bg-emerald-950/80 text-emerald-400 border-emerald-800/80',
          borderActive: 'border-emerald-500 bg-emerald-950/20 shadow-emerald-500/10',
          borderInactive: 'border-slate-800 bg-slate-950/40 opacity-60',
          defaultFee: 5,
        };
      case 'EBAY':
        return {
          label: 'eBay',
          icon: '🏷️',
          bg: 'bg-amber-950/80 text-amber-400 border-amber-800/80',
          borderActive: 'border-amber-500 bg-amber-950/20 shadow-amber-500/10',
          borderInactive: 'border-slate-800 bg-slate-950/40 opacity-60',
          defaultFee: 15,
        };
      case 'AMAZON':
        return {
          label: 'Amazon',
          icon: '📦',
          bg: 'bg-yellow-950/80 text-yellow-400 border-yellow-800/80',
          borderActive: 'border-yellow-500 bg-yellow-950/20 shadow-yellow-500/10',
          borderInactive: 'border-slate-800 bg-slate-950/40 opacity-60',
          defaultFee: 15,
        };
      default:
        return {
          label: 'Custom Store',
          icon: '🌐',
          bg: 'bg-purple-950/80 text-purple-400 border-purple-800/80',
          borderActive: 'border-purple-500 bg-purple-950/20 shadow-purple-500/10',
          borderInactive: 'border-slate-800 bg-slate-950/40 opacity-60',
          defaultFee: 10,
        };
    }
  };

  // Fetch Grouped Inventory items (1 row per parent product; multi-variation products contain `variants[]`)
  const { data: inventoryData, isLoading: inventoryLoading } = useQuery({
    queryKey: ['inventory-items', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `&channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/inventory?grouped=true&limit=250${qs}`);
      return res.data || [];
    },
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });

  // Fetch Movements for Ledger tab
  const { data: movementsData, isLoading: movementsLoading } = useQuery({
    queryKey: ['inventory-movements', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `?channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/inventory/movements${qs}`);
      return res.data;
    },
    enabled: activeTab === 'movements',
  });

  // Mutation for Adjust / Edit details (store-scoped preservation)
  const adjustMutation = useMutation({
    mutationFn: async ({ variantId, payload }: { variantId: string; payload: any }) => {
      const body = channelId
        ? { ...payload, channelConnectionId: channelId, storeOnly: true, updateMasterCatalog: false }
        : { ...payload, storeOnly: true, updateMasterCatalog: false };
      const res: any = await api.post(`/inventory/${variantId}/adjust`, body);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-movements'] });
      setAdjustItem(null);
    },
  });

  // Mutation for Syncing to Channels
  const syncChannelsMutation = useMutation({
    mutationFn: async ({
      variantId,
      channels,
      updateMasterCatalog,
    }: {
      variantId: string;
      channels: any[];
      updateMasterCatalog?: boolean;
    }) => {
      const res: any = await api.post(`/inventory/${variantId}/sync-channels`, {
        channels,
        ...(updateMasterCatalog !== undefined ? { updateMasterCatalog } : {}),
      });
      return res.data || res;
    },
    onSuccess: async (data: any) => {
      await queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      await queryClient.refetchQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-movements'] });
      queryClient.invalidateQueries({ queryKey: ['canonical-products'] });
      queryClient.invalidateQueries({ queryKey: ['product-mappings'] });
      queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] });
      queryClient.invalidateQueries({ queryKey: ['channel-connections'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      const results = data?.results || [];
      const failedResults = results.filter((r: any) => r.status === 'FAILED');
      const relistNeeded = failedResults.filter((r: any) => r.needsRelist && r.channelConnectionId);

      if (relistNeeded.length > 0) {
        setRelistRequiredMap((prev) => {
          const next = { ...prev };
          for (const r of relistNeeded) {
            next[String(r.channelConnectionId)] = r.error || 'Listing ended on eBay.';
          }
          return next;
        });
      }
      const succeededIds = results
        .filter((r: any) => r.status === 'SYNCED' && r.channelConnectionId)
        .map((r: any) => String(r.channelConnectionId));
      if (succeededIds.length > 0) {
        setRelistRequiredMap((prev) => {
          const next = { ...prev };
          for (const id of succeededIds) delete next[id];
          return next;
        });
      }

      if (failedResults.length > 0) {
        const errDetails = failedResults
          .map((r: any) => `${r.channel}: ${formatChannelSyncError(r.error || 'Sync failed').text}`)
          .join(' | ');
        setSyncErrorBanner(`Some channel syncs failed: ${errDetails}`);
        setSyncSuccessBanner(null);
      } else {
        const anyRelisted = results.some((r: any) => r.relisted);
        setSyncSuccessBanner(
          anyRelisted
            ? 'Ended eBay listing relisted and updated with your stock & final price! Platform original stock and price remain untouched.'
            : 'Store stock & final price updated permanently! Platform original stock and price remain untouched.'
        );
        setSyncErrorBanner(null);
      }

      if (relistNeeded.length > 0 && (adjustItem || syncItem)) {
        const refreshedList: any[] =
          (queryClient.getQueryData(['inventory-items', channelId || 'ALL']) as any[]) || [];
        if (adjustItem) {
          const updated = refreshedList.find((x) => x._id === adjustItem._id);
          if (updated) setAdjustItem(updated);
        }
        if (syncItem) {
          const updated = refreshedList.find((x) => x._id === syncItem._id);
          if (updated) setSyncItem(updated);
        }
      } else {
        setSyncItem(null);
        setAdjustItem(null);
      }
      setSyncingStoreId(null);
      setTimeout(() => {
        setSyncSuccessBanner(null);
        setSyncErrorBanner(null);
      }, 12000);
    },
    onError: (err: any) => {
      setSyncingStoreId(null);
      const raw = err?.response?.data?.error?.message || err?.message || 'Failed to synchronize channels';
      setSyncErrorBanner(formatChannelSyncError(raw).text);
      setSyncSuccessBanner(null);
      setTimeout(() => setSyncErrorBanner(null), 12000);
    },
  });

  // Filter grouped product rows based on user criteria
  const filteredItems: GroupedInventoryRow[] = useMemo(() => {
    if (!inventoryData || !Array.isArray(inventoryData)) return [];

    return inventoryData.filter((item: GroupedInventoryRow) => {
      // Search filter (matches parent title/SKU or any nested variation SKU/title)
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const matchesParent =
          item.displaySku?.toLowerCase().includes(q) ||
          item.sku?.toLowerCase().includes(q) ||
          item.title?.toLowerCase().includes(q) ||
          item.productTitle?.toLowerCase().includes(q);
        const matchesChild = (item.variants || []).some(
          (v) =>
            v.displaySku?.toLowerCase().includes(q) ||
            v.sku?.toLowerCase().includes(q) ||
            v.variantTitle?.toLowerCase().includes(q)
        );
        if (!matchesParent && !matchesChild) return false;
      }

      // Health status filter
      if (healthFilter !== 'ALL') {
        if (item.healthStatus !== healthFilter) return false;
      }

      // Sync status filter
      if (syncFilter === 'DATA_CHANGED') {
        if (!item.isDataChanged) return false;
      } else if (syncFilter === 'IN_SYNC') {
        if (item.isDataChanged) return false;
      }

      return true;
    });
  }, [inventoryData, searchQuery, healthFilter, syncFilter]);

  const activeVariationGroup: GroupedInventoryRow | null = useMemo(() => {
    if (!variationModalGroupId || !Array.isArray(inventoryData)) return null;
    return (
      inventoryData.find(
        (g: GroupedInventoryRow) =>
          String(g.canonicalProductId || g._id) === String(variationModalGroupId)
      ) || null
    );
  }, [inventoryData, variationModalGroupId]);

  // Pagination calculations
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const safePage = Math.min(Math.max(currentPage, 1), totalPages);

  const paginatedItems: GroupedInventoryRow[] = useMemo(() => {
    const startIndex = (safePage - 1) * pageSize;
    return filteredItems.slice(startIndex, startIndex + pageSize);
  }, [filteredItems, safePage, pageSize]);

  // Metric counts
  const metrics = useMemo(() => {
    if (!inventoryData || !Array.isArray(inventoryData)) {
      return { total: 0, totalVariantSkus: 0, inStock: 0, lowStock: 0, outOfStock: 0, dataChanged: 0 };
    }
    const totalVariantSkus = inventoryData.reduce(
      (sum: number, g: GroupedInventoryRow) => sum + (Array.isArray(g.variants) && g.variants.length > 0 ? g.variants.length : (g.totalVariants || 1)),
      0
    );
    return {
      total: inventoryData.length,
      totalVariantSkus,
      inStock: inventoryData.filter((i: GroupedInventoryRow) => i.healthStatus === 'IN_STOCK').length,
      lowStock: inventoryData.filter((i: GroupedInventoryRow) => i.healthStatus === 'LOW_STOCK').length,
      outOfStock: inventoryData.filter((i: GroupedInventoryRow) => i.healthStatus === 'OUT_OF_STOCK').length,
      dataChanged: inventoryData.filter((i: GroupedInventoryRow) => i.isDataChanged).length,
    };
  }, [inventoryData]);

  const buildStoreConfigFromChannel = (
    ch: ChannelDetail,
    item: InventoryRecord,
    enabled: boolean
  ) => {
    const badge = getChannelBadge(ch.channelType);
    const defaultCost = roundTo2(item.costPrice ?? 0);
    const defaultBase = roundTo2(item.retailPrice ?? 0);
    const defaultProfit =
      typeof item.profit === 'number'
        ? roundTo2(item.profit)
        : Math.max(0, roundTo2(defaultBase - defaultCost));
    const costPrice = roundTo2(typeof ch.previousCostPrice === 'number' ? ch.previousCostPrice : defaultCost);
    const basePrice = roundTo2(typeof ch.previousBasePrice === 'number' ? ch.previousBasePrice : defaultBase);
    const profit =
      typeof ch.previousProfit === 'number'
        ? roundTo2(ch.previousProfit)
        : (typeof ch.previousBasePrice === 'number' || typeof ch.previousCostPrice === 'number'
          ? Math.max(0, roundTo2(basePrice - costPrice))
          : defaultProfit);
    const shippingCharge = roundTo2(
      typeof ch.previousShippingCharge === 'number'
        ? ch.previousShippingCharge
        : (item.shippingCharge ?? 0)
    );
    const markupPercent = roundTo2(
      typeof ch.previousMarkupPercent === 'number'
        ? ch.previousMarkupPercent
        : badge.defaultFee
    );
    const customMarkup = [0, 5, 10, 12, 15].includes(markupPercent) ? '' : String(markupPercent);
    const vatEnabled = Boolean(ch.storeVatEnabled ?? ch.previousVatEnabled);
    const vatRate = vatEnabled
      ? Number(ch.storeVatRate ?? ch.previousVatRate ?? 0)
      : 0;
    const initialStock = item.availableToAllocate ?? item.trackedStock ?? 0;
    const stock =
      typeof ch.previousStock === 'number'
        ? ch.previousStock
        : (ch.channelStock !== null && ch.channelStock !== undefined ? ch.channelStock : initialStock);
    const maxDisplayQty =
      ch.channelType === 'EBAY' && typeof ch.ebayMaxDisplayQty === 'number' && ch.ebayMaxDisplayQty > 0
        ? String(ch.ebayMaxDisplayQty)
        : '';

    return {
      enabled,
      stock,
      maxDisplayQty,
      costPrice,
      profit,
      basePrice,
      shippingCharge,
      markupPercent,
      customMarkup,
      vatEnabled,
      vatRate,
      isPriceModified: false,
    };
  };

  // Open Adjust / Edit Modal
  const handleOpenAdjust = (item: InventoryRecord) => {
    setRelistRequiredMap({});
    setAdjustItem(item);
    setAdjustForm({
      trackedStock: item.trackedStock ?? 0,
      safetyStock: item.safetyStock ?? 0,
      retailPrice: roundTo2(item.retailPrice ?? 0),
      costPrice: roundTo2(item.costPrice ?? 0),
      shippingCharge: roundTo2(item.shippingCharge ?? 0),
      status: item.status || 'ACTIVE',
      reason: 'Manual inventory & details update',
    });

    // Initialize multi-store cards pre-filled with each store's previous saved pricing & stock data
    const configs: Record<string, any> = {};
    const scopedChannels = channelId
      ? (item.channels || []).filter((ch) => String(ch.connectionId) === String(channelId))
      : (item.channels || []);
    const hasMapped = scopedChannels.some((ch) => ch.isMapped);
    scopedChannels.forEach((ch) => {
      const enabled = channelId ? true : (hasMapped ? ch.isMapped : true);
      configs[ch.connectionId] = buildStoreConfigFromChannel(ch, item, enabled);
    });
    setStoreAdjustConfigs(configs);
  };

  // Sync a single store from its individual card button (supports optional explicit relistIfEnded for eBay Option B)
  const handleSyncSingleStore = (connectionId: string, relistIfEnded = false) => {
    if (!adjustItem) return;
    const conf = storeAdjustConfigs[connectionId];
    if (!conf) return;

    setSyncingStoreId(connectionId);
    const variantId = adjustItem.canonicalVariantId?._id || adjustItem.canonicalVariantId;

    const cost = Number(conf.costPrice) || 0;
    const profit = Number(conf.profit) || 0;
    const base = Number(conf.basePrice) || 0;
    const ship = Number(conf.shippingCharge) || 0;
    const fee = Number(conf.markupPercent) || 0;
    const vatEnabled = Boolean(conf.vatEnabled);
    const vatRate = vatEnabled ? (Number(conf.vatRate) || 0) : 0;
    const finalPrice = calculateChannelPricing({
      costPrice: cost,
      profit,
      retailPrice: base,
      shippingCharge: ship,
      platformFeePercent: fee,
      vatEnabled,
      vatRate,
    }).finalStorePrice;

    syncChannelsMutation.mutate(
      {
        variantId,
        updateMasterCatalog: false,
        channels: [
          {
            channelConnectionId: connectionId,
            stock: Number(conf.stock),
            ...(conf.maxDisplayQty !== undefined
              ? { maxDisplayQty: conf.maxDisplayQty === '' || Number(conf.maxDisplayQty) <= 0 ? null : Math.floor(Number(conf.maxDisplayQty)) }
              : {}),
            costPrice: cost,
            profit,
            basePrice: base,
            shippingCharge: ship,
            markupPercent: fee,
            vatEnabled,
            vatRate,
            finalStorePrice: finalPrice,
            ...(relistIfEnded ? { relistIfEnded: true } : {}),
          },
        ],
      },
      {
        onSettled: () => {
          setSyncingStoreId(null);
        },
      }
    );
  };

  // Master sync button for all selected stores
  const handleSyncAllSelectedStores = () => {
    if (!adjustItem) return;
    const variantId = adjustItem.canonicalVariantId?._id || adjustItem.canonicalVariantId;

    const selectedPayload = Object.entries(storeAdjustConfigs)
      .filter(([_, conf]) => conf.enabled)
      .map(([connectionId, conf]) => {
        const cost = Number(conf.costPrice) || 0;
        const profit = Number(conf.profit) || 0;
        const base = Number(conf.basePrice) || 0;
        const ship = Number(conf.shippingCharge) || 0;
        const fee = Number(conf.markupPercent) || 0;
        const vatEnabled = Boolean(conf.vatEnabled);
        const vatRate = vatEnabled ? (Number(conf.vatRate) || 0) : 0;
        const finalPrice = calculateChannelPricing({
          costPrice: cost,
          profit,
          retailPrice: base,
          shippingCharge: ship,
          platformFeePercent: fee,
          vatEnabled,
          vatRate,
        }).finalStorePrice;

        return {
          channelConnectionId: connectionId,
          stock: Number(conf.stock),
          ...(conf.maxDisplayQty !== undefined
            ? { maxDisplayQty: conf.maxDisplayQty === '' || Number(conf.maxDisplayQty) <= 0 ? null : Math.floor(Number(conf.maxDisplayQty)) }
            : {}),
          costPrice: cost,
          profit,
          basePrice: base,
          shippingCharge: ship,
          markupPercent: fee,
          vatEnabled,
          vatRate,
          finalStorePrice: finalPrice,
        };
      });

    if (selectedPayload.length === 0) {
      alert('Please select at least one store to synchronize.');
      return;
    }

    syncChannelsMutation.mutate({
      variantId,
      updateMasterCatalog: false,
      channels: selectedPayload,
    });
  };

  // Submit Adjust / Edit Form
  const handleAdjustSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustItem) return;

    adjustMutation.mutate({
      variantId: adjustItem.canonicalVariantId?._id || adjustItem.canonicalVariantId,
      payload: {
        trackedStock: Number(adjustForm.trackedStock),
        safetyStock: Number(adjustForm.safetyStock),
        retailPrice: Number(adjustForm.retailPrice),
        costPrice: Number(adjustForm.costPrice),
        shippingCharge: Number(adjustForm.shippingCharge),
        status: adjustForm.status,
        reason: adjustForm.reason,
      },
    });
  };

  // Open Channel Sync / "Data Changed Sync Again" Modal
  const handleOpenSync = (item: InventoryRecord) => {
    setRelistRequiredMap({});
    setSyncItem(item);
  };

  // Synchronize a specific mapped channel using latest master catalog pricing while keeping store fee %
  const handleSyncSingleMappedChannel = (ch: ChannelDetail, relistIfEnded = false) => {
    if (!syncItem) return;
    setSyncingStoreId(ch.connectionId);
    const variantId = syncItem.canonicalVariantId?._id || syncItem.canonicalVariantId;
    const badge = getChannelBadge(ch.channelType);
    const chVatEnabled = Boolean(ch.storeVatEnabled ?? ch.previousVatEnabled);
    const chVatRate = chVatEnabled
      ? Number(ch.storeVatRate ?? ch.previousVatRate ?? 0)
      : 0;

    syncChannelsMutation.mutate({
      variantId,
      updateMasterCatalog: false,
      channels: [
        {
          channelConnectionId: ch.connectionId,
          channelType: ch.channelType,
          stock: typeof ch.previousStock === 'number' && !syncItem.isDataChanged
            ? ch.previousStock
            : syncItem.availableToAllocate,
          costPrice: typeof syncItem.costPrice === 'number' ? syncItem.costPrice : (ch.previousCostPrice ?? 0),
          profit: typeof syncItem.profit === 'number' ? syncItem.profit : ch.previousProfit,
          basePrice: typeof syncItem.retailPrice === 'number' ? syncItem.retailPrice : (ch.previousBasePrice ?? 0),
          shippingCharge: typeof syncItem.shippingCharge === 'number' ? syncItem.shippingCharge : (ch.previousShippingCharge ?? 0),
          markupPercent: typeof ch.previousMarkupPercent === 'number' ? ch.previousMarkupPercent : badge.defaultFee,
          vatEnabled: chVatEnabled,
          vatRate: chVatRate,
          ...(relistIfEnded ? { relistIfEnded: true } : {}),
        },
      ],
    });
  };

  // Synchronize all mapped channels using latest master catalog pricing while keeping each store's fee %
  const handleSyncAllMappedChannels = () => {
    if (!syncItem) return;
    setSyncingStoreId('ALL');
    const variantId = syncItem.canonicalVariantId?._id || syncItem.canonicalVariantId;
    const mapped = (syncItem.channels || []).filter((ch) => ch.isMapped);

    const channelsToSync = mapped.map((ch) => {
      const badge = getChannelBadge(ch.channelType);
      const chVatEnabled = Boolean(ch.storeVatEnabled ?? ch.previousVatEnabled);
      const chVatRate = chVatEnabled
        ? Number(ch.storeVatRate ?? ch.previousVatRate ?? 0)
        : 0;
      return {
        channelConnectionId: ch.connectionId,
        channelType: ch.channelType,
        stock: typeof ch.previousStock === 'number' && !syncItem.isDataChanged
          ? ch.previousStock
          : syncItem.availableToAllocate,
        costPrice: typeof syncItem.costPrice === 'number' ? syncItem.costPrice : (ch.previousCostPrice ?? 0),
        profit: typeof syncItem.profit === 'number' ? syncItem.profit : ch.previousProfit,
        basePrice: typeof syncItem.retailPrice === 'number' ? syncItem.retailPrice : (ch.previousBasePrice ?? 0),
        shippingCharge: typeof syncItem.shippingCharge === 'number' ? syncItem.shippingCharge : (ch.previousShippingCharge ?? 0),
        markupPercent: typeof ch.previousMarkupPercent === 'number' ? ch.previousMarkupPercent : badge.defaultFee,
        vatEnabled: chVatEnabled,
        vatRate: chVatRate,
      };
    });

    syncChannelsMutation.mutate({
      variantId,
      updateMasterCatalog: false,
      channels: channelsToSync,
    });
  };

  return (
    <div className="space-y-6">
      {/* Page Title & Navigation Tabs */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
              <Boxes className="w-6 h-6 text-brand-400" />
              <span>{channelId ? 'Store Inventory & Stock Sync' : 'Inventory & Channel Sync'}</span>
            </h1>
            <span className="bg-emerald-950/80 border border-emerald-800 text-emerald-300 text-xs font-bold px-2.5 py-0.5 rounded-full font-mono">
              {metrics.total} Products &bull; {metrics.totalVariantSkus} Variant SKUs
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            {channelId
              ? 'Real-time stock levels and price/stock synchronization scoped to this store'
              : 'Real-time stock ledger tracking individual variant SKUs across our master catalog products'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setActiveTab('levels')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer ${activeTab === 'levels'
              ? 'bg-brand-600 text-white shadow-lg shadow-brand-600/30'
              : 'bg-slate-800 text-slate-400 hover:text-white border border-slate-700'
              }`}
          >
            <Boxes className="w-3.5 h-3.5" />
            <span>Live Inventory Matrix</span>
          </button>

          <button
            onClick={() => setActiveTab('movements')}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition flex items-center gap-2 cursor-pointer ${activeTab === 'movements'
              ? 'bg-brand-600 text-white shadow-lg shadow-brand-600/30'
              : 'bg-slate-800 text-slate-400 hover:text-white border border-slate-700'
              }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Audit Ledger</span>
          </button>
        </div>
      </div>

      {/* Sync Success Alert Notification */}
      {syncSuccessBanner && (
        <div className="p-4 rounded-xl bg-emerald-950/80 border border-emerald-800 flex items-center justify-between text-xs text-emerald-200 shadow-xl animate-in fade-in duration-200">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
            <span className="font-semibold">{syncSuccessBanner}</span>
          </div>
          <button
            onClick={() => setSyncSuccessBanner(null)}
            className="text-emerald-400 hover:text-white text-xs px-2 py-1"
          >
            ✕
          </button>
        </div>
      )}

      {syncErrorBanner && (
        <div className="p-4 rounded-xl bg-red-950/70 border border-red-800/80 text-red-200 text-xs flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{syncErrorBanner}</span>
          </div>
          <button
            onClick={() => setSyncErrorBanner(null)}
            className="text-red-400 hover:text-white text-xs px-2 py-1"
          >
            ✕
          </button>
        </div>
      )}

      {/* Summary KPI Metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg">
          <span className="text-[10px] text-slate-400 uppercase font-semibold tracking-wider block">
            Tracked Listings
          </span>
          <div className="text-xl font-bold text-white mt-1 font-mono">
            {metrics.total} <span className="text-xs text-slate-400 font-normal">({metrics.totalVariantSkus} SKUs)</span>
          </div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg">
          <span className="text-[10px] text-emerald-400 uppercase font-semibold tracking-wider block flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
            In Stock
          </span>
          <div className="text-xl font-bold text-emerald-400 mt-1 font-mono">{metrics.inStock}</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg">
          <span className="text-[10px] text-amber-400 uppercase font-semibold tracking-wider block flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
            Low Stock
          </span>
          <div className="text-xl font-bold text-amber-400 mt-1 font-mono">{metrics.lowStock}</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg">
          <span className="text-[10px] text-red-400 uppercase font-semibold tracking-wider block flex items-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-red-400"></span>
            Out of Stock
          </span>
          <div className="text-xl font-bold text-red-400 mt-1 font-mono">{metrics.outOfStock}</div>
        </div>

        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg col-span-2 sm:col-span-1">
          <span className="text-[10px] text-amber-300 uppercase font-semibold tracking-wider block flex items-center gap-1">
            <AlertTriangle className="w-3 h-3 text-amber-400" />
            Data Changed
          </span>
          <div className="text-xl font-bold text-amber-300 mt-1 font-mono">
            {metrics.dataChanged}
            <span className="text-[10px] font-normal text-slate-400 ml-1">need sync</span>
          </div>
        </div>
      </div>

      {/* Main Stock Levels View */}
      {activeTab === 'levels' && (
        <div className="space-y-4">
          {/* Search & Filters Bar */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 shadow-lg flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
            {/* Search Input */}
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setCurrentPage(1);
                }}
                placeholder="Search inventory by SKU, product title, or variant..."
                className="w-full pl-10 pr-4 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:border-brand-500 focus:outline-none"
              />
            </div>

            {/* Filter Buttons */}
            <div className="flex flex-wrap items-center gap-2">
              {/* Health Filter */}
              <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs">
                {(['ALL', 'IN_STOCK', 'LOW_STOCK', 'OUT_OF_STOCK'] as const).map((filter) => (
                  <button
                    key={filter}
                    onClick={() => {
                      setHealthFilter(filter);
                      setCurrentPage(1);
                    }}
                    className={`px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer text-[11px] ${healthFilter === filter
                      ? 'bg-slate-800 text-white shadow-sm'
                      : 'text-slate-400 hover:text-white'
                      }`}
                  >
                    {filter === 'ALL'
                      ? 'All Health'
                      : filter === 'IN_STOCK'
                        ? 'In Stock'
                        : filter === 'LOW_STOCK'
                          ? 'Low Stock'
                          : 'Out of Stock'}
                  </button>
                ))}
              </div>

              {/* Sync Status Filter */}
              <div className="flex items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs">
                <button
                  onClick={() => {
                    setSyncFilter(syncFilter === 'DATA_CHANGED' ? 'ALL' : 'DATA_CHANGED');
                    setCurrentPage(1);
                  }}
                  className={`px-3 py-1 rounded-lg font-semibold transition cursor-pointer text-[11px] flex items-center gap-1.5 ${syncFilter === 'DATA_CHANGED'
                    ? 'bg-amber-950/80 text-amber-300 border border-amber-800/80'
                    : 'text-slate-400 hover:text-white'
                    }`}
                  title="Filter items that have modified stock, price, or details and need re-syncing to channels"
                >
                  <AlertTriangle className="w-3 h-3 text-amber-400" />
                  <span>Data Changed Only</span>
                </button>
              </div>
            </div>
          </div>

          {/* Table Containing All Requested Inventory Fields */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-mono">
                <thead className="bg-slate-800/70 text-slate-300 uppercase text-[10px] font-bold border-b border-slate-800 tracking-wider">
                  <tr>
                    <th className="py-3 px-3.5">SKU / Custom Label</th>
                    <th className="py-3 px-3.5">Product &amp; Variations</th>
                    <th className="py-3 px-3.5 text-center">STOCK</th>
                    {/* <th className="py-3 px-3.5 text-right">DEFAULT PRICE</th> */}
                    <th className="py-3 px-3.5 text-right">STORE PRICE</th>
                    <th className="py-3 px-3.5 text-center">HEALTH STATUS</th>
                    <th className="py-3 px-3.5 text-center">SHIPPING CHARGES</th>
                    <th className="py-3 px-3.5 text-center">STATUS</th>
                    <th className="py-3 px-3.5 text-center">SYNC (CHANNELS)</th>
                    <th className="py-3 px-3.5 text-center">ADJUSTMENT</th>
                    <th className="py-3 px-3.5 text-center">INFO UPDATED / SYNC STATUS</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-slate-800/70 font-sans">
                  {inventoryLoading ? (
                    <tr>
                      <td colSpan={11} className="py-12 text-center text-slate-500 font-mono">
                        <RefreshCw className="w-5 h-5 animate-spin mx-auto mb-2 text-brand-400" />
                        <span>Loading inventory matrix...</span>
                      </td>
                    </tr>
                  ) : filteredItems.length > 0 ? (
                    paginatedItems.map((item) => {
                      const variantsList = item.variants || [];
                      const primaryVar = variantsList[0];
                      const variantCount = variantsList.length || item.totalVariants || 1;
                      const isMultiVariant = variantCount > 1;
                      const hasDefaultRange =
                        typeof item.defaultPriceMin === 'number' &&
                        typeof item.defaultPriceMax === 'number' &&
                        item.defaultPriceMax > item.defaultPriceMin;
                      const hasStoreRange =
                        typeof item.storePriceMin === 'number' &&
                        typeof item.storePriceMax === 'number' &&
                        item.storePriceMax > item.storePriceMin;
                      const storePricesList = Array.isArray(item.storePrices) ? item.storePrices : [];

                      return (
                        <tr
                          key={item._id}
                          className={`hover:bg-slate-800/40 transition ${item.isDataChanged ? 'bg-amber-950/10' : ''
                            }`}
                        >
                          {/* 1. SKU */}
                          <td className="py-3.5 px-3.5">
                            <span className="font-mono font-bold text-white text-xs block">
                              {item.displaySku || item.sku}
                            </span>
                            <span className="text-[10px] text-slate-500 font-mono">
                              {item.brand}
                            </span>
                          </td>

                          {/* 2. PRODUCT & VARIATIONS (Seller Hub style, no thumbnail images) */}
                          <td className="py-3.5 px-3.5 max-w-[280px]">
                            <div className="font-semibold text-slate-200 leading-snug" title={decodeHtmlText(item.title || item.productTitle)}>
                              {decodeHtmlText(item.title || item.productTitle)}
                            </div>
                            <div className="mt-0.5 text-[10px] text-slate-400 font-mono flex flex-wrap items-center gap-2">
                              {item.primaryListingId ? (
                                <span>Buy It Now &bull; {item.primaryListingId}</span>
                              ) : (
                                !isMultiVariant && primaryVar?.variantTitle && primaryVar.variantTitle !== item.title && (
                                  <span className="truncate">{decodeHtmlText(primaryVar.variantTitle)}</span>
                                )
                              )}
                            </div>
                            {isMultiVariant && (
                              <button
                                type="button"
                                onClick={() => setVariationModalGroupId(String(item.canonicalProductId || item._id))}
                                className="mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-pink-950/70 hover:bg-pink-900/80 text-pink-300 border border-pink-700/70 text-[10px] font-bold transition cursor-pointer"
                                title="Click to open variations inventory and manage individual variation stock & prices"
                              >
                                <Layers className="w-3 h-3" />
                                <span>[{variantCount} variations]</span>
                              </button>
                            )}
                          </td>

                          {/* 3. STOCK (Tracked, Safety Buffer, Available) */}
                          <td className="py-3.5 px-3.5 text-center">
                            <div className="inline-flex flex-col items-center">
                              <span className="font-mono font-bold text-white text-sm">
                                {item.trackedStock}
                              </span>
                              <span className="text-[10px] text-slate-400 font-mono">
                                Avail: <strong className="text-emerald-400">{item.availableToAllocate}</strong>
                              </span>
                              {(() => {
                                const ebayTotal = (item.variants || []).reduce((sum, v) => {
                                  const eCh = (v.channels || []).find(
                                    (c) => c.isMapped && c.channelType === 'EBAY' && typeof c.channelStock === 'number'
                                  );
                                  return sum + (eCh ? (eCh.channelStock || 0) : 0);
                                }, 0);
                                const hasMappedEbay = (item.variants || []).some((v) =>
                                  (v.channels || []).some((c) => c.isMapped && c.channelType === 'EBAY')
                                );
                                if (hasMappedEbay && ebayTotal !== item.trackedStock) {
                                  return (
                                    <span
                                      className="text-[10px] text-amber-300 font-mono mt-0.5"
                                      title="Live quantity synced on eBay store after reserve/cap"
                                    >
                                      eBay: <strong>{ebayTotal}</strong>
                                    </span>
                                  );
                                }
                                return null;
                              })()}
                            </div>
                          </td>

                          {/* 4. DEFAULT PRICE */}
                          {/* <td className="py-3.5 px-3.5 text-right font-mono">
                            <div className="font-bold text-white text-xs">
                              {hasDefaultRange
                                ? `${format(item.defaultPriceMin)} – ${format(item.defaultPriceMax)}`
                                : format(item.retailPrice)}
                            </div>
                            <div className="text-[10px] text-slate-400">
                              {item.costPrice > 0 && `Cost: ${format(item.costPrice)}`}
                              {typeof item.profit === 'number' && item.profit > 0 && (
                                <span className="text-emerald-400 ml-1.5">+{format(item.profit)} profit</span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap justify-end gap-1">
                              {(() => {
                                const vatStores = (item.channels || []).filter(
                                  (c) => c.isMapped && c.storeVatEnabled
                                );
                                if (vatStores.length > 0) {
                                  return vatStores.map((vs) => (
                                    <span
                                      key={vs.connectionId}
                                      className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold bg-violet-950/80 text-violet-300 border border-violet-700/60"
                                    >
                                      {vs.channelType} VAT {vs.storeVatRate || 0}%
                                    </span>
                                  ));
                                }
                                return (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] text-slate-500 bg-slate-950/60 border border-slate-800">
                                    No Store VAT
                                  </span>
                                );
                              })()}
                            </div>
                          </td> */}

                          {/* 5. STORE PRICE (Comparison right next to Default Price) */}
                          <td className="py-3.5 px-3.5 text-right font-mono">
                            {storePricesList.length > 0 && typeof item.storePriceMin === 'number' ? (
                              <div className="flex flex-col items-end gap-0.5">
                                <span className="text-xs font-extrabold text-emerald-400">
                                  {hasStoreRange
                                    ? `${format(item.storePriceMin)} – ${format(item.storePriceMax)}`
                                    : format(item.storePriceMin)}
                                </span>
                                <div className="flex flex-wrap justify-end gap-1">
                                  {storePricesList.map((sp) => (
                                    <span
                                      key={sp.channelConnectionId}
                                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold border ${sp.isOutOfSync
                                        ? 'bg-amber-950/70 text-amber-300 border-amber-700/70'
                                        : sp.channelType === 'SHOPIFY'
                                          ? 'bg-emerald-950/70 text-emerald-300 border-emerald-800/60'
                                          : 'bg-sky-950/70 text-sky-300 border-sky-800/60'
                                        }`}
                                      title={(() => {
                                        const cd = (item.channels || []).find(
                                          (c) => String(c.connectionId) === String(sp.channelConnectionId)
                                        );
                                        const baseSummary = `${sp.channelName}: ${sp.priceMax > sp.priceMin
                                          ? `${format(sp.priceMin)} – ${format(sp.priceMax)}`
                                          : format(sp.price)
                                          }`;
                                        if (!cd) return baseSummary;
                                        const parts = [
                                          `Base ${format(cd.previousBasePrice ?? item.retailPrice ?? 0)}`,
                                          (cd.previousProfit ?? 0) > 0 ? `+Profit ${format(cd.previousProfit!)}` : null,
                                          (cd.previousShippingCharge ?? 0) > 0 ? `+Ship ${format(cd.previousShippingCharge!)}` : null,
                                          `+Fee ${cd.previousMarkupPercent ?? 0}%`,
                                          cd.storeVatEnabled ? `+VAT ${cd.storeVatRate ?? 0}%` : null,
                                        ].filter(Boolean);
                                        return `${baseSummary} (${parts.join(' ')})`;
                                      })()}
                                    >
                                      <span>{sp.channelType === 'EBAY' ? 'eBay' : sp.channelType === 'SHOPIFY' ? 'Shopify' : sp.channelName}</span>
                                      {sp.isOutOfSync && <span>&bull; Out of Sync</span>}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <span className="text-[10px] text-slate-500 bg-slate-950/70 border border-slate-800 px-2 py-0.5 rounded">
                                Not Listed
                              </span>
                            )}
                          </td>

                          {/* 5. HEALTH STATUS */}
                          <td className="py-3.5 px-3.5 text-center">
                            {item.healthStatus === 'IN_STOCK' ? (
                              <span className="inline-flex items-center gap-1 bg-emerald-950 text-emerald-400 border border-emerald-800/60 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                                In Stock
                              </span>
                            ) : item.healthStatus === 'LOW_STOCK' ? (
                              <span className="inline-flex items-center gap-1 bg-amber-950 text-amber-400 border border-amber-800/60 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                                Low Stock
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 bg-red-950 text-red-400 border border-red-800/60 px-2.5 py-0.5 rounded-full text-[10px] font-bold">
                                <span className="w-1.5 h-1.5 rounded-full bg-red-400"></span>
                                Out of Stock
                              </span>
                            )}
                          </td>

                          {/* 6. SHIPPING CHARGES */}
                          <td className="py-3.5 px-3.5 text-center font-mono">
                            {item.shippingCharge > 0 ? (
                              <span className="text-xs font-semibold text-slate-200">
                                {format(item.shippingCharge)}
                              </span>
                            ) : (
                              <span className="text-[11px] font-semibold text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded-md border border-emerald-800/50">
                                Free Ship
                              </span>
                            )}
                          </td>

                          {/* 7. STATUS */}
                          <td className="py-3.5 px-3.5 text-center">
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase ${item.status === 'ACTIVE'
                                ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-800/60'
                                : item.status === 'DRAFT'
                                  ? 'bg-slate-800 text-slate-300 border border-slate-700'
                                  : 'bg-red-950 text-red-400 border border-red-800/60'
                                }`}
                            >
                              {item.status || 'ACTIVE'}
                            </span>
                          </td>

                          {/* 8. SYNC (Button in each row showing mapped channels) */}
                          <td className="py-3.5 px-3.5 text-center">
                            <button
                              type="button"
                              onClick={() => {
                                if (isMultiVariant) {
                                  setVariationModalGroupId(String(item.canonicalProductId || item._id));
                                } else if (primaryVar) {
                                  handleOpenSync(primaryVar);
                                }
                              }}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition cursor-pointer"
                              title={isMultiVariant ? 'Open variations to sync channels per variation' : 'Inspect channel synchronization & mappings'}
                            >
                              <Globe className="w-3.5 h-3.5 text-brand-400" />
                              <span>Channels</span>
                              {item.channels && item.channels.filter((c) => c.isMapped).length > 0 && (
                                <span className="bg-brand-500/20 text-brand-300 px-1.5 py-0.5 rounded-full text-[9px] font-mono font-bold">
                                  {item.channels.filter((c) => c.isMapped).length}
                                </span>
                              )}
                            </button>
                          </td>

                          {/* 9. ADJUSTMENT (Edit button showing all fields to edit) */}
                          <td className="py-3.5 px-3.5 text-center">
                            <button
                              type="button"
                              onClick={() => {
                                if (isMultiVariant) {
                                  setVariationModalGroupId(String(item.canonicalProductId || item._id));
                                } else if (primaryVar) {
                                  handleOpenAdjust(primaryVar);
                                }
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition cursor-pointer"
                              title={isMultiVariant ? 'Open variations popup to adjust & sync each variation' : 'Edit stock, price, shipping charges, status, and log movement'}
                            >
                              <Edit3 className="w-3.5 h-3.5 text-brand-400" />
                              <span>{isMultiVariant ? 'Variations' : 'Adjust'}</span>
                            </button>
                          </td>

                          {/* 10. INFO UPDATED OR NOT & DATA CHANGED SYNC AGAIN BUTTON */}
                          <td className="py-3.5 px-3.5 text-center">
                            {(() => {
                              const scopedChannels = channelId
                                ? (item.channels || []).filter((c) => String(c.connectionId) === String(channelId))
                                : (item.channels || []);
                              const hasMappedChannel = scopedChannels.some((c) => c.isMapped && !c.isEndedOnChannel);
                              const allEndedOnScope =
                                scopedChannels.length > 0 &&
                                scopedChannels.every((c) => c.isEndedOnChannel);
                              const ebayMappedTotal = (item.variants || []).reduce((sum, v) => {
                                const eCh = (v.channels || []).find(
                                  (c) => c.isMapped && c.channelType === 'EBAY' && typeof c.channelStock === 'number'
                                );
                                return sum + (eCh ? (eCh.channelStock || 0) : 0);
                              }, 0);
                              const hasMappedEbay = (item.variants || []).some((v) =>
                                (v.channels || []).some((c) => c.isMapped && c.channelType === 'EBAY')
                              );
                              const ebayDiffersFromWarehouse = hasMappedEbay && ebayMappedTotal !== item.trackedStock;

                              if (allEndedOnScope) {
                                return (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-300 bg-amber-950/60 border border-amber-800/60 px-2.5 py-1 rounded-xl">
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                    <span>Ended on Store</span>
                                  </span>
                                );
                              }
                              const allNeverSynced =
                                !hasMappedChannel &&
                                (item.variants || []).length > 0 &&
                                (item.variants || []).every((v) => v.isNeverSynced);
                              if (allNeverSynced || !hasMappedChannel) {
                                return (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-300 bg-slate-800/80 border border-slate-700 px-2.5 py-1 rounded-xl">
                                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                                    <span>Not Mapped</span>
                                  </span>
                                );
                              }
                              if (item.isDataChanged) {
                                return (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (isMultiVariant) {
                                        setVariationModalGroupId(String(item.canonicalProductId || item._id));
                                      } else if (primaryVar) {
                                        handleOpenSync(primaryVar);
                                      }
                                    }}
                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gradient-to-r from-amber-600 to-orange-600 hover:from-amber-500 hover:to-orange-500 text-white text-xs font-bold shadow-md shadow-amber-600/30 transition cursor-pointer animate-in fade-in"
                                    title="Data of this row has been updated! Click to sync again with connected channels"
                                  >
                                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                    <span>Data Changed &ndash; Sync Again</span>
                                  </button>
                                );
                              }
                              return (
                                <div className="inline-flex flex-col items-center gap-0.5">
                                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400 bg-emerald-950/40 border border-emerald-800/40 px-2.5 py-1 rounded-xl">
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    <span>In Sync</span>
                                  </span>
                                  {ebayDiffersFromWarehouse && (
                                    <span className="text-[10px] font-mono text-amber-300">
                                      eBay Qty: {ebayMappedTotal}
                                    </span>
                                  )}
                                </div>
                              );
                            })()}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={11} className="py-12 text-center text-slate-500">
                        No inventory records matched your filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Bar */}
            {filteredItems.length > 0 && (
              <div className="p-4 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-900/60 text-xs">
                <div className="flex items-center gap-3 text-slate-400">
                  <span>
                    Showing{' '}
                    <strong className="text-white">
                      {(safePage - 1) * pageSize + 1}
                    </strong>{' '}
                    to{' '}
                    <strong className="text-white">
                      {Math.min(safePage * pageSize, filteredItems.length)}
                    </strong>{' '}
                    of <strong className="text-white">{filteredItems.length}</strong> products
                  </span>
                  <div className="flex items-center gap-1.5 pl-3 border-l border-slate-800">
                    <span className="text-[11px] text-slate-500">Per page:</span>
                    <select
                      value={pageSize}
                      onChange={(e) => {
                        setPageSize(Number(e.target.value));
                        setCurrentPage(1);
                      }}
                      className="bg-slate-800 border border-slate-700 text-slate-300 rounded-lg px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-brand-500 cursor-pointer"
                    >
                      <option value={15}>15</option>
                      <option value={25}>25</option>
                      <option value={50}>50</option>
                      <option value={100}>100</option>
                    </select>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
                    disabled={safePage <= 1}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Prev</span>
                  </button>

                  <div className="flex items-center gap-1">
                    {Array.from({ length: totalPages }, (_, i) => i + 1)
                      .filter((pNum) => {
                        if (totalPages <= 7) return true;
                        if (pNum === 1 || pNum === totalPages) return true;
                        return Math.abs(pNum - safePage) <= 1;
                      })
                      .map((pNum, idx, arr) => {
                        const prevNum = arr[idx - 1];
                        const showEllipsis = prevNum && pNum - prevNum > 1;
                        return (
                          <React.Fragment key={pNum}>
                            {showEllipsis && (
                              <span className="px-1 text-slate-500 text-xs">...</span>
                            )}
                            <button
                              type="button"
                              onClick={() => setCurrentPage(pNum)}
                              className={`min-w-8 h-8 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${safePage === pNum
                                ? 'bg-brand-600 text-white shadow-md shadow-brand-600/30'
                                : 'bg-slate-800/60 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-700/60'
                                }`}
                            >
                              {pNum}
                            </button>
                          </React.Fragment>
                        );
                      })}
                  </div>

                  <button
                    type="button"
                    onClick={() => setCurrentPage((prev) => Math.min(prev + 1, totalPages))}
                    disabled={safePage >= totalPages}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <span>Next</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Audit Movements Ledger View */}
      {activeTab === 'movements' && (
        <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
          <div className="p-4 border-b border-slate-800 flex items-center justify-between">
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              Immutable Stock Movement History
            </h2>
            <span className="text-xs text-slate-400 font-mono">Real-time ledger audit log</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono">
              <thead className="bg-slate-800/60 text-slate-400 uppercase text-[10px] tracking-wider font-semibold border-b border-slate-800">
                <tr>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">SKU</th>
                  <th className="py-3 px-4">Change Type</th>
                  <th className="py-3 px-4 text-center">Delta</th>
                  <th className="py-3 px-4 text-center">Before &rarr; After</th>
                  <th className="py-3 px-4">Reason / Reference</th>
                  <th className="py-3 px-4 text-right">Operator</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 font-sans">
                {movementsLoading ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-slate-500 font-mono">
                      Loading audit movements...
                    </td>
                  </tr>
                ) : movementsData && movementsData.length > 0 ? (
                  movementsData.map((m: any) => (
                    <tr key={m._id} className="hover:bg-slate-800/40 transition">
                      <td className="py-3.5 px-4 text-slate-400 font-mono text-[11px]">
                        {new Date(m.createdAt).toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-white">
                        {m.canonicalVariantId?.sku || 'SKU'}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className="bg-slate-800 text-slate-300 px-2 py-0.5 rounded text-[10px] font-semibold">
                          {m.changeType}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center font-mono font-bold">
                        <span className={m.quantityChanged >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                          {m.quantityChanged >= 0 ? `+${m.quantityChanged}` : m.quantityChanged}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center font-mono text-slate-300">
                        {m.previousTrackedStock} &rarr; {m.newTrackedStock}
                      </td>
                      <td className="py-3.5 px-4 text-slate-300">{m.reason}</td>
                      <td className="py-3.5 px-4 text-right text-slate-400">
                        {m.performedBy?.firstName || 'System'}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-slate-500 font-mono">
                      No stock movements recorded yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ADJUST INVENTORY & PRICING MODAL (Multi-Store Cards matching Screenshot 2) */}
      {adjustItem && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full p-6 shadow-2xl space-y-4 animate-in fade-in zoom-in-95 duration-150 max-h-[92vh] flex flex-col">
            {/* Header */}
            <div className="flex items-center justify-between border-b border-slate-800 pb-3 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-brand-500/20 border border-brand-500/40 flex items-center justify-center text-brand-400 shrink-0">
                  <Sliders className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Adjust Store Inventory &amp; Pricing</h3>
                  <p className="text-xs text-slate-400 mt-0.5 font-mono">
                    SKU: <strong className="text-brand-300">{adjustItem.displaySku || adjustItem.sku}</strong> &bull; {decodeHtmlText(adjustItem.variantTitle)} {adjustItem.productTitle !== adjustItem.variantTitle ? `(${decodeHtmlText(adjustItem.productTitle)})` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAdjustItem(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Master Catalog Values Bar */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 bg-slate-950 p-3.5 rounded-xl border border-slate-800 text-xs font-mono shrink-0">
              <div>
                <span className="text-[10px] text-slate-400 uppercase block">Available Stock</span>
                <span className="text-sm font-bold text-emerald-400">{adjustItem.availableToAllocate} units</span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 uppercase block">Master Retail Price</span>
                <span className="text-sm font-bold text-white">{format(adjustItem.retailPrice)}</span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 uppercase block">Profit</span>
                <span className="text-sm font-bold text-emerald-400">
                  +{format(adjustItem.profit ?? Math.max(0, (adjustItem.retailPrice || 0) - (adjustItem.costPrice || 0)))}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 uppercase block">Shipping Charges</span>
                <span className="text-sm font-bold text-slate-300">
                  {adjustItem.shippingCharge > 0 ? format(adjustItem.shippingCharge) : 'Free'}
                </span>
              </div>
              <div>
                <span className="text-[10px] text-slate-400 uppercase block">VAT Policy</span>
                <span className="text-sm font-bold text-violet-300">Auto per Store</span>
              </div>
            </div>

            {/* Store Selection & Actions Bar */}
            <div className="flex items-center justify-between text-xs shrink-0">
              <span className="font-bold text-slate-300 uppercase tracking-wider text-[11px] flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-brand-400" />
                <span>Synced Sales Channels ({Object.keys(storeAdjustConfigs).length})</span>
              </span>
              {!channelId && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setStoreAdjustConfigs((prev) => {
                        const next = { ...prev };
                        Object.keys(next).forEach((k) => (next[k] = { ...next[k], enabled: true }));
                        return next;
                      });
                    }}
                    className="text-[11px] text-brand-400 hover:text-brand-300 font-semibold cursor-pointer"
                  >
                    Select All
                  </button>
                  <span className="text-slate-600">&bull;</span>
                  <button
                    type="button"
                    onClick={() => {
                      setStoreAdjustConfigs((prev) => {
                        const next = { ...prev };
                        Object.keys(next).forEach((k) => (next[k] = { ...next[k], enabled: false }));
                        return next;
                      });
                    }}
                    className="text-[11px] text-slate-400 hover:text-slate-300 cursor-pointer"
                  >
                    Clear All
                  </button>
                </div>
              )}
            </div>

            {/* Channels Cards Grid */}
            <div className="flex-1 overflow-y-auto pr-1 space-y-4">
              {(() => {
                const scopedChannels = channelId
                  ? (adjustItem.channels || []).filter((ch) => String(ch.connectionId) === String(channelId))
                  : (adjustItem.channels || []);
                const mappedChannels = scopedChannels.filter((ch) => ch.isMapped);
                const channelsToRender = mappedChannels.length > 0 ? mappedChannels : scopedChannels;

                if (channelsToRender.length === 0) {
                  return (
                    <div className="p-8 rounded-xl bg-slate-950 border border-slate-800 text-center text-xs text-slate-400">
                      <p className="font-semibold text-slate-300">No active sales channels found for this product.</p>
                      <p className="text-[11px] text-slate-500 mt-1">
                        Connect Shopify or eBay under Channel Integrations, or map this product to your channels on the Products page.
                      </p>
                    </div>
                  );
                }

                return (
                  <div className={`grid grid-cols-1 ${channelsToRender.length > 1 ? 'md:grid-cols-2' : ''} gap-4`}>
                    {channelsToRender.map((ch) => {
                      const badge = getChannelBadge(ch.channelType);
                      const conf =
                        storeAdjustConfigs[ch.connectionId] ||
                        buildStoreConfigFromChannel(ch, adjustItem, true);

                      const costPrice = Number(conf.costPrice) || 0;
                      const profit = Number(conf.profit) || 0;
                      const basePrice = Number(conf.basePrice) || 0;
                      const shippingCharge = Number(conf.shippingCharge) || 0;
                      const feePercent = Number(conf.markupPercent) || 0;
                      const vatEnabled = Boolean(conf.vatEnabled);
                      const vatRate = vatEnabled ? (Number(conf.vatRate) || 0) : 0;
                      const pricing = calculateChannelPricing({
                        costPrice,
                        profit,
                        retailPrice: basePrice,
                        shippingCharge,
                        platformFeePercent: feePercent,
                        vatEnabled,
                        vatRate,
                      });
                      const finalStorePrice = pricing.finalStorePrice;

                      return (
                        <div
                          key={ch.connectionId}
                          className={`p-4 rounded-2xl border-2 transition flex flex-col justify-between ${conf.enabled ? badge.borderActive : badge.borderInactive
                            }`}
                        >
                          <div>
                            {/* Store Header */}
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="text-xl">{badge.icon}</span>
                                <span className="font-bold text-slate-200 text-sm line-clamp-1">
                                  {ch.name}
                                </span>
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  setStoreAdjustConfigs((prev) => ({
                                    ...prev,
                                    [ch.connectionId]: {
                                      ...prev[ch.connectionId],
                                      enabled: !prev[ch.connectionId]?.enabled,
                                    },
                                  }));
                                }}
                                className={`w-6 h-6 rounded-md flex items-center justify-center border transition cursor-pointer ${conf.enabled
                                  ? 'bg-emerald-600 border-emerald-500 text-white shadow-sm'
                                  : 'bg-slate-800 border-slate-700 text-transparent'
                                  }`}
                                title={conf.enabled ? 'Deselect store' : 'Select store for master sync'}
                              >
                                <Check className="w-4 h-4 stroke-[3]" />
                              </button>
                            </div>

                            <div className="mt-2 flex items-center gap-2 flex-wrap">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.bg}`}>
                                {badge.label}
                              </span>
                              {ch.channelType === 'EBAY' && (ch.isEndedOnChannel || ch.channelProductStatus === 'ENDED' || relistRequiredMap[String(ch.connectionId)]) ? (
                                <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-amber-300 bg-amber-950/60 border border-amber-700/70 px-2 py-0.5 rounded-md ml-auto">
                                  <AlertTriangle className="w-2.5 h-2.5" />
                                  <span>Ended on eBay</span>
                                </span>
                              ) : (
                                <>
                                  <span className="text-[10px] text-emerald-400 flex items-center gap-1 font-medium">
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                    <span>Active</span>
                                  </span>
                                  {ch.isMapped && (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-2 py-0.5 rounded-md ml-auto">
                                      <Check className="w-2.5 h-2.5" />
                                      <span>Already Mapped</span>
                                    </span>
                                  )}
                                </>
                              )}
                            </div>

                            <div className="text-[11px] text-slate-400 font-mono mt-1.5 truncate">
                              {ch.name} &bull; {ch.channelType}
                              {ch.channelType === 'EBAY' && (ch.externalListingId || ch.externalProductId)
                                ? ` • eBay ID: ${ch.externalListingId || ch.externalProductId}`
                                : ''}
                            </div>

                            {/* Previous Saved / Last Pushed Reference Strip */}
                            {ch.isMapped && (
                              <div className="mt-2.5 p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                                    Previous Store Data
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setStoreAdjustConfigs((prev) => ({
                                        ...prev,
                                        [ch.connectionId]: buildStoreConfigFromChannel(ch, adjustItem, conf.enabled),
                                      }));
                                    }}
                                    className="text-[10px] font-semibold text-brand-400 hover:text-brand-300 underline cursor-pointer"
                                    title="Restore inputs to this store's previous saved values"
                                  >
                                    Reset to Previous
                                  </button>
                                </div>
                                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] font-mono">
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Last Price:</span>
                                    <span className="text-emerald-400 font-bold">
                                      {ch.previousFinalStorePrice !== null && ch.previousFinalStorePrice !== undefined
                                        ? format(ch.previousFinalStorePrice)
                                        : '—'}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Prev Stock:</span>
                                    <span className="text-slate-200 font-semibold">
                                      {ch.previousStock ?? ch.channelStock ?? 0}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Prev Ship:</span>
                                    <span className="text-cyan-400 font-semibold">
                                      {(ch.previousShippingCharge ?? 0) > 0
                                        ? format(ch.previousShippingCharge!)
                                        : 'Free'}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Prev Fee:</span>
                                    <span className="text-amber-400 font-semibold">
                                      +{ch.previousMarkupPercent ?? badge.defaultFee}%
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Prev VAT:</span>
                                    <span className={ch.previousVatEnabled ? 'text-violet-300 font-semibold' : 'text-slate-500'}>
                                      {ch.previousVatEnabled ? `${ch.previousVatRate ?? 0}%` : 'No VAT'}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between text-slate-400">
                                    <span>Synced:</span>
                                    <span className="text-slate-300 truncate ml-1">
                                      {ch.lastSyncedAt ? new Date(ch.lastSyncedAt).toLocaleDateString() : 'Never'}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            )}

                            {/* Adjustment Controls Container */}
                            <div className="mt-3.5 space-y-3 bg-slate-900/90 border border-slate-800/90 rounded-xl p-3.5">
                              {/* Stock Input */}
                              <div>
                                <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  Inventory Stock (Units)
                                </label>
                                <input
                                  type="number"
                                  min={0}
                                  value={conf.stock}
                                  onChange={(e) => {
                                    const val = parseInt(e.target.value, 10) || 0;
                                    setStoreAdjustConfigs((prev) => ({
                                      ...prev,
                                      [ch.connectionId]: {
                                        ...prev[ch.connectionId],
                                        stock: val,
                                      },
                                    }));
                                  }}
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-brand-500 focus:outline-none"
                                />
                                <p className="text-[10px] text-slate-400 mt-1 flex items-center gap-1 font-mono">
                                  <span>&bull;</span> Platform original stock ({adjustItem.availableToAllocate}) &amp; price stay untouched &mdash; only stock &amp; final price sync to {ch.name}.
                                </p>
                                {ch.channelType === 'EBAY' && (() => {
                                  const warehouseTotal = adjustItem.trackedStock ?? 0;
                                  const safetyBuf = ch.ebaySafetyBuffer ?? 0;
                                  const safeMax = ch.ebaySafeMaxAvailable ?? Math.max(0, warehouseTotal - (adjustItem.reservedStock ?? 0) - safetyBuf);
                                  const perSkuCap = conf.maxDisplayQty && Number(conf.maxDisplayQty) > 0 ? Math.floor(Number(conf.maxDisplayQty)) : null;
                                  const effectiveCap = perSkuCap ?? (typeof ch.storeMaxDisplayQty === 'number' && ch.storeMaxDisplayQty > 0 ? ch.storeMaxDisplayQty : null);
                                  const reqQty = Math.max(0, Math.floor(Number(conf.stock) || 0));
                                  const oversellSafeQty = ch.preventOversell !== false ? Math.min(reqQty, safeMax) : reqQty;
                                  const finalEbayQty = effectiveCap ? Math.min(oversellSafeQty, effectiveCap) : oversellSafeQty;
                                  return (
                                    <div className="mt-2 p-2.5 rounded-lg bg-slate-950/90 border border-amber-900/50 space-y-2">
                                      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
                                        <span className="text-slate-400">
                                          Warehouse: <strong className="text-white">{warehouseTotal}</strong> &bull; Reserve: <strong className="text-amber-300">{safetyBuf}</strong> &bull; Safe Max: <strong className="text-cyan-300">{safeMax}</strong>
                                        </span>
                                        <span className="px-1.5 py-0.5 rounded bg-emerald-950/80 border border-emerald-700/60 text-emerald-300 font-bold">
                                          Will Push: {finalEbayQty}
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between gap-2">
                                        <label className="text-[10px] font-semibold text-amber-300">
                                          Per-SKU Drip-Feed Max Qty (Auto-Refill Cap):
                                        </label>
                                        <input
                                          type="number"
                                          min={0}
                                          placeholder={ch.storeMaxDisplayQty ? `Store Cap (${ch.storeMaxDisplayQty})` : 'Unlimited'}
                                          value={conf.maxDisplayQty ?? ''}
                                          onChange={(e) => {
                                            const raw = e.target.value;
                                            const clean = raw === '' || Number(raw) <= 0 ? '' : String(Math.floor(Number(raw)));
                                            setStoreAdjustConfigs((prev) => ({
                                              ...prev,
                                              [ch.connectionId]: {
                                                ...prev[ch.connectionId],
                                                maxDisplayQty: clean,
                                              },
                                            }));
                                          }}
                                          className="w-28 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white font-mono text-[11px] focus:border-amber-500 focus:outline-none text-right"
                                        />
                                      </div>
                                    </div>
                                  );
                                })()}
                              </div>

                              {/* Cost, Profit, Base Price & Shipping Inputs */}
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                    Cost Price ({symbol})
                                  </label>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min={0}
                                    value={roundTo2(conf.costPrice)}
                                    onChange={(e) => {
                                      const val = Math.max(0, parseFloat(e.target.value) || 0);
                                      const synced = syncPriceAndProfit({
                                        costPrice: val,
                                        profit: conf.profit,
                                        retailPrice: conf.basePrice,
                                        changedField: 'cost',
                                      });
                                      setStoreAdjustConfigs((prev) => ({
                                        ...prev,
                                        [ch.connectionId]: {
                                          ...prev[ch.connectionId],
                                          costPrice: synced.costPrice,
                                          profit: synced.profit,
                                          basePrice: synced.retailPrice,
                                          isPriceModified: synced.retailPrice !== (adjustItem.retailPrice || 0),
                                        },
                                      }));
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-brand-500 focus:outline-none"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] font-bold text-emerald-400 uppercase tracking-wider mb-1">
                                    Profit (+{symbol})
                                  </label>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min={0}
                                    value={roundTo2(conf.profit)}
                                    onChange={(e) => {
                                      const val = Math.max(0, parseFloat(e.target.value) || 0);
                                      const synced = syncPriceAndProfit({
                                        costPrice: conf.costPrice,
                                        profit: val,
                                        retailPrice: conf.basePrice,
                                        changedField: 'profit',
                                      });
                                      setStoreAdjustConfigs((prev) => ({
                                        ...prev,
                                        [ch.connectionId]: {
                                          ...prev[ch.connectionId],
                                          costPrice: synced.costPrice,
                                          profit: synced.profit,
                                          basePrice: synced.retailPrice,
                                          isPriceModified: synced.retailPrice !== (adjustItem.retailPrice || 0),
                                        },
                                      }));
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-emerald-700/60 text-emerald-300 font-mono font-bold text-xs focus:border-emerald-500 focus:outline-none"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                    Platform Price ({symbol})
                                  </label>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min={0}
                                    value={roundTo2(conf.basePrice)}
                                    onChange={(e) => {
                                      const val = Math.max(0, parseFloat(e.target.value) || 0);
                                      const synced = syncPriceAndProfit({
                                        costPrice: conf.costPrice,
                                        profit: conf.profit,
                                        retailPrice: val,
                                        changedField: 'retail',
                                      });
                                      const isModified = synced.retailPrice !== (adjustItem.retailPrice || 0);
                                      setStoreAdjustConfigs((prev) => ({
                                        ...prev,
                                        [ch.connectionId]: {
                                          ...prev[ch.connectionId],
                                          costPrice: synced.costPrice,
                                          profit: synced.profit,
                                          basePrice: synced.retailPrice,
                                          isPriceModified: isModified,
                                        },
                                      }));
                                    }}
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-brand-500 focus:outline-none"
                                  />
                                </div>
                                <div>
                                  <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                    Shipping Charge ({symbol})
                                  </label>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min={0}
                                    value={roundTo2(conf.shippingCharge)}
                                    onChange={(e) => {
                                      const val = parseFloat(e.target.value) || 0;
                                      setStoreAdjustConfigs((prev) => ({
                                        ...prev,
                                        [ch.connectionId]: {
                                          ...prev[ch.connectionId],
                                          shippingCharge: val,
                                        },
                                      }));
                                    }}
                                    placeholder="0.00"
                                    className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-brand-500 focus:outline-none"
                                  />
                                </div>
                              </div>

                              {/* Price Warning Notice (Shown when price is modified) */}
                              {conf.isPriceModified && (
                                <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] leading-relaxed flex items-start gap-2">
                                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                                  <div>
                                    <strong className="block text-amber-200 font-semibold">Platform Base Price Warning:</strong>
                                    The price entered ({format(conf.basePrice)}) is your Master Platform base price, not the store price. {ch.name} will receive the Final Store Price with platform charges (+{conf.markupPercent}%) included ({format(finalStorePrice)}).
                                  </div>
                                </div>
                              )}

                              {/* Platform Charges Selection */}
                              <div className="pt-2 border-t border-slate-800 space-y-2">
                                <div className="flex items-center justify-between text-[11px]">
                                  <span className="font-bold text-slate-300 uppercase tracking-wider text-[10px] flex items-center gap-1">
                                    <Percent className="w-3 h-3 text-brand-400" />
                                    <span>% Platform Charges</span>
                                  </span>
                                  <span className="font-mono font-bold text-brand-400">
                                    +{conf.markupPercent}%
                                  </span>
                                </div>

                                <div className="flex flex-wrap items-center gap-1">
                                  {[0, 5, 10, 12, 15].map((preset) => {
                                    const isCurrent = conf.markupPercent === preset && !conf.customMarkup;
                                    return (
                                      <button
                                        key={preset}
                                        type="button"
                                        onClick={() => {
                                          setStoreAdjustConfigs((prev) => ({
                                            ...prev,
                                            [ch.connectionId]: {
                                              ...prev[ch.connectionId],
                                              markupPercent: preset,
                                              customMarkup: '',
                                            },
                                          }));
                                        }}
                                        className={`px-2 py-0.5 rounded text-[10px] font-bold border transition cursor-pointer ${isCurrent
                                          ? 'bg-emerald-600 border-emerald-500 text-white shadow-sm'
                                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700 hover:text-white'
                                          }`}
                                      >
                                        {preset}%
                                      </button>
                                    );
                                  })}

                                  <div className="flex items-center gap-1 ml-auto">
                                    <input
                                      type="number"
                                      min="0"
                                      max="100"
                                      step="0.5"
                                      placeholder="Custom"
                                      value={conf.customMarkup}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        const parsed = parseFloat(val);
                                        setStoreAdjustConfigs((prev) => ({
                                          ...prev,
                                          [ch.connectionId]: {
                                            ...prev[ch.connectionId],
                                            customMarkup: val,
                                            markupPercent: val === ''
                                              ? badge.defaultFee
                                              : (!isNaN(parsed) && parsed >= 0 ? parsed : prev[ch.connectionId].markupPercent),
                                          },
                                        }));
                                      }}
                                      className="w-16 px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-950 border border-slate-700 text-white placeholder-slate-500 outline-none focus:border-brand-500"
                                    />
                                    <span className="text-[10px] text-slate-400">%</span>
                                  </div>
                                </div>
                              </div>

                              {/* Store-Level VAT Policy Indicator */}
                              <div className="pt-2 border-t border-slate-800 flex items-center justify-between text-[11px]">
                                <span className="font-bold text-slate-300 uppercase tracking-wider text-[10px]">
                                  Store VAT Policy
                                </span>
                                <span
                                  className={`font-mono font-bold text-[10px] px-2 py-0.5 rounded border ${vatEnabled
                                    ? 'bg-violet-950/70 text-violet-300 border-violet-700/70'
                                    : 'bg-slate-800 text-slate-500 border-slate-700'
                                    }`}
                                >
                                  {vatEnabled ? `Auto +${vatRate}%` : 'No Store VAT (0%)'}
                                </span>
                              </div>

                              {/* Live Price Breakdown */}
                              <div className="pt-2 border-t border-slate-800/80 space-y-1">
                                <div className="flex items-center justify-between text-[10px] text-slate-400">
                                  <span>Platform Price (Cost + Profit):</span>
                                  <span className="font-mono text-slate-300">
                                    {format(pricing.basePrice)}
                                    {pricing.profit > 0 && (
                                      <span className="text-emerald-400 ml-1">(+{format(pricing.profit)})</span>
                                    )}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-[10px] text-slate-400">
                                  <span>Shipping Charge:</span>
                                  <span className="font-mono text-slate-300">
                                    {pricing.shippingCharge > 0 ? `+${format(pricing.shippingCharge)}` : `${format(0)} (Free)`}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-[10px] text-slate-400">
                                  <span>Platform Fee (+{feePercent}%):</span>
                                  <span className="font-mono text-amber-400">+{format(pricing.platformFeeAmount)}</span>
                                </div>
                                {pricing.vatEnabled && (
                                  <>
                                    <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5 border-t border-slate-800/50">
                                      <span>Subtotal (Incl. All Charges):</span>
                                      <span className="font-mono text-slate-300">{format(pricing.preVatTotal)}</span>
                                    </div>
                                    <div className="flex items-center justify-between text-[10px] text-violet-300">
                                      <span>+ VAT (+{pricing.vatRate}%):</span>
                                      <span className="font-mono text-violet-300">+{format(pricing.vatAmount)}</span>
                                    </div>
                                  </>
                                )}
                                <div className="flex items-center justify-between text-xs pt-1 border-t border-slate-800/60">
                                  <span className="font-bold text-white">Final Store Price:</span>
                                  <span className="font-mono font-extrabold text-emerald-400 text-sm">
                                    {format(finalStorePrice)}
                                  </span>
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Individual Store Sync Button (+ Explicit eBay Option B Relist & Sync when ended) */}
                          <div className="mt-3 pt-2.5 border-t border-slate-800/80 space-y-2">
                            {ch.channelType === 'EBAY' && Number(conf.stock) === 0 && (
                              <p className="text-[10px] text-amber-300/90 bg-amber-950/40 border border-amber-800/50 rounded-lg px-2.5 py-1.5 leading-snug">
                                Tip: Ensure <strong>Use the out-of-stock option</strong> is ON in eBay Seller Hub so 0 stock hides rather than ends your listing.
                              </p>
                            )}
                            {ch.channelType === 'EBAY' &&
                              (ch.isEndedOnChannel ||
                                ch.channelProductStatus === 'ENDED' ||
                                Boolean(relistRequiredMap[String(ch.connectionId)])) && (
                                <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-700/60 space-y-2">
                                  <p className="text-[10px] text-amber-200 leading-snug">
                                    Normal Sync never auto-relists ended listings. If you want to put this listing back live on eBay with the stock &amp; price above:
                                  </p>
                                  <button
                                    type="button"
                                    disabled={syncingStoreId !== null || syncChannelsMutation.isPending}
                                    onClick={() => handleSyncSingleStore(ch.connectionId, true)}
                                    className="w-full py-2 px-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition shadow-md shadow-amber-600/20 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                                  >
                                    <UploadCloud className="w-3.5 h-3.5" />
                                    <span>Relist &amp; Sync {ch.name}</span>
                                  </button>
                                </div>
                              )}
                            <button
                              type="button"
                              disabled={syncingStoreId !== null || syncChannelsMutation.isPending}
                              onClick={() => handleSyncSingleStore(ch.connectionId, false)}
                              className="w-full py-2 px-3 rounded-xl bg-slate-800 hover:bg-brand-600 text-white text-xs font-semibold border border-slate-700 hover:border-brand-500 transition shadow-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                            >
                              {syncingStoreId === ch.connectionId ? (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-brand-300" />
                                  <span>Updating {ch.name}...</span>
                                </>
                              ) : (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5 text-brand-400" />
                                  <span>Update &amp; Sync This Store</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>

            {/* Modal Footer with Master Action Button */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 border-t border-slate-800 shrink-0">
              {(() => {
                const selectedCount = Object.values(storeAdjustConfigs).filter((c) => c.enabled).length;
                return (
                  <>
                    <div className="text-xs text-slate-400">
                      {selectedCount > 0 ? (
                        <span>
                          Ready to push <strong className="text-white">stock &amp; final price only</strong> to <strong className="text-white">{selectedCount}</strong> store{selectedCount > 1 ? 's' : ''}. Platform original stock &amp; prices stay untouched.
                        </span>
                      ) : (
                        <span className="text-amber-400">Select at least one sales channel to push.</span>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end">
                      <button
                        type="button"
                        onClick={() => setAdjustItem(null)}
                        className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 transition cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={selectedCount === 0 || syncChannelsMutation.isPending}
                        onClick={handleSyncAllSelectedStores}
                        className="flex items-center gap-2 text-xs font-bold px-5 py-2.5 rounded-xl shadow-lg bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20 transition cursor-pointer disabled:opacity-50"
                      >
                        {syncChannelsMutation.isPending && !syncingStoreId ? (
                          <>
                            <RefreshCw className="w-4 h-4 animate-spin" />
                            <span>Updating Channels...</span>
                          </>
                        ) : (
                          <>
                            <UploadCloud className="w-4 h-4" />
                            <span>Push / Sync to Channels ({selectedCount})</span>
                          </>
                        )}
                      </button>
                    </div>
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* CHANNEL SYNC / "DATA CHANGED - SYNC AGAIN" MODAL */}
      {syncItem && (() => {
        const mappedChannels = (syncItem.channels || []).filter((ch) => ch.isMapped);

        return (
          <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
            <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-xl w-full p-6 shadow-2xl space-y-5 animate-in fade-in zoom-in-95 duration-150">
              {/* Header */}
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-brand-500/20 border border-brand-500/40 flex items-center justify-center text-brand-400 shrink-0">
                    <Globe className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-white">Channel Synchronization</h3>
                    <p className="text-xs text-slate-400 mt-0.5 font-mono">
                      SKU: <strong className="text-brand-300">{syncItem.displaySku || syncItem.sku}</strong> &bull; {decodeHtmlText(syncItem.variantTitle)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSyncItem(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Product Info Bar */}
              <div className="grid grid-cols-3 gap-3 bg-slate-950 p-3.5 rounded-xl border border-slate-800 text-xs font-mono">
                <div>
                  <span className="text-[10px] text-slate-400 uppercase block font-semibold">Available Stock to Synchronize</span>
                  <span className="text-sm font-bold text-emerald-400">{syncItem.availableToAllocate} units</span>
                </div>
                <div className="text-center">
                  <span className="text-[10px] text-slate-400 uppercase block font-semibold">Store VAT Policy</span>
                  <span className="text-sm font-bold text-violet-300">Auto per Store</span>
                </div>
                <div className="text-right">
                  <span className="text-[10px] text-slate-400 uppercase block font-semibold">Mapped Channels</span>
                  <span className="text-sm font-bold text-brand-300">
                    {mappedChannels.length} Active {mappedChannels.length === 1 ? 'Store' : 'Stores'}
                  </span>
                </div>
              </div>

              {/* Mapped Channels List */}
              <div className="space-y-3">
                <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center justify-between">
                  <span>Mapped Sales Channels</span>
                  <span className="text-[11px] text-slate-500 normal-case font-normal">
                    Sync data directly with active stores
                  </span>
                </h4>

                {mappedChannels.length > 0 ? (
                  <div className="space-y-3 max-h-80 overflow-y-auto pr-1">
                    {mappedChannels.map((ch) => {
                      const isChannelSyncing =
                        syncChannelsMutation.isPending &&
                        (syncingStoreId === ch.connectionId || syncingStoreId === 'ALL');
                      const isOutOfSync = syncItem.isDataChanged || ch.syncStatus !== 'SYNCED';

                      return (
                        <div
                          key={ch.connectionId}
                          className="p-4 rounded-xl border bg-slate-950 border-slate-800 hover:border-slate-700 transition flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                        >
                          <div className="space-y-1">
                            <div className="font-semibold text-white text-xs flex items-center gap-2">
                              <span>{ch.name}</span>
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700">
                                {ch.channelType}
                              </span>
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-bold border ${ch.storeVatEnabled
                                  ? 'bg-violet-950/70 text-violet-300 border-violet-700/70'
                                  : 'bg-slate-900 text-slate-500 border-slate-800'
                                  }`}
                              >
                                {ch.storeVatEnabled ? `VAT ${ch.storeVatRate || 0}%` : 'No VAT'}
                              </span>
                              {ch.channelType === 'EBAY' && (ch.isEndedOnChannel || ch.channelProductStatus === 'ENDED' || relistRequiredMap[String(ch.connectionId)]) ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40 flex items-center gap-1">
                                  <span>&bull;</span> Ended on eBay
                                </span>
                              ) : isOutOfSync ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center gap-1">
                                  <span>&bull;</span> Data Changed
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                                  <span>&bull;</span> In Sync
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-400 font-mono block">
                              {ch.channelType === 'EBAY' && (ch.externalListingId || ch.externalProductId)
                                ? `eBay ID: ${ch.externalListingId || ch.externalProductId} • `
                                : ''}
                              {ch.lastSyncedAt
                                ? `Last synced: ${new Date(ch.lastSyncedAt).toLocaleString()}`
                                : 'Not yet synced to this channel'}
                            </span>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            {ch.channelType === 'EBAY' &&
                              (ch.isEndedOnChannel ||
                                ch.channelProductStatus === 'ENDED' ||
                                Boolean(relistRequiredMap[String(ch.connectionId)])) && (
                                <button
                                  type="button"
                                  disabled={syncChannelsMutation.isPending}
                                  onClick={() => handleSyncSingleMappedChannel(ch, true)}
                                  className="flex items-center justify-center gap-1.5 text-xs font-bold px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white transition shadow-lg shadow-amber-600/20 cursor-pointer disabled:opacity-50"
                                >
                                  <UploadCloud className="w-3.5 h-3.5" />
                                  <span>Relist &amp; Sync</span>
                                </button>
                              )}
                            <button
                              type="button"
                              disabled={syncChannelsMutation.isPending}
                              onClick={() => handleSyncSingleMappedChannel(ch, false)}
                              className="flex items-center justify-center gap-2 text-xs font-bold px-4 py-2 rounded-xl bg-brand-600 hover:bg-brand-500 text-white transition shadow-lg shadow-brand-600/20 cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              {isChannelSyncing && syncingStoreId === ch.connectionId ? (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                                  <span>Syncing with {ch.name}...</span>
                                </>
                              ) : (
                                <>
                                  <RefreshCw className="w-3.5 h-3.5" />
                                  <span>Sync with {ch.name}</span>
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-6 rounded-xl bg-slate-950 border border-slate-800 text-center space-y-2">
                    <AlertCircle className="w-7 h-7 text-amber-400 mx-auto" />
                    <p className="text-xs font-semibold text-white">No active store mappings found for this item</p>
                    <p className="text-[11px] text-slate-400">
                      This product is not currently mapped to any active sales channels. Map it first in the Product Mapping tab.
                    </p>
                  </div>
                )}
              </div>

              {/* Actions Footer */}
              <div className="flex items-center justify-between pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setSyncItem(null)}
                  className="px-4 py-2 text-xs text-slate-400 hover:text-white transition cursor-pointer"
                >
                  Cancel
                </button>

                {mappedChannels.length > 1 && (
                  <button
                    type="button"
                    onClick={handleSyncAllMappedChannels}
                    disabled={syncChannelsMutation.isPending}
                    className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold px-5 py-2.5 rounded-xl transition shadow-lg shadow-emerald-600/30 flex items-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    {syncChannelsMutation.isPending && syncingStoreId === 'ALL' ? (
                      <>
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>Syncing All Stores...</span>
                      </>
                    ) : (
                      <>
                        <Globe className="w-3.5 h-3.5" />
                        <span>Sync All Mapped Stores ({mappedChannels.length})</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* INVENTORY VARIATIONS POPUP MODAL */}
      {activeVariationGroup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-5xl w-full p-6 shadow-2xl flex flex-col max-h-[88vh]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4 shrink-0">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <Layers className="w-5 h-5 text-pink-400" />
                  <span>Manage Inventory by Variation ({activeVariationGroup.variants.length})</span>
                </h3>
                <p className="text-xs text-slate-300 font-semibold mt-1">
                  {decodeHtmlText(activeVariationGroup.title || activeVariationGroup.productTitle)}
                </p>
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-400 mt-1">
                  <span>
                    SKU: <strong className="text-brand-300">{activeVariationGroup.displaySku || activeVariationGroup.sku}</strong>
                  </span>
                  {activeVariationGroup.primaryListingId && (
                    <span>
                      Listing ID: <strong className="text-slate-200">{activeVariationGroup.primaryListingId}</strong>
                    </span>
                  )}
                  <span>
                    Combined Warehouse Stock: <strong className="text-emerald-400">{activeVariationGroup.totalTrackedStock}</strong>
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setVariationModalGroupId(null)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto mt-4 flex-1 border border-slate-800 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-800/80 text-slate-300 uppercase text-[10px] font-bold sticky top-0">
                  <tr>
                    <th className="py-2.5 px-3">Variation</th>
                    <th className="py-2.5 px-3">SKU</th>
                    <th className="py-2.5 px-3 text-center">Warehouse Stock</th>
                    <th className="py-2.5 px-3 text-right">Default Price</th>
                    <th className="py-2.5 px-3 text-right">Store Price</th>
                    <th className="py-2.5 px-3 text-center">Status</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {activeVariationGroup.variants.map((v) => {
                    const vStorePrices = Array.isArray(v.storePrices) ? v.storePrices : [];
                    return (
                      <tr key={v._id || v.sku} className="hover:bg-slate-800/40">
                        <td className="py-2.5 px-3 font-medium text-slate-200 min-w-[240px] max-w-[360px]">
                          <div className="leading-snug break-words" title={decodeHtmlText(v.variantTitle)}>
                            {decodeHtmlText(v.variantTitle)}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-brand-300">
                          {v.displaySku || v.sku}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono">
                          <span className="font-bold text-white">{v.trackedStock}</span>
                          <span className="block text-[10px] text-slate-400">
                            Avail: <strong className="text-emerald-400">{v.availableToAllocate}</strong>
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-white">
                          {format(v.retailPrice ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono">
                          {vStorePrices.length > 0 ? (
                            <div className="flex flex-col items-end gap-0.5">
                              {vStorePrices.map((sp) => (
                                <span key={sp.channelConnectionId} className="text-[11px] font-bold text-emerald-400">
                                  {sp.channelType === 'EBAY' ? 'eBay' : sp.channelType === 'SHOPIFY' ? 'Shopify' : sp.channelName}:{' '}
                                  {format(sp.price)}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-[10px] text-slate-500">Not Listed</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          {(() => {
                            const scopedCh = channelId
                              ? (v.channels || []).find((c) => String(c.connectionId) === String(channelId))
                              : null;
                            const isMappedVar = channelId
                              ? Boolean(scopedCh?.isMapped)
                              : (v.channels || []).some((c) => c.isMapped);
                            const isEndedVar = channelId
                              ? Boolean(scopedCh?.isEndedOnChannel)
                              : ((v.channels || []).some((c) => c.isEndedOnChannel) && !(v.channels || []).some((c) => c.isMapped && !c.isEndedOnChannel));
                            const storeQtyDiff =
                              scopedCh &&
                              typeof scopedCh.channelStock === 'number' &&
                              scopedCh.channelStock !== v.trackedStock;

                            if (isEndedVar) {
                              return (
                                <span className="px-2 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-800/70 text-[10px] font-bold">
                                  Ended on Store
                                </span>
                              );
                            }
                            if (!isMappedVar || v.isNeverSynced) {
                              return (
                                <span className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700 text-[10px] font-bold">
                                  Not Mapped
                                </span>
                              );
                            }
                            if (v.isDataChanged) {
                              return (
                                <span className="px-2 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-800/70 text-[10px] font-bold">
                                  Needs Sync
                                </span>
                              );
                            }
                            return (
                              <div className="inline-flex flex-col items-center gap-0.5">
                                <span className="px-2 py-0.5 rounded bg-emerald-950/60 text-emerald-400 border border-emerald-800/50 text-[10px] font-bold">
                                  In Sync
                                </span>
                                {storeQtyDiff && (
                                  <span className="text-[10px] font-mono text-amber-300">
                                    Store: {scopedCh!.channelStock}
                                  </span>
                                )}
                              </div>
                            );
                          })()}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleOpenSync(v)}
                              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] font-semibold cursor-pointer"
                            >
                              Channels
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpenAdjust(v)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand-600/20 hover:bg-brand-600 text-brand-300 hover:text-white border border-brand-500/30 text-[11px] font-semibold cursor-pointer transition"
                            >
                              <Edit3 className="w-3 h-3" />
                              <span>Adjust &amp; Sync</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex justify-end pt-4 mt-4 border-t border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => setVariationModalGroupId(null)}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
