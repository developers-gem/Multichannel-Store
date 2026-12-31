import crypto from 'crypto';
import { MappingStatus, SyncStatus, ChannelProductStatus, roundCurrency } from '@multichannel/shared';

/**
 * Decode single- or double-encoded HTML entities safely for display & title comparison.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input || typeof input !== 'string') return '';
  let prev = input;
  for (let i = 0; i < 3; i++) {
    const next = prev
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
      .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === prev) break;
    prev = next;
  }
  return prev.replace(/\s+/g, ' ').trim();
}

/**
 * Format a clean variation title without duplicating the parent title prefix when
 * eBay's <VariationTitle> already begins with the parent listing title.
 */
export function formatCleanVariationTitle(params: {
  parentTitle: string;
  variationTitle?: string;
  variationSpecifics?: Record<string, string>;
  sku?: string;
}): string {
  const cleanParent = decodeHtmlEntities(params.parentTitle || '');
  let rawVarTitle = decodeHtmlEntities(params.variationTitle || '');
  const specValues = params.variationSpecifics
    ? Object.values(params.variationSpecifics)
        .map((v) => decodeHtmlEntities(String(v || '')))
        .filter(Boolean)
    : [];

  // Strip repeated parent title prefix(es) when legacy variation titles contain "Parent - Parent[Option]"
  if (cleanParent && rawVarTitle) {
    while (rawVarTitle.toLowerCase().startsWith(cleanParent.toLowerCase())) {
      const remainder = rawVarTitle.slice(cleanParent.length).replace(/^[\s\-:|–—]+/, '').trim();
      if (!remainder) break;
      rawVarTitle = remainder;
    }
  }

  let suffix = '';
  if (specValues.length > 0) {
    suffix = specValues.join(' / ');
  } else if (rawVarTitle) {
    const bracketMatch = rawVarTitle.match(/\[([^\]]+)\]\s*$/);
    if (bracketMatch && bracketMatch[1]) {
      suffix = bracketMatch[1].trim();
    } else if (cleanParent && rawVarTitle.slice(0, 20).toLowerCase() === cleanParent.slice(0, 20).toLowerCase()) {
      const stripped = rawVarTitle.replace(/^.*?[\[\(:–—]\s*/, '').replace(/[\]\)]\s*$/, '').trim();
      suffix = stripped || rawVarTitle;
    } else {
      suffix = rawVarTitle;
    }
  }

  if (suffix && cleanParent) {
    if (suffix.toLowerCase() === cleanParent.toLowerCase()) {
      return cleanParent;
    }
    return `${cleanParent} - ${suffix}`;
  }
  if (cleanParent && params.sku) {
    return `${cleanParent} (${params.sku})`;
  }
  return cleanParent || suffix || params.sku || 'Variation';
}

export function extractVariationSpecificsFromMappings(mappings: any[]): Record<string, string> | undefined {
  for (const m of mappings || []) {
    const chProd: any = m?.channelProductId;
    const specs =
      chProd?.rawPayload?.variationSpecifics ||
      chProd?.rawPayload?.ebayItem?.variationSpecifics;
    if (specs && typeof specs === 'object' && Object.keys(specs).length > 0) {
      return specs;
    }
  }
  return undefined;
}

/**
 * Format a variation row name matching eBay Seller Hub ("Capacity: ...; Pack Size: ...")
 * without repeating the long parent listing title inside multi-variation popups.
 */
export function formatVariationDisplayName(params: {
  parentTitle: string;
  variationTitle?: string;
  variationSpecifics?: Record<string, string>;
  sku?: string;
  isMultiVariant?: boolean;
}): string {
  const { parentTitle, variationTitle, variationSpecifics, sku, isMultiVariant = true } = params;
  if (isMultiVariant && variationSpecifics && typeof variationSpecifics === 'object') {
    const pairs = Object.entries(variationSpecifics)
      .filter(([k, v]) => k && v)
      .map(([k, v]) => `${decodeHtmlEntities(String(k))}: ${decodeHtmlEntities(String(v))}`);
    if (pairs.length > 0) {
      return pairs.join('; ');
    }
  }

  const cleanParent = decodeHtmlEntities(parentTitle || '');
  let cleanVar = decodeHtmlEntities(variationTitle || '');
  if (isMultiVariant && cleanParent && cleanVar) {
    while (cleanVar.toLowerCase().startsWith(cleanParent.toLowerCase())) {
      const remainder = cleanVar.slice(cleanParent.length).replace(/^[\s\-:|–—]+/, '').trim();
      if (!remainder) break;
      cleanVar = remainder;
    }
    const bracketMatch = cleanVar.match(/\[([^\]]+)\]\s*$/);
    if (bracketMatch && bracketMatch[1]) {
      return bracketMatch[1].trim();
    }
    if (cleanVar && cleanVar.toLowerCase() !== cleanParent.toLowerCase()) {
      return cleanVar;
    }
  }

  return formatCleanVariationTitle({
    parentTitle: cleanParent,
    variationTitle: cleanVar,
    variationSpecifics,
    sku,
  });
}

