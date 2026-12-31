'use client';

import React, { useState } from 'react';
import { calculateChannelPricing, resolveBaseCostAndProfit, syncPriceAndProfit } from '@multichannel/shared';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import Link from 'next/link';
import {
  Package,
  Plus,
  Search,
  Filter,
  Download,
  Trash2,
  ExternalLink,
  Layers,
  Boxes,
  UploadCloud,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Share2,
  ArrowDownToLine,
  ShoppingBag,
  Globe,
  Tag,
  Check,
  ChevronLeft,
  ChevronRight,
  Unlink,
  AlertTriangle,
  Loader2,
  Info,
  Percent,
  Store,
  Lock,
  Link2,
} from 'lucide-react';
import { useCurrency } from '@/lib/currency';
import { ZeroMappedModal } from '@/components/products/ZeroMappedModal';
import { formatChannelSyncError } from '@/lib/format-error';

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

export function ProductsView({ channelId }: { channelId?: string }) {
  const { format, symbol } = useCurrency();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(15);
  const [statusFilter, setStatusFilter] = useState('');
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [notification, setNotification] = useState<{
    type: 'success' | 'warning' | 'error';
    text: string;
    actionHref?: string;
    actionLabel?: string;
  } | null>(null);
  const [productToDelete, setProductToDelete] = useState<any | null>(null);
  const [deleteFromStores, setDeleteFromStores] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [unmappingChannelId, setUnmappingChannelId] = useState<string | null>(null);
  const [isUnmappingAll, setIsUnmappingAll] = useState(false);
  const [showPlatformDeleteConfirm, setShowPlatformDeleteConfirm] = useState(false);

  // Multi-select & Bulk deletion states
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [isBulkDeleteModalOpen, setIsBulkDeleteModalOpen] = useState(false);
  const [bulkDeleteFromStores, setBulkDeleteFromStores] = useState(false);
  const [bulkDeleteConfirmationText, setBulkDeleteConfirmationText] = useState('');

  // Channel filter state: 'ALL' | 'SHOPIFY' | 'EBAY' | 'CUSTOM_STORE' | 'ZERO_MAPPED'
  const [channelFilter, setChannelFilter] = useState<string>('ALL');

  React.useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const ch = params.get('channel') || params.get('channelType');
      if (ch) {
        const upper = ch.toUpperCase();
        if (upper.includes('SHOPIFY')) setChannelFilter('SHOPIFY');
        else if (upper.includes('EBAY')) setChannelFilter('EBAY');
        else if (upper.includes('CUSTOM')) setChannelFilter('CUSTOM_STORE');
        else if (upper.includes('ZERO') || upper.includes('UNMAPPED')) setChannelFilter('ZERO_MAPPED');
      }
    }
  }, []);

  const handleSelectChannelFilter = (type: string) => {
    setChannelFilter(type);
    setPage(1);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (type === 'ALL') {
        url.searchParams.delete('channel');
        url.searchParams.delete('channelType');
      } else {
        url.searchParams.set('channel', type.toLowerCase());
      }
      window.history.replaceState({}, '', url.toString());
    }
  };

  // 0-Mapped Products Modal state
  const [isZeroMappedModalOpen, setIsZeroMappedModalOpen] = useState(false);
  const [zeroMappedInitialFilter, setZeroMappedInitialFilter] = useState<
    'all' | 'zero_only' | 'missing_ebay' | 'missing_shopify' | 'unmapped_only'
  >('zero_only');

  // Fetch unified catalog & multi-store summary counts
  const { data: summaryResponse } = useQuery({
    queryKey: ['products-summary-counts', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `?channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/products/summary-counts${qs}`);
      return res?.data;
    },
  });
  const summary = summaryResponse;

  // Fetch 0-mapped products count
  const { data: zeroMappedCountData } = useQuery({
    queryKey: ['zero-mapped-count'],
    queryFn: async () => {
      const res: any = await api.get('/products/zero-mapped');
      return res;
    },
    enabled: !channelId,
  });
  const zeroMappedCount = zeroMappedCountData?.totalZeroMapped ?? summary?.zeroMappedProducts ?? 0;
  const incompleteMappedCount = zeroMappedCountData?.totalPartiallyMapped ?? summary?.incompleteMappedProducts ?? 0;

  // Publish from Master Catalog modal (used inside individual Store Dashboard)
  const [isPublishMasterModalOpen, setIsPublishMasterModalOpen] = useState(false);
  const [masterSearch, setMasterSearch] = useState('');
  const [publishingMasterId, setPublishingMasterId] = useState<string | null>(null);

  // Export CSV Modal states
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  // Quick Sync from Stores state
  const [isQuickSyncing, setIsQuickSyncing] = useState(false);

  // Import from Channels Modal states
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importingChannelId, setImportingChannelId] = useState<string | null>(null);
  const [confirmReimportChannel, setConfirmReimportChannel] = useState<{
    id: string;
    name: string;
    channelType: string;
    count: number;
  } | null>(null);

  // Push to Channel Modal states
  const [pushModalProduct, setPushModalProduct] = useState<any | null>(null);
  const [pushingChannelId, setPushingChannelId] = useState<string | null>(null);
  const [selectedPushChannelIds, setSelectedPushChannelIds] = useState<string[]>([]);
  const [pushChannelMarkups, setPushChannelMarkups] = useState<Record<string, number>>({});
  const [customPushMarkupInputs, setCustomPushMarkupInputs] = useState<Record<string, string>>({});
  const [pushChannelConfigs, setPushChannelConfigs] = useState<
    Record<
      string,
      {
        costPrice: number;
        profit: number;
        basePrice: number;
        shippingCharge: number;
        markupPercent: number;
        customMarkup: string;
        vatEnabled: boolean;
        vatRate: number;
        isRetailOrProfitEdited: boolean;
      }
    >
  >({});
  const [confirmRepublishTarget, setConfirmRepublishTarget] = useState<{
    productId: string;
    productTitle: string;
    channelId: string;
    channelName: string;
    channelType: string;
  } | null>(null);
  const [pushChannelErrors, setPushChannelErrors] = useState<Record<string, string>>({});
  const [variationModalProduct, setVariationModalProduct] = useState<any | null>(null);
  const [linkModeMap, setLinkModeMap] = useState<Record<string, 'publish' | 'link'>>({});
  const [linkQueryMap, setLinkQueryMap] = useState<Record<string, string>>({});
  const [linkMaxQtyMap, setLinkMaxQtyMap] = useState<Record<string, string>>({});
  const [linkingChannelId, setLinkingChannelId] = useState<string | null>(null);

  // Fetch Canonical Products (or Store-Scoped Products when channelId is set)
  const { data: productResponse, isLoading } = useQuery({
    queryKey: ['canonical-products', channelId || 'ALL', search, page, pageSize, statusFilter, channelFilter],
    queryFn: async () => {
      let url = `/products?page=${page}&limit=${pageSize}`;
      if (channelId) url += `&channelConnectionId=${encodeURIComponent(channelId)}`;
      if (search) url += `&search=${encodeURIComponent(search)}`;
      if (statusFilter) url += `&status=${statusFilter}`;
      if (!channelId && channelFilter && channelFilter !== 'ALL') url += `&channelType=${channelFilter}`;
      const res: any = await api.get(url);
      return res;
    },
    refetchOnWindowFocus: 'always',
    staleTime: 0,
  });

  // Master Catalog products not yet published to this store
  const { data: unmappedMasterData, isLoading: loadingUnmappedMaster } = useQuery({
    queryKey: ['master-products-not-in-store', channelId, masterSearch],
    queryFn: async () => {
      let url = `/products?page=1&limit=50&channelConnectionId=${encodeURIComponent(channelId || '')}&unmappedForChannel=true`;
      if (masterSearch) url += `&search=${encodeURIComponent(masterSearch)}`;
      const res: any = await api.get(url);
      return res?.data || [];
    },
    enabled: Boolean(channelId && isPublishMasterModalOpen),
  });

  // Fetch Connected Channels
  const { data: channelsData } = useQuery({
    queryKey: ['channel-connections'],
    queryFn: async () => {
      const res: any = await api.get('/channels');
      return res.data || res;
    },
    refetchOnWindowFocus: 'always',
    staleTime: 0,
  });

  // Fetch Product Mappings
  const { data: mappingsData } = useQuery({
    queryKey: ['product-mappings', channelId || 'ALL'],
    queryFn: async () => {
      const qs = channelId ? `&channelConnectionId=${encodeURIComponent(channelId)}` : '';
      const res: any = await api.get(`/mappings?limit=1000${qs}`);
      return res.data || [];
    },
    refetchOnWindowFocus: 'always',
    staleTime: 0,
  });

  // Master cache & data invalidation across all related platform views
  const invalidateAllProductRelatedQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['canonical-products'] }),
      queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] }),
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-count'] }),
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-products'] }),
      queryClient.invalidateQueries({ queryKey: ['product-mappings'] }),
      queryClient.invalidateQueries({ queryKey: ['channel-connections'] }),
      queryClient.invalidateQueries({ queryKey: ['unmapped-mappings'] }),
      queryClient.invalidateQueries({ queryKey: ['unmapped-mappings-count'] }),
      queryClient.invalidateQueries({ queryKey: ['mapping-suggestions'] }),
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] }),
      queryClient.invalidateQueries({ queryKey: ['inventory-movements'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] }),
      queryClient.invalidateQueries({ queryKey: ['products-summary'] }),
      queryClient.invalidateQueries({ queryKey: ['pnl-products'] }),
      queryClient.invalidateQueries({ queryKey: ['pnl-summary'] }),
    ]);
  };

  const deleteMutation = useMutation({
    mutationFn: async ({ id, deleteFromStores }: { id: string; deleteFromStores: boolean }) => {
      setDeletingId(id);
      const res: any = await api.delete(`/products/${id}?deleteFromStores=${deleteFromStores}`, {
        data: { deleteFromStores },
      });
      return res.data;
    },
    onSuccess: async (data: any) => {
      await invalidateAllProductRelatedQueries();
      if (productToDelete) {
        setSelectedProductIds((prev) => prev.filter((id) => id !== productToDelete._id));
      }
      setProductToDelete(null);
      setDeletingId(null);
      setNotification({
        type: 'success',
        text:
          data?.data?.message ||
          data?.message ||
          'Product successfully unmapped from connected channels and deleted from platform!',
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setDeletingId(null);
      setNotification({
        type: 'error',
        text: err?.response?.data?.error?.message || err.message || 'Failed to unmap and delete product',
      });
      setTimeout(() => setNotification(null), 8000);
    },
  });

  // Granular single-channel unmap mutation (preserves canonical product on platform)
  const unmapSingleChannelMutation = useMutation({
    mutationFn: async ({
      productId,
      channelConnectionId,
      deleteFromStore,
    }: {
      productId: string;
      channelConnectionId: string;
      deleteFromStore: boolean;
    }) => {
      setUnmappingChannelId(channelConnectionId);
      const res: any = await api.post(`/products/${productId}/unmap-channel`, {
        channelConnectionId,
        deleteFromStore,
      });
      return res.data;
    },
    onSuccess: async (data: any) => {
      await invalidateAllProductRelatedQueries();
      setUnmappingChannelId(null);
      setNotification({
        type: 'success',
        text:
          data?.data?.message ||
          data?.message ||
          'Product unmapped from channel. Master product preserved on platform.',
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setUnmappingChannelId(null);
      setNotification({
        type: 'error',
        text:
          err?.response?.data?.error?.message ||
          err.message ||
          'Failed to unmap product from channel',
      });
      setTimeout(() => setNotification(null), 8000);
    },
  });

  // Master unmap from all channels mutation (preserves canonical product as 0 Mapped)
  const unmapAllChannelsMutation = useMutation({
    mutationFn: async ({
      productId,
      deleteFromStores,
    }: {
      productId: string;
      deleteFromStores: boolean;
    }) => {
      setIsUnmappingAll(true);
      const res: any = await api.post(`/products/${productId}/unmap-all-channels`, {
        deleteFromStores,
      });
      return res.data;
    },
    onSuccess: async (data: any) => {
      await invalidateAllProductRelatedQueries();
      setIsUnmappingAll(false);
      setNotification({
        type: 'success',
        text:
          data?.data?.message ||
          data?.message ||
          'Product unmapped from all channels. Master product preserved as 0 Mapped.',
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setIsUnmappingAll(false);
      setNotification({
        type: 'error',
        text:
          err?.response?.data?.error?.message ||
          err.message ||
          'Failed to unmap product from all channels',
      });
      setTimeout(() => setNotification(null), 8000);
    },
  });

  const bulkDeleteMutation = useMutation({
    mutationFn: async ({
      productIds,
      deleteFromStores,
    }: {
      productIds: string[];
      deleteFromStores: boolean;
    }) => {
      const res: any = await api.post('/products/bulk-delete', {
        productIds,
        deleteFromStores,
      });
      return res.data;
    },
    onSuccess: async (data: any) => {
      await invalidateAllProductRelatedQueries();
      setSelectedProductIds([]);
      setIsBulkDeleteModalOpen(false);
      setBulkDeleteConfirmationText('');
      setNotification({
        type: 'success',
        text:
          data?.data?.message ||
          data?.message ||
          'Selected products successfully deleted from connected stores and platform catalog!',
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setNotification({
        type: 'error',
        text:
          err?.response?.data?.error?.message ||
          err?.message ||
          'Failed to bulk delete selected products',
      });
      setTimeout(() => setNotification(null), 8000);
    },
  });

  // Push / Publish product to a specific connected channel
  const publishMutation = useMutation({
    mutationFn: async ({
      id,
      channelConnectionId,
      channelConnectionIds,
      channelMarkups,
      channelConfigs,
      forceRepublish = false,
    }: {
      id: string;
      channelConnectionId?: string;
      channelConnectionIds?: string[];
      channelMarkups?: Record<string, number>;
      channelConfigs?: Record<string, any>;
      forceRepublish?: boolean;
    }) => {
      setPublishingId(id);
      setPushingChannelId(channelConnectionId || (channelConnectionIds && channelConnectionIds.length > 0 ? 'bulk' : 'all'));
      setNotification(null);
      const res: any = await api.post(`/products/${id}/publish`, {
        channelConnectionId,
        channelConnectionIds,
        channelMarkups,
        channelConfigs,
        forceRepublish,
        shippingCharge: channelId ? (pushModalProduct?.shippingCharge || 0) : 0,
      });
      return res.data || res;
    },
    onSuccess: async (data: any, variables) => {
      setPublishingId(null);
      setPushingChannelId(null);
      await invalidateAllProductRelatedQueries();

      const info = data?.data || data;

      // If product is already mapped to this channel and not forceRepublish, ask user for confirmation
      if (info?.alreadyMapped && !variables.forceRepublish) {
        setConfirmRepublishTarget({
          productId: variables.id,
          productTitle: pushModalProduct?.title || 'Product',
          channelId: info.channelId || variables.channelConnectionId || '',
          channelName: info.channelName || 'Store',
          channelType: info.channelType || 'Sales Channel',
        });
        return;
      }

      setConfirmRepublishTarget(null);

      const results = Array.isArray(info?.results) ? info.results : [];
      const failedResults = results.filter((r: any) => r.status === 'FAILED');
      const succeededResults = results.filter((r: any) => r.status === 'SUCCESS');

      if (failedResults.length > 0) {
        const failedIds = new Set(failedResults.map((r: any) => String(r.channelId)));
        const succeededIds = new Set(succeededResults.map((r: any) => String(r.channelId)));
        const nextErrors: Record<string, string> = {};
        let anyReconnectNeeded = false;
        const formattedFailures = failedResults.map((r: any) => {
          const formatted = formatChannelSyncError(r.error || 'Publishing failed');
          if (formatted.needsChannelReconnect) anyReconnectNeeded = true;
          nextErrors[String(r.channelId)] = formatted.text;
          return `${r.channelName}: ${formatted.text}`;
        });

        setPushChannelErrors(nextErrors);
        setSelectedPushChannelIds((prev) =>
          prev.filter((chId) => !succeededIds.has(String(chId)) && (failedIds.has(String(chId)) || !results.length))
        );

        const text =
          succeededResults.length > 0
            ? `Pushed to ${succeededResults.map((r: any) => r.channelName).join(', ')}, but failed on ${formattedFailures.join(' | ')}`
            : formattedFailures.join(' | ');

        setNotification({
          type: succeededResults.length > 0 ? 'warning' : 'error',
          text,
          ...(anyReconnectNeeded
            ? { actionHref: '/channels', actionLabel: 'Open Channel Integrations' }
            : {}),
        });
        setTimeout(() => setNotification(null), 15000);
        return;
      }

      setPushChannelErrors({});
      setPushModalProduct(null);
      setNotification({
        type: 'success',
        text: info?.message || `Successfully pushed and synchronized product to sales channels!`,
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setPublishingId(null);
      setPushingChannelId(null);
      setIsPublishMasterModalOpen(false);
      const raw = err?.response?.data?.error?.message || err.message || 'Failed to publish product to sales channel';
      const formatted = formatChannelSyncError(raw);
      const errResults = Array.isArray(err?.response?.data?.data?.results)
        ? err.response.data.data.results.filter((r: any) => r.status === 'FAILED')
        : [];
      if (errResults.length > 0) {
        const nextErrors: Record<string, string> = {};
        for (const r of errResults) {
          nextErrors[String(r.channelId)] = formatChannelSyncError(r.error || raw).text;
        }
        setPushChannelErrors(nextErrors);
      }
      setNotification({
        type: 'error',
        text: formatted.text,
        ...(formatted.needsChannelReconnect
          ? { actionHref: '/channels', actionLabel: 'Open Channel Integrations' }
          : {}),
      });
      setTimeout(() => setNotification(null), 15000);
    },
  });

  const linkChannelMutation = useMutation({
    mutationFn: async ({
      productId,
      channelConnectionId,
      externalListingId,
      sku,
      markupPercent,
      shippingCharge,
      maxDisplayQty,
    }: {
      productId: string;
      channelConnectionId: string;
      externalListingId?: string;
      sku?: string;
      markupPercent?: number;
      shippingCharge?: number;
      maxDisplayQty?: number | null;
    }) => {
      setLinkingChannelId(channelConnectionId);
      const res: any = await api.post(`/products/${productId}/link-channel`, {
        channelConnectionId,
        ...(externalListingId ? { externalListingId } : {}),
        ...(sku ? { sku } : {}),
        ...(markupPercent !== undefined ? { markupPercent } : {}),
        ...(shippingCharge !== undefined ? { shippingCharge } : {}),
        ...(maxDisplayQty !== undefined ? { maxDisplayQty } : {}),
      });
      return res;
    },
    onSuccess: async (res: any) => {
      setLinkingChannelId(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['canonical-products'] }),
        queryClient.invalidateQueries({ queryKey: ['product-mappings'] }),
        queryClient.invalidateQueries({ queryKey: ['inventory-items'] }),
        queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] }),
        queryClient.invalidateQueries({ queryKey: ['channel-connections'] }),
        queryClient.invalidateQueries({ queryKey: ['master-products-not-in-store'] }),
      ]);
      setPushChannelErrors({});
      setPushModalProduct(null);
      setNotification({
        type: 'success',
        text: res?.message || 'Linked Master Product to existing eBay listing without creating a duplicate.',
      });
      setTimeout(() => setNotification(null), 9000);
    },
    onError: (err: any) => {
      const targetCh = linkingChannelId;
      setLinkingChannelId(null);
      const raw = err?.response?.data?.error?.message || err.message || 'Failed to link existing eBay listing';
      const formatted = formatChannelSyncError(raw);
      if (targetCh) {
        setPushChannelErrors((prev) => ({ ...prev, [targetCh]: formatted.text }));
      }
      setNotification({
        type: 'error',
        text: formatted.text,
      });
      setTimeout(() => setNotification(null), 12000);
    },
  });

  // Import products from a specific channel into Master Catalog
  const importToCanonicalMutation = useMutation({
    mutationFn: async ({
      channelConnectionId,
      forceReimport = false,
    }: {
      channelConnectionId?: string;
      forceReimport?: boolean;
    }) => {
      setIsImporting(true);
      setImportingChannelId(channelConnectionId || 'all');
      setNotification(null);
      const res: any = await api.post('/sync/import-to-canonical', {
        channelConnectionId,
        forceReimport,
      });
      return res.data || res;
    },
    onSuccess: async (data: any, variables) => {
      setIsImporting(false);
      setImportingChannelId(null);
      await invalidateAllProductRelatedQueries();

      const info = data?.data || data;

      // If products already imported and user didn't force reimport, prompt for confirmation
      if (info?.alreadyImported && !variables.forceReimport) {
        const found = (channelsData || []).find(
          (c: any) => (c._id?._id || c._id?.id || c._id) === variables.channelConnectionId
        );
        setConfirmReimportChannel({
          id: variables.channelConnectionId || '',
          name: found?.name || info.channelName || 'Store',
          channelType: found?.channelType || info.channelType || 'Sales Channel',
          count: info.alreadyImportedCount || 0,
        });
        return;
      }

      setConfirmReimportChannel(null);
      setIsImportModalOpen(false);
      setNotification({
        type: 'success',
        text:
          info?.message ||
          (variables.forceReimport
            ? 'Successfully re-synchronized and refreshed products!'
            : 'Successfully imported products!'),
      });
      setTimeout(() => setNotification(null), 8000);
    },
    onError: (err: any) => {
      setIsImporting(false);
      setImportingChannelId(null);
      const raw = err?.response?.data?.error?.message || err.message || 'Failed to import products from channel';
      const formatted = formatChannelSyncError(raw);
      setNotification({
        type: 'error',
        text: formatted.text,
        ...(formatted.needsChannelReconnect
          ? { actionHref: '/channels', actionLabel: 'Open Channel Integrations' }
          : {}),
      });
      setTimeout(() => setNotification(null), 12000);
    },
  });

  const products = productResponse?.data || [];
  const pagination = productResponse?.pagination;

  React.useEffect(() => {
    if (pagination?.totalPages && page > pagination.totalPages) {
      setPage(Math.max(1, pagination.totalPages));
    }
  }, [pagination?.totalPages, page]);
  const allActiveChannels = (channelsData || []).filter((c: any) => c.status === 'ACTIVE');
  const activeChannels = channelId
    ? allActiveChannels.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId))
    : allActiveChannels;

  // Multi-select helpers
  const visibleProductIds = products.map((p: any) => p._id);
  const isAllSelected =
    visibleProductIds.length > 0 &&
    visibleProductIds.every((id: string) => selectedProductIds.includes(id));
  const isSomeSelected =
    visibleProductIds.some((id: string) => selectedProductIds.includes(id)) && !isAllSelected;

  const handleToggleSelectAll = () => {
    if (isAllSelected) {
      setSelectedProductIds((prev) => prev.filter((id) => !visibleProductIds.includes(id)));
    } else {
      setSelectedProductIds((prev) => Array.from(new Set([...prev, ...visibleProductIds])));
    }
  };

  const handleToggleSelectProduct = (id: string) => {
    setSelectedProductIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  // Helper to get mappings for a specific product and channel
  const getProductMappingsForChannel = (productId: string, channelId: string) => {
    return (mappingsData || []).filter((m: any) => {
      const prodId = m.canonicalProductId?._id || m.canonicalProductId;
      const chId = m.channelConnectionId?._id || m.channelConnectionId;
      return String(prodId) === String(productId) && String(chId) === String(channelId);
    });
  };

  // Helper to check whether a product is already synced/mapped to a specific store
  const isChannelAlreadySynced = (prod: any, chId: string) => {
    if (!prod || !chId) return false;
    const channelMappings = getProductMappingsForChannel(prod._id, chId);
    const hasDetail = (prod.channelDetails || []).some(
      (d: any) => String(d.channelConnectionId) === String(chId)
    );
    return channelMappings.length > 0 || hasDetail;
  };

  // Helper to get all mappings for a product
  const getProductMappings = (productId: string) => {
    return (mappingsData || []).filter((m: any) => {
      const prodId = m.canonicalProductId?._id || m.canonicalProductId;
      return String(prodId) === String(productId);
    });
  };

  const getChannelBadge = (type: string) => {
    switch (type?.toUpperCase()) {
      case 'SHOPIFY':
        return {
          label: 'Shopify',
          icon: '🛍️',
          bg: 'bg-emerald-950/80 text-emerald-400 border-emerald-800/80',
          borderActive: 'border-emerald-500 bg-emerald-950/20 shadow-emerald-500/10',
          defaultFee: 5,
        };
      case 'EBAY':
        return {
          label: 'eBay',
          icon: '🏷️',
          bg: 'bg-amber-950/80 text-amber-400 border-amber-800/80',
          borderActive: 'border-amber-500 bg-amber-950/20 shadow-amber-500/10',
          defaultFee: 15,
        };
      case 'AMAZON':
        return {
          label: 'Amazon',
          icon: '📦',
          bg: 'bg-yellow-950/80 text-yellow-400 border-yellow-800/80',
          borderActive: 'border-yellow-500 bg-yellow-950/20 shadow-yellow-500/10',
          defaultFee: 15,
        };
      default:
        return {
          label: 'Custom Store',
          icon: '🌐',
          bg: 'bg-purple-950/80 text-purple-400 border-purple-800/80',
          borderActive: 'border-purple-500 bg-purple-950/20 shadow-purple-500/10',
          defaultFee: 10,
        };
    }
  };

  const buildPushConfigForChannel = (channel: any, prod: any) => {
    const chId = String(channel._id?._id || channel._id?.id || channel._id);
    const badge = getChannelBadge(channel.channelType);
    const chDetail = (prod?.channelDetails || []).find(
      (d: any) => String(d.channelConnectionId) === chId
    );
    const rawProdCost =
      typeof prod?.defaultCostPrice === 'number' && !isNaN(prod.defaultCostPrice) && prod.defaultCostPrice > 0
        ? prod.defaultCostPrice
        : (prod?.variants?.[0]?.costPrice ?? 0);
    const rawProdRetail =
      typeof prod?.defaultRetailPrice === 'number' && !isNaN(prod.defaultRetailPrice) && prod.defaultRetailPrice > 0
        ? prod.defaultRetailPrice
        : (prod?.variants?.[0]?.retailPrice ?? 0);
    const rawProdProfit =
      typeof prod?.defaultProfit === 'number' && !isNaN(prod.defaultProfit)
        ? prod.defaultProfit
        : prod?.variants?.[0]?.profit;
    const {
      costPrice: prodCost,
      profit: prodProfit,
      retailPrice: prodRetail,
    } = resolveBaseCostAndProfit({
      costPrice: rawProdCost,
      profit: rawProdProfit,
      retailPrice: rawProdRetail,
    });
    const prodShipping =
      typeof prod?.shippingCharge === 'number' && !isNaN(prod.shippingCharge)
        ? prod.shippingCharge
        : (prod?.variants?.[0]?.shippingCharge ?? 0);
    const prodVatEnabled = Boolean(prod?.vatEnabled ?? prod?.variants?.[0]?.vatEnabled);
    const prodVatRate = prodVatEnabled
      ? (typeof prod?.vatRate === 'number' && prod.vatRate > 0
        ? prod.vatRate
        : (prod?.variants?.[0]?.vatRate ?? 20))
      : (typeof prod?.vatRate === 'number' && prod.vatRate > 0 ? prod.vatRate : 20);

    const isSyncedChannel = isChannelAlreadySynced(prod, chId);
    const fallbackMapping = getProductMappingsForChannel(prod._id, chId)[0];
    const resolvedChannelBase = chDetail
      ? resolveBaseCostAndProfit({
          costPrice: typeof chDetail.previousCostPrice === 'number' ? chDetail.previousCostPrice : prodCost,
          profit: typeof chDetail.previousProfit === 'number' ? chDetail.previousProfit : prodProfit,
          retailPrice: typeof chDetail.previousBasePrice === 'number' ? chDetail.previousBasePrice : prodRetail,
        })
      : { costPrice: prodCost, profit: prodProfit, retailPrice: prodRetail };
    const costPrice = roundTo2(resolvedChannelBase.costPrice);
    const profit = roundTo2(resolvedChannelBase.profit);
    const basePrice = roundTo2(resolvedChannelBase.retailPrice);
    // On Main Dashboard / Master Products page (!channelId), unsynced stores default shipping to 0 until pushed
    const shippingCharge = roundTo2(
      isSyncedChannel && typeof chDetail?.previousShippingCharge === 'number'
        ? chDetail.previousShippingCharge
        : (!channelId && !isSyncedChannel ? 0 : prodShipping)
    );
    const markupPercent = roundTo2(
      isSyncedChannel && typeof chDetail?.previousMarkupPercent === 'number'
        ? chDetail.previousMarkupPercent
        : (fallbackMapping?.priceModifier?.type === 'PERCENTAGE' && typeof fallbackMapping.priceModifier.value === 'number'
          ? fallbackMapping.priceModifier.value
          : badge.defaultFee)
    );
    const customMarkup = [0, 5, 10, 12, 15].includes(markupPercent) ? '' : String(markupPercent);
    // Both /products and /stores/[channelId]/products preserve exact historical pushed VAT on already-synced stores
    const vatEnabled =
      isSyncedChannel && typeof chDetail?.previousVatEnabled === 'boolean'
        ? chDetail.previousVatEnabled
        : Boolean(channel.vatEnabled ?? channel.config?.vatEnabled ?? chDetail?.storeVatEnabled);
    const vatRate = vatEnabled
      ? (isSyncedChannel && typeof chDetail?.previousVatRate === 'number'
          ? chDetail.previousVatRate
          : Number(channel.vatRate ?? channel.config?.vatRate ?? chDetail?.storeVatRate ?? 0))
      : 0;

    return {
      costPrice,
      profit,
      basePrice,
      shippingCharge,
      markupPercent,
      customMarkup,
      vatEnabled,
      vatRate,
      isRetailOrProfitEdited: false,
    };
  };

  const buildPublishPayloadOverrides = (targetIds: string[]) => {
    const configsPayload: Record<string, any> = {};
    const markupsPayload: Record<string, number> = {};
    const isSingleVariant = !pushModalProduct?.variants || pushModalProduct.variants.length <= 1;

    for (const targetId of targetIds) {
      const conf = pushChannelConfigs[targetId];
      if (!conf) continue;
      markupsPayload[targetId] = conf.markupPercent;
      configsPayload[targetId] = {
        shippingCharge: Number(conf.shippingCharge) || 0,
        markupPercent: Number(conf.markupPercent) || 0,
        vatEnabled: Boolean(conf.vatEnabled),
        vatRate: conf.vatEnabled ? (Number(conf.vatRate) || 0) : 0,
        ...(isSingleVariant || conf.isRetailOrProfitEdited
          ? {
              costPrice: Number(conf.costPrice) || 0,
              profit: Number(conf.profit) || 0,
              retailPrice: Number(conf.basePrice) || 0,
            }
          : {}),
      };
    }

    return { markupsPayload, configsPayload };
  };

  const openPushModal = (prod: any) => {
    setPushChannelErrors({});
    setLinkModeMap({});
    setLinkQueryMap({});
    setLinkMaxQtyMap({});
    setLinkingChannelId(null);
    setPushModalProduct(prod);
    const modalChannels = channelId
      ? activeChannels.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId))
      : activeChannels;
    const unsyncedChannelIds = modalChannels
      .map((c: any) => String(c._id?._id || c._id?.id || c._id))
      .filter((chId: string) => !isChannelAlreadySynced(prod, chId));
    setSelectedPushChannelIds(unsyncedChannelIds);

    const initialMarkups: Record<string, number> = {};
    const initialCustomInputs: Record<string, string> = {};
    const initialConfigs: Record<string, any> = {};
    for (const c of modalChannels) {
      const chId = String(c._id?._id || c._id?.id || c._id);
      const conf = buildPushConfigForChannel(c, prod);
      initialConfigs[chId] = conf;
      initialMarkups[chId] = conf.markupPercent;
      if (conf.customMarkup) {
        initialCustomInputs[chId] = conf.customMarkup;
      }
    }
    setPushChannelConfigs(initialConfigs);
    setPushChannelMarkups(initialMarkups);
    setCustomPushMarkupInputs(initialCustomInputs);

    // Refresh latest backend product/mapping snapshots immediately when opening modal
    void queryClient.invalidateQueries({ queryKey: ['canonical-products'] });
    void queryClient.invalidateQueries({ queryKey: ['product-mappings'] });
    void queryClient.invalidateQueries({ queryKey: ['channel-connections'] });
  };

  React.useEffect(() => {
    if (!pushModalProduct) return;
    const latestProd = products.find((p: any) => String(p._id) === String(pushModalProduct._id));
    if (!latestProd) return;

    if (latestProd !== pushModalProduct) {
      setPushModalProduct(latestProd);
    }

    const modalChannels = channelId
      ? activeChannels.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId))
      : activeChannels;

    const syncedFreshByChannel: Record<string, ReturnType<typeof buildPushConfigForChannel>> = {};
    for (const c of modalChannels) {
      const chId = String(c._id?._id || c._id?.id || c._id);
      if (isChannelAlreadySynced(latestProd, chId)) {
        syncedFreshByChannel[chId] = buildPushConfigForChannel(c, latestProd);
      }
    }
    const syncedEntries = Object.entries(syncedFreshByChannel);
    if (syncedEntries.length === 0) return;

    setPushChannelConfigs((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [chId, freshConf] of syncedEntries) {
        const cur = prev[chId];
        if (
          !cur ||
          cur.costPrice !== freshConf.costPrice ||
          cur.profit !== freshConf.profit ||
          cur.basePrice !== freshConf.basePrice ||
          cur.shippingCharge !== freshConf.shippingCharge ||
          cur.markupPercent !== freshConf.markupPercent ||
          cur.vatEnabled !== freshConf.vatEnabled ||
          cur.vatRate !== freshConf.vatRate
        ) {
          next[chId] = freshConf;
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    setPushChannelMarkups((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [chId, freshConf] of syncedEntries) {
        if (prev[chId] !== freshConf.markupPercent) {
          next[chId] = freshConf.markupPercent;
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    setCustomPushMarkupInputs((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [chId, freshConf] of syncedEntries) {
        if ((prev[chId] ?? '') !== freshConf.customMarkup) {
          next[chId] = freshConf.customMarkup;
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    setSelectedPushChannelIds((prev) => {
      const filtered = prev.filter((id) => !syncedFreshByChannel[id]);
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [pushModalProduct?._id, productResponse, mappingsData, channelsData, channelId]);

  const togglePushChannelSelection = (chId: string) => {
    if (channelId) return;
    if (pushModalProduct && isChannelAlreadySynced(pushModalProduct, chId)) return;
    setSelectedPushChannelIds((prev) =>
      prev.includes(chId) ? prev.filter((id) => id !== chId) : [...prev, chId]
    );
  };

  const selectAllPushChannels = () => {
    if (!pushModalProduct) return;
    const modalChannels = channelId
      ? activeChannels.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId))
      : activeChannels;
    const unsyncedIds = modalChannels
      .map((c: any) => String(c._id?._id || c._id?.id || c._id))
      .filter((id: string) => !isChannelAlreadySynced(pushModalProduct, id));
    setSelectedPushChannelIds(unsyncedIds);
  };

  const deselectAllPushChannels = () => {
    setSelectedPushChannelIds([]);
  };

  const handleExportCsv = async () => {
    setIsExporting(true);
    try {
      const res: any = await api.get('/csv/export', {
        responseType: 'blob',
      });

      const blob = res instanceof Blob
        ? res
        : new Blob([res], { type: 'text/csv;charset=utf-8;' });

      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `canonical-products-export-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);

      setIsExportModalOpen(false);
      setNotification({
        type: 'success',
        text: 'Products catalog exported to CSV successfully!',
      });
      setTimeout(() => setNotification(null), 6000);
    } catch (err: any) {
      setNotification({
        type: 'error',
        text: err?.message || 'Failed to export products to CSV',
      });
      setTimeout(() => setNotification(null), 6000);
    } finally {
      setIsExporting(false);
    }
  };

  const handleQuickSyncFromStores = async () => {
    setIsQuickSyncing(true);
    setNotification(null);
    try {
      const payload: any = { jobType: 'CATALOG_IMPORT' };
      if (channelId) {
        payload.channelConnectionId = channelId;
      }
      const res: any = await api.post('/sync/trigger', payload);
      await queryClient.invalidateQueries({ queryKey: ['canonical-products'] });
      await queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] });
      await queryClient.invalidateQueries({ queryKey: ['zero-mapped-count'] });
      await queryClient.invalidateQueries({ queryKey: ['product-mappings'] });
      await queryClient.invalidateQueries({ queryKey: ['channel-connections'] });
      setNotification({
        type: 'success',
        text: res?.data?.message || res?.message || 'Successfully synchronized latest product details and stock from connected stores!',
      });
      setTimeout(() => setNotification(null), 6000);
    } catch (err: any) {
      setNotification({
        type: 'error',
        text: err?.message || 'Failed to sync from stores',
      });
      setTimeout(() => setNotification(null), 6000);
    } finally {
      setIsQuickSyncing(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-white">
              {channelId ? 'Store Products' : 'Canonical Catalog'}
            </h1>
            {pagination?.total !== undefined && (
              <span className="bg-slate-800 border border-slate-700 text-slate-300 text-xs font-bold px-2.5 py-0.5 rounded-full">
                {pagination.total} {channelId ? 'Store Products' : 'Master Products'}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-1">
            {channelId
              ? 'Products imported from or published to this specific store'
              : 'Internal master catalog synchronized across Shopify, eBay, and external storefronts'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Button 1: 0-Mapped Products (Global Only) */}
          {!channelId && (
            <button
              type="button"
              onClick={() => {
                setZeroMappedInitialFilter('zero_only');
                setIsZeroMappedModalOpen(true);
              }}
              className={`flex items-center gap-2 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg transition cursor-pointer ${
                zeroMappedCount > 0
                  ? 'bg-gradient-to-r from-red-600 to-amber-600 hover:from-red-500 hover:to-amber-500 shadow-red-600/20 animate-pulse'
                  : 'bg-gradient-to-r from-slate-800 to-slate-700 hover:from-slate-700 hover:to-slate-600 border border-slate-700 text-slate-300'
              }`}
              title="View products with strictly 0 channel mappings across all stores"
            >
              <Unlink className="w-3.5 h-3.5 text-slate-400" />
              <span>0-Mapped Products</span>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                  zeroMappedCount > 0
                    ? 'bg-red-950 text-red-300 border-red-700'
                    : 'bg-slate-900 text-slate-400 border-slate-700'
                }`}
              >
                {zeroMappedCount}
              </span>
            </button>
          )}

          {/* Button 2: Missing Channels (Global Only) */}
          {!channelId && incompleteMappedCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setZeroMappedInitialFilter('all');
                setIsZeroMappedModalOpen(true);
              }}
              className="flex items-center gap-2 bg-gradient-to-r from-amber-600 to-amber-500 hover:from-amber-500 hover:to-amber-400 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg shadow-amber-600/20 transition cursor-pointer"
              title={`${incompleteMappedCount} products are on some channels but missing others (e.g. missing eBay). Click to publish.`}
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>Missing Channels</span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-950/90 text-amber-300 border border-amber-800/80">
                {incompleteMappedCount}
              </span>
            </button>
          )}

          {/* Quick Sync Inbound */}
          <button
            onClick={handleQuickSyncFromStores}
            disabled={isQuickSyncing}
            className="flex items-center gap-2 bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg shadow-blue-600/20 transition disabled:opacity-50 cursor-pointer"
            title="Fetch and synchronize latest updates, title changes, and stock"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isQuickSyncing ? 'animate-spin' : ''}`} />
            <span>{isQuickSyncing ? 'Syncing...' : channelId ? 'Sync Store' : 'Sync from Stores'}</span>
          </button>

          {/* Import Action */}
          {channelId ? (
            <>
              <button
                onClick={() =>
                  importToCanonicalMutation.mutate({
                    channelConnectionId: channelId,
                    forceReimport: false,
                  })
                }
                disabled={isImporting}
                className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg shadow-emerald-600/20 transition disabled:opacity-50 cursor-pointer"
                title="Import products from this store"
              >
                <ArrowDownToLine className={`w-3.5 h-3.5 ${isImporting ? 'animate-bounce' : ''}`} />
                <span>{isImporting ? 'Importing...' : 'Import from Store'}</span>
              </button>

              <button
                type="button"
                onClick={() => setIsPublishMasterModalOpen(true)}
                className="flex items-center gap-2 bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg shadow-purple-600/20 transition cursor-pointer"
                title="Publish an existing Master Catalog product to this store"
              >
                <UploadCloud className="w-3.5 h-3.5" />
                <span>Publish from Master</span>
              </button>
            </>
          ) : (
            <button
              onClick={() => setIsImportModalOpen(true)}
              className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl shadow-lg shadow-emerald-600/20 transition cursor-pointer"
              title="Import product listings from connected channels (Shopify, eBay, Custom)"
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              <span>Import from Channels</span>
            </button>
          )}

          {!channelId && (
            <button
              type="button"
              onClick={() => setIsExportModalOpen(true)}
              className="flex items-center gap-2 bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold px-3.5 py-2.5 rounded-xl border border-slate-700 transition cursor-pointer"
              title="Export master products and inventory to CSV"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          )}

          <Link
            href={channelId ? `/stores/${channelId}/products/new` : '/products/new'}
            className="flex items-center gap-2 bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-lg shadow-brand-600/30 transition"
          >
            <Plus className="w-4 h-4" />
            <span>{channelId ? 'Add Store Product' : 'Create Product'}</span>
          </Link>
        </div>
      </div>

      {/* Catalog & Multi-Store Channel Distribution Overview Bar (Global View Only) */}
      {!channelId && (
      <>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        {/* Total Master Products Card */}
        <div
          onClick={() => handleSelectChannelFilter('ALL')}
          className={`border rounded-2xl p-4 shadow-lg flex items-center justify-between cursor-pointer transition select-none ${
            channelFilter === 'ALL'
              ? 'bg-slate-800/90 border-brand-500 ring-2 ring-brand-500/30'
              : 'bg-slate-900 border-slate-800 hover:border-slate-700 hover:bg-slate-850'
          }`}
          title="Click to view all master products"
        >
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] text-slate-400 uppercase font-bold tracking-wider block">
                Total Master Products
              </span>
              {channelFilter === 'ALL' && (
                <span className="text-[9px] bg-brand-900/90 text-brand-300 border border-brand-700/80 px-1.5 py-0.5 rounded font-semibold">
                  Active
                </span>
              )}
            </div>
            <div className="text-xl font-extrabold text-white mt-0.5">
              {summary?.totalMasterProducts ?? pagination?.total ?? 0}
            </div>
            <div className="text-[11px] text-purple-400 font-medium mt-0.5">
              {summary?.totalVariants ?? 0} SKUs / Variants in Catalog
            </div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-purple-950/60 border border-purple-800/80 flex items-center justify-center text-purple-400">
            <Package className="w-5 h-5" />
          </div>
        </div>

        {/* Shopify Storefront Products */}
        <div
          onClick={() => handleSelectChannelFilter('SHOPIFY')}
          className={`border rounded-2xl p-4 shadow-lg flex items-center justify-between cursor-pointer transition select-none ${
            channelFilter === 'SHOPIFY'
              ? 'bg-emerald-950/40 border-emerald-500 ring-2 ring-emerald-500/30'
              : 'bg-slate-900 border-slate-800 hover:border-emerald-800/80 hover:bg-slate-850'
          }`}
          title="Click to see all Shopify products"
        >
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] text-emerald-400 uppercase font-bold tracking-wider">
                Shopify Products
              </span>
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
              {channelFilter === 'SHOPIFY' && (
                <span className="text-[9px] bg-emerald-900 text-emerald-300 border border-emerald-700 px-1.5 py-0.5 rounded font-semibold">
                  Filtered
                </span>
              )}
            </div>
            <div className="text-xl font-extrabold text-emerald-400 mt-0.5">
              {summary?.shopify?.storeProductsCount ?? summary?.shopify?.productsCount ?? 0}{' '}
              <span className="text-xs font-normal text-slate-400">
                {(summary?.shopify?.storeProductsCount ?? summary?.shopify?.productsCount ?? 0) === 1
                  ? 'store product'
                  : 'store products'}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              <strong className="text-slate-200">
                {summary?.shopify?.mappedCanonicalCount ?? summary?.shopify?.mappedCount ?? 0} /{' '}
                {summary?.shopify?.listingsCount ?? 0}
              </strong>{' '}
              Listings Mapped ({summary?.shopify?.mappedPercentage ?? 0}%)
            </div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-emerald-950/60 border border-emerald-800/80 flex items-center justify-center text-emerald-400">
            <ShoppingBag className="w-5 h-5" />
          </div>
        </div>

        {/* eBay Storefront Products */}
        <div
          onClick={() => handleSelectChannelFilter('EBAY')}
          className={`border rounded-2xl p-4 shadow-lg flex items-center justify-between cursor-pointer transition select-none ${
            channelFilter === 'EBAY'
              ? 'bg-amber-950/40 border-amber-500 ring-2 ring-amber-500/30'
              : 'bg-slate-900 border-slate-800 hover:border-amber-800/80 hover:bg-slate-850'
          }`}
          title="Click to see all eBay products"
        >
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] text-amber-400 uppercase font-bold tracking-wider">
                eBay Products
              </span>
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
              {channelFilter === 'EBAY' && (
                <span className="text-[9px] bg-amber-900 text-amber-300 border border-amber-700 px-1.5 py-0.5 rounded font-semibold">
                  Filtered
                </span>
              )}
            </div>
            <div className="text-xl font-extrabold text-amber-400 mt-0.5">
              {summary?.ebay?.storeProductsCount ?? summary?.ebay?.productsCount ?? 0}{' '}
              <span className="text-xs font-normal text-slate-400">
                {(summary?.ebay?.storeProductsCount ?? summary?.ebay?.productsCount ?? 0) === 1
                  ? 'store product'
                  : 'store products'}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              <strong className="text-slate-200">
                {summary?.ebay?.mappedCanonicalCount ?? summary?.ebay?.mappedCount ?? 0} /{' '}
                {summary?.ebay?.listingsCount ?? 0}
              </strong>{' '}
              Listings Mapped ({summary?.ebay?.mappedPercentage ?? 0}%)
            </div>
          </div>
          <div className="w-10 h-10 rounded-xl bg-amber-950/60 border border-amber-800/80 flex items-center justify-center text-amber-400">
            <Tag className="w-5 h-5" />
          </div>
        </div>

        {/* 0-Mapped & Channel Gap Card */}
        <div
          onClick={() => handleSelectChannelFilter('ZERO_MAPPED')}
          className={`border rounded-2xl p-4 shadow-lg flex items-center justify-between cursor-pointer transition select-none ${
            channelFilter === 'ZERO_MAPPED'
              ? 'bg-red-950/50 border-red-500 ring-2 ring-red-500/30'
              : zeroMappedCount > 0
              ? 'bg-red-950/30 border-red-800/80 hover:bg-red-950/50'
              : incompleteMappedCount > 0
              ? 'bg-amber-950/20 border-amber-800/60 hover:bg-amber-950/40'
              : 'bg-slate-900 border-slate-800 hover:border-slate-700'
          }`}
          title="Click to view all 0-mapped products"
        >
          <div>
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] uppercase font-bold tracking-wider block text-slate-400">
                {zeroMappedCount > 0
                  ? '0-Mapped Products'
                  : incompleteMappedCount > 0
                  ? 'Channel Coverage Gap'
                  : 'Catalog Status'}
              </span>
              {channelFilter === 'ZERO_MAPPED' && (
                <span className="text-[9px] bg-red-900 text-red-300 border border-red-700 px-1.5 py-0.5 rounded font-semibold">
                  Filtered
                </span>
              )}
            </div>
            <div className="text-xl font-extrabold mt-0.5 flex items-center gap-2">
              {zeroMappedCount > 0 ? (
                <span className="text-red-400">{zeroMappedCount} 0-Mapped</span>
              ) : incompleteMappedCount > 0 ? (
                <span className="text-amber-400">{incompleteMappedCount} Missing Channel</span>
              ) : (
                <span className="text-emerald-400">100% Fully Mapped</span>
              )}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-1.5">
              {zeroMappedCount === 0 && incompleteMappedCount === 0 ? (
                <span className="text-emerald-400 font-semibold flex items-center gap-1">
                  <Check className="w-3 h-3" />
                  <span>All products mapped to all stores</span>
                </span>
              ) : zeroMappedCount === 0 ? (
                <span className="text-emerald-400 font-semibold flex items-center gap-1">
                  <Check className="w-3 h-3" />
                  <span>All products mapped ({incompleteMappedCount} missing eBay)</span>
                </span>
              ) : (
                <span className="text-red-400 font-semibold">
                  {zeroMappedCount} added on platform, not on store
                </span>
              )}
            </div>
          </div>
          <div
            className={`w-10 h-10 rounded-xl border flex items-center justify-center ${
              channelFilter === 'ZERO_MAPPED'
                ? 'bg-red-900 border-red-500 text-white'
                : zeroMappedCount > 0
                ? 'bg-red-950/60 border-red-800 text-red-400'
                : incompleteMappedCount > 0
                ? 'bg-amber-950/60 border-amber-800 text-amber-400'
                : 'bg-slate-800 border-slate-700 text-slate-400'
            }`}
          >
            {zeroMappedCount > 0 ? (
              <Unlink className="w-5 h-5" />
            ) : incompleteMappedCount > 0 ? (
              <Share2 className="w-5 h-5" />
            ) : (
              <Check className="w-5 h-5" />
            )}
          </div>
        </div>
      </div>

      {/* Dedicated Channel Filter Buttons Row */}
      <div className="bg-slate-900/80 border border-slate-800/90 rounded-2xl p-3 flex flex-wrap items-center justify-between gap-2.5 shadow-lg">
        <div className="flex flex-wrap items-center gap-2">
          {/* All Master Products Button */}
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('ALL')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
              channelFilter === 'ALL'
                ? 'bg-brand-600 text-white border-brand-500 shadow-md shadow-brand-600/30'
                : 'bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white border-slate-700'
            }`}
          >
            <Package className="w-3.5 h-3.5" />
            <span>All Products</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] ${
                channelFilter === 'ALL'
                  ? 'bg-brand-700 text-white'
                  : 'bg-slate-800 text-slate-400 border border-slate-700'
              }`}
            >
              {summary?.totalMasterProducts ?? pagination?.total ?? 0}
            </span>
          </button>

          {/* See Shopify All Products Button */}
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('SHOPIFY')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
              channelFilter === 'SHOPIFY'
                ? 'bg-emerald-600 text-white border-emerald-500 shadow-md shadow-emerald-600/30 ring-2 ring-emerald-500/20'
                : 'bg-slate-900 hover:bg-emerald-950/40 text-emerald-400 border-slate-700 hover:border-emerald-800/80'
            }`}
          >
            <ShoppingBag className="w-3.5 h-3.5" />
            <span>See Shopify All Products</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                channelFilter === 'SHOPIFY'
                  ? 'bg-emerald-800 text-white'
                  : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
              }`}
            >
              {summary?.shopify?.mappedCanonicalCount ?? summary?.shopify?.mappedCount ?? 0}
            </span>
          </button>

          {/* See eBay All Products Button */}
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('EBAY')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
              channelFilter === 'EBAY'
                ? 'bg-amber-600 text-white border-amber-500 shadow-md shadow-amber-600/30 ring-2 ring-amber-500/20'
                : 'bg-slate-900 hover:bg-amber-950/40 text-amber-400 border-slate-700 hover:border-amber-800/80'
            }`}
          >
            <Tag className="w-3.5 h-3.5" />
            <span>See eBay All Products</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                channelFilter === 'EBAY'
                  ? 'bg-amber-800 text-white'
                  : 'bg-amber-950 text-amber-300 border border-amber-800'
              }`}
            >
              {summary?.ebay?.mappedCanonicalCount ?? summary?.ebay?.mappedCount ?? 0}
            </span>
          </button>

          {/* See Custom Website All Products Button */}
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('CUSTOM_STORE')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
              channelFilter === 'CUSTOM_STORE'
                ? 'bg-purple-600 text-white border-purple-500 shadow-md shadow-purple-600/30 ring-2 ring-purple-500/20'
                : 'bg-slate-900 hover:bg-purple-950/40 text-purple-400 border-slate-700 hover:border-purple-800/80'
            }`}
          >
            <Globe className="w-3.5 h-3.5" />
            <span>See Custom Website All Products</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                channelFilter === 'CUSTOM_STORE'
                  ? 'bg-purple-800 text-white'
                  : 'bg-purple-950 text-purple-300 border border-purple-800'
              }`}
            >
              {summary?.custom?.mappedCanonicalCount ?? summary?.custom?.mappedCount ?? 0}
            </span>
          </button>

          {/* See 0-Mapped Button */}
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('ZERO_MAPPED')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
              channelFilter === 'ZERO_MAPPED'
                ? 'bg-red-600 text-white border-red-500 shadow-md shadow-red-600/30 ring-2 ring-red-500/20'
                : 'bg-slate-900 hover:bg-red-950/40 text-red-400 border-slate-700 hover:border-red-800/80'
            }`}
          >
            <Unlink className="w-3.5 h-3.5" />
            <span>See 0-Mapped Products</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                channelFilter === 'ZERO_MAPPED'
                  ? 'bg-red-800 text-white'
                  : 'bg-red-950 text-red-300 border border-red-800'
              }`}
            >
              {zeroMappedCount}
            </span>
          </button>
        </div>

        {/* Clear Active Filter Pill */}
        {channelFilter !== 'ALL' && (
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('ALL')}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition cursor-pointer"
          >
            <span>&times; Reset Filter (Show All)</span>
          </button>
        )}
      </div>

      {/* Filter Status Badge (When a channel filter is active) */}
      {channelFilter !== 'ALL' && (
        <div className="flex items-center justify-between bg-slate-900/60 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-300">
          <div className="flex items-center gap-2">
            <span className="text-slate-400 font-medium">Filtered by:</span>
            {channelFilter === 'SHOPIFY' && (
              <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-emerald-950/80 border border-emerald-800 text-emerald-300 font-bold">
                🛍️ Shopify All Products ({pagination?.total ?? 0})
              </span>
            )}
            {channelFilter === 'EBAY' && (
              <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-amber-950/80 border border-amber-800 text-amber-300 font-bold">
                🏷️ eBay All Products ({pagination?.total ?? 0})
              </span>
            )}
            {channelFilter === 'CUSTOM_STORE' && (
              <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-purple-950/80 border border-purple-800 text-purple-300 font-bold">
                🌐 Custom Website All Products ({pagination?.total ?? 0})
              </span>
            )}
            {channelFilter === 'ZERO_MAPPED' && (
              <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-red-950/80 border border-red-800 text-red-300 font-bold">
                🔗 0-Mapped Products ({pagination?.total ?? 0})
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => handleSelectChannelFilter('ALL')}
            className="text-xs text-brand-400 hover:text-brand-300 font-semibold cursor-pointer underline"
          >
            Show All Master Products
          </button>
        </div>
      )}
      </>
      )}

      {/* Notification Banner */}
      {notification && (
        <div
          className={`p-4 rounded-xl flex items-center gap-3 text-xs border shadow-lg ${
            notification.type === 'success'
              ? 'bg-emerald-950/70 border-emerald-800/80 text-emerald-200'
              : notification.type === 'warning'
                ? 'bg-amber-950/70 border-amber-800/80 text-amber-200'
                : 'bg-red-950/70 border-red-800/80 text-red-200'
          }`}
        >
          {notification.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
          ) : notification.type === 'warning' ? (
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
          ) : (
            <AlertCircle className="w-5 h-5 text-red-400 shrink-0" />
          )}
          <span className="font-medium flex-1">{notification.text}</span>
          {notification.actionHref && (
            <Link
              href={notification.actionHref}
              className="shrink-0 px-2.5 py-1 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-700 text-white font-semibold transition"
            >
              {notification.actionLabel || 'Manage'}
            </Link>
          )}
          <button
            onClick={() => setNotification(null)}
            className="ml-1 text-slate-400 hover:text-white text-sm"
          >
            &times;
          </button>
        </div>
      )}

      {/* Filter & Search Bar */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row gap-3 items-center justify-between shadow-lg">
        <div className="relative w-full sm:w-80">
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Search by SKU, title, brand..."
            className="w-full px-4 py-2 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs pl-9 focus:ring-2 focus:ring-brand-500 outline-none"
          />
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 rounded-xl bg-slate-800 border border-slate-700 text-slate-300 text-xs outline-none"
          >
            <option value="">All Statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="DRAFT">Draft</option>
            <option value="ARCHIVED">Archived</option>
          </select>
        </div>
      </div>

      {/* Products Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-800/60 text-slate-400 uppercase text-[10px] tracking-wider font-semibold border-b border-slate-800">
              <tr>
                {!channelId && (
                  <th className="py-3 px-3 w-10 text-center">
                    <input
                      type="checkbox"
                      ref={(el) => {
                        if (el) el.indeterminate = isSomeSelected;
                      }}
                      checked={isAllSelected}
                      onChange={handleToggleSelectAll}
                      className="w-4 h-4 rounded border-slate-700 bg-slate-800 text-brand-500 focus:ring-brand-500 focus:ring-offset-slate-900 cursor-pointer accent-brand-500"
                      title={isAllSelected ? 'Deselect all products on this page' : 'Select all products on this page'}
                    />
                  </th>
                )}
                <th className="py-3 px-3">SKU / Custom Label</th>
                <th className="py-3 px-3">Product Name</th>
                <th className="py-3 px-3 text-center">Variants</th>
                <th className="py-3 px-3 text-center">Total Stock</th>
                <th className="py-3 px-3 text-center">Mapped Channels</th>
                <th className="py-3 px-3 text-right">Default Price</th>
                <th className="py-3 px-3 text-right">Store Price</th>
                <th className="py-3 px-3 text-center">Status</th>
                <th className="py-3 px-3 text-right whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80">
              {isLoading ? (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-slate-500">
                    Loading canonical catalog...
                  </td>
                </tr>
              ) : products.length > 0 ? (
                products.map((p: any) => {
                  const pMappings = getProductMappings(p._id);
                  const isProductSelected = selectedProductIds.includes(p._id);
                  const variantCount = p.variants?.length || p.totalVariants || 1;
                  const isMultiVariant = variantCount > 1;
                  const storePricesList: any[] = Array.isArray(p.storePrices) ? p.storePrices : [];
                  const hasStoreRange =
                    typeof p.storePriceMin === 'number' &&
                    typeof p.storePriceMax === 'number' &&
                    p.storePriceMax > p.storePriceMin;
                  const hasDefaultRange =
                    typeof p.defaultPriceMin === 'number' &&
                    typeof p.defaultPriceMax === 'number' &&
                    p.defaultPriceMax > p.defaultPriceMin;
                  const mappedChannels = Array.from(
                    new Set(
                      pMappings.map(
                        (m: any) =>
                          m.channelType || m.channelConnectionId?.channelType || 'UNKNOWN'
                      )
                    )
                  );

                  return (
                    <tr
                      key={p._id}
                      className={`hover:bg-slate-800/40 transition ${
                        isProductSelected ? 'bg-brand-950/20' : ''
                      }`}
                    >
                      {!channelId && (
                        <td className="py-3.5 px-3 text-center" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={isProductSelected}
                            onChange={() => handleToggleSelectProduct(p._id)}
                            className="w-4 h-4 rounded border-slate-700 bg-slate-800 text-brand-500 focus:ring-brand-500 focus:ring-offset-slate-900 cursor-pointer accent-brand-500"
                          />
                        </td>
                      )}
                      <td className="py-3.5 px-3 font-mono font-bold text-brand-400">
                        {p.displaySku || p.masterSku}
                      </td>
                      <td className="py-3.5 px-3 max-w-[280px]">
                        <div className="font-semibold text-slate-200 leading-snug">
                          {decodeHtmlText(p.title)}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[10px]">
                          {p.primaryListingId ? (
                            <span className="text-slate-400 font-mono">
                              Buy It Now &bull; {p.primaryListingId}
                            </span>
                          ) : (
                            p.brand && <span className="text-slate-500 font-medium">{p.brand}</span>
                          )}
                          {p.primaryListingId && p.brand && (
                            <span className="text-slate-500">&bull; {p.brand}</span>
                          )}
                        </div>
                        {isMultiVariant && (
                          <button
                            type="button"
                            onClick={() => setVariationModalProduct(p)}
                            className="mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-pink-950/70 hover:bg-pink-900/80 text-pink-300 border border-pink-700/70 text-[10px] font-bold transition cursor-pointer"
                            title="Click to view all variations, SKUs, Default Prices & Live Store Prices"
                          >
                            <Layers className="w-3 h-3" />
                            <span>[{variantCount} variations]</span>
                          </button>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-center font-semibold text-slate-300">
                        {isMultiVariant ? (
                          <button
                            type="button"
                            onClick={() => setVariationModalProduct(p)}
                            className="bg-pink-950/60 hover:bg-pink-900/80 text-pink-300 border border-pink-800/70 px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer transition"
                          >
                            {variantCount}
                          </button>
                        ) : (
                          <span className="bg-slate-800 px-2 py-0.5 rounded text-[10px]">
                            {variantCount}
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-center font-semibold text-slate-300">
                        <span className="text-emerald-400 font-mono font-bold">
                          {p.totalStock ?? 0}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center">
                        <div className="flex flex-col items-center gap-1">
                          {(pMappings.length || p.mappedCount || 0) === 0 ? (
                            <button
                              type="button"
                              onClick={() => openPushModal(p)}
                              className="bg-red-950/80 hover:bg-red-900/80 text-red-300 border border-red-800/80 px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1 cursor-pointer transition shadow-sm"
                              title="0 Mapped: Click to push and map this product to Shopify or eBay"
                            >
                              <Unlink className="w-3 h-3 text-red-400" />
                              <span>0 Mapped</span>
                            </button>
                          ) : (
                            <span className="bg-purple-950 text-purple-400 border border-purple-800/60 px-2 py-0.5 rounded text-[10px] font-bold">
                              {pMappings.length || p.mappedCount || 0} mapped
                            </span>
                          )}
                          {mappedChannels.length > 0 && (
                            <div className="flex items-center gap-1.5 text-[11px]">
                              {mappedChannels.map((type: any, idx: number) => {
                                const badge = getChannelBadge(type);
                                return (
                                  <span key={idx} title={`${badge.label} mapped`}>
                                    {badge.icon}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono font-semibold text-white">
                        {hasDefaultRange ? (
                          <span className="text-xs">
                            {format(p.defaultPriceMin)} &ndash; {format(p.defaultPriceMax)}
                          </span>
                        ) : (
                          <span>{format(p.defaultRetailPrice)}</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono">
                        {storePricesList.length > 0 && typeof p.storePriceMin === 'number' ? (
                          <div className="flex flex-col items-end gap-0.5">
                            <span className="text-xs font-extrabold text-emerald-400">
                              {hasStoreRange
                                ? `${format(p.storePriceMin)} – ${format(p.storePriceMax)}`
                                : format(p.storePriceMin)}
                            </span>
                            <div className="flex flex-wrap justify-end gap-1">
                              {storePricesList.map((sp: any) => (
                                <span
                                  key={sp.channelConnectionId}
                                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                                    sp.isOutOfSync
                                      ? 'bg-amber-950/70 text-amber-300 border-amber-700/70'
                                      : sp.channelType === 'SHOPIFY'
                                        ? 'bg-emerald-950/70 text-emerald-300 border-emerald-800/60'
                                        : 'bg-sky-950/70 text-sky-300 border-sky-800/60'
                                  }`}
                                  title={(() => {
                                    const cd = (p.channelDetails || []).find(
                                      (d: any) => String(d.channelConnectionId) === String(sp.channelConnectionId)
                                    );
                                    const baseSummary = `${sp.channelName}: ${
                                      sp.priceMax > sp.priceMin
                                        ? `${format(sp.priceMin)} – ${format(sp.priceMax)}`
                                        : format(sp.price)
                                    }`;
                                    if (!cd) return baseSummary;
                                    const parts = [
                                      `Base ${format(cd.previousBasePrice ?? p.defaultRetailPrice ?? 0)}`,
                                      cd.previousProfit > 0 ? `+Profit ${format(cd.previousProfit)}` : null,
                                      cd.previousShippingCharge > 0 ? `+Ship ${format(cd.previousShippingCharge)}` : null,
                                      `+Fee ${cd.previousMarkupPercent ?? 0}%`,
                                      cd.previousVatEnabled ? `+VAT ${cd.previousVatRate ?? 0}%` : null,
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
                      <td className="py-3.5 px-4 text-center">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            p.status === 'ACTIVE'
                              ? 'bg-emerald-950 text-emerald-400 border border-emerald-800/60'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {p.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-3 text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          {/* Push / Publish to Channels Button */}
                          <button
                            onClick={() => openPushModal(p)}
                            title="Push / Publish to Channels (Shopify, eBay)"
                            className="flex items-center gap-1 px-2 py-1.5 bg-brand-600/20 hover:bg-brand-600 text-brand-300 hover:text-white rounded-lg border border-brand-500/30 transition text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                          >
                            <Share2 className="w-3.5 h-3.5" />
                            <span>Channels</span>
                          </button>

                          {/* Unmap from channels & delete from platform */}
                          <button
                            onClick={() => {
                              setProductToDelete(p);
                              setShowPlatformDeleteConfirm(false);
                              setDeleteFromStores(false);
                            }}
                            disabled={deleteMutation.isPending && deletingId === p._id}
                            title="Manage channel mappings and unmap from stores"
                            className="flex items-center gap-1 px-2 py-1.5 bg-red-500/10 hover:bg-red-600 text-red-400 hover:text-white rounded-lg border border-red-500/20 hover:border-red-500 transition text-[11px] font-semibold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Unmap &amp; Delete</span>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-slate-500">
                    <Package className="w-8 h-8 mx-auto text-slate-700 mb-2" />
                    {channelFilter === 'SHOPIFY' ? (
                      <div>
                        <span className="block text-slate-300 font-semibold mb-1">No products mapped to Shopify found.</span>
                        <span className="text-xs text-slate-500">Click &quot;Channels&quot; on any product in the catalog to push/publish it to Shopify, or reset the filter.</span>
                        <div className="mt-3">
                          <button
                            type="button"
                            onClick={() => handleSelectChannelFilter('ALL')}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold cursor-pointer border border-slate-700"
                          >
                            Show All Products
                          </button>
                        </div>
                      </div>
                    ) : channelFilter === 'EBAY' ? (
                      <div>
                        <span className="block text-slate-300 font-semibold mb-1">No products mapped to eBay found.</span>
                        <span className="text-xs text-slate-500">Click &quot;Channels&quot; on any product in the catalog to push/publish it to eBay, or reset the filter.</span>
                        <div className="mt-3">
                          <button
                            type="button"
                            onClick={() => handleSelectChannelFilter('ALL')}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold cursor-pointer border border-slate-700"
                          >
                            Show All Products
                          </button>
                        </div>
                      </div>
                    ) : channelFilter === 'CUSTOM_STORE' ? (
                      <div>
                        <span className="block text-slate-300 font-semibold mb-1">No products mapped to Custom Website found.</span>
                        <div className="mt-3">
                          <button
                            type="button"
                            onClick={() => handleSelectChannelFilter('ALL')}
                            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs font-semibold cursor-pointer border border-slate-700"
                          >
                            Show All Products
                          </button>
                        </div>
                      </div>
                    ) : (
                      <span>No canonical products found. Click &quot;Import from Channels&quot; above or create one!</span>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Bar */}
        {pagination && pagination.total > 0 && (
          <div className="p-4 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 bg-slate-900/60 text-xs">
            <div className="flex items-center gap-3 text-slate-400">
              <span>
                Showing{' '}
                <strong className="text-white">
                  {Math.min((page - 1) * pageSize + 1, pagination.total)}
                </strong>{' '}
                to{' '}
                <strong className="text-white">
                  {Math.min(page * pageSize, pagination.total)}
                </strong>{' '}
                of <strong className="text-white">{pagination.total}</strong> products
              </span>
              <div className="flex items-center gap-1.5 pl-3 border-l border-slate-800">
                <span className="text-[11px] text-slate-500">Per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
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
                onClick={() => setPage((prev) => Math.max(prev - 1, 1))}
                disabled={page <= 1}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </button>

              <div className="flex items-center gap-1">
                {Array.from({ length: pagination.totalPages }, (_, i) => i + 1)
                  .filter((pNum) => {
                    if (pagination.totalPages <= 7) return true;
                    if (pNum === 1 || pNum === pagination.totalPages) return true;
                    return Math.abs(pNum - page) <= 1;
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
                          onClick={() => setPage(pNum)}
                          className={`min-w-8 h-8 px-2 rounded-lg text-xs font-semibold transition cursor-pointer ${
                            page === pNum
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
                onClick={() => setPage((prev) => Math.min(prev + 1, pagination.totalPages))}
                disabled={page >= pagination.totalPages}
                className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 hover:bg-slate-700 text-slate-300 hover:text-white transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* MODAL 1: Import Products from Channels Modal */}
      {isImportModalOpen && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-xl w-full p-6 shadow-2xl relative">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <ArrowDownToLine className="w-5 h-5 text-emerald-400" />
                  <span>Import Products from Channels</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Select which channel and store you want to import products from into your platform master catalog.
                </p>
              </div>
              <button
                onClick={() => setIsImportModalOpen(false)}
                className="text-slate-500 hover:text-white text-lg font-bold p-1 rounded-lg transition"
              >
                &times;
              </button>
            </div>

            <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-1">
              {activeChannels.length > 0 ? (
                activeChannels.map((channel: any) => {
                  const chId = channel._id?._id || channel._id?.id || channel._id;
                  const isCurImporting = isImporting && importingChannelId === chId;
                  const badge = getChannelBadge(channel.channelType);

                  return (
                    <div
                      key={chId}
                      className="bg-slate-800/60 border border-slate-700/60 hover:border-slate-600 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition"
                    >
                      <div className="flex items-start gap-3">
                        <div className="text-2xl pt-0.5">{badge.icon}</div>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-200 text-sm">
                              {channel.name}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.bg}`}
                            >
                              {badge.label}
                            </span>
                          </div>
                          <span className="text-[11px] text-slate-400 font-mono mt-0.5 block">
                            {channel.config?.storeDomain ||
                              channel.config?.baseUrl ||
                              channel.channelType}
                          </span>
                        </div>
                      </div>

                      <button
                        onClick={() =>
                          importToCanonicalMutation.mutate({
                            channelConnectionId: chId,
                            forceReimport: false,
                          })
                        }
                        disabled={isImporting}
                        className="flex items-center gap-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-lg shadow-emerald-600/20 transition disabled:opacity-50 shrink-0 justify-center cursor-pointer"
                      >
                        <ArrowDownToLine
                          className={`w-3.5 h-3.5 ${isCurImporting ? 'animate-bounce' : ''}`}
                        />
                        <span>{isCurImporting ? 'Importing...' : 'Import from this Channel'}</span>
                      </button>
                    </div>
                  );
                })
              ) : (
                <div className="bg-slate-800/40 border border-slate-700/60 rounded-xl p-8 text-center">
                  <p className="text-xs text-slate-400 mb-3">No active storefronts connected yet.</p>
                  <Link
                    href="/channels"
                    className="inline-flex items-center gap-1.5 bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold px-3.5 py-2 rounded-xl transition"
                  >
                    Go to Channel Integrations
                  </Link>
                </div>
              )}
            </div>

            <div className="flex justify-end pt-4 mt-4 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setIsImportModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs text-slate-400 hover:text-white transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 2: Products Already Imported Confirmation Modal */}
      {confirmReimportChannel && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl relative">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4">
              <RefreshCw className="w-6 h-6" />
            </div>

            <h3 className="text-base font-bold text-white mb-2">
              Products are already imported
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed mb-3">
              Products from <strong className="text-white">{confirmReimportChannel.name}</strong>{' '}
              ({confirmReimportChannel.count} products) are already imported in your Master Catalog.
            </p>
            <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3 text-[11px] text-slate-400 mb-5 leading-relaxed">
              <strong className="text-slate-200 block mb-0.5">Incremental Deduplication:</strong>
              Do you want to import again? If someone added new products on{' '}
              {confirmReimportChannel.name}, only those new products will be added to your platform catalog without duplicating existing items.
            </div>

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmReimportChannel(null)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() =>
                  importToCanonicalMutation.mutate({
                    channelConnectionId: confirmReimportChannel.id,
                    forceReimport: true,
                  })
                }
                disabled={isImporting}
                className="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-lg shadow-emerald-600/30 transition disabled:opacity-50 flex items-center gap-2 cursor-pointer"
              >
                {isImporting ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : null}
                <span>{isImporting ? 'Importing Again...' : 'Yes, Import Again'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 3: Push Product to Sales Channels Modal with Dynamic Platform Charges & Live Breakdown */}
      {pushModalProduct && (() => {
        const modalChannels = channelId
          ? activeChannels.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId))
          : activeChannels;
        const unsyncedModalChannelIds = modalChannels
          .map((c: any) => String(c._id?._id || c._id?.id || c._id))
          .filter((chId: string) => !isChannelAlreadySynced(pushModalProduct, chId));
        const allVisibleStoresSynced = modalChannels.length > 0 && unsyncedModalChannelIds.length === 0;
        const effectiveSelectedPushIds = selectedPushChannelIds.filter(
          (id) => !isChannelAlreadySynced(pushModalProduct, id)
        );

        return (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-4xl w-full p-6 shadow-2xl relative max-h-[90vh] flex flex-col">
            {/* Modal Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <Share2 className="w-5 h-5 text-brand-400" />
                  <span>Push Product to Sales Channels</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Already synced stores are locked in read-only mode. Configure Profit, Shipping, and Platform Charges for any unsynced storefronts before pushing.
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!channelId && activeChannels.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={selectAllPushChannels}
                      disabled={unsyncedModalChannelIds.length === 0}
                      className="text-[11px] font-semibold text-brand-400 hover:text-brand-300 px-2.5 py-1 rounded-lg bg-brand-950/40 border border-brand-800/50 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Select All
                    </button>
                    <button
                      type="button"
                      onClick={deselectAllPushChannels}
                      disabled={effectiveSelectedPushIds.length === 0}
                      className="text-[11px] font-semibold text-slate-400 hover:text-slate-300 px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      Clear All
                    </button>
                  </>
                )}
                <button
                  onClick={() => setPushModalProduct(null)}
                  className="text-slate-500 hover:text-white text-lg font-bold p-1 rounded-lg transition ml-2 cursor-pointer"
                >
                  &times;
                </button>
              </div>
            </div>

            {/* Selected Product Card */}
            {(() => {
              const rawBaseCost = typeof pushModalProduct.defaultCostPrice === 'number' && !isNaN(pushModalProduct.defaultCostPrice) && pushModalProduct.defaultCostPrice > 0
                ? pushModalProduct.defaultCostPrice
                : (pushModalProduct.variants?.[0]?.costPrice || 0);

              const rawBasePrice = typeof pushModalProduct.defaultRetailPrice === 'number' && !isNaN(pushModalProduct.defaultRetailPrice) && pushModalProduct.defaultRetailPrice > 0
                ? pushModalProduct.defaultRetailPrice
                : (pushModalProduct.variants?.[0]?.retailPrice || 0);

              const rawBaseProfit = typeof pushModalProduct.defaultProfit === 'number' && !isNaN(pushModalProduct.defaultProfit)
                ? pushModalProduct.defaultProfit
                : pushModalProduct.variants?.[0]?.profit;

              const {
                costPrice: baseCost,
                profit: baseProfit,
                retailPrice: basePrice,
              } = resolveBaseCostAndProfit({
                costPrice: rawBaseCost,
                profit: rawBaseProfit,
                retailPrice: rawBasePrice,
              });

              const rawBaseShipping = typeof pushModalProduct.shippingCharge === 'number' && !isNaN(pushModalProduct.shippingCharge) && pushModalProduct.shippingCharge > 0
                ? pushModalProduct.shippingCharge
                : (pushModalProduct.variants?.[0]?.shippingCharge || 0);
              const hasAnyMappedStore =
                (pushModalProduct.channelDetails || []).length > 0 ||
                getProductMappings(pushModalProduct._id).length > 0;
              const baseShipping = !channelId && !hasAnyMappedStore ? 0 : rawBaseShipping;

              const baseVatEnabled = Boolean(pushModalProduct.vatEnabled ?? pushModalProduct.variants?.[0]?.vatEnabled);
              const baseVatRate = baseVatEnabled
                ? Number(pushModalProduct.vatRate ?? pushModalProduct.variants?.[0]?.vatRate ?? 0)
                : 0;

              return (
                <div className="bg-slate-800/80 border border-slate-700/80 rounded-xl p-3.5 my-3 shrink-0">
                  <span className="text-[10px] text-brand-400 font-mono uppercase font-bold tracking-wider">
                    Selected Canonical Product (Master Base)
                  </span>
                  <div className="text-sm font-bold text-white mt-0.5">{decodeHtmlText(pushModalProduct.title)}</div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-xs text-slate-300 font-mono">
                    <span>SKU: <strong className="text-white">{pushModalProduct.displaySku || pushModalProduct.masterSku}</strong></span>
                    <span>&bull;</span>
                    <span>Cost: <strong className="text-slate-200">{format(baseCost)}</strong></span>
                    <span>&bull;</span>
                    <span>Profit: <strong className="text-emerald-400">+{format(baseProfit)}</strong></span>
                    <span>&bull;</span>
                    <span>Platform Price: <strong className="text-emerald-400">{format(basePrice)}</strong></span>
                    <span>&bull;</span>
                    <span>Shipping: <strong className={baseShipping > 0 ? "text-cyan-400" : "text-slate-400"}>{baseShipping > 0 ? `+${format(baseShipping)}` : `${format(0)} (Free)`}</strong></span>
                    <span>&bull;</span>
                    <span>
                      VAT Policy:{' '}
                      <strong className="text-violet-300">Auto per Store</strong>
                    </span>
                    <span>&bull;</span>
                    <span>Stock: <strong className="text-white">{pushModalProduct.totalStock ?? 0} units</strong></span>
                  </div>
                </div>
              );
            })()}

            {/* Channels Grid with Platform Charges, Profit, Shipping, VAT & Previous Snapshot */}
            <div className="overflow-y-auto pr-1 flex-1 py-1">
              {modalChannels.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-2 gap-4">
                  {modalChannels.map((channel: any) => {
                    const chId = String(channel._id?._id || channel._id?.id || channel._id);
                    const badge = getChannelBadge(channel.channelType);
                    const chDetail = (pushModalProduct.channelDetails || []).find(
                      (d: any) => String(d.channelConnectionId) === chId
                    );
                    const isAlreadySynced = isChannelAlreadySynced(pushModalProduct, chId);
                    const isSelected = !isAlreadySynced && effectiveSelectedPushIds.includes(chId);

                    const conf = pushChannelConfigs[chId] || buildPushConfigForChannel(channel, pushModalProduct);
                    const feePercent = pushChannelMarkups[chId] !== undefined ? pushChannelMarkups[chId] : conf.markupPercent;
                    const customInputVal = customPushMarkupInputs[chId] ?? conf.customMarkup ?? '';

                    const pushPricing = calculateChannelPricing({
                      costPrice: conf.costPrice,
                      profit: conf.profit,
                      retailPrice: conf.basePrice,
                      shippingCharge: conf.shippingCharge || 0,
                      platformFeePercent: feePercent,
                      vatEnabled: conf.vatEnabled,
                      vatRate: conf.vatEnabled ? conf.vatRate : 0,
                    });
                    const displayedFinalStorePrice =
                      isAlreadySynced && chDetail
                        ? (typeof chDetail.previousFinalStorePrice === 'number'
                            ? chDetail.previousFinalStorePrice
                            : (typeof chDetail.channelPrice === 'number'
                                ? chDetail.channelPrice
                                : pushPricing.finalStorePrice))
                        : pushPricing.finalStorePrice;

                    return (
                      <div
                        key={chId}
                        onClick={() => {
                          if (!isAlreadySynced) {
                            togglePushChannelSelection(chId);
                          }
                        }}
                        className={`rounded-2xl p-4 border transition select-none flex flex-col justify-between ${
                          isAlreadySynced
                            ? 'bg-slate-900/60 border-emerald-900/50 opacity-90 cursor-default'
                            : pushChannelErrors[chId]
                              ? 'bg-red-950/20 border-red-500/80 shadow-lg border-2 cursor-pointer'
                              : `${channelId ? '' : 'cursor-pointer'} ${
                                  isSelected
                                    ? `${badge.borderActive} shadow-lg border-2`
                                    : 'bg-slate-800/40 border-slate-800 opacity-75 hover:opacity-100 hover:border-slate-700'
                                }`
                        }`}
                      >
                        <div>
                          {/* Store Header */}
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-xl">{badge.icon}</span>
                              <span className="font-bold text-slate-200 text-sm line-clamp-1">
                                {channel.name}
                              </span>
                            </div>
                            {isAlreadySynced ? (
                              <div
                                title="Already Synced (Read-Only)"
                                className="w-5 h-5 rounded-md flex items-center justify-center border bg-emerald-950/80 border-emerald-700/70 text-emerald-400"
                              >
                                <Lock className="w-3 h-3" />
                              </div>
                            ) : (
                              <div
                                className={`w-5 h-5 rounded-md flex items-center justify-center border transition ${
                                  isSelected
                                    ? 'bg-brand-600 border-brand-500 text-white'
                                    : 'bg-slate-800 border-slate-700 text-transparent'
                                }`}
                              >
                                <Check className="w-3.5 h-3.5" />
                              </div>
                            )}
                          </div>

                          <div className="mt-2 flex items-center gap-2">
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.bg}`}>
                              {badge.label}
                            </span>
                            <span className="text-[10px] text-emerald-400 flex items-center gap-1">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                              <span>Active</span>
                            </span>
                            {isAlreadySynced && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-2 py-0.5 rounded-md ml-auto">
                                <Lock className="w-2.5 h-2.5" />
                                <span>Already Synced &bull; Read-Only</span>
                              </span>
                            )}
                          </div>

                          <div className="text-[11px] text-slate-400 font-mono mt-2 truncate">
                            {channel.config?.storeDomain ||
                              channel.config?.baseUrl ||
                              channel.name}
                          </div>

                          {/* Inline Push Error Alert for Failed Store */}
                          {!isAlreadySynced && pushChannelErrors[chId] && (
                            <div
                              className="mt-2.5 p-2.5 rounded-xl bg-red-950/70 border border-red-800/80 text-red-200 text-[11px] flex items-start gap-2"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <AlertCircle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
                              <div className="space-y-1">
                                <div className="leading-snug">{pushChannelErrors[chId]}</div>
                                {pushChannelErrors[chId].toLowerCase().includes('channel integrations') && (
                                  <Link
                                    href="/channels"
                                    className="inline-block text-[10px] font-semibold text-white underline hover:text-red-200"
                                  >
                                    Open Channel Integrations
                                  </Link>
                                )}
                              </div>
                            </div>
                          )}

                          {/* Previous Store Data Strip (when already synced) */}
                          {isAlreadySynced && chDetail && (
                            <div
                              className="mt-2.5 p-2.5 rounded-xl bg-slate-950/80 border border-slate-800 space-y-1.5"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                                  Previous Store Data
                                </span>
                                <span className="text-[10px] font-mono text-emerald-400/90 flex items-center gap-1">
                                  <Lock className="w-2.5 h-2.5" />
                                  <span>Locked</span>
                                </span>
                              </div>
                              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] font-mono">
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Last Price:</span>
                                  <span className="text-emerald-400 font-bold">
                                    {chDetail.previousFinalStorePrice !== null && chDetail.previousFinalStorePrice !== undefined
                                      ? format(chDetail.previousFinalStorePrice)
                                      : '—'}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev Stock:</span>
                                  <span className="text-slate-200 font-semibold">
                                    {chDetail.previousStock ?? chDetail.channelStock ?? 0}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev Cost:</span>
                                  <span className="text-slate-200 font-semibold">
                                    {format(chDetail.previousCostPrice ?? 0)}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev Profit:</span>
                                  <span className="text-emerald-400 font-semibold">
                                    +{format(chDetail.previousProfit ?? 0)}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev Ship:</span>
                                  <span className="text-cyan-400 font-semibold">
                                    {(chDetail.previousShippingCharge ?? 0) > 0
                                      ? format(chDetail.previousShippingCharge)
                                      : 'Free'}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev Fee:</span>
                                  <span className="text-amber-400 font-semibold">
                                    +{chDetail.previousMarkupPercent ?? badge.defaultFee}%
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Prev VAT:</span>
                                  <span className={chDetail.previousVatEnabled ? 'text-violet-300 font-semibold' : 'text-slate-500'}>
                                    {chDetail.previousVatEnabled ? `${chDetail.previousVatRate ?? 0}%` : 'No VAT'}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-slate-400">
                                  <span>Synced:</span>
                                  <span className="text-slate-300 truncate ml-1">
                                    {chDetail.lastSyncedAt ? new Date(chDetail.lastSyncedAt).toLocaleDateString() : 'Never'}
                                  </span>
                                </div>
                              </div>
                            </div>
                          )}

                          {/* PRICING, PROFIT, SHIPPING, PLATFORM FEE, VAT & FINAL BREAKDOWN (OR LINK EXISTING EBAY LISTING) */}
                          {!isAlreadySynced && channel.channelType === 'EBAY' && (
                            <div
                              className="mt-3 flex items-center gap-1 p-1 rounded-xl bg-slate-950/90 border border-slate-800"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => setLinkModeMap((prev) => ({ ...prev, [chId]: 'publish' }))}
                                className={`flex-1 py-1.5 px-2 rounded-lg text-[10px] font-bold transition cursor-pointer ${
                                  (linkModeMap[chId] || 'publish') === 'publish'
                                    ? 'bg-brand-600 text-white shadow-sm'
                                    : 'text-slate-400 hover:text-white'
                                }`}
                              >
                                Publish New
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setLinkModeMap((prev) => ({ ...prev, [chId]: 'link' }));
                                  setLinkQueryMap((prev) => ({
                                    ...prev,
                                    [chId]: prev[chId] ?? (pushModalProduct.masterSku || ''),
                                  }));
                                }}
                                className={`flex-1 py-1.5 px-2 rounded-lg text-[10px] font-bold transition cursor-pointer flex items-center justify-center gap-1 ${
                                  linkModeMap[chId] === 'link'
                                    ? 'bg-amber-600 text-white shadow-sm'
                                    : 'text-slate-400 hover:text-white'
                                }`}
                              >
                                <Link2 className="w-3 h-3" />
                                <span>Link Existing</span>
                              </button>
                            </div>
                          )}

                          {!isAlreadySynced && channel.channelType === 'EBAY' && linkModeMap[chId] === 'link' ? (
                            <div
                              className="mt-2.5 p-3 bg-slate-900/90 border border-amber-800/50 rounded-xl space-y-2.5"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <p className="text-[11px] text-amber-200/90 leading-snug">
                                Attach this Master Product to an <strong>already-live eBay listing</strong> without creating a duplicate listing on Seller Hub.
                              </p>
                              <div>
                                <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  eBay Item ID or Seller Hub SKU
                                </label>
                                <input
                                  type="text"
                                  placeholder="e.g. 227679014617 or 3YM61AE"
                                  value={linkQueryMap[chId] ?? ''}
                                  onChange={(e) =>
                                    setLinkQueryMap((prev) => ({ ...prev, [chId]: e.target.value }))
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-amber-500 focus:outline-none"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  eBay Max Display Qty (Drip-Feed Cap, Optional)
                                </label>
                                <input
                                  type="number"
                                  min={1}
                                  placeholder="Optional (e.g. 2 for selling limit)"
                                  value={linkMaxQtyMap[chId] ?? ''}
                                  onChange={(e) =>
                                    setLinkMaxQtyMap((prev) => ({ ...prev, [chId]: e.target.value }))
                                  }
                                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-amber-500 focus:outline-none"
                                />
                              </div>
                              <button
                                type="button"
                                disabled={
                                  linkingChannelId !== null ||
                                  !(linkQueryMap[chId] || '').trim()
                                }
                                onClick={() => {
                                  const rawInput = (linkQueryMap[chId] || '').trim();
                                  const isNumericItemId = /^\d{9,15}$/.test(rawInput);
                                  const maxCapRaw = (linkMaxQtyMap[chId] || '').trim();
                                  const maxDisplayQty = maxCapRaw && Number(maxCapRaw) > 0 ? Math.floor(Number(maxCapRaw)) : null;
                                  linkChannelMutation.mutate({
                                    productId: pushModalProduct._id,
                                    channelConnectionId: chId,
                                    ...(isNumericItemId ? { externalListingId: rawInput } : { sku: rawInput }),
                                    markupPercent: feePercent,
                                    shippingCharge: conf.shippingCharge || 0,
                                    maxDisplayQty,
                                  });
                                }}
                                className="w-full py-2 px-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition shadow-md shadow-amber-600/20 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                              >
                                {linkingChannelId === chId ? (
                                  <>
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    <span>Linking Existing eBay Listing...</span>
                                  </>
                                ) : (
                                  <>
                                    <Link2 className="w-3.5 h-3.5" />
                                    <span>Link Existing Listing (No Duplicate)</span>
                                  </>
                                )}
                              </button>
                            </div>
                          ) : (
                          <div
                            className="mt-3 p-3 bg-slate-900/90 border border-slate-800/90 rounded-xl space-y-2.5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {/* Cost, Profit, Base Price & Shipping Inputs */}
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="flex items-center justify-between text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  <span>Cost Price ({symbol})</span>
                                  <span className="text-[9px] font-normal text-slate-500">Read-Only</span>
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  min={0}
                                  disabled={true}
                                  readOnly={true}
                                  value={roundTo2(conf.costPrice)}
                                  className="w-full px-2 py-1 rounded-lg bg-slate-900/60 border border-slate-700/80 text-slate-300 font-mono text-xs opacity-80 cursor-not-allowed focus:outline-none"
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
                                  disabled={isAlreadySynced}
                                  readOnly={isAlreadySynced}
                                  value={roundTo2(conf.profit)}
                                  onChange={(e) => {
                                    if (isAlreadySynced) return;
                                    const val = Math.max(0, parseFloat(e.target.value) || 0);
                                    const synced = syncPriceAndProfit({
                                      costPrice: conf.costPrice,
                                      profit: val,
                                      retailPrice: conf.basePrice,
                                      changedField: 'profit',
                                    });
                                    setPushChannelConfigs((prev) => ({
                                      ...prev,
                                      [chId]: {
                                        ...(prev[chId] || conf),
                                        costPrice: synced.costPrice,
                                        profit: synced.profit,
                                        basePrice: synced.retailPrice,
                                        isRetailOrProfitEdited: true,
                                      },
                                    }));
                                  }}
                                  className="w-full px-2 py-1 rounded-lg bg-slate-950 border border-emerald-700/60 text-emerald-300 font-mono font-bold text-xs focus:border-emerald-500 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed disabled:bg-slate-900/60 disabled:text-slate-400"
                                />
                              </div>
                              <div>
                                <label className="flex items-center justify-between text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  <span>Platform Price ({symbol})</span>
                                  <span className="text-[9px] font-normal text-slate-500">Auto</span>
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  min={0}
                                  disabled={true}
                                  readOnly={true}
                                  value={roundTo2(conf.basePrice)}
                                  className="w-full px-2 py-1 rounded-lg bg-slate-900/60 border border-slate-700/80 text-slate-300 font-mono text-xs opacity-80 cursor-not-allowed focus:outline-none"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-bold text-slate-300 uppercase tracking-wider mb-1">
                                  Shipping ({symbol})
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  min={0}
                                  disabled={isAlreadySynced}
                                  readOnly={isAlreadySynced}
                                  value={roundTo2(conf.shippingCharge)}
                                  onChange={(e) => {
                                    if (isAlreadySynced) return;
                                    const val = Math.max(0, parseFloat(e.target.value) || 0);
                                    setPushChannelConfigs((prev) => ({
                                      ...prev,
                                      [chId]: {
                                        ...(prev[chId] || conf),
                                        shippingCharge: val,
                                      },
                                    }));
                                  }}
                                  className="w-full px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-white font-mono text-xs focus:border-cyan-500 focus:outline-none disabled:opacity-60 disabled:cursor-not-allowed disabled:bg-slate-900/60 disabled:text-slate-400"
                                />
                              </div>
                            </div>

                            {/* Platform Charges Presets & Custom */}
                            <div className="pt-2 border-t border-slate-800 space-y-1.5">
                              <div className="flex items-center justify-between text-[11px]">
                                <span className="font-bold text-slate-300 uppercase tracking-wider text-[10px] flex items-center gap-1">
                                  <Percent className="w-3 h-3 text-brand-400" />
                                  <span>% Platform Charges</span>
                                </span>
                                <span className="font-mono font-bold text-brand-400">
                                  +{feePercent}%
                                </span>
                              </div>

                              <div className="flex flex-wrap items-center gap-1">
                                {[0, 5, 10, 12, 15].map((preset) => {
                                  const isCurrent = feePercent === preset && customInputVal === '';
                                  return (
                                    <button
                                      key={preset}
                                      type="button"
                                      disabled={isAlreadySynced}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (isAlreadySynced) return;
                                        setPushChannelMarkups((prev) => ({ ...prev, [chId]: preset }));
                                        setCustomPushMarkupInputs((prev) => ({ ...prev, [chId]: '' }));
                                        setPushChannelConfigs((prev) => ({
                                          ...prev,
                                          [chId]: {
                                            ...(prev[chId] || conf),
                                            markupPercent: preset,
                                            customMarkup: '',
                                          },
                                        }));
                                      }}
                                      className={`px-2 py-0.5 rounded text-[10px] font-bold border transition ${
                                        isAlreadySynced ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                                      } ${
                                        isCurrent
                                          ? 'bg-brand-600 border-brand-500 text-white shadow-sm'
                                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700 hover:text-white'
                                      }`}
                                    >
                                      {preset}%
                                    </button>
                                  );
                                })}

                                {/* Custom % input */}
                                <div className="flex items-center gap-1 ml-auto">
                                  <input
                                    type="number"
                                    min="0"
                                    max="100"
                                    step="0.5"
                                    placeholder="Custom"
                                    disabled={isAlreadySynced}
                                    readOnly={isAlreadySynced}
                                    value={customInputVal}
                                    onChange={(e) => {
                                      if (isAlreadySynced) return;
                                      const val = e.target.value;
                                      setCustomPushMarkupInputs((prev) => ({ ...prev, [chId]: val }));
                                      const parsed = parseFloat(val);
                                      if (val === '') {
                                        setPushChannelMarkups((prev) => ({ ...prev, [chId]: badge.defaultFee }));
                                        setPushChannelConfigs((prev) => ({
                                          ...prev,
                                          [chId]: {
                                            ...(prev[chId] || conf),
                                            markupPercent: badge.defaultFee,
                                            customMarkup: '',
                                          },
                                        }));
                                      } else if (!isNaN(parsed) && parsed >= 0) {
                                        setPushChannelMarkups((prev) => ({ ...prev, [chId]: parsed }));
                                        setPushChannelConfigs((prev) => ({
                                          ...prev,
                                          [chId]: {
                                            ...(prev[chId] || conf),
                                            markupPercent: parsed,
                                            customMarkup: val,
                                          },
                                        }));
                                      }
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    className="w-16 px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 border border-slate-700 text-white placeholder-slate-500 outline-none focus:border-brand-500 disabled:opacity-60 disabled:cursor-not-allowed disabled:bg-slate-900/60 disabled:text-slate-400"
                                  />
                                  <span className="text-[10px] text-slate-400">%</span>
                                </div>
                              </div>
                            </div>

                            {/* Store VAT Policy (Configured on Store in Channel Integrations) */}
                            <div className="pt-2 border-t border-slate-800 flex items-center justify-between text-[11px]">
                              <span className="font-bold text-slate-300 uppercase tracking-wider text-[10px]">
                                Store VAT Policy
                              </span>
                              <div className="flex items-center gap-2">
                                <span
                                  className={`font-mono font-bold text-[10px] px-2 py-0.5 rounded border ${
                                    conf.vatEnabled
                                      ? 'bg-violet-950/70 text-violet-300 border-violet-700/70'
                                      : 'bg-slate-800 text-slate-500 border-slate-700'
                                  }`}
                                >
                                  {conf.vatEnabled
                                    ? `${isAlreadySynced ? 'Applied' : 'Auto'} +${conf.vatRate}%`
                                    : 'No Store VAT (0%)'}
                                </span>
                                {!isAlreadySynced && (
                                  <Link
                                    href="/channels"
                                    onClick={(e) => e.stopPropagation()}
                                    className="text-[10px] text-slate-400 hover:text-white underline"
                                  >
                                    Configure
                                  </Link>
                                )}
                              </div>
                            </div>

                            {/* Complete Live Price Breakdown */}
                            <div className="pt-2 border-t border-slate-800/80 space-y-1">
                              <div className="flex items-center justify-between text-[10px] text-slate-400">
                                <span>Cost Price:</span>
                                <span className="font-mono text-slate-300">{format(pushPricing.costPrice)}</span>
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-emerald-400">
                                <span>+ Profit (Margin):</span>
                                <span className="font-mono font-semibold">+{format(pushPricing.profit)}</span>
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-slate-300 pt-0.5 border-t border-slate-800/50">
                                <span>Platform Price (Cost + Profit):</span>
                                <span className="font-mono font-semibold">{format(pushPricing.basePrice)}</span>
                              </div>
                              {pushPricing.shippingCharge > 0 ? (
                                <div className="flex items-center justify-between text-[10px] text-slate-400">
                                  <span className="text-cyan-400">+ Shipping Charge:</span>
                                  <span className="font-mono text-cyan-400">+{format(pushPricing.shippingCharge)}</span>
                                </div>
                              ) : (
                                <div className="flex items-center justify-between text-[10px] text-slate-500">
                                  <span>Shipping Charge:</span>
                                  <span className="font-mono text-slate-500">{format(0)} (Free)</span>
                                </div>
                              )}
                              <div className="flex items-center justify-between text-[10px] text-slate-400">
                                <span>Platform Fee (+{feePercent}%):</span>
                                <span className="font-mono text-amber-400">+{format(pushPricing.platformFeeAmount)}</span>
                              </div>
                              {pushPricing.vatEnabled ? (
                                <>
                                  <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5 border-t border-slate-800/50">
                                    <span>Subtotal (Incl. All Charges):</span>
                                    <span className="font-mono text-slate-300">{format(pushPricing.preVatTotal)}</span>
                                  </div>
                                  <div className="flex items-center justify-between text-[10px] text-violet-300">
                                    <span>+ VAT (+{pushPricing.vatRate}%):</span>
                                    <span className="font-mono text-violet-300">+{format(pushPricing.vatAmount)}</span>
                                  </div>
                                </>
                              ) : (
                                <div className="flex items-center justify-between text-[10px] text-slate-500">
                                  <span>VAT:</span>
                                  <span className="font-mono">Not Applied (0%)</span>
                                </div>
                              )}
                              <div className="flex items-center justify-between text-xs pt-1 border-t border-slate-800/60">
                                <span className="font-bold text-white">Final Store Price:</span>
                                <span className="font-mono font-extrabold text-emerald-400 text-sm">
                                  {format(displayedFinalStorePrice)}
                                </span>
                              </div>
                            </div>
                          </div>
                          )}
                        </div>

                        <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                          <span className="text-slate-500">{isAlreadySynced ? 'Sync Status' : 'Auto-Sync'}</span>
                          <span
                            className={
                              isAlreadySynced
                                ? 'text-emerald-400 font-semibold flex items-center gap-1'
                                : isSelected
                                  ? 'text-brand-400 font-semibold'
                                  : 'text-slate-500'
                            }
                          >
                            {isAlreadySynced
                              ? 'Already Synced (Locked)'
                              : isSelected
                                ? 'Ready to Push'
                                : 'Skip Channel'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="bg-slate-800/40 border border-slate-700/60 rounded-xl p-8 text-center">
                  <p className="text-xs text-slate-400 mb-3">No active storefronts connected yet.</p>
                  <Link
                    href="/channels"
                    className="inline-flex items-center gap-1.5 bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold px-3.5 py-2 rounded-xl transition"
                  >
                    Go to Channel Integrations
                  </Link>
                </div>
              )}
            </div>

            {/* Modal Footer with Action Buttons */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-4 mt-2 border-t border-slate-800 shrink-0">
              <div className="text-xs text-slate-400">
                {allVisibleStoresSynced ? (
                  <span className="text-emerald-400 font-medium">
                    Product is already synced with {modalChannels.length === 1 ? 'this channel' : 'all displayed channels'}. Edit pricing or stock from Inventory.
                  </span>
                ) : effectiveSelectedPushIds.length > 0 ? (
                  <span>Ready to push to <strong className="text-white">{effectiveSelectedPushIds.length}</strong> unsynced channel storefront{effectiveSelectedPushIds.length > 1 ? 's' : ''}. Master Catalog prices remain safe and untouched.</span>
                ) : (
                  <span className="text-amber-400">Select at least one unsynced sales channel to push.</span>
                )}
              </div>

              <div className="flex items-center gap-2.5 w-full sm:w-auto justify-end">
                <button
                  type="button"
                  onClick={() => setPushModalProduct(null)}
                  className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (allVisibleStoresSynced || effectiveSelectedPushIds.length === 0) return;
                    const { markupsPayload, configsPayload } = buildPublishPayloadOverrides(effectiveSelectedPushIds);
                    publishMutation.mutate({
                      id: pushModalProduct._id,
                      channelConnectionIds: effectiveSelectedPushIds,
                      channelMarkups: markupsPayload,
                      channelConfigs: configsPayload,
                    });
                  }}
                  disabled={allVisibleStoresSynced || effectiveSelectedPushIds.length === 0 || publishingId === pushModalProduct._id}
                  className="flex items-center gap-2 text-xs font-bold px-5 py-2.5 rounded-xl shadow-lg bg-brand-600 hover:bg-brand-500 text-white shadow-brand-600/20 transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-400 disabled:shadow-none"
                >
                  {publishingId === pushModalProduct._id ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Pushing to Channels...</span>
                    </>
                  ) : allVisibleStoresSynced ? (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Already Synced</span>
                    </>
                  ) : (
                    <>
                      <UploadCloud className="w-4 h-4" />
                      <span>Push to Channels ({effectiveSelectedPushIds.length})</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}

      {/* MODAL 4: Product Already Pushed / Mapped Confirmation Modal */}
      {confirmRepublishTarget && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-[60] flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl relative">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400 mb-4">
              <AlertCircle className="w-6 h-6" />
            </div>

            <h3 className="text-base font-bold text-white mb-2">Product is already mapped</h3>
            <p className="text-xs text-slate-300 leading-relaxed mb-3">
              <strong className="text-white">"{confirmRepublishTarget.productTitle}"</strong> is
              already mapped to{' '}
              <strong className="text-white">{confirmRepublishTarget.channelName}</strong> (
              {confirmRepublishTarget.channelType}).
            </p>
            <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3 text-[11px] text-slate-400 mb-5 leading-relaxed">
              <strong className="text-slate-200 block mb-0.5">Data Consistency Protection:</strong>
              Do you want to push again? Pushing again will update and synchronize the latest price, stock levels, and product details on{' '}
              {confirmRepublishTarget.channelName} without creating duplicate listings or redundant mappings.
            </div>

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmRepublishTarget(null)}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const { markupsPayload, configsPayload } = buildPublishPayloadOverrides([confirmRepublishTarget.channelId]);
                  publishMutation.mutate({
                    id: confirmRepublishTarget.productId,
                    channelConnectionId: confirmRepublishTarget.channelId,
                    channelMarkups: markupsPayload,
                    channelConfigs: configsPayload,
                    forceRepublish: true,
                  });
                  setConfirmRepublishTarget(null);
                }}
                disabled={publishingId === confirmRepublishTarget.productId}
                className="bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-lg shadow-amber-600/30 transition disabled:opacity-50 flex items-center gap-2 cursor-pointer"
              >
                {publishingId === confirmRepublishTarget.productId ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : null}
                <span>Yes, Push Again</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL 5: Export CSV Confirmation Modal */}
      {isExportModalOpen && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-200">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-md w-full p-6 shadow-2xl relative">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div className="w-12 h-12 rounded-2xl bg-brand-500/10 border border-brand-500/20 flex items-center justify-center text-brand-400">
                <Download className="w-6 h-6" />
              </div>
              <button
                type="button"
                onClick={() => !isExporting && setIsExportModalOpen(false)}
                className="text-slate-500 hover:text-white text-lg font-bold p-1 rounded-lg transition"
                disabled={isExporting}
              >
                &times;
              </button>
            </div>

            <h3 className="text-base font-bold text-white mb-2">
              Export Products Catalog
            </h3>
            <p className="text-xs text-slate-300 leading-relaxed mb-4">
              Do you want to export your master product catalog? This will generate and download a comprehensive CSV spreadsheet with all product details, SKUs, prices, barcodes, and live inventory levels.
            </p>

            <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3.5 text-xs mb-5 space-y-2">
              <div className="flex items-center justify-between text-slate-400">
                <span>File Format:</span>
                <span className="text-white font-mono font-semibold">CSV (.csv spreadsheet)</span>
              </div>
              {pagination?.total !== undefined && (
                <div className="flex items-center justify-between text-slate-400">
                  <span>Total Master Products:</span>
                  <span className="text-brand-400 font-mono font-bold">{pagination.total}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-slate-400">
                <span>Included Fields:</span>
                <span className="text-slate-300">SKU, Title, Brand, Cost, Retail, Stock</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsExportModalOpen(false)}
                disabled={isExporting}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExportCsv}
                disabled={isExporting}
                className="bg-brand-600 hover:bg-brand-500 text-white text-xs font-semibold px-4 py-2.5 rounded-xl shadow-lg shadow-brand-600/30 transition disabled:opacity-50 flex items-center gap-2 cursor-pointer"
              >
                {isExporting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>Exporting...</span>
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" />
                    <span>Export CSV</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Unmap from Channels & Store Management Modal */}
      {productToDelete && (() => {
        const prodMappings = getProductMappings(productToDelete._id);
        const mappedChannels = (channelsData || []).filter((channel: any) => {
          const chId = channel._id?._id || channel._id?.id || channel._id;
          return prodMappings.some((m: any) => {
            const mChId = m.channelConnectionId?._id || m.channelConnectionId;
            return String(mChId) === String(chId) && m.status !== 'UNMAPPED';
          });
        });

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-lg w-full shadow-2xl relative animate-in fade-in zoom-in-95 duration-150">
              <div className="flex items-start gap-3">
                <div className="p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-400 shrink-0">
                  <Unlink className="w-6 h-6" />
                </div>
                <div className="flex-1">
                  <h3 className="text-base font-bold text-white">Unmap Product from Stores</h3>
                  <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                    Unmap this product from individual stores or unmap from all channels. The master canonical product remains safe in your platform catalog.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setProductToDelete(null);
                    setShowPlatformDeleteConfirm(false);
                  }}
                  className="text-slate-500 hover:text-white text-lg font-bold p-1 rounded-lg transition"
                >
                  &times;
                </button>
              </div>

              {/* Product Info Summary */}
              <div className="mt-4 p-3 bg-slate-950/80 rounded-xl border border-slate-800/80 space-y-1.5 text-xs">
                <div className="flex justify-between items-center">
                  <span className="text-slate-400 font-medium">Product Title:</span>
                  <span className="text-white font-semibold truncate max-w-[260px]">{productToDelete.title}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-slate-400 font-medium">Master SKU:</span>
                  <span className="text-slate-200 font-mono font-semibold">{productToDelete.masterSku}</span>
                </div>
                <div className="flex justify-between items-center">
                  <span className="text-slate-400 font-medium">Active Stores:</span>
                  <span className="text-emerald-400 font-semibold">
                    {mappedChannels.length > 0
                      ? `${mappedChannels.length} Connected (${mappedChannels.map((c: any) => c.name).join(', ')})`
                      : '0 Mapped (Catalog Only)'}
                  </span>
                </div>
              </div>

              {/* Store Deletion Option Checkbox */}
              <label className="mt-3 flex items-start gap-2.5 p-3 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer hover:border-slate-700 transition">
                <input
                  type="checkbox"
                  checked={deleteFromStores}
                  onChange={(e) => setDeleteFromStores(e.target.checked)}
                  className="mt-0.5 rounded border-slate-700 text-brand-600 focus:ring-0 focus:ring-offset-0 bg-slate-900 accent-brand-500"
                />
                <div className="space-y-0.5">
                  <span className="text-xs font-semibold text-slate-200 block">
                    Also delete / end listings on external stores (Shopify, eBay)
                  </span>
                  <p className="text-[11px] text-slate-400 leading-normal">
                    {deleteFromStores
                      ? 'Checked: When unmapping, the active product listing is removed from Shopify / ended on eBay.'
                      : 'Unchecked: External listings remain live and active on Shopify & eBay; only platform mappings are detached.'}
                  </p>
                </div>
              </label>

              {/* Connected Stores Boxes */}
              <div className="mt-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-slate-300">
                  <span>Connected Store Listings ({mappedChannels.length})</span>
                  {mappedChannels.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        unmapAllChannelsMutation.mutate({
                          productId: productToDelete._id,
                          deleteFromStores,
                        })
                      }
                      disabled={isUnmappingAll || unmapSingleChannelMutation.isPending}
                      className="text-[11px] font-bold text-amber-400 hover:text-amber-300 flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                    >
                      {isUnmappingAll ? (
                        <>
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>Unmapping All Stores...</span>
                        </>
                      ) : (
                        <>
                          <Unlink className="w-3 h-3" />
                          <span>Unmap from All Stores</span>
                        </>
                      )}
                    </button>
                  )}
                </div>

                {mappedChannels.length > 0 ? (
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {mappedChannels.map((channel: any) => {
                      const chId = channel._id?._id || channel._id?.id || channel._id;
                      const badge = getChannelBadge(channel.channelType);
                      const isThisUnmapping =
                        unmapSingleChannelMutation.isPending && unmappingChannelId === chId;

                      return (
                        <div
                          key={chId}
                          className="p-3 bg-slate-950/70 border border-slate-800 rounded-xl flex items-center justify-between gap-3 hover:border-slate-700 transition"
                        >
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
                              {badge.icon}
                            </div>
                            <div>
                              <div className="text-xs font-bold text-white flex items-center gap-1.5">
                                <span>{channel.name}</span>
                                <span className="text-[9px] px-1.5 py-0.5 rounded font-semibold bg-slate-800 text-slate-400 border border-slate-700">
                                  {badge.label}
                                </span>
                              </div>
                              <span className="text-[10px] text-emerald-400 font-medium">Mapped & Synced</span>
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              unmapSingleChannelMutation.mutate({
                                productId: productToDelete._id,
                                channelConnectionId: chId,
                                deleteFromStore: deleteFromStores,
                              })
                            }
                            disabled={isThisUnmapping || isUnmappingAll}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-red-500/10 hover:bg-red-600 text-red-400 hover:text-white rounded-lg border border-red-500/20 hover:border-red-500 transition text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {isThisUnmapping ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>Unmapping...</span>
                              </>
                            ) : (
                              <>
                                <Unlink className="w-3.5 h-3.5" />
                                <span>Unmap from {badge.label}</span>
                              </>
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="p-4 bg-slate-950/60 border border-slate-800 rounded-xl text-center space-y-1">
                    <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto" />
                    <p className="text-xs font-semibold text-slate-200">
                      Product is 0 Mapped across all stores.
                    </p>
                    <p className="text-[11px] text-slate-400">
                      It remains safely preserved in your Master Platform Catalog.
                    </p>
                  </div>
                )}
              </div>

              {/* Platform Safety Guarantee Callout */}
              <div className="mt-4 p-3 bg-emerald-950/30 border border-emerald-500/20 rounded-xl text-[11px] text-emerald-300 flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
                <span>
                  <strong>Master Platform Preservation:</strong> Unmapping will disconnect external store listings without deleting your product, variants, or inventory from our platform.
                </span>
              </div>

              {/* Separated Permanent Delete Danger Zone (Global Master Catalog Only) */}
              {!channelId ? (
                <div className="mt-4 pt-3 border-t border-slate-800/80">
                  {!showPlatformDeleteConfirm ? (
                    <div className="flex items-center justify-between text-xs">
                      <button
                        type="button"
                        onClick={() => setShowPlatformDeleteConfirm(true)}
                        className="text-[11px] text-red-400 hover:text-red-300 transition underline cursor-pointer"
                      >
                        Delete entire product from platform catalog instead?
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setProductToDelete(null);
                          setShowPlatformDeleteConfirm(false);
                        }}
                        className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition cursor-pointer"
                      >
                        Done / Close
                      </button>
                    </div>
                  ) : (
                  <div className="p-3 bg-red-950/40 border border-red-500/30 rounded-xl space-y-2">
                    <div className="flex items-start gap-2 text-red-300 text-[11px]">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
                      <span>
                        <strong>Permanent Catalog Deletion:</strong> This will permanently delete <em>{productToDelete.title}</em>, its variants, and stock from our database.
                      </span>
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setShowPlatformDeleteConfirm(false)}
                        className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs font-semibold transition cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeletingId(productToDelete._id);
                          deleteMutation.mutate({ id: productToDelete._id, deleteFromStores });
                        }}
                        disabled={deleteMutation.isPending}
                        className="flex items-center gap-1.5 px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-lg text-xs font-bold shadow-lg shadow-red-600/30 transition cursor-pointer disabled:opacity-50"
                      >
                        {deleteMutation.isPending ? (
                          <>
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            <span>Deleting from Platform...</span>
                          </>
                        ) : (
                          <>
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>Permanently Delete from Platform</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </div>
              ) : (
                <div className="mt-4 pt-3 border-t border-slate-800/80 flex justify-end">
                  <button
                    type="button"
                    onClick={() => {
                      setProductToDelete(null);
                      setShowPlatformDeleteConfirm(false);
                    }}
                    className="px-4 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition cursor-pointer"
                  >
                    Done / Close
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* MODAL 4: 0-Mapped & Channel Gap Master Modal */}
      <ZeroMappedModal
        isOpen={isZeroMappedModalOpen}
        initialFilter={zeroMappedInitialFilter}
        onClose={() => setIsZeroMappedModalOpen(false)}
        onSuccessNotification={(msg) => {
          setNotification({ type: 'success', text: msg });
          setTimeout(() => setNotification(null), 8000);
        }}
      />

      {/* Floating Bulk Action Bar */}
      {!channelId && selectedProductIds.length > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 bg-slate-900/95 border border-slate-700/80 backdrop-blur-md px-5 py-3 rounded-2xl shadow-2xl flex items-center gap-4 text-xs animate-in fade-in slide-in-from-bottom-4 duration-200">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-brand-500 animate-pulse"></span>
            <span className="font-bold text-white">
              {selectedProductIds.length} {selectedProductIds.length === 1 ? 'product' : 'products'} selected
            </span>
          </div>

          <div className="h-4 w-px bg-slate-700"></div>

          <button
            type="button"
            onClick={() => setSelectedProductIds([])}
            className="text-slate-400 hover:text-slate-200 font-medium transition cursor-pointer"
          >
            Deselect All
          </button>

          <button
            type="button"
            onClick={() => {
              setBulkDeleteConfirmationText('');
              setBulkDeleteFromStores(false);
              setIsBulkDeleteModalOpen(true);
            }}
            disabled={bulkDeleteMutation.isPending}
            className="flex items-center gap-2 px-3.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-xl font-bold shadow-lg shadow-red-600/30 transition cursor-pointer disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete Selected ({selectedProductIds.length})</span>
          </button>
        </div>
      )}

      {/* MODAL: Bulk Delete Confirmation Modal */}
      {isBulkDeleteModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="bg-slate-900 border border-red-500/40 rounded-2xl p-6 max-w-lg w-full shadow-2xl relative animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start gap-3">
              <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 shrink-0">
                <AlertTriangle className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="text-base font-bold text-white">
                  Bulk Delete {selectedProductIds.length} Products
                </h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  Permanently remove the selected products from your catalog and optionally delete their live listings on connected sales channels.
                </p>
              </div>
            </div>

            {/* Selected Products Preview */}
            <div className="mt-4 p-3.5 bg-slate-950/80 rounded-xl border border-slate-800/80 text-xs">
              <div className="text-slate-400 font-medium mb-2 flex items-center justify-between">
                <span>Selected products:</span>
                <span className="text-brand-400 font-bold">{selectedProductIds.length} Total</span>
              </div>
              <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1 divide-y divide-slate-850">
                {products
                  .filter((p: any) => selectedProductIds.includes(p._id))
                  .slice(0, 8)
                  .map((p: any) => (
                    <div key={p._id} className="pt-1.5 first:pt-0 flex items-center justify-between text-[11px]">
                      <span className="text-slate-300 font-semibold truncate max-w-[240px]">{p.title}</span>
                      <span className="font-mono text-slate-500 font-bold text-[10px]">{p.masterSku}</span>
                    </div>
                  ))}
                {selectedProductIds.length > 8 && (
                  <div className="pt-2 text-center text-slate-500 text-[11px] font-medium">
                    ...and {selectedProductIds.length - 8} more products
                  </div>
                )}
              </div>
            </div>

            {/* Store Deletion Option Checkbox */}
            <label className="mt-4 flex items-start gap-3 p-3.5 rounded-xl bg-slate-950 border border-slate-800 cursor-pointer hover:border-slate-700 transition">
              <input
                type="checkbox"
                checked={bulkDeleteFromStores}
                onChange={(e) => setBulkDeleteFromStores(e.target.checked)}
                className="mt-0.5 rounded border-slate-700 text-red-500 focus:ring-0 focus:ring-offset-0 bg-slate-900 accent-red-500"
              />
              <div className="space-y-0.5">
                <span className="text-xs font-semibold text-slate-200 block">
                  Also delete active listings from external stores (Shopify, eBay, Custom Stores)
                </span>
                <p className="text-[11px] text-slate-400 leading-normal">
                  {bulkDeleteFromStores
                    ? 'Warning: Active listings will be permanently deleted from connected sales channels.'
                    : 'Unchecked: External listings remain live on Shopify & eBay; platform catalog records and mappings will be deleted.'}
                </p>
              </div>
            </label>

            {/* Safety Confirmation Input */}
            <div className="mt-4">
              <label className="block text-[11px] font-medium text-slate-400 mb-1">
                Type <strong className="text-red-400 font-bold">DELETE</strong> to confirm:
              </label>
              <input
                type="text"
                value={bulkDeleteConfirmationText}
                onChange={(e) => setBulkDeleteConfirmationText(e.target.value)}
                placeholder="DELETE"
                className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-600 focus:border-red-500 focus:ring-1 focus:ring-red-500 outline-none uppercase font-semibold tracking-wider"
              />
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => {
                  setIsBulkDeleteModalOpen(false);
                  setBulkDeleteConfirmationText('');
                }}
                disabled={bulkDeleteMutation.isPending}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  bulkDeleteMutation.mutate({
                    productIds: selectedProductIds,
                    deleteFromStores: bulkDeleteFromStores,
                  });
                }}
                disabled={
                  bulkDeleteMutation.isPending ||
                  bulkDeleteConfirmationText.trim().toUpperCase() !== 'DELETE'
                }
                className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-red-600/30 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {bulkDeleteMutation.isPending ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Deleting {selectedProductIds.length} Products...</span>
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Confirm Bulk Delete</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: Publish Existing Master Catalog Products to This Store */}
      {channelId && isPublishMasterModalOpen && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl max-w-2xl w-full p-6 shadow-2xl relative">
            <div className="flex items-start justify-between gap-4 mb-4">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <UploadCloud className="w-5 h-5 text-purple-400" />
                  <span>Publish from Master Catalog to This Store</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Select any product from your Master Catalog that is not yet listed in this store.
                </p>
              </div>
              <button
                onClick={() => setIsPublishMasterModalOpen(false)}
                className="text-slate-500 hover:text-white text-lg font-bold p-1 rounded-lg transition"
              >
                &times;
              </button>
            </div>

            <div className="mb-4 relative">
              <input
                type="text"
                value={masterSearch}
                onChange={(e) => setMasterSearch(e.target.value)}
                placeholder="Search master catalog by title or SKU..."
                className="w-full px-4 py-2 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs pl-9 outline-none focus:ring-2 focus:ring-brand-500"
              />
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
            </div>

            <div className="space-y-2.5 max-h-[55vh] overflow-y-auto pr-1">
              {loadingUnmappedMaster ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  Loading Master Catalog products...
                </div>
              ) : unmappedMasterData && unmappedMasterData.length > 0 ? (
                unmappedMasterData.map((mp: any) => {
                  const isPublishingThis = publishingMasterId === mp._id;
                  return (
                    <div
                      key={mp._id}
                      className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3.5 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white truncate">{mp.title}</div>
                        <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                          SKU: {mp.masterSku} &bull; {format(mp.defaultRetailPrice)} &bull; Stock: {mp.totalStock ?? 0}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isPublishingThis}
                        onClick={async () => {
                          setPublishingMasterId(mp._id);
                          try {
                            await publishMutation.mutateAsync({
                              id: mp._id,
                              channelConnectionId: channelId,
                              channelConnectionIds: [channelId],
                            });
                            await queryClient.invalidateQueries({
                              queryKey: ['master-products-not-in-store', channelId],
                            });
                          } catch {
                            // Handled by publishMutation.onError
                          } finally {
                            setPublishingMasterId(null);
                          }
                        }}
                        className="shrink-0 flex items-center gap-1.5 bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold px-3.5 py-2 rounded-xl transition disabled:opacity-50"
                      >
                        <UploadCloud className="w-3.5 h-3.5" />
                        <span>{isPublishingThis ? 'Publishing...' : 'Publish to Store'}</span>
                      </button>
                    </div>
                  );
                })
              ) : (
                <div className="py-10 text-center text-xs text-slate-400">
                  All Master Catalog products are already published to this store, or no matches found.
                </div>
              )}
            </div>

            <div className="flex justify-end pt-4 mt-4 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setIsPublishMasterModalOpen(false)}
                className="px-4 py-2 rounded-xl text-xs text-slate-400 hover:text-white transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VARIATIONS DETAILS POPUP MODAL */}
      {variationModalProduct && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full p-6 shadow-2xl flex flex-col max-h-[88vh]">
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4 shrink-0">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <Layers className="w-5 h-5 text-pink-400" />
                  <span>Product Variations ({variationModalProduct.variants?.length || 0})</span>
                </h3>
                <p className="text-xs text-slate-300 font-semibold mt-1">
                  {decodeHtmlText(variationModalProduct.title)}
                </p>
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-slate-400 mt-1">
                  <span>
                    SKU: <strong className="text-brand-300">{variationModalProduct.displaySku || variationModalProduct.masterSku}</strong>
                  </span>
                  {variationModalProduct.primaryListingId && (
                    <span>
                      Listing ID: <strong className="text-slate-200">{variationModalProduct.primaryListingId}</strong>
                    </span>
                  )}
                  <span>
                    Total Stock: <strong className="text-emerald-400">{variationModalProduct.totalStock ?? 0}</strong>
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setVariationModalProduct(null)}
                className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-xs cursor-pointer"
              >
                &times;
              </button>
            </div>

            <div className="overflow-y-auto mt-4 flex-1 border border-slate-800 rounded-xl">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-800/80 text-slate-300 uppercase text-[10px] font-bold sticky top-0">
                  <tr>
                    <th className="py-2.5 px-3">Variation Title</th>
                    <th className="py-2.5 px-3">SKU</th>
                    <th className="py-2.5 px-3 text-right">Cost</th>
                    <th className="py-2.5 px-3 text-right">Profit</th>
                    <th className="py-2.5 px-3 text-right">Default Price</th>
                    <th className="py-2.5 px-3 text-right">Store Price</th>
                    <th className="py-2.5 px-3 text-center">Stock</th>
                    <th className="py-2.5 px-3 text-center">Mapping</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {(variationModalProduct.variants || []).map((v: any) => {
                    const vStorePrices: any[] = Array.isArray(v.storePrices) ? v.storePrices : [];
                    return (
                      <tr key={v._id || v.sku} className="hover:bg-slate-800/40">
                        <td className="py-2.5 px-3 font-medium text-slate-200 min-w-[240px] max-w-[360px]">
                          <div className="leading-snug break-words" title={decodeHtmlText(v.title)}>
                            {decodeHtmlText(v.title)}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 font-mono text-[11px] text-brand-300">
                          {v.displaySku || v.sku}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-slate-300">
                          {format(v.costPrice ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono text-emerald-400">
                          +{format(v.profit ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono font-bold text-white">
                          {format(v.retailPrice ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono">
                          {vStorePrices.length > 0 ? (
                            <div className="flex flex-col items-end gap-0.5">
                              {vStorePrices.map((sp: any) => (
                                <span key={sp.channelConnectionId} className="text-[11px] text-emerald-400 font-bold">
                                  {sp.channelType === 'EBAY' ? 'eBay' : sp.channelType === 'SHOPIFY' ? 'Shopify' : sp.channelName}:{' '}
                                  {format(sp.price)}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-[10px] text-slate-500">Not Listed</span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-center font-mono font-bold text-emerald-400">
                          {v.trackedStock ?? 0}
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          {(v.mappedCount ?? 0) > 0 ? (
                            <span className="px-2 py-0.5 rounded bg-purple-950/80 text-purple-300 border border-purple-800/60 text-[10px] font-bold">
                              {v.mappedCount} mapped
                            </span>
                          ) : (
                            <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-400 text-[10px]">
                              Unmapped
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between pt-4 mt-4 border-t border-slate-800 shrink-0">
              <button
                type="button"
                onClick={() => {
                  const prod = variationModalProduct;
                  setVariationModalProduct(null);
                  openPushModal(prod);
                }}
                className="px-4 py-2 rounded-xl bg-brand-600/20 hover:bg-brand-600 text-brand-300 hover:text-white border border-brand-500/30 text-xs font-semibold transition cursor-pointer"
              >
                Open Channels &amp; Push
              </button>
              <button
                type="button"
                onClick={() => setVariationModalProduct(null)}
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
