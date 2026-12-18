/**
 * Decodes common HTML / XML entities and strips residual HTML tags from API errors.
 */
export function decodeHtmlEntities(input: string): string {
  if (!input) return '';
  return String(input)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface FormattedChannelError {
  text: string;
  needsChannelReconnect: boolean;
}

/**
 * Formats external Shopify / eBay API sync and publish errors into readable, actionable messages.
 */
export function formatChannelSyncError(rawInput: string): FormattedChannelError {
  const decoded = decodeHtmlEntities(rawInput || 'Channel synchronization failed');
  const lower = decoded.toLowerCase();

  if (
    lower.includes('api access has been disabled') ||
    lower.includes('invalid api key') ||
    lower.includes('shopify api error')
  ) {
    return {
      text: decoded.includes('Channel Integrations')
        ? decoded
        : `${decoded} — Open Channel Integrations to re-enable Shopify Admin API access (write_products & write_inventory) or reconnect the store.`,
      needsChannelReconnect: true,
    };
  }

  if (decoded.includes('25002') || lower.includes('exceed') || lower.includes('selling limit')) {
    return {
      text: 'eBay Monthly Selling Limit Reached (Error 25002): Your eBay seller account has reached its monthly listing allowance. Request a limit increase in eBay Seller Hub or lower the stock quantity.',
      needsChannelReconnect: false,
    };
  }

  if (decoded.includes('25016') || lower.includes('minimum price of 0.99') || lower.includes('below the minimum price')) {
    return {
      text: 'eBay Minimum Price Requirement (Error 25016): The price of this product or its variants is below eBay’s minimum allowed price of 0.99. Please set the retail price to at least 0.99 and push again.',
      needsChannelReconnect: false,
    };
  }

  if (
    decoded.includes('25019') ||
    decoded.includes('LP_Miscat_Cellphone_Accessories') ||
    lower.includes('cannot revise listing')
  ) {
    const cleanText = decoded.startsWith('[eBay Error 25019]')
      ? decoded
      : `eBay Category / Policy Error (25019): Ensure phone accessories (cables, chargers, cases) use an Accessories category and clean title/item specifics. ${decoded}`;
    return {
      text: cleanText,
      needsChannelReconnect: false,
    };
  }

  return {
    text: decoded,
    needsChannelReconnect: false,
  };
}