/**
 * Derive a deterministic, collision-free variant SKU when an eBay variation has no explicit Seller Hub <SKU>,
 * preferring variation specifics / title slug + deterministic short hash when truncated or title-derived.
 */
export function buildStableVariationSku(params: {
  parentSku: string;
  explicitSku?: string;
  variationTitle?: string;
  variationSpecifics?: Record<string, string>;
  index: number;
}): string {
  const { parentSku, explicitSku, variationTitle, variationSpecifics, index } = params;
  const trimmed = (explicitSku || '').trim();
  if (trimmed) return trimmed.toUpperCase();

  const sortedEntries = variationSpecifics
    ? Object.entries(variationSpecifics)
        .filter(([k, v]) => k && v)
        .sort(([a], [b]) => a.localeCompare(b))
    : [];

  const specPairs = sortedEntries.map(([, v]) => v);
  const cleanTitle = decodeHtmlEntities(variationTitle || '');
  const bracketMatch = cleanTitle.match(/\[([^\]]+)\]\s*$/);
  const titleSlugSource = bracketMatch && bracketMatch[1] ? bracketMatch[1].trim() : cleanTitle;

  const rawSource = specPairs.length > 0 ? specPairs.join('-') : titleSlugSource;
  const fullSlug = rawSource
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (fullSlug) {
    // Keep exact legacy slug only when short specifics exist (no truncation collision risk);
    // otherwise append a deterministic 6-char hash of the full identity so similar variations never collide.
    if (specPairs.length > 0 && fullSlug.length <= 28) {
      return `${parentSku.toUpperCase()}-${fullSlug}`;
    }
    const hashInput = `${sortedEntries.map(([k, v]) => `${k}:${v}`).join('|')}||${cleanTitle}`;
    const shortHash = crypto.createHash('sha1').update(hashInput).digest('hex').slice(0, 6).toUpperCase();
    return `${parentSku.toUpperCase()}-${fullSlug.slice(0, 21)}-${shortHash}`;
  }
  return `${parentSku.toUpperCase()}-VAR-${index}`;
}

export function buildDisambiguatedSku(displaySku: string, listingId: string): string {
  const cleanSku = displaySku.toUpperCase().trim();
  const cleanListingId = String(listingId || '').trim();
  if (!cleanListingId) return `${cleanSku}#${Date.now()}`;
  return `${cleanSku}#${cleanListingId}`;
}

export function resolveDisplaySku(record: { displaySku?: string; masterSku?: string; sku?: string } | null | undefined): string {
  if (!record) return '';
  if (record.displaySku && record.displaySku.trim()) return record.displaySku.trim();
  return (record.sku || record.masterSku || '').trim();
}

export interface StorePriceEntry {
  channelConnectionId: string;
  channelName: string;
  channelType: string;
  price: number;
  listingId: string | null;
  sku: string | null;
  isOutOfSync: boolean;
}

/**
 * Compute normalized Default Price min/max and Live Store Price min/max/entries
 * across one or more variants & mapped channels (scoped optionally by channelConnectionId).
 */
