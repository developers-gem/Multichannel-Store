'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import Link from 'next/link';
import {
  ArrowLeft,
  Plus,
  Trash2,
  CheckCircle2,
  AlertCircle,
  Share2,
  UploadCloud,
  Check,
  Store,
  Loader2,
  X,
  Layers,
  Boxes,
  ExternalLink,
  ShieldCheck,
  Sparkles,
  Percent,
  Calculator,
} from 'lucide-react';
import { useCurrency } from '@/lib/currency';
import { calculateChannelPricing, syncPriceAndProfit } from '@multichannel/shared';

export function AddProductView({ channelId }: { channelId?: string }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { symbol, format } = useCurrency();
  const backUrl = channelId ? `/stores/${channelId}/products` : '/products';

  const [formData, setFormData] = useState({
    title: 'Wireless Active Noise-Cancelling Headphones',
    masterSku: 'TECH-ANC-100',
    brand: 'AcoustiQ',
    category: 'Electronics / Audio',
    description: 'High-performance over-ear headphones with 40-hour battery life and fast charging.',
    defaultCostPrice: 45.0,
    defaultProfit: 0,
    defaultRetailPrice: 45.0,
    defaultShippingPrice: 0,
    defaultInitialStock: 100,
    vatEnabled: false,
    vatRate: 20,
  });

  const [variants, setVariants] = useState<Array<{
    sku: string;
    barcode?: string;
    title: string;
    options: Array<{ name: string; value: string }>;
    costPrice: number;
    profit: number;
    retailPrice: number;
    shippingPrice?: number;
    vatEnabled: boolean;
    vatRate: number;
    initialStock: number;
  }>>([
    {
      sku: 'TECH-ANC-100-BLK',
      barcode: '850012345678',
      title: 'Midnight Black',
      options: [{ name: 'Color', value: 'Black' }],
      costPrice: 45.0,
      profit: 0,
      retailPrice: 45.0,
      shippingPrice: undefined,
      vatEnabled: false,
      vatRate: 20,
      initialStock: 150,
    },
    {
      sku: 'TECH-ANC-100-SLV',
      barcode: '850012345679',
      title: 'Lunar Silver',
      options: [{ name: 'Color', value: 'Silver' }],
      costPrice: 45.0,
      profit: 0,
      retailPrice: 45.0,
      shippingPrice: undefined,
      vatEnabled: false,
      vatRate: 20,
      initialStock: 80,
    },
  ]);

  const [error, setError] = useState<string | null>(null);
  const [isSubmittingOnly, setIsSubmittingOnly] = useState(false);

  // Platform charges / markups per channel
  const [channelMarkups, setChannelMarkups] = useState<Record<string, number>>({});
  const [customMarkupInputs, setCustomMarkupInputs] = useState<Record<string, string>>({});

  // Fetch connected channels
  const { data: channels, isLoading: isLoadingChannels } = useQuery({
    queryKey: ['channel-connections'],
    queryFn: async () => {
      const res: any = await api.get('/channels');
      return res.data;
    },
  });

  const activeChannels = useMemo(() => {
    const allActive = (channels || []).filter((c: any) => c.status === 'ACTIVE');
    if (channelId) {
      return allActive.filter((c: any) => String(c._id?._id || c._id?.id || c._id) === String(channelId));
    }
    return allActive;
  }, [channels, channelId]);

  // Selected channels state
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [channelsInitialized, setChannelsInitialized] = useState(false);
  const [isChannelModalOpen, setIsChannelModalOpen] = useState(false);

  // Reset initialization when channelId changes
  useEffect(() => {
    setChannelsInitialized(false);
  }, [channelId]);

  // Progress dialog state during multi-channel push
  const [pushProgress, setPushProgress] = useState<{
    isOpen: boolean;
    stage: 'creating' | 'pushing' | 'completed' | 'error';
    createdProduct?: any;
    results: Array<{
      channelId: string;
      channelName: string;
      channelType: string;
      status: 'pending' | 'in_progress' | 'success' | 'failed';
      message?: string;
    }>;
    errorText?: string;
  } | null>(null);

  // Pre-select active channels & set default platform charges (Shopify=5%, eBay=15%, Amazon=15%, default=10%)
  useEffect(() => {
    if (activeChannels.length > 0 && !channelsInitialized) {
      setSelectedChannelIds(
        activeChannels.map((c: any) => c._id?._id || c._id?.id || c._id)
      );

      setChannelMarkups((prev) => {
        const next = { ...prev };
        for (const ch of activeChannels) {
          const chId = ch._id?._id || ch._id?.id || ch._id;
          if (next[chId] === undefined) {
            const type = (ch.channelType || '').toUpperCase();
            if (type === 'SHOPIFY') next[chId] = 5;
            else if (type === 'EBAY') next[chId] = 15;
            else if (type === 'AMAZON') next[chId] = 15;
            else next[chId] = 10;
          }
        }
        return next;
      });

      setChannelsInitialized(true);
    }
  }, [activeChannels, channelsInitialized]);

  // Base platform cost, profit, retail price, shipping, and VAT used for live channel card previews
  const baseCostPrice = useMemo(() => {
    if (variants.length > 0) {
      const firstCost = variants[0]?.costPrice;
      if (typeof firstCost === 'number' && !isNaN(firstCost) && firstCost >= 0) {
        return firstCost;
      }
    }
    return typeof formData.defaultCostPrice === 'number' && !isNaN(formData.defaultCostPrice)
      ? formData.defaultCostPrice
      : 0;
  }, [variants, formData.defaultCostPrice]);

  const baseProfit = useMemo(() => {
    if (variants.length > 0) {
      const firstProfit = variants[0]?.profit;
      if (typeof firstProfit === 'number' && !isNaN(firstProfit) && firstProfit >= 0) {
        return firstProfit;
      }
    }
    return typeof formData.defaultProfit === 'number' && !isNaN(formData.defaultProfit)
      ? formData.defaultProfit
      : 0;
  }, [variants, formData.defaultProfit]);

  const basePlatformPrice = useMemo(() => {
    if (variants.length > 0) {
      const firstPrice = variants[0]?.retailPrice;
      if (typeof firstPrice === 'number' && !isNaN(firstPrice) && firstPrice >= 0) {
        return firstPrice;
      }
    }
    return typeof formData.defaultRetailPrice === 'number' && !isNaN(formData.defaultRetailPrice)
      ? formData.defaultRetailPrice
      : 0;
  }, [variants, formData.defaultRetailPrice]);

  // Base shipping price used for calculations
  const baseShippingPrice = useMemo(() => {
    if (variants.length > 0) {
      const firstShipping = variants[0]?.shippingPrice;
      if (typeof firstShipping === 'number' && !isNaN(firstShipping) && firstShipping > 0) {
        return firstShipping;
      }
    }
    return typeof formData.defaultShippingPrice === 'number' && !isNaN(formData.defaultShippingPrice) && formData.defaultShippingPrice > 0
      ? formData.defaultShippingPrice
      : 0;
  }, [variants, formData.defaultShippingPrice]);

  const baseVatEnabled = useMemo(() => {
    if (variants.length > 0) {
      return Boolean(variants[0]?.vatEnabled);
    }
    return Boolean(formData.vatEnabled);
  }, [variants, formData.vatEnabled]);

  const baseVatRate = useMemo(() => {
    if (!baseVatEnabled) return 0;
    if (variants.length > 0) {
      return typeof variants[0]?.vatRate === 'number' && !isNaN(variants[0].vatRate) ? variants[0].vatRate : 20;
    }
    return typeof formData.vatRate === 'number' && !isNaN(formData.vatRate) ? formData.vatRate : 20;
  }, [variants, formData.vatRate, baseVatEnabled]);

  const toggleChannelSelection = (id: string) => {
    if (channelId) return; // Locked to this specific store when inside a store dashboard
    setSelectedChannelIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const selectAllChannels = () => {
    setSelectedChannelIds(
      activeChannels.map((c: any) => c._id?._id || c._id?.id || c._id)
    );
  };

  const deselectAllChannels = () => {
    setSelectedChannelIds([]);
  };

  const addVariant = () => {
    const nextIdx = variants.length + 1;
    setVariants((prev) => [
      ...prev,
      {
        sku: `${formData.masterSku || 'SKU'}-VAR-${nextIdx}`,
        barcode: '',
        title: `Variant ${nextIdx}`,
        options: [{ name: 'Option', value: 'Default' }],
        costPrice: formData.defaultCostPrice || 0,
        profit: formData.defaultProfit || 0,
        retailPrice: formData.defaultRetailPrice || 0,
        shippingPrice: formData.defaultShippingPrice > 0 ? formData.defaultShippingPrice : undefined,
        vatEnabled: Boolean(formData.vatEnabled),
        vatRate: typeof formData.vatRate === 'number' && !isNaN(formData.vatRate) ? formData.vatRate : 20,
        initialStock: formData.defaultInitialStock || 50,
      },
    ]);
  };

  // Remove individual variant (allows deleting all variants)
  const removeVariant = (index: number) => {
    setVariants((prev) => prev.filter((_, i) => i !== index));
  };

  // Clear all variants (switches product to Simple Product mode)
  const removeAllVariants = () => {
    setVariants([]);
  };

  const updateVariant = (index: number, field: string, val: any) => {
    setVariants((prev) =>
      prev.map((v, i) => (i === index ? { ...v, [field]: val } : v))
    );
  };

  const updateVariantPriceSync = (
    index: number,
    changedField: 'cost' | 'profit' | 'retail',
    rawValue: number
  ) => {
    const val = isNaN(rawValue) ? 0 : Math.max(0, rawValue);
    setVariants((prev) =>
      prev.map((v, i) => {
        if (i !== index) return v;
        const synced = syncPriceAndProfit({
          costPrice: changedField === 'cost' ? val : v.costPrice,
          profit: changedField === 'profit' ? val : v.profit,
          retailPrice: changedField === 'retail' ? val : v.retailPrice,
          changedField,
        });
        return {
          ...v,
          costPrice: synced.costPrice,
          profit: synced.profit,
          retailPrice: synced.retailPrice,
        };
      })
    );
  };

  const updateMasterPriceSync = (
    changedField: 'cost' | 'profit' | 'retail',
    rawValue: number
  ) => {
    const val = isNaN(rawValue) ? 0 : Math.max(0, rawValue);
    setFormData((prev) => {
      const synced = syncPriceAndProfit({
        costPrice: changedField === 'cost' ? val : prev.defaultCostPrice,
        profit: changedField === 'profit' ? val : prev.defaultProfit,
        retailPrice: changedField === 'retail' ? val : prev.defaultRetailPrice,
        changedField,
      });
      return {
        ...prev,
        defaultCostPrice: synced.costPrice,
        defaultProfit: synced.profit,
        defaultRetailPrice: synced.retailPrice,
      };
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
          label: type || 'Sales Channel',
          icon: '🌐',
          bg: 'bg-purple-950/80 text-purple-400 border-purple-800/80',
          borderActive: 'border-purple-500 bg-purple-950/20 shadow-purple-500/10',
          defaultFee: 10,
        };
    }
  };

  const validateForm = () => {
    if (!formData.title?.trim()) {
      setError('Product Title is required.');
      return false;
    }
    if (!formData.masterSku?.trim()) {
      setError('Master SKU is required.');
      return false;
    }

    if (variants.length === 0) {
      if (
        typeof formData.defaultRetailPrice !== 'number' ||
        isNaN(formData.defaultRetailPrice) ||
        formData.defaultRetailPrice < 0.99
      ) {
        setError('Please enter a valid Platform Retail Price (minimum 0.99 required for marketplace channels like eBay).');
        return false;
      }
      if (
        typeof formData.defaultInitialStock !== 'number' ||
        isNaN(formData.defaultInitialStock) ||
        formData.defaultInitialStock < 0
      ) {
        setError('Please enter a valid Initial Stock Quantity (0 or higher).');
        return false;
      }
    } else {
      for (let i = 0; i < variants.length; i++) {
        const v = variants[i];
        if (!v.sku?.trim()) {
          setError(`Variant ${i + 1} (${v.title || 'Untitled'}) must have a valid SKU.`);
          return false;
        }
        if (typeof v.retailPrice !== 'number' || isNaN(v.retailPrice) || v.retailPrice < 0.99) {
          setError(`Variant ${i + 1} (${v.sku}) must have a valid Retail Price of at least 0.99 (eBay requires a minimum price of 0.99).`);
          return false;
        }
      }
    }

    setError(null);
    return true;
  };

  // Create Master Product Only (without publishing to channels)
  const handleCreateOnly = async () => {
    if (!validateForm()) return;
    try {
      setIsSubmittingOnly(true);
      const cleanVariants = variants.map((v) => {
        const vShipping = typeof v.shippingPrice === 'number' && !isNaN(v.shippingPrice) && v.shippingPrice > 0
          ? v.shippingPrice
          : (typeof formData.defaultShippingPrice === 'number' && !isNaN(formData.defaultShippingPrice) && formData.defaultShippingPrice > 0 ? formData.defaultShippingPrice : 0);

        return {
          ...v,
          retailPrice: typeof v.retailPrice === 'number' && !isNaN(v.retailPrice) && v.retailPrice >= 0.99 ? v.retailPrice : (typeof formData.defaultRetailPrice === 'number' && formData.defaultRetailPrice >= 0.99 ? formData.defaultRetailPrice : 0.99),
          shippingCharge: vShipping,
          costPrice: typeof v.costPrice === 'number' && !isNaN(v.costPrice) && v.costPrice >= 0 ? v.costPrice : 0,
          profit: typeof v.profit === 'number' && !isNaN(v.profit) && v.profit >= 0 ? v.profit : 0,
          vatEnabled: Boolean(v.vatEnabled),
          vatRate: Boolean(v.vatEnabled) && typeof v.vatRate === 'number' && !isNaN(v.vatRate) ? Math.max(0, Math.min(100, v.vatRate)) : 0,
          initialStock: typeof v.initialStock === 'number' && !isNaN(v.initialStock) && v.initialStock >= 0 ? Math.floor(v.initialStock) : 0,
        };
      });

      const effectiveShipping = typeof formData.defaultShippingPrice === 'number' && !isNaN(formData.defaultShippingPrice) && formData.defaultShippingPrice > 0
        ? formData.defaultShippingPrice
        : (cleanVariants[0]?.shippingCharge || 0);

      const payload: any = {
        ...formData,
        defaultProfit: formData.defaultProfit || 0,
        profit: formData.defaultProfit || 0,
        defaultShippingPrice: effectiveShipping,
        shippingCharge: effectiveShipping,
        shippingPrice: effectiveShipping,
        defaultVatEnabled: false,
        vatEnabled: false,
        defaultVatRate: 0,
        vatRate: 0,
        defaultInitialStock: Math.floor(formData.defaultInitialStock || 0),
        variants: cleanVariants,
      };
      if (channelId) {
        payload.channelConnectionId = channelId;
      }
      await api.post('/products', payload);
      queryClient.invalidateQueries({ queryKey: ['canonical-products'] });
      queryClient.invalidateQueries({ queryKey: ['product-mappings'] });
      queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] });
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-count'] });
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-products'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-movements'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });
      router.push(backUrl);
    } catch (err: any) {
      setIsSubmittingOnly(false);
      setError(err?.response?.data?.error?.message || err.message || 'Failed to create master product');
    }
  };

  // Push to Selected Channels Flow with Channel-specific Platform Charges
  const handlePushToChannels = async (targetChannelIds: string[]) => {
    if (!validateForm()) return;

    if (targetChannelIds.length === 0) {
      setIsChannelModalOpen(true);
      return;
    }

    setIsChannelModalOpen(false);

    const targetChannels = activeChannels.filter((c: any) => {
      const chId = c._id?._id || c._id?.id || c._id;
      return targetChannelIds.includes(chId);
    });

    const initialSteps = targetChannels.map((c: any) => {
      const chId = c._id?._id || c._id?.id || c._id;
      return {
        channelId: chId,
        channelName: c.name,
        channelType: c.channelType,
        status: 'pending' as const,
        message: 'Waiting in queue...',
      };
    });

    setPushProgress({
      isOpen: true,
      stage: 'creating',
      results: initialSteps,
    });

    try {
      // Step 1: Create Canonical Product & Variants
      const cleanVariants = variants.map((v) => {
        const vShipping = typeof v.shippingPrice === 'number' && !isNaN(v.shippingPrice) && v.shippingPrice > 0
          ? v.shippingPrice
          : (typeof formData.defaultShippingPrice === 'number' && !isNaN(formData.defaultShippingPrice) && formData.defaultShippingPrice > 0 ? formData.defaultShippingPrice : 0);

        return {
          ...v,
          retailPrice: typeof v.retailPrice === 'number' && !isNaN(v.retailPrice) && v.retailPrice >= 0.99 ? v.retailPrice : (typeof formData.defaultRetailPrice === 'number' && formData.defaultRetailPrice >= 0.99 ? formData.defaultRetailPrice : 0.99),
          shippingCharge: vShipping,
          costPrice: typeof v.costPrice === 'number' && !isNaN(v.costPrice) && v.costPrice >= 0 ? v.costPrice : 0,
          profit: typeof v.profit === 'number' && !isNaN(v.profit) && v.profit >= 0 ? v.profit : 0,
          vatEnabled: false,
          vatRate: 0,
          initialStock: typeof v.initialStock === 'number' && !isNaN(v.initialStock) && v.initialStock >= 0 ? Math.floor(v.initialStock) : 0,
        };
      });

      const effectiveShipping = typeof formData.defaultShippingPrice === 'number' && !isNaN(formData.defaultShippingPrice) && formData.defaultShippingPrice > 0
        ? formData.defaultShippingPrice
        : (cleanVariants[0]?.shippingCharge || 0);

      const payload: any = {
        ...formData,
        defaultProfit: formData.defaultProfit || 0,
        profit: formData.defaultProfit || 0,
        defaultShippingPrice: effectiveShipping,
        shippingCharge: effectiveShipping,
        shippingPrice: effectiveShipping,
        defaultVatEnabled: false,
        vatEnabled: false,
        defaultVatRate: 0,
        vatRate: 0,
        defaultInitialStock: Math.floor(formData.defaultInitialStock || 0),
        variants: cleanVariants,
      };
      if (channelId) {
        payload.channelConnectionId = channelId;
      }
      const createRes: any = await api.post('/products', payload);
      const created = createRes.data;

      setPushProgress((prev) =>
        prev
          ? {
              ...prev,
              stage: 'pushing',
              createdProduct: created,
            }
          : null
      );

      // Step 2: Push to each selected channel sequentially with platform markup
      const updatedResults = [...initialSteps];

      for (let i = 0; i < targetChannels.length; i++) {
        const ch = targetChannels[i];
        const chId = ch._id?._id || ch._id?.id || ch._id;
        const badge = getChannelBadge(ch.channelType);
        const feePercent = channelMarkups[chId] !== undefined ? channelMarkups[chId] : badge.defaultFee;

        updatedResults[i] = {
          ...updatedResults[i],
          status: 'in_progress',
          message: `Pushing to ${ch.name} with ${feePercent}% platform charges...`,
        };
        setPushProgress((prev) => (prev ? { ...prev, results: [...updatedResults] } : null));

        try {
          const pubRes: any = await api.post(`/products/${created._id}/publish`, {
            channelConnectionId: chId,
            forceRepublish: true,
            markupPercent: feePercent,
            channelMarkups: { [chId]: feePercent },
            shippingCharge: effectiveShipping,
            shippingPrice: effectiveShipping,
          });

          updatedResults[i] = {
            ...updatedResults[i],
            status: 'success',
            message:
              pubRes?.data?.message ||
              pubRes?.message ||
              `Listing active and synchronized on ${ch.name}!`,
          };
        } catch (pubErr: any) {
          console.error(`Error publishing to channel ${ch.name}:`, pubErr);
          const rawErr = pubErr?.response?.data?.error?.message || pubErr?.message || 'Failed to push to this channel';
          let cleanErr = rawErr.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          if (rawErr.includes('25002') || rawErr.toLowerCase().includes('exceed')) {
            cleanErr = 'eBay Monthly Selling Limit Reached (Error 25002): Your eBay seller account has reached its monthly listing allowance. Request a limit increase in eBay Seller Hub or reduce the product stock quantity.';
          } else if (rawErr.includes('25016') || rawErr.toLowerCase().includes('minimum price of 0.99')) {
            cleanErr = 'eBay Minimum Price Requirement (Error 25016): The price of this product or its variants is below eBay’s minimum allowed price of 0.99. Please set the retail price to at least 0.99.';
          }

          updatedResults[i] = {
            ...updatedResults[i],
            status: 'failed',
            message: cleanErr,
          };
        }

        setPushProgress((prev) => (prev ? { ...prev, results: [...updatedResults] } : null));
      }

      queryClient.invalidateQueries({ queryKey: ['canonical-products'] });
      queryClient.invalidateQueries({ queryKey: ['product-mappings'] });
      queryClient.invalidateQueries({ queryKey: ['channel-connections'] });
      queryClient.invalidateQueries({ queryKey: ['products-summary-counts'] });
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-count'] });
      queryClient.invalidateQueries({ queryKey: ['zero-mapped-products'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-items'] });
      queryClient.invalidateQueries({ queryKey: ['inventory-movements'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-metrics'] });

      const anySuccess = updatedResults.some((r) => r.status === 'success');
      setPushProgress((prev) =>
        prev
          ? {
              ...prev,
              stage: anySuccess ? 'completed' : 'error',
              results: updatedResults,
            }
          : null
      );

      // If all succeeded, auto-redirect after 2.5s
      if (updatedResults.every((r) => r.status === 'success')) {
        setTimeout(() => {
          router.push(backUrl);
        }, 2500);
      }
    } catch (err: any) {
      console.error('Failed to create and push product:', err);
      setPushProgress((prev) =>
        prev
          ? {
              ...prev,
              stage: 'error',
              errorText: err?.response?.data?.error?.message || err.message || 'Failed to create master canonical product',
            }
          : null
      );
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedChannelIds.length > 0) {
      handlePushToChannels(selectedChannelIds);
    } else {
      setIsChannelModalOpen(true);
    }
  };

  return (
    <div className="space-y-6 max-w-5xl mx-auto pb-12">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Link
            href={backUrl}
            className="p-2 bg-slate-900 border border-slate-800 rounded-xl hover:bg-slate-800 text-slate-400 hover:text-white transition"
          >
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-white">
              {channelId ? 'Add & Publish Store Product' : 'Create Canonical Product'}
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              {channelId
                ? 'Creates the product in your catalog and publishes it exclusively to this selected store'
                : 'Defines internal master specifications, platform pricing, and multi-channel publication'}
            </p>
          </div>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-950/60 border border-red-800/80 flex items-center gap-3 text-red-200 text-xs">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-6">
        {/* PRODUCT CORE ATTRIBUTES */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-white uppercase tracking-wider text-slate-300">
              Product Core Attributes
            </h2>
            {variants.length === 0 ? (
              <span className="text-[11px] font-semibold text-emerald-400 bg-emerald-950/60 border border-emerald-800/60 px-2.5 py-1 rounded-full flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>Simple Product (No Variants)</span>
              </span>
            ) : (
              <span className="text-[11px] font-semibold text-brand-400 bg-brand-950/60 border border-brand-800/60 px-2.5 py-1 rounded-full flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5" />
                <span>{variants.length} Variant(s) Active</span>
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300">Product Title *</label>
              <input
                type="text"
                required
                value={formData.title}
                onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                className="mt-1 w-full px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300">Master SKU *</label>
              <input
                type="text"
                required
                value={formData.masterSku}
                onChange={(e) => setFormData({ ...formData, masterSku: e.target.value.toUpperCase() })}
                className="mt-1 w-full px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-mono focus:ring-2 focus:ring-brand-500 outline-none uppercase"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300">Brand</label>
              <input
                type="text"
                value={formData.brand}
                onChange={(e) => setFormData({ ...formData, brand: e.target.value })}
                className="mt-1 w-full px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300">Category</label>
              <input
                type="text"
                value={formData.category}
                onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                className="mt-1 w-full px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>

            <div className="md:col-span-2">
              <label className="block text-xs font-semibold text-slate-300">Description</label>
              <textarea
                rows={3}
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                className="mt-1 w-full px-4 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs focus:ring-2 focus:ring-brand-500 outline-none"
              />
            </div>

            {/* DYNAMIC: When user deletes all variants, display Platform Price & Stock right here */}
            {variants.length === 0 ? (
              <div className="md:col-span-2 mt-2 pt-4 border-t border-slate-800">
                <div className="bg-gradient-to-r from-brand-950/40 to-slate-800/40 border border-brand-800/50 rounded-xl p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-brand-300 font-bold text-xs uppercase tracking-wider">
                      <Sparkles className="w-4 h-4 text-brand-400" />
                      <span>Platform Retail Price & Initial Stock (Master Base)</span>
                    </div>
                    <span className="text-[11px] text-brand-400 font-mono bg-brand-950/60 border border-brand-700/50 px-2 py-0.5 rounded-md self-start sm:self-auto">
                      Our Platform Price
                    </span>
                  </div>

                  <p className="text-xs text-slate-400">
                    All product variants have been removed. Configure our internal platform price and initial warehouse stock here. Store prices on Shopify or eBay will calculate automatically based on platform charges.
                  </p>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 pt-2">
                    <div>
                      <label className="block text-xs font-semibold text-slate-200">
                        Unit Cost Price ({symbol})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={isNaN(formData.defaultCostPrice) ? '' : formData.defaultCostPrice}
                        onChange={(e) => updateMasterPriceSync('cost', parseFloat(e.target.value))}
                        placeholder="0.00"
                        className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-mono focus:ring-2 focus:ring-brand-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        COGS / Supplier cost
                      </span>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-emerald-300 flex items-center justify-between">
                        <span>Profit ({symbol})</span>
                        <span className="text-[10px] text-emerald-400 font-normal">+Margin</span>
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={isNaN(formData.defaultProfit) ? '' : formData.defaultProfit}
                        onChange={(e) => updateMasterPriceSync('profit', parseFloat(e.target.value))}
                        placeholder="0.00"
                        className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-slate-800 border border-emerald-600/50 text-emerald-300 text-xs font-mono font-bold focus:ring-2 focus:ring-emerald-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Added on cost price
                      </span>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-200">
                        Platform Retail Price ({symbol}) *
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        required
                        value={isNaN(formData.defaultRetailPrice) ? '' : formData.defaultRetailPrice}
                        onChange={(e) => updateMasterPriceSync('retail', parseFloat(e.target.value))}
                        placeholder="0.00"
                        className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-slate-800 border border-brand-600/50 text-white text-xs font-mono font-bold focus:ring-2 focus:ring-brand-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Cost + Profit base price
                      </span>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-200 flex items-center justify-between">
                        <span>Shipping Price ({symbol})</span>
                        <span className="text-[10px] text-cyan-400 font-normal">Optional</span>
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={isNaN(formData.defaultShippingPrice) ? '' : formData.defaultShippingPrice}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value);
                          setFormData({ ...formData, defaultShippingPrice: isNaN(val) ? 0 : Math.max(0, val) });
                        }}
                        placeholder="0.00"
                        className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-mono focus:ring-2 focus:ring-cyan-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Optional shipping charge added to store price
                      </span>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-200">
                        Initial Stock Quantity *
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="1"
                        required
                        value={isNaN(formData.defaultInitialStock) ? '' : formData.defaultInitialStock}
                        onChange={(e) => {
                          const val = parseInt(e.target.value, 10);
                          setFormData({ ...formData, defaultInitialStock: isNaN(val) ? 0 : Math.max(0, val) });
                        }}
                        placeholder="0"
                        className="mt-1 w-full px-3.5 py-2.5 rounded-xl bg-slate-800 border border-slate-700 text-white text-xs font-mono focus:ring-2 focus:ring-brand-500 outline-none"
                      />
                      <span className="text-[10px] text-slate-400 mt-1 block">
                        Available warehouse quantity
                      </span>
                    </div>
                  </div>

                  {/* Store VAT Policy Notice */}
                  <div className="pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span>
                      VAT (Value Added Tax) is configured per store and applied automatically to every product on VAT-enabled stores (after Cost + Profit + Shipping + Platform Fee).
                    </span>
                    <Link href="/channels" className="text-violet-300 hover:text-violet-200 font-semibold underline shrink-0">
                      Manage Store VAT
                    </Link>
                  </div>
                </div>
              </div>
            ) : (
              <div className="md:col-span-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-xl bg-slate-800/40 border border-slate-800 text-xs text-slate-400">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-brand-400 shrink-0" />
                  <span>
                    Price and stock are managed per variant below ({variants.length} variant{variants.length > 1 ? 's' : ''}).
                  </span>
                </div>
                <button
                  type="button"
                  onClick={removeAllVariants}
                  className="text-[11px] text-amber-400 hover:text-amber-300 font-semibold underline cursor-pointer shrink-0"
                >
                  Delete all variants to set price & stock here
                </button>
              </div>
            )}
          </div>
        </div>

        {/* PRODUCT VARIANTS & INITIAL STOCK */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-white uppercase tracking-wider text-slate-300">
                Product Variants & Initial Stock
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                {variants.length === 0
                  ? 'No variants active. This product will be created as a Simple Product.'
                  : 'Each variant maintains isolated inventory, barcodes, and platform pricing'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {variants.length > 0 && (
                <button
                  type="button"
                  onClick={removeAllVariants}
                  className="flex items-center gap-1.5 bg-red-950/40 hover:bg-red-950/80 text-red-400 hover:text-red-300 text-xs font-semibold px-3 py-1.5 rounded-xl border border-red-800/60 transition cursor-pointer"
                  title="Remove all variants and configure price & stock directly in Product Core Attributes"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete All Variants</span>
                </button>
              )}

              <button
                type="button"
                onClick={addVariant}
                className="flex items-center gap-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold px-3 py-1.5 rounded-xl border border-slate-700 transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Variant</span>
              </button>
            </div>
          </div>

          {variants.length === 0 ? (
            <div className="bg-slate-800/30 border border-dashed border-slate-700/80 rounded-xl p-8 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-950/50 border border-amber-800/60 flex items-center justify-center mx-auto text-amber-400">
                <Boxes className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <div className="text-sm font-bold text-white">
                  Simple Product Mode Active (0 Variants)
                </div>
                <p className="text-xs text-slate-400 max-w-lg mx-auto leading-relaxed">
                  All variants have been deleted. This item will be created as a standalone product using our Platform Price{' '}
                  <strong className="text-emerald-400 font-mono font-bold">
                    {format(formData.defaultRetailPrice)}
                  </strong>{' '}
                  and warehouse stock of{' '}
                  <strong className="text-white font-mono font-bold">
                    {formData.defaultInitialStock} units
                  </strong>{' '}
                  configured in Product Core Attributes above.
                </p>
              </div>
              <button
                type="button"
                onClick={addVariant}
                className="inline-flex items-center gap-2 text-xs font-semibold text-brand-400 hover:text-brand-300 bg-brand-950/40 border border-brand-800/60 px-4 py-2 rounded-xl transition cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                <span>Add a Variant (e.g., Color, Size)</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {variants.map((v, idx) => (
                <div
                  key={idx}
                  className="bg-slate-800/50 border border-slate-800 rounded-xl p-4 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 items-end">
                    <div className="lg:col-span-2">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        Variant Title
                      </label>
                      <input
                        type="text"
                        required
                        value={v.title}
                        onChange={(e) => updateVariant(idx, 'title', e.target.value)}
                        className="mt-1 w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>

                    <div className="lg:col-span-2">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        SKU *
                      </label>
                      <input
                        type="text"
                        required
                        value={v.sku}
                        onChange={(e) => updateVariant(idx, 'sku', e.target.value.toUpperCase())}
                        className="mt-1 w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs font-mono outline-none uppercase focus:ring-1 focus:ring-brand-500"
                      />
                    </div>

                    <div className="lg:col-span-2">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        Cost ({symbol})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={isNaN(v.costPrice) ? '' : v.costPrice}
                        onChange={(e) => updateVariantPriceSync(idx, 'cost', parseFloat(e.target.value))}
                        className="mt-1 w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs font-mono outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>

                    <div className="lg:col-span-2">
                      <label className="block text-[10px] font-semibold text-emerald-400 uppercase">
                        Profit (+{symbol})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={isNaN(v.profit) ? '' : v.profit}
                        onChange={(e) => updateVariantPriceSync(idx, 'profit', parseFloat(e.target.value))}
                        className="mt-1 w-full px-3 py-1.5 rounded-lg bg-slate-800 border border-emerald-700/60 text-emerald-300 text-xs font-mono font-bold outline-none focus:ring-1 focus:ring-emerald-500"
                      />
                    </div>

                    <div className="lg:col-span-1">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        Price ({symbol})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        required
                        value={isNaN(v.retailPrice) ? '' : v.retailPrice}
                        onChange={(e) => updateVariantPriceSync(idx, 'retail', parseFloat(e.target.value))}
                        className="mt-1 w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs font-mono font-bold outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>

                    <div className="lg:col-span-1">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        Ship ({symbol})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        placeholder={formData.defaultShippingPrice > 0 ? formData.defaultShippingPrice.toFixed(2) : "0.00"}
                        value={v.shippingPrice !== undefined && !isNaN(v.shippingPrice) ? v.shippingPrice : ''}
                        onChange={(e) => {
                          const val = parseFloat(e.target.value);
                          updateVariant(idx, 'shippingPrice', isNaN(val) ? undefined : Math.max(0, val));
                        }}
                        className="mt-1 w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs font-mono outline-none focus:ring-1 focus:ring-cyan-500"
                      />
                    </div>

                    <div className="lg:col-span-1">
                      <label className="block text-[10px] font-semibold text-slate-400 uppercase">
                        Stock
                      </label>
                      <input
                        type="number"
                        min="0"
                        required
                        value={isNaN(v.initialStock) ? '' : v.initialStock}
                        onChange={(e) => {
                          const val = parseInt(e.target.value, 10);
                          updateVariant(idx, 'initialStock', isNaN(val) ? 0 : Math.max(0, val));
                        }}
                        className="mt-1 w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-white text-xs font-mono outline-none focus:ring-1 focus:ring-brand-500"
                      />
                    </div>

                    <div className="lg:col-span-1 flex items-end justify-end">
                      <button
                        type="button"
                        onClick={() => removeVariant(idx)}
                        className="p-2 text-slate-400 hover:text-red-400 transition cursor-pointer rounded-lg hover:bg-slate-700/50"
                        title="Delete this variant"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* Variant Cost & Margin Summary */}
                  <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 font-mono">
                    <span>
                      Base: Cost {format(v.costPrice)} + Profit {format(v.profit)} = <strong className="text-slate-200">{format(v.retailPrice)}</strong>
                    </span>
                    <span className="text-slate-500 font-sans">
                      Store VAT applies automatically per connected store
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* PUSH DIRECTLY TO SALES CHANNELS WITH PLATFORM CHARGES CALCULATION */}
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 shadow-xl space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Share2 className="w-4 h-4 text-brand-400" />
                <h3 className="text-sm font-bold text-white uppercase tracking-wider">
                  Push Directly to Sales Channels
                </h3>
              </div>
              <p className="text-xs text-slate-400 mt-1">
                Select target storefronts. Store prices calculate dynamically by adding each platform&apos;s charges to our Base Price{baseShippingPrice > 0 ? ` + Shipping (${format(basePlatformPrice + baseShippingPrice)})` : ` (${format(basePlatformPrice)})`}.
              </p>
            </div>

            {!channelId && activeChannels.length > 0 && (
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={selectAllChannels}
                  className="text-[11px] font-semibold text-brand-400 hover:text-brand-300 px-2.5 py-1 rounded-lg bg-brand-950/40 border border-brand-800/50 transition cursor-pointer"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={deselectAllChannels}
                  className="text-[11px] font-semibold text-slate-400 hover:text-slate-300 px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 transition cursor-pointer"
                >
                  Clear All
                </button>
                <button
                  type="button"
                  onClick={() => setIsChannelModalOpen(true)}
                  className="text-[11px] font-semibold text-slate-200 hover:text-white px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 transition flex items-center gap-1.5 cursor-pointer"
                >
                  <Store className="w-3.5 h-3.5 text-brand-400" />
                  <span>Manage Channels</span>
                </button>
              </div>
            )}
          </div>

          {isLoadingChannels ? (
            <div className="p-8 flex items-center justify-center gap-2 text-slate-400 text-xs">
              <Loader2 className="w-4 h-4 animate-spin text-brand-400" />
              <span>Loading connected channel stores...</span>
            </div>
          ) : activeChannels.length === 0 ? (
            <div className="bg-slate-800/40 border border-slate-800 rounded-xl p-5 text-center">
              <Store className="w-8 h-8 text-slate-500 mx-auto mb-2" />
              <div className="text-sm font-semibold text-slate-300">No Active Channels Connected</div>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                You can save this product to your Master Catalog now, or connect Shopify or eBay to publish in real-time.
              </p>
              <Link
                href="/channels"
                className="inline-flex items-center gap-1.5 text-xs font-bold text-brand-400 hover:text-brand-300 mt-3"
              >
                <span>Go to Channel Integrations</span>
                <ExternalLink className="w-3 h-3" />
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              {activeChannels.map((channel: any) => {
                const chId = channel._id?._id || channel._id?.id || channel._id;
                const isSelected = selectedChannelIds.includes(chId);
                const badge = getChannelBadge(channel.channelType);

                // Fee, shipping & store-level post-charges VAT calculation
                const feePercent = channelMarkups[chId] !== undefined ? channelMarkups[chId] : badge.defaultFee;
                const storeVatEnabled = Boolean(channel.vatEnabled ?? channel.config?.vatEnabled);
                const storeVatRate = storeVatEnabled
                  ? Number(channel.vatRate ?? channel.config?.vatRate ?? 0)
                  : 0;
                const pricing = calculateChannelPricing({
                  costPrice: baseCostPrice,
                  profit: baseProfit,
                  retailPrice: basePlatformPrice,
                  shippingCharge: baseShippingPrice || 0,
                  platformFeePercent: feePercent,
                  vatEnabled: storeVatEnabled,
                  vatRate: storeVatRate,
                });
                const customInputVal = customMarkupInputs[chId] ?? '';

                return (
                  <div
                    key={chId}
                    onClick={() => toggleChannelSelection(chId)}
                    className={`rounded-2xl p-4 border transition select-none flex flex-col justify-between cursor-pointer ${
                      isSelected
                        ? `${badge.borderActive} shadow-lg border-2`
                        : 'bg-slate-800/40 border-slate-800 opacity-75 hover:opacity-100 hover:border-slate-700'
                    }`}
                  >
                    <div>
                      {/* Store Header */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xl">{badge.icon}</span>
                          <span className="font-bold text-slate-200 text-xs line-clamp-1">
                            {channel.name}
                          </span>
                        </div>
                        <div
                          className={`w-5 h-5 rounded-md flex items-center justify-center border transition ${
                            isSelected
                              ? 'bg-brand-600 border-brand-500 text-white'
                              : 'bg-slate-800 border-slate-700 text-transparent'
                          }`}
                        >
                          <Check className="w-3.5 h-3.5" />
                        </div>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.bg}`}>
                          {badge.label}
                        </span>
                        <span className="text-[10px] text-emerald-400 flex items-center gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                          <span>Active</span>
                        </span>
                        {storeVatEnabled ? (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-mono font-bold bg-violet-950/80 text-violet-300 border border-violet-700/70">
                            Store VAT {storeVatRate}%
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-slate-800 text-slate-500 border border-slate-700">
                            No VAT
                          </span>
                        )}
                      </div>

                      <div className="text-[11px] text-slate-400 font-mono mt-2 truncate">
                        {channel.config?.storeDomain ||
                          channel.config?.baseUrl ||
                          channel.name}
                      </div>

                      {/* PLATFORM CHARGES & FINAL PRICE CALCULATION BOX */}
                      <div
                        className="mt-3.5 p-3 bg-slate-900/90 border border-slate-800/90 rounded-xl space-y-2.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-bold text-slate-300 uppercase tracking-wider text-[10px] flex items-center gap-1">
                            <Percent className="w-3 h-3 text-brand-400" />
                            <span>Platform Charges</span>
                          </span>
                          <span className="font-mono font-bold text-brand-400">
                            +{feePercent}%
                          </span>
                        </div>

                        {/* Charges Presets (0%, 5%, 10%, 12%, 15%, Custom) */}
                        <div className="flex flex-wrap items-center gap-1">
                          {[0, 5, 10, 12, 15].map((preset) => {
                            const isCurrent = feePercent === preset && customInputVal === '';
                            return (
                              <button
                                key={preset}
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setChannelMarkups((prev) => ({ ...prev, [chId]: preset }));
                                  setCustomMarkupInputs((prev) => ({ ...prev, [chId]: '' }));
                                }}
                                className={`px-2 py-0.5 rounded text-[10px] font-bold border transition cursor-pointer ${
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
                              value={customInputVal}
                              onChange={(e) => {
                                const val = e.target.value;
                                setCustomMarkupInputs((prev) => ({ ...prev, [chId]: val }));
                                const parsed = parseFloat(val);
                                if (val === '') {
                                  setChannelMarkups((prev) => ({ ...prev, [chId]: badge.defaultFee }));
                                } else if (!isNaN(parsed) && parsed >= 0) {
                                  setChannelMarkups((prev) => ({ ...prev, [chId]: parsed }));
                                }
                              }}
                              onClick={(e) => e.stopPropagation()}
                              className="w-16 px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 border border-slate-700 text-white placeholder-slate-500 outline-none focus:border-brand-500"
                            />
                            <span className="text-[10px] text-slate-400">%</span>
                          </div>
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
                          {pricing.shippingCharge > 0 ? (
                            <div className="flex items-center justify-between text-[10px] text-slate-400">
                              <span className="text-cyan-400">+ Shipping Charge:</span>
                              <span className="font-mono text-cyan-400">+{format(pricing.shippingCharge)}</span>
                            </div>
                          ) : (
                            <div className="flex items-center justify-between text-[10px] text-slate-500">
                              <span>Shipping Charge:</span>
                              <span className="font-mono text-slate-500">{format(0)} (Free)</span>
                            </div>
                          )}
                          <div className="flex items-center justify-between text-[10px] text-slate-400">
                            <span>Platform Fee (+{feePercent}%):</span>
                            <span className="font-mono text-amber-400">+{format(pricing.platformFeeAmount)}</span>
                          </div>
                          {pricing.vatEnabled ? (
                            <>
                              <div className="flex items-center justify-between text-[10px] text-slate-400 pt-0.5 border-t border-slate-800/50">
                                <span>Subtotal (Incl. All Charges):</span>
                                <span className="font-mono text-slate-300">{format(pricing.preVatTotal)}</span>
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-violet-300">
                                <span>+ Store VAT (+{pricing.vatRate}%):</span>
                                <span className="font-mono text-violet-300">+{format(pricing.vatAmount)}</span>
                              </div>
                            </>
                          ) : (
                            <div className="flex items-center justify-between text-[10px] text-slate-500">
                              <span>Store VAT:</span>
                              <span className="font-mono">Not Applied (0%)</span>
                            </div>
                          )}
                          <div className="flex items-center justify-between text-xs pt-1 border-t border-slate-800/60">
                            <span className="font-bold text-white">Final Store Price:</span>
                            <span className="font-mono font-extrabold text-emerald-400 text-sm">
                              {format(pricing.finalStorePrice)}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 pt-2.5 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                      <span className="text-slate-500">Auto-Sync</span>
                      <span className={isSelected ? 'text-brand-400 font-semibold' : 'text-slate-500'}>
                        {isSelected ? 'Ready to Push' : 'Skip Channel'}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Submit Action Bar */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-2">
          <Link
            href={backUrl}
            className="px-5 py-2.5 text-xs font-semibold text-slate-400 hover:text-white transition"
          >
            Cancel
          </Link>

          <div className="flex items-center gap-3 w-full sm:w-auto justify-end">
            {/* Secondary: Save Master Product Only */}
            {!channelId && (
              <button
                type="button"
                onClick={handleCreateOnly}
                disabled={isSubmittingOnly}
                className="px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition disabled:opacity-50 cursor-pointer"
              >
                {isSubmittingOnly ? 'Saving...' : 'Save Master Product Only'}
              </button>
            )}

            {/* Inactive store warning when scoped via /stores/[channelId]/products/new */}
            {channelId && !isLoadingChannels && activeChannels.length === 0 && (
              <div className="w-full sm:w-auto px-3 py-2 rounded-xl bg-amber-950/60 border border-amber-800/70 text-amber-300 text-xs">
                This store connection is inactive or disconnected. Reconnect it in{' '}
                <Link href="/channels" className="underline font-semibold text-amber-200">
                  Channel Integrations
                </Link>{' '}
                before publishing.
              </div>
            )}

            {/* Primary: Push to Channels Button */}
            <button
              type="button"
              disabled={Boolean(channelId && !isLoadingChannels && activeChannels.length === 0)}
              onClick={() => {
                if (selectedChannelIds.length > 0) {
                  handlePushToChannels(selectedChannelIds);
                } else {
                  setIsChannelModalOpen(true);
                }
              }}
              className="bg-brand-600 hover:bg-brand-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold px-6 py-2.5 rounded-xl shadow-lg shadow-brand-600/30 transition flex items-center gap-2 cursor-pointer"
            >
              <UploadCloud className="w-4 h-4" />
              <span>
                {channelId
                  ? 'Add & Publish to This Store'
                  : selectedChannelIds.length > 0
                  ? `Push to Channels (${selectedChannelIds.length})`
                  : 'Push to Channels...'}
              </span>
            </button>
          </div>
        </div>
      </form>

      {/* Channel Selection Modal */}
      {isChannelModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-xl p-6 shadow-2xl space-y-5 animate-scale-up">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <Share2 className="w-5 h-5 text-brand-400" />
                  <span>Select Channels to Push</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Choose which connected channel storefronts should receive this product.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsChannelModalOpen(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-800 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Product Summary */}
            <div className="bg-slate-800/60 border border-slate-700/60 rounded-xl p-3.5 text-xs space-y-1">
              <div className="font-semibold text-white text-sm">{formData.title || 'Untitled Product'}</div>
              <div className="flex flex-wrap items-center gap-3 text-slate-400 font-mono">
                <span>SKU: <strong className="text-white">{formData.masterSku}</strong></span>
                <span>&bull;</span>
                <span>{variants.length === 0 ? 'Simple Product (0 Variants)' : `${variants.length} Variant(s)`}</span>
                <span>&bull;</span>
                <span>Platform Price: <strong className="text-emerald-400">{format(basePlatformPrice)}</strong></span>
                {baseShippingPrice > 0 && (
                  <>
                    <span>&bull;</span>
                    <span>Shipping: <strong className="text-cyan-400">+{format(baseShippingPrice)}</strong></span>
                  </>
                )}
              </div>
            </div>

            {/* Channels Checklist */}
            <div className="space-y-2.5 max-h-60 overflow-y-auto pr-1">
              {activeChannels.length === 0 ? (
                <div className="p-4 text-center text-slate-400 text-xs">
                  No active channels found. Connect stores in Channel Integrations.
                </div>
              ) : (
                activeChannels.map((channel: any) => {
                  const chId = channel._id?._id || channel._id?.id || channel._id;
                  const isSelected = selectedChannelIds.includes(chId);
                  const badge = getChannelBadge(channel.channelType);
                  const feePercent = channelMarkups[chId] !== undefined ? channelMarkups[chId] : badge.defaultFee;
                  const modalStoreVatEnabled = Boolean(channel.vatEnabled ?? channel.config?.vatEnabled);
                  const modalStoreVatRate = modalStoreVatEnabled
                    ? Number(channel.vatRate ?? channel.config?.vatRate ?? 0)
                    : 0;
                  const finalPrice = calculateChannelPricing({
                    costPrice: baseCostPrice,
                    profit: baseProfit,
                    retailPrice: basePlatformPrice,
                    shippingCharge: baseShippingPrice || 0,
                    platformFeePercent: feePercent,
                    vatEnabled: modalStoreVatEnabled,
                    vatRate: modalStoreVatRate,
                  }).finalStorePrice;

                  return (
                    <div
                      key={chId}
                      onClick={() => toggleChannelSelection(chId)}
                      className={`p-3.5 rounded-xl border flex items-center justify-between cursor-pointer transition ${
                        isSelected
                          ? `${badge.borderActive} border-2`
                          : 'bg-slate-800/40 border-slate-700/60 hover:bg-slate-800/70'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <span className="text-2xl">{badge.icon}</span>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-white text-xs">{channel.name}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.bg}`}>
                              {badge.label}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-[11px] text-slate-400 font-mono mt-0.5">
                            <span>{channel.config?.storeDomain || channel.name}</span>
                            <span>&bull;</span>
                            <span className="text-amber-400 font-semibold">+{feePercent}% charge</span>
                            <span>&bull;</span>
                            <span className="text-emerald-400 font-bold">Store Price: {format(finalPrice)}</span>
                          </div>
                        </div>
                      </div>

                      <div
                        className={`w-5 h-5 rounded-md flex items-center justify-center border transition ${
                          isSelected
                            ? 'bg-brand-600 border-brand-500 text-white'
                            : 'bg-slate-800 border-slate-700 text-transparent'
                        }`}
                      >
                        <Check className="w-3.5 h-3.5" />
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Modal Actions */}
            <div className="flex items-center justify-between pt-3 border-t border-slate-800">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={selectAllChannels}
                  className="text-xs text-brand-400 hover:text-brand-300 font-medium cursor-pointer"
                >
                  Select All
                </button>
                <span className="text-slate-600">&bull;</span>
                <button
                  type="button"
                  onClick={deselectAllChannels}
                  className="text-xs text-slate-400 hover:text-slate-300 font-medium cursor-pointer"
                >
                  Clear
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsChannelModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-400 hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={selectedChannelIds.length === 0}
                  onClick={() => handlePushToChannels(selectedChannelIds)}
                  className="bg-brand-600 hover:bg-brand-500 disabled:opacity-50 text-white text-xs font-bold px-5 py-2 rounded-xl shadow-lg transition flex items-center gap-1.5 cursor-pointer"
                >
                  <UploadCloud className="w-4 h-4" />
                  <span>Push to {selectedChannelIds.length} Channel(s)</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Real-time Multi-Channel Publishing Progress Modal */}
      {pushProgress?.isOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-md animate-fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg p-6 shadow-2xl space-y-5 animate-scale-up">
            <div className="text-center space-y-2">
              <div className="w-12 h-12 rounded-2xl bg-brand-950/60 border border-brand-800/80 flex items-center justify-center mx-auto text-brand-400">
                {pushProgress.stage === 'completed' ? (
                  <CheckCircle2 className="w-6 h-6 text-emerald-400" />
                ) : pushProgress.stage === 'error' ? (
                  <AlertCircle className="w-6 h-6 text-red-400" />
                ) : (
                  <UploadCloud className="w-6 h-6 animate-bounce text-brand-400" />
                )}
              </div>
              <h3 className="text-lg font-bold text-white">
                {pushProgress.stage === 'creating'
                  ? 'Initializing Master Product...'
                  : pushProgress.stage === 'pushing'
                  ? 'Pushing to Selected Channels...'
                  : pushProgress.stage === 'completed'
                  ? 'Published Successfully!'
                  : 'Publishing Finished with Notices'}
              </h3>
              <p className="text-xs text-slate-400">
                {formData.title} ({formData.masterSku})
              </p>
            </div>

            {/* Steps & Results List */}
            <div className="space-y-3 bg-slate-800/40 border border-slate-800 rounded-xl p-4">
              {/* Step 0: Canonical Product Creation */}
              <div className="flex items-center justify-between text-xs pb-2 border-b border-slate-800">
                <span className="text-slate-300 font-medium">Canonical Catalog & Stock Creation</span>
                {pushProgress.stage === 'creating' ? (
                  <span className="text-brand-400 flex items-center gap-1 font-mono">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Creating...
                  </span>
                ) : pushProgress.errorText && !pushProgress.createdProduct ? (
                  <span className="text-red-400 flex items-center gap-1 font-semibold">
                    <AlertCircle className="w-3.5 h-3.5" /> Failed
                  </span>
                ) : (
                  <span className="text-emerald-400 flex items-center gap-1 font-semibold">
                    <Check className="w-3.5 h-3.5" /> Created
                  </span>
                )}
              </div>

              {/* Per-Channel Status */}
              {pushProgress.results.map((res) => {
                const badge = getChannelBadge(res.channelType);
                return (
                  <div key={res.channelId} className="space-y-1 text-xs pt-1">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span>{badge.icon}</span>
                        <span className="font-semibold text-slate-200">{res.channelName}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold border ${badge.bg}`}>
                          {badge.label}
                        </span>
                      </div>

                      {res.status === 'pending' && (
                        <span className="text-slate-500 font-mono text-[11px]">Queued</span>
                      )}
                      {res.status === 'in_progress' && (
                        <span className="text-brand-400 flex items-center gap-1 font-mono text-[11px]">
                          <Loader2 className="w-3 h-3 animate-spin" /> Pushing...
                        </span>
                      )}
                      {res.status === 'success' && (
                        <span className="text-emerald-400 flex items-center gap-1 font-bold text-[11px]">
                          <Check className="w-3.5 h-3.5" /> Pushed
                        </span>
                      )}
                      {res.status === 'failed' && (
                        <span className="text-red-400 flex items-center gap-1 font-bold text-[11px]">
                          <AlertCircle className="w-3.5 h-3.5" /> Failed
                        </span>
                      )}
                    </div>
                    {res.message && (
                      <div className="text-[11px] text-slate-400 pl-6 break-words leading-relaxed">
                        {res.message}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {pushProgress.errorText && (
              <div className="p-3 bg-red-950/60 border border-red-800 rounded-xl text-red-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
                <span>{pushProgress.errorText}</span>
              </div>
            )}

            {/* Completion Buttons */}
            {(pushProgress.stage === 'completed' || pushProgress.stage === 'error') && (
              <div className="flex items-center justify-end gap-2 pt-2">
                {pushProgress.errorText && !pushProgress.createdProduct ? (
                  <button
                    type="button"
                    onClick={() => setPushProgress(null)}
                    className="w-full bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold py-2.5 rounded-xl border border-slate-700 transition cursor-pointer"
                  >
                    Close & Fix Form
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setPushProgress(null);
                      router.push(backUrl);
                    }}
                    className="w-full bg-brand-600 hover:bg-brand-500 text-white text-xs font-bold py-2.5 rounded-xl shadow-lg transition cursor-pointer"
                  >
                    {channelId ? 'View in Store Products' : 'View in All Products'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