export function summarizePricingForProduct(params: {
  variants: any[];
  mappings: any[];
  activeConnections?: any[];
  channelConnectionId?: string;
  fallbackDefaultPrice?: number;
}) {
  const { variants, mappings, activeConnections = [], channelConnectionId, fallbackDefaultPrice = 0 } = params;

  const connMap = new Map<string, any>();
  for (const c of activeConnections) {
    connMap.set(String(c._id), c);
  }

  const retailPrices = variants
    .map((v) => Number(v?.retailPrice))
    .filter((n) => !isNaN(n) && n > 0);
  if (retailPrices.length === 0 && fallbackDefaultPrice > 0) {
    retailPrices.push(Number(fallbackDefaultPrice));
  }

  const defaultPriceMin = retailPrices.length > 0 ? roundCurrency(Math.min(...retailPrices)) : 0;
  const defaultPriceMax = retailPrices.length > 0 ? roundCurrency(Math.max(...retailPrices)) : 0;

  const mappedList = mappings.filter((m: any) => {
    if (m.status !== MappingStatus.MAPPED) return false;
    const chId = String(m.channelConnectionId?._id || m.channelConnectionId || '');
    if (channelConnectionId && chId !== String(channelConnectionId)) return false;
    const chProd: any = m.channelProductId;
    if (chProd && chProd.status === ChannelProductStatus.ENDED) return false;
    return true;
  });

  const storePriceNumbers: number[] = [];
  const byConn = new Map<string, { channelConnectionId: string; channelName: string; channelType: string; prices: number[]; listingId: string | null; sku: string | null; isOutOfSync: boolean }>();
  let primaryListingId: string | null = null;

  for (const m of mappedList) {
    const chProd: any = m.channelProductId;
    const chConnObj: any =
      m.channelConnectionId && typeof m.channelConnectionId === 'object' && m.channelConnectionId._id
        ? m.channelConnectionId
        : connMap.get(String(m.channelConnectionId || ''));
    const chId = String(chConnObj?._id || m.channelConnectionId || '');
    const channelType = chConnObj?.channelType || m.channelType || 'EBAY';
    const channelName = chConnObj?.name || channelType;

    const snapshot: any = m.lastPricingSnapshot;
    const resolvedPrice =
      typeof chProd?.price === 'number' && chProd.price > 0
        ? roundCurrency(chProd.price)
        : (typeof snapshot?.finalStorePrice === 'number' && snapshot.finalStorePrice > 0
            ? roundCurrency(snapshot.finalStorePrice)
            : null);

    const listingId =
      chProd?.externalListingId ||
      (chProd?.externalProductId && /^\d+$/.test(String(chProd.externalProductId))
        ? String(chProd.externalProductId)
        : null);

    if (!primaryListingId && listingId) {
      primaryListingId = listingId;
    }

    if (resolvedPrice !== null) {
      storePriceNumbers.push(resolvedPrice);
    }

    const isOutOfSync = Boolean(chProd?.syncStatus && chProd.syncStatus !== SyncStatus.SYNCED);

    if (!byConn.has(chId)) {
      byConn.set(chId, {
        channelConnectionId: chId,
        channelName,
        channelType,
        prices: resolvedPrice !== null ? [resolvedPrice] : [],
        listingId,
        sku: chProd?.sku || null,
        isOutOfSync,
      });
    } else {
      const existing = byConn.get(chId)!;
      if (resolvedPrice !== null) existing.prices.push(resolvedPrice);
      if (!existing.listingId && listingId) existing.listingId = listingId;
      if (isOutOfSync) existing.isOutOfSync = true;
    }
  }

  const storePrices = Array.from(byConn.values()).map((entry) => ({
    channelConnectionId: entry.channelConnectionId,
    channelName: entry.channelName,
    channelType: entry.channelType,
    price: entry.prices.length > 0 ? roundCurrency(Math.min(...entry.prices)) : 0,
    priceMin: entry.prices.length > 0 ? roundCurrency(Math.min(...entry.prices)) : 0,
    priceMax: entry.prices.length > 0 ? roundCurrency(Math.max(...entry.prices)) : 0,
    listingId: entry.listingId,
    sku: entry.sku,
    isOutOfSync: entry.isOutOfSync,
  }));

  const storePriceMin = storePriceNumbers.length > 0 ? roundCurrency(Math.min(...storePriceNumbers)) : null;
  const storePriceMax = storePriceNumbers.length > 0 ? roundCurrency(Math.max(...storePriceNumbers)) : null;

  return {
    primaryListingId,
    defaultPriceMin,
    defaultPriceMax,
    storePrice: storePriceMin,
    storePriceMin,
    storePriceMax,
    storePrices,
  };
}
