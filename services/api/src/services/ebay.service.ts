import axios from 'axios';
import { decryptSecret, encryptSecret } from '../utils/crypto';
import { logger } from '../utils/logger';
import { config } from '../config';
import {
  ChannelConnection,
  CanonicalProduct,
  ProductVariant,
  InventoryItem,
  ChannelProduct,
  ProductMapping,
  OrderLine,
} from '../database/models';
import {
  ChannelStatus,
  ChannelType,
  ChannelProductStatus,
  SyncStatus,
  MappingStatus,
  MappingConfidence,
  ProductStatus,
} from '@multichannel/shared';
import { EbayIngestionService } from './ebay-ingestion.service';
import { buildStableVariationSku, formatCleanVariationTitle, decodeHtmlEntities as decodeSharedHtmlEntities } from '../utils/listing-summary';

export interface EbayCredentials {
  host: string;
  token: string;
  isSandbox: boolean;
}

export class EbayService {
  /**
   * Determine eBay API host from domain string
   */
  static resolveHost(domainInput?: string): string {
    const raw = (domainInput || '').toLowerCase().trim();
    if (raw.includes('sandbox') || raw.includes('sbx')) {
      return 'api.sandbox.ebay.com';
    }
    return 'api.ebay.com';
  }

  /**
   * Get eBay OAuth authorization host
   */
  static getOAuthHost(hostOrEnv?: string): string {
    const raw = (hostOrEnv || config.ebay.environment || '').toLowerCase().trim();
    if (raw.includes('sandbox') || raw.includes('sbx')) {
      return 'auth.sandbox.ebay.com';
    }
    return 'auth.ebay.com';
  }

  /**
   * Get eBay API host
   */
  static getApiHost(hostOrEnv?: string): string {
    const raw = (hostOrEnv || config.ebay.environment || '').toLowerCase().trim();
    if (raw.includes('sandbox') || raw.includes('sbx')) {
      return 'api.sandbox.ebay.com';
    }
    return 'api.ebay.com';
  }

  /**
   * Retrieve app client credentials from config or connection overrides
   */
  static getAppCredentials(overrides?: { clientId?: string; clientSecret?: string; ruName?: string; hostOrEnv?: string }) {
    const isProd = overrides?.hostOrEnv
      ? (!overrides.hostOrEnv.toLowerCase().includes('sandbox') && !overrides.hostOrEnv.toLowerCase().includes('sbx'))
      : ((config.ebay as any).environment === 'PRODUCTION');

    const defaultClientId = isProd
      ? ((config.ebay as any).prodClientId || config.ebay.clientId)
      : config.ebay.clientId;
    const defaultClientSecret = isProd
      ? ((config.ebay as any).prodClientSecret || config.ebay.clientSecret)
      : config.ebay.clientSecret;
    const defaultRuName = isProd
      ? ((config.ebay as any).prodRuName || config.ebay.ruName)
      : config.ebay.ruName;

    return {
      clientId: (overrides?.clientId || defaultClientId || '').trim(),
      clientSecret: (overrides?.clientSecret || defaultClientSecret || '').trim(),
      ruName: (overrides?.ruName || defaultRuName || '').trim(),
    };
  }

  /**
   * Build the OAuth 2.0 Consent Screen URL
   */
  static generateConsentUrl(params: {
    hostOrEnv?: string;
    state: string;
    clientId?: string;
    ruName?: string;
  }): string {
    const creds = this.getAppCredentials({ clientId: params.clientId, ruName: params.ruName, hostOrEnv: params.hostOrEnv });
    const oauthHost = this.getOAuthHost(params.hostOrEnv);
    const scopes = encodeURIComponent(config.ebay.scopes);
    const state = encodeURIComponent(params.state);
    const redirectUri = encodeURIComponent(creds.ruName);

    return `https://${oauthHost}/oauth2/authorize?client_id=${creds.clientId}&response_type=code&redirect_uri=${redirectUri}&scope=${scopes}&state=${state}&prompt=login`;
  }

  /**
   * Extract raw authorization code from code string, URL-encoded string, or full redirect URL
   */
  static extractAuthCode(input: string): string {
    if (!input || typeof input !== 'string') return '';
    let trimmed = input.trim();

    // If a full URL or query string is provided (e.g. from auth2.ebay.com/oauth2/ThirdPartyAuthSucessFailure?code=...)
    if (trimmed.includes('code=')) {
      try {
        const urlObj = new URL(trimmed.startsWith('http') ? trimmed : `https://dummy.com/${trimmed}`);
        const codeParam = urlObj.searchParams.get('code');
        if (codeParam) {
          trimmed = codeParam;
        }
      } catch {
        const match = trimmed.match(/[?&]code=([^&#\s]+)/);
        if (match && match[1]) {
          trimmed = match[1];
        }
      }
    }

    // Decode URI component if URL-encoded
    if (trimmed.includes('%')) {
      try {
        trimmed = decodeURIComponent(trimmed);
      } catch {
        // keep as is
      }
    }

    return trimmed;
  }

  /**
   * Exchange OAuth Authorization Code for Access & Refresh Tokens
   */
  static async exchangeCodeForTokens(
    code: string,
    hostOrEnv?: string,
    overrides?: { clientId?: string; clientSecret?: string; ruName?: string }
  ): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresIn: number;
    refreshTokenExpiresIn?: number;
    tokenType?: string;
  }> {
    const creds = this.getAppCredentials({ ...overrides, hostOrEnv });
    const apiHost = this.getApiHost(hostOrEnv);
    const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');

    const cleanCode = this.extractAuthCode(code);
    if (!cleanCode || cleanCode.length < 5) {
      throw new Error('A valid eBay authorization code is required for token exchange');
    }

    const params = new URLSearchParams();
    params.append('grant_type', 'authorization_code');
    params.append('code', cleanCode);
    params.append('redirect_uri', creds.ruName);

    try {
      const res = await axios.post(`https://${apiHost}/identity/v1/oauth2/token`, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth}`,
        },
        timeout: 20000,
      });

      return {
        accessToken: res.data.access_token,
        refreshToken: res.data.refresh_token,
        expiresIn: res.data.expires_in,
        refreshTokenExpiresIn: res.data.refresh_token_expires_in,
        tokenType: res.data.token_type,
      };
    } catch (err: any) {
      const errorDetail =
        err.response?.data?.error_description ||
        err.response?.data?.error ||
        err.message;
      logger.error(`[eBay OAuth] Code exchange failed: ${errorDetail}`);
      throw new Error(`Failed to exchange authorization code with eBay: ${errorDetail}`);
    }
  }

  /**
   * Refresh an expired or near-expired User Access Token using Refresh Token
   */
  static async refreshAccessToken(
    refreshToken: string,
    hostOrEnv?: string,
    overrides?: { clientId?: string; clientSecret?: string }
  ): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresIn: number;
    tokenType?: string;
  }> {
    const creds = this.getAppCredentials({ ...overrides, hostOrEnv });
    const apiHost = this.getApiHost(hostOrEnv);
    const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');

    const params = new URLSearchParams();
    params.append('grant_type', 'refresh_token');
    params.append('refresh_token', refreshToken.trim());

    try {
      const res = await axios.post(`https://${apiHost}/identity/v1/oauth2/token`, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth}`,
        },
        timeout: 20000,
      });

      return {
        accessToken: res.data.access_token,
        refreshToken: res.data.refresh_token,
        expiresIn: res.data.expires_in,
        tokenType: res.data.token_type,
      };
    } catch (err: any) {
      const errorDetail =
        err.response?.data?.error_description ||
        err.response?.data?.error ||
        err.message;
      logger.error(`[eBay OAuth] Token refresh failed: ${errorDetail}`);
      throw new Error(`Failed to refresh eBay token: ${errorDetail}`);
    }
  }

  /**
   * Get valid eBay credentials, automatically refreshing access token if needed
   */
  static async getValidCredentials(connection: any): Promise<EbayCredentials> {
    const domain = connection.config?.storeDomain || connection.config?.baseUrl || 'api.sandbox.ebay.com';
    const host = this.resolveHost(domain);
    const isSandbox = host.includes('sandbox');

    const rawTokenEnc = connection.credentials?.accessToken || connection.credentials?.apiKey;
    const rawRefreshEnc = connection.credentials?.refreshToken;
    const rawExpiresAt = connection.credentials?.expiresAt;

    let expiresAt: Date | null = null;
    if (rawExpiresAt) {
      expiresAt = new Date(rawExpiresAt);
    }

    // Refresh if expiring within 5 minutes or already expired or missing expiry
    const isNearExpiry = !expiresAt || Date.now() >= expiresAt.getTime() - 5 * 60 * 1000;

    if (rawRefreshEnc && (isNearExpiry || !rawTokenEnc)) {
      try {
        const plainRefreshToken = decryptSecret(rawRefreshEnc).trim();
        const refreshed = await this.refreshAccessToken(plainRefreshToken, host, {
          clientId: connection.config?.clientId,
          clientSecret: connection.config?.clientSecret,
        });

        const newExpiresAt = new Date(Date.now() + (refreshed.expiresIn || 7200) * 1000);
        const updatedCredentials = {
          ...(connection.credentials || {}),
          accessToken: encryptSecret(refreshed.accessToken),
          expiresAt: newExpiresAt,
        };

        if (refreshed.refreshToken && refreshed.refreshToken !== plainRefreshToken) {
          updatedCredentials.refreshToken = encryptSecret(refreshed.refreshToken);
        }

        await ChannelConnection.findByIdAndUpdate(connection._id, {
          $set: {
            credentials: updatedCredentials,
            status: ChannelStatus.ACTIVE,
            lastSyncAt: new Date(),
          },
        });

        if (connection.credentials) {
          connection.credentials = updatedCredentials;
        }
        connection.status = ChannelStatus.ACTIVE;

        logger.info(`[eBay OAuth] Automatically renewed access token for store: ${connection.name || connection._id}`);
        return { host, token: refreshed.accessToken, isSandbox };
      } catch (refreshErr: any) {
        logger.error(`[eBay OAuth] Silent refresh failed for store ${connection.name}: ${refreshErr.message}`);
        // Fallback to existing access token if still unexpired
        if (rawTokenEnc && expiresAt && Date.now() < expiresAt.getTime()) {
          const token = decryptSecret(rawTokenEnc).trim();
          return { host, token, isSandbox };
        }
        throw new Error(`eBay session expired and automatic renewal failed: ${refreshErr.message}`);
      }
    }

    if (!rawTokenEnc) {
      throw new Error(`No access token found for eBay connection: ${connection.name || connection._id}`);
    }

    const token = decryptSecret(rawTokenEnc).trim();
    return { host, token, isSandbox };
  }

  /**
   * Extract and decrypt host and access token from a ChannelConnection (synchronous legacy fallback)
   */
  static getCredentials(connection: any): EbayCredentials {
    const domain = connection.config?.storeDomain || connection.config?.baseUrl || 'api.sandbox.ebay.com';
    const host = this.resolveHost(domain);
    const isSandbox = host.includes('sandbox');

    const rawTokenEnc = connection.credentials?.accessToken || connection.credentials?.apiKey;
    if (!rawTokenEnc) {
      throw new Error(`No access token found for eBay connection: ${connection.name || connection._id}`);
    }

    const token = decryptSecret(rawTokenEnc).trim();
    return { host, token, isSandbox };
  }

  /**
   * Determine marketplace, currency, and locale from connection or name
   */
  static resolveMarketplace(connectionOrName?: any): { marketplaceId: string; currency: string; locale: string; siteId: string } {
    let name = '';
    let domain = '';
    let configuredMarketplace = '';
    let configuredCurrency = '';
    if (typeof connectionOrName === 'string') {
      name = connectionOrName;
    } else if (connectionOrName) {
      name = connectionOrName.name || '';
      domain = connectionOrName.config?.storeDomain || '';
      configuredMarketplace = connectionOrName.config?.marketplaceId || '';
      configuredCurrency = connectionOrName.config?.currency || '';
    }
    const combined = `${name} ${domain} ${configuredMarketplace} ${configuredCurrency}`.toLowerCase();
    if (
      combined.includes('uk') ||
      combined.includes('gb') ||
      combined.includes('ebay_gb') ||
      combined.includes('wiz_mart') ||
      combined.includes('gem') ||
      configuredCurrency.toUpperCase() === 'GBP' ||
      configuredCurrency.toUpperCase() === 'EUR'
    ) {
      return { marketplaceId: 'EBAY_GB', currency: 'GBP', locale: 'en-GB', siteId: '3' };
    }
    return { marketplaceId: 'EBAY_US', currency: 'USD', locale: 'en-US', siteId: '0' };
  }

  /**
   * Resolve an eBay category ID based on product category or title keywords
   */
  /**
   * Resolve an eBay leaf category ID based on product category or title keywords.
   * eBay strictly requires a LEAF category ID (lowest child node); parent nodes cause Error 25005.
   */
  static resolveCategoryId(categoryNameOrTitle?: string): string {
    const text = (categoryNameOrTitle || '').toLowerCase().trim();
    if (!text) return '112529'; // Safe leaf category default (Headphones / Electronics)

    // Direct numeric category ID passed
    if (/^\d{3,10}$/.test(text)) {
      return text;
    }

    // Audio, Headphones & Earphones (Leaf: 112529)
    if (text.includes('headphone') || text.includes('earphone') || text.includes('audio') || text.includes('speaker') || text.includes('sound')) {
      return '112529'; // Consumer Electronics > Portable Audio & Headphones > Headphones (Leaf Category)
    }

    // Tableware, Drinkware, Mugs, Cups, Glasses (Leaf: 261672)
    if (
      text.includes('cup') ||
      text.includes('mug') ||
      text.includes('tea') ||
      text.includes('coffee') ||
      text.includes('glass') ||
      text.includes('bottle') ||
      text.includes('drinkware') ||
      text.includes('tableware')
    ) {
      return '261672'; // Home, Furniture & DIY > Tableware & Serving > Mugs (Leaf Category on eBay US & GB)
    }

    // Ink & Toner Cartridges (Leaf: 168061)
    if (text.includes('ink') || text.includes('toner') || text.includes('cartridge')) {
      return '168061'; // Computers/Tablets & Networking > Printers, Scanners & Supplies > Ink Cartridges (Leaf Category)
    }

    // Watches (Leaf: 31387)
    if (text.includes('watch') || text.includes('fitness') || text.includes('tracker')) {
      return '31387'; // Jewellery & Watches > Watches > Wristwatches (Leaf Category)
    }

    // Apparel & Clothing (Leaf: 15687)
    if (
      text.includes('shirt') ||
      text.includes('t-shirt') ||
      text.includes('tee') ||
      text.includes('hoodie') ||
      text.includes('jacket') ||
      text.includes('apparel') ||
      text.includes('clothing')
    ) {
      return '15687'; // Men's Clothing > T-Shirts (Leaf Category)
    }

    // Kitchenware & Dining (Leaf: 20635)
    if (
      text.includes('kitchen') ||
      text.includes('cook') ||
      text.includes('pan') ||
      text.includes('pot') ||
      text.includes('knife') ||
      text.includes('plate') ||
      text.includes('bowl')
    ) {
      return '20635'; // Cookware, Dining & Bar > Cookware (Leaf Category)
    }

    // Snowboarding & Sports (Leaf: 21248)
    if (text.includes('snowboard') || text.includes('ski') || text.includes('sport')) {
      return '21248'; // Snowboarding (Leaf Category)
    }

    // Phone & Charging Accessories — must match BEFORE Cell Phones & Smartphones (9355) to avoid Error 25019
    if (
      text.includes('case') ||
      text.includes('cover') ||
      text.includes('screen protector') ||
      text.includes('bumper')
    ) {
      return '20357'; // Mobile Phone & PDA Accessories > Cases, Covers & Skins (Leaf Category)
    }

    if (
      text.includes('cable') ||
      text.includes('usb') ||
      text.includes('charger') ||
      text.includes('charging') ||
      text.includes('adapter') ||
      text.includes('power bank') ||
      text.includes('powerbank') ||
      text.includes('holder') ||
      text.includes('cradle') ||
      text.includes('dock') ||
      text.includes('accessor')
    ) {
      return '123422'; // Mobile Phone & PDA Accessories > Cables & Adapters (Leaf Category)
    }

    // Phones & Smartphones (Leaf: 9355) — only when accessory keywords are absent
    if (text.includes('phone') || text.includes('mobile') || text.includes('smartphone')) {
      return '9355'; // Cell Phones & Smartphones (Leaf Category)
    }

    // Computers & Laptops (Leaf: 177)
    if (text.includes('laptop') || text.includes('computer') || text.includes('pc') || text.includes('macbook')) {
      return '177'; // Laptops & Netbooks (Leaf Category)
    }

    // Books (Leaf: 377)
    if (text.includes('book') || text.includes('novel')) {
      return '377'; // Books > Fiction & Literature (Leaf Category)
    }

    // Pens & Writing (Leaf: 967)
    if (text.includes('pen') || text.includes('stationery') || text.includes('notebook') || text.includes('pencil')) {
      return '967'; // Collectibles > Pens & Writing Instruments (Leaf Category)
    }

    return '112529'; // Default universal leaf category (Consumer Electronics / Headphones)
  }

  /**
   * Dynamically query eBay Taxonomy API for real-time suggested leaf category
   */
  static async suggestLeafCategory(client: any, query: string, marketplaceId = 'EBAY_GB'): Promise<string | null> {
    try {
      const treeId = marketplaceId === 'EBAY_GB' ? '3' : '0';
      const res = await client.get(`/commerce/taxonomy/v1/category_tree/${treeId}/get_category_suggestions?q=${encodeURIComponent(query)}`);
      const suggestions = res.data?.categorySuggestions || [];
      if (suggestions.length > 0 && suggestions[0].category?.categoryId) {
        const catId = String(suggestions[0].category.categoryId);
        logger.info(`[eBay Taxonomy] Real-time suggested leaf category for "${query}": ${catId} (${suggestions[0].category?.categoryName || 'Unknown'})`);
        return catId;
      }
    } catch (e: any) {
      logger.debug(`[eBay Taxonomy] Dynamic category suggestion skipped: ${e.message}`);
    }
    return null;
  }

  /**
   * Decode common HTML / XML entities returned inside eBay policy error messages
   */
  static decodeHtmlEntities(input: string): string {
    return decodeSharedHtmlEntities(input);
  }

  /**
   * Format detailed eBay error messages from API response
   */
  static formatEbayError(err: any): string {
    const data = err.response?.data;
    if (data?.errors && Array.isArray(data.errors) && data.errors.length > 0) {
      return data.errors
        .map((e: any) => {
          const decodedMsg = this.decodeHtmlEntities(
            (e.longMessage || e.message || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
          );
          if (String(e.errorId) === '25002' || decodedMsg.toLowerCase().includes('exceed') || decodedMsg.toLowerCase().includes('selling limits')) {
            return '[eBay Error 25002] Monthly Selling Limit Reached: This listing would exceed your current eBay account allowance. Please request a selling limit increase in eBay Seller Hub or reduce the product stock quantity.';
          }
          if (String(e.errorId) === '25016' || decodedMsg.toLowerCase().includes('below the minimum price') || decodedMsg.toLowerCase().includes('0.99')) {
            return '[eBay Error 25016] Invalid Listing Price: eBay requires a minimum listing price of 0.99. Please set the product retail price to at least 0.99.';
          }
          if (
            String(e.errorId) === '25019' ||
            decodedMsg.includes('LP_Miscat_Cellphone_Accessories') ||
            decodedMsg.toLowerCase().includes('cannot revise listing')
          ) {
            return `[eBay Error 25019] eBay Listing Policy / Category Mismatch: Check the product category (phone cables, chargers, and cases must use a Mobile Phone & PDA Accessories leaf category rather than Cell Phones & Smartphones), title keywords, and item specifics. Details: ${decodedMsg}`;
          }
          const params = Array.isArray(e.parameters) && e.parameters.length > 0
            ? ` (${e.parameters.map((p: any) => `${p.name}=${this.decodeHtmlEntities(String(p.value || ''))}`).join(', ')})`
            : '';
          return `[eBay Error ${e.errorId || 'N/A'}] ${decodedMsg}${params}`;
        })
        .join(' | ');
    }
    const fallback = data?.message || data?.error_description || err.message || 'Unknown eBay error';
    return this.decodeHtmlEntities(String(fallback).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  }

  /**
   * Ensure standard category-specific aspects are provided
   */
  static resolveAspects(
    title: string,
    brand?: string,
    customAspects?: Record<string, string[]>,
    category?: string
  ): Record<string, string[]> {
    const rawAspects: Record<string, any> = { ...(customAspects || {}) };
    const aspects: Record<string, string[]> = {};

    for (const [key, val] of Object.entries(rawAspects)) {
      if (Array.isArray(val)) {
        aspects[key] = val.map(String).filter(Boolean);
      } else if (val !== undefined && val !== null) {
        aspects[key] = [String(val)];
      }
    }

    const effectiveBrand = brand && brand !== 'Generic' ? brand : 'Unbranded';
    if (!aspects['Brand'] || aspects['Brand'].length === 0) {
      aspects['Brand'] = [effectiveBrand];
    }
    if (!aspects['Type'] || aspects['Type'].length === 0) {
      aspects['Type'] = ['Original'];
    }

    const t = (title + ' ' + (brand || '') + ' ' + (category || '')).toLowerCase();
    const isHeadphones = t.includes('headphone') || t.includes('earphone') || t.includes('audio');
    const isWatch = t.includes('watch') || t.includes('fitness');
    const isStationery = t.includes('pen') || t.includes('stationery') || t.includes('notebook');
    const isInk = t.includes('ink') || t.includes('toner') || t.includes('cartridge');
    const isCup = t.includes('cup') || t.includes('mug') || t.includes('tea') || t.includes('coffee') || t.includes('drinkware') || t.includes('tableware');

    if (isCup) {
      if (!aspects['Type'] || aspects['Type'][0] === 'Original') {
        aspects['Type'] = [t.includes('tea') ? 'Tea Cup' : (t.includes('coffee') ? 'Coffee Cup' : 'Mug')];
      }
      if (!aspects['Material']) {
        aspects['Material'] = ['Ceramic'];
      }
    }

    if (isInk) {
      if (!aspects['Compatible Brand']) {
        const comp = effectiveBrand.replace(/^For\s+/i, '');
        aspects['Compatible Brand'] = [`For ${comp}`];
      }
      if (!aspects['Colour']) {
        if (t.includes('yellow') || t.includes('xly') || /\by\b/.test(t)) aspects['Colour'] = ['Yellow'];
        else if (t.includes('magenta') || t.includes('xlm') || /\bm\b/.test(t)) aspects['Colour'] = ['Magenta'];
        else if (t.includes('cyan') || t.includes('xlc') || /\bc\b/.test(t)) aspects['Colour'] = ['Cyan'];
        else aspects['Colour'] = ['Black'];
      }
      if (!aspects['Print Technology']) aspects['Print Technology'] = ['Inkjet'];
    }

    if (isHeadphones) {
      if (!aspects['Type'] || aspects['Type'][0] === 'Original') {
        aspects['Type'] = [t.includes('earbud') || t.includes('in-ear') ? 'Earbud (In Ear)' : 'Ear-Cup (Over the Ear)'];
      }
      if (!aspects['Connectivity']) aspects['Connectivity'] = ['Bluetooth', 'Wireless'];
      if (!aspects['Model']) aspects['Model'] = ['Universal'];
    }

    const isPhoneAccessory =
      t.includes('cable') ||
      t.includes('charger') ||
      t.includes('charging') ||
      t.includes('adapter') ||
      t.includes('usb') ||
      t.includes('power bank') ||
      t.includes('powerbank') ||
      t.includes('screen protector') ||
      t.includes('case') ||
      t.includes('cover') ||
      t.includes('holder') ||
      t.includes('cradle') ||
      t.includes('dock') ||
      t.includes('accessor');

    if (isPhoneAccessory) {
      if (!aspects['Compatible Brand'] || aspects['Compatible Brand'].length === 0) {
        aspects['Compatible Brand'] = ['Universal'];
      }
      if (!aspects['Type'] || aspects['Type'][0] === 'Original') {
        aspects['Type'] = [
          t.includes('cable') || t.includes('usb')
            ? 'Charging & Data Sync Cable'
            : t.includes('charger') || t.includes('charging')
              ? 'Charger'
              : t.includes('case') || t.includes('cover')
                ? 'Fitted Case/Skin'
                : 'Accessory',
        ];
      }
    }

    const isPhone =
      !isPhoneAccessory &&
      (t.includes('phone') || t.includes('mobile') || t.includes('smartphone') || t.includes('cell') || t.includes('galaxy') || t.includes('iphone'));
    if (isPhone) {
      if (!aspects['Form Factor']) aspects['Form Factor'] = ['Bar'];
      if (!aspects['Storage Capacity']) aspects['Storage Capacity'] = ['128 GB'];
      if (!aspects['Model']) {
        const phoneModel = t.includes('galaxy') ? 'Samsung Galaxy' : (t.includes('iphone') ? 'Apple iPhone' : 'Smartphone');
        aspects['Model'] = [phoneModel];
      }
      if (!aspects['Network']) aspects['Network'] = ['Unlocked'];
      if (!aspects['Operating System']) aspects['Operating System'] = [t.includes('iphone') || t.includes('apple') ? 'iOS' : 'Android'];
      if (!aspects['Lock Status']) aspects['Lock Status'] = ['Factory Unlocked'];
    }

    const isLaptop = t.includes('laptop') || t.includes('computer') || t.includes('pc') || t.includes('macbook') || (t.includes('notebook') && !t.includes('paper'));
    if (isLaptop) {
      if (!aspects['Screen Size']) aspects['Screen Size'] = ['15.6 in'];
      if (!aspects['Processor']) aspects['Processor'] = ['Intel Core i5'];
      if (!aspects['RAM Size']) aspects['RAM Size'] = ['8 GB'];
      if (!aspects['SSD Capacity']) aspects['SSD Capacity'] = ['256 GB'];
      if (!aspects['Operating System']) aspects['Operating System'] = [t.includes('mac') ? 'macOS' : 'Windows 11'];
    }

    if (isWatch) {
      if (!aspects['Case Size']) aspects['Case Size'] = ['40 mm'];
      if (!aspects['Band Material']) aspects['Band Material'] = ['Silicone'];
      if (!aspects['Compatible Operating System']) aspects['Compatible Operating System'] = ['iOS - Apple', 'Android'];
      if (!aspects['Department']) aspects['Department'] = ['Unisex Adults'];
    }

    const isApparel = t.includes('shirt') || t.includes('t-shirt') || t.includes('tee') || t.includes('hoodie') || t.includes('jacket') || t.includes('clothing') || t.includes('apparel');
    if (isApparel) {
      if (!aspects['Size Type']) aspects['Size Type'] = ['Regular'];
      if (!aspects['Size']) aspects['Size'] = ['L'];
      if (!aspects['Department']) aspects['Department'] = ['Men'];
      if (!aspects['Colour']) aspects['Colour'] = ['Black'];
    }
    return aspects;
  }

  /**
   * Fetch required aspects for category from eBay Taxonomy API and populate any missing required fields
   */
  static async enrichRequiredAspects(
    client: any,
    categoryId: string,
    marketplaceId: string,
    aspects: Record<string, string[]>,
    title: string,
    brand?: string
  ): Promise<Record<string, string[]>> {
    const treeId = marketplaceId === 'EBAY_GB' ? '3' : '0';
    try {
      const res = await client.get(`/commerce/taxonomy/v1/category_tree/${treeId}/get_item_aspects_for_category?category_id=${categoryId}`);
      const categoryAspects = res.data?.aspects || [];
      for (const asp of categoryAspects) {
        const name = asp.localizedAspectName;
        const isRequired = asp.aspectConstraint?.aspectRequired === true;
        if (isRequired && (!aspects[name] || aspects[name].length === 0)) {
          const allowedValues = asp.aspectValues || [];
          let defaultVal = allowedValues.length > 0 ? allowedValues[0].localizedValue : 'Standard';

          const lowerName = name.toLowerCase();
          if (lowerName === 'form factor') defaultVal = 'Bar';
          else if (lowerName === 'brand') defaultVal = (brand && brand !== 'Generic') ? brand : 'Unbranded';
          else if (lowerName === 'storage capacity') defaultVal = '128 GB';
          else if (lowerName === 'model') defaultVal = 'Universal';
          else if (lowerName === 'network') defaultVal = 'Unlocked';
          else if (lowerName === 'connectivity') defaultVal = 'Bluetooth';
          else if (lowerName === 'type') defaultVal = 'Standard';

          aspects[name] = [defaultVal];
          logger.info(`[eBay Aspect Enrichment] Injected required aspect "${name}": ["${defaultVal}"] for category ${categoryId}`);
        }
      }
    } catch (e: any) {
      logger.debug(`[eBay Aspect Enrichment] Skipping taxonomy dynamic aspects: ${e.message}`);
    }
    return aspects;
  }

  /**
   * Get an authorized axios instance for eBay REST APIs with custom locale
   */
  static getClient(host: string, token: string, locale = 'en-US') {
    return axios.create({
      baseURL: `https://${host}`,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Language': locale,
        'Content-Language': locale,
      },
      timeout: 20000,
    });
  }

  /**
   * Ensure merchant warehouse location is present on eBay account
   */
  static async ensureMerchantLocation(client: any, marketplaceId = 'EBAY_GB'): Promise<string> {
    const isUK = marketplaceId === 'EBAY_GB';
    const targetCountry = isUK ? 'GB' : 'US';


    try {
      const res = await client.get('/sell/inventory/v1/location?limit=20');
      const locs = res.data?.locations || [];

      // Find an enabled location that matches the required country
      const matched = locs.find(
        (l: any) =>
          l.merchantLocationStatus === 'ENABLED' &&
          (l.location?.address?.country || '').toUpperCase() === targetCountry
      );

      if (matched?.merchantLocationKey) {
        return matched.merchantLocationKey;
      }

      // If any enabled location has a country match
      const countryMatch = locs.find(
        (l: any) => (l.location?.address?.country || '').toUpperCase() === targetCountry
      );
      if (countryMatch?.merchantLocationKey) {
        return countryMatch.merchantLocationKey;
      }
    } catch (e: any) {
      logger.warn(`Could not list eBay merchant locations: ${e.message}`);
    }

    const defaultKey = isUK ? 'uk-warehouse-1' : 'us-warehouse-1';
    try {
      await client.post(`/sell/inventory/v1/location/${defaultKey}`, {
        location: {
          address: isUK
            ? {
              addressLine1: '123 Logistics Way',
              city: 'London',
              stateOrProvince: 'London',
              postalCode: 'EC1A 1BB',
              country: 'GB',
            }
            : {
              addressLine1: '2145 Hamilton Ave',
              city: 'San Jose',
              stateOrProvince: 'CA',
              postalCode: '95008',
              country: 'US',
            },
        },
        name: isUK ? 'UK Main Warehouse' : 'US Main Warehouse',
        merchantLocationStatus: 'ENABLED',
        locationTypes: ['WAREHOUSE'],
      });
      return defaultKey;
    } catch {
      return defaultKey;
    }
  }

  /**
   * Ensure fulfillment, payment, and return policies exist on eBay account
   */
  static async ensureListingPolicies(
    client: any,
    marketplaceId: string
  ): Promise<{ fulfillmentPolicyId: string; paymentPolicyId: string; returnPolicyId: string }> {
    let fulfillmentPolicyId = '';
    let paymentPolicyId = '';
    let returnPolicyId = '';
    const isGB = marketplaceId === 'EBAY_GB';

    // 1. Fulfillment policy
    try {
      const fRes = await client.get(`/sell/account/v1/fulfillment_policy?marketplace_id=${marketplaceId}&limit=50`);
      const fList = fRes.data?.fulfillmentPolicies || [];
      if (fList.length > 0) {
        fulfillmentPolicyId = fList[0].fulfillmentPolicyId;
      } else {
        try {
          const createFRes = await client.post('/sell/account/v1/fulfillment_policy', {
            name: `Standard Free Shipping ${isGB ? 'UK' : 'US'} ${Date.now()}`,
            description: 'Standard domestic free shipping',
            marketplaceId,
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }],
            handlingTime: { value: 1, unit: 'DAY' },
            shippingOptions: [
              {
                costType: 'FLAT_RATE',
                optionType: 'DOMESTIC',
                shippingServices: [
                  {
                    shippingServiceCode: isGB ? 'UK_RoyalMailFirstClassStandard' : 'USPSPriority',
                    shippingCost: { value: '0.0', currency: isGB ? 'GBP' : 'USD' },
                    freeShipping: true,
                    sortOrder: 1,
                  },
                ],
              },
            ],
          });
          fulfillmentPolicyId = createFRes.data?.fulfillmentPolicyId || '';
        } catch (createErr: any) {
          // Re-fetch in case policy with similar config exists
          const retryRes = await client.get(`/sell/account/v1/fulfillment_policy?marketplace_id=${marketplaceId}&limit=50`).catch(() => null);
          fulfillmentPolicyId = retryRes?.data?.fulfillmentPolicies?.[0]?.fulfillmentPolicyId || '';
        }
      }
    } catch (err: any) {
      logger.warn(`Failed to resolve fulfillment policy for ${marketplaceId}: ${err.message}`);
    }

    // 2. Payment policy
    try {
      const pRes = await client.get(`/sell/account/v1/payment_policy?marketplace_id=${marketplaceId}&limit=50`);
      const pList = pRes.data?.paymentPolicies || [];
      if (pList.length > 0) {
        paymentPolicyId = pList[0].paymentPolicyId;
      } else {
        try {
          const createPRes = await client.post('/sell/account/v1/payment_policy', {
            name: `Immediate Payment ${marketplaceId} ${Date.now()}`,
            marketplaceId,
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES', default: true }],
            immediatePay: true,
          });
          paymentPolicyId = createPRes.data?.paymentPolicyId || '';
        } catch {
          const retryRes = await client.get(`/sell/account/v1/payment_policy?marketplace_id=${marketplaceId}&limit=50`).catch(() => null);
          paymentPolicyId = retryRes?.data?.paymentPolicies?.[0]?.paymentPolicyId || '';
        }
      }
    } catch (err: any) {
      logger.warn(`Failed to resolve payment policy for ${marketplaceId}: ${err.message}`);
    }

    // 3. Return policy
    try {
      const rRes = await client.get(`/sell/account/v1/return_policy?marketplace_id=${marketplaceId}&limit=50`);
      const rList = rRes.data?.returnPolicies || [];
      if (rList.length > 0) {
        returnPolicyId = rList[0].returnPolicyId;
      } else {
        try {
          const createRRes = await client.post('/sell/account/v1/return_policy', {
            name: `Standard 30 Day Returns ${marketplaceId} ${Date.now()}`,
            marketplaceId,
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }],
            returnsAccepted: true,
            returnPeriod: { value: 30, unit: 'DAY' },
            returnShippingCostPayer: 'BUYER',
          });
          returnPolicyId = createRRes.data?.returnPolicyId || '';
        } catch {
          const retryRes = await client.get(`/sell/account/v1/return_policy?marketplace_id=${marketplaceId}&limit=50`).catch(() => null);
          returnPolicyId = retryRes?.data?.returnPolicies?.[0]?.returnPolicyId || '';
        }
      }
    } catch (err: any) {
      logger.warn(`Failed to resolve return policy for ${marketplaceId}: ${err.message}`);
    }

    return { fulfillmentPolicyId, paymentPolicyId, returnPolicyId };
  }

  /**
   * Create or update offer and publish to make the listing live on eBay
   */
  static async createOrUpdateAndPublishOffer(
    client: any,
    sku: string,
    params: {
      marketplaceId: string;
      currency: string;
      price: number;
      quantity: number;
      title: string;
      categoryId?: string;
      policies?: { fulfillmentPolicyId?: string; paymentPolicyId?: string; returnPolicyId?: string };
      merchantLocationKey?: string;
      endedListingId?: string;
      allowRepublishIfEnded?: boolean;
    }
  ): Promise<{ offerId?: string; listingId?: string; status: string; error?: string; reusedExistingPublishedOffer?: boolean }> {
    const {
      marketplaceId,
      currency,
      price,
      quantity,
      categoryId,
      policies,
      merchantLocationKey,
      endedListingId,
      allowRepublishIfEnded,
    } = params;

    if (!policies?.fulfillmentPolicyId || !policies?.paymentPolicyId || !policies?.returnPolicyId) {
      const missing: string[] = [];
      if (!policies?.fulfillmentPolicyId) missing.push('fulfillment policy');
      if (!policies?.paymentPolicyId) missing.push('payment policy');
      if (!policies?.returnPolicyId) missing.push('return policy');
      const policyMsg = `Missing required listing policies (${missing.join(', ')}) for ${marketplaceId}. Please ensure business policies are configured in your eBay account.`;
      logger.error(`[eBay Offer] SKU ${sku}: ${policyMsg}`);
      return { status: 'FAILED_POLICIES', error: policyMsg };
    }

    let existingOfferId: string | undefined;
    let existingListingId: string | undefined;
    let existingStatus: string | undefined;

    try {
      const offRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`);
      const offers = offRes.data?.offers || [];
      const match = offers.find((o: any) => o.marketplaceId === marketplaceId) || offers[0];
      if (match) {
        const matchListingId = match.listing?.listingId;
        if (allowRepublishIfEnded && endedListingId && matchListingId === endedListingId) {
          logger.info(`[eBay Offer] Deleting stale offer ${match.offerId} tied to ended listing ${endedListingId} for SKU ${sku}`);
          if (match.status === 'PUBLISHED') {
            await client.post(`/sell/inventory/v1/offer/${match.offerId}/withdraw`).catch(() => {});
          }
          await client.delete(`/sell/inventory/v1/offer/${match.offerId}`).catch(() => {});
        } else {
          existingOfferId = match.offerId;
          existingListingId = matchListingId;
          existingStatus = match.status;
        }
      }
    } catch {
      // 404 is expected when no offer exists yet
    }

    const offerPayload: any = {
      sku,
      marketplaceId,
      format: 'FIXED_PRICE',
      availableQuantity: Math.max(1, quantity),
      categoryId: categoryId || this.resolveCategoryId(params.title),
      pricingSummary: {
        price: {
          currency,
          value: Math.max(0.99, Number(price || 0.99)).toFixed(2),
        },
      },
      merchantLocationKey: merchantLocationKey || (marketplaceId === 'EBAY_GB' ? 'uk-warehouse-1' : 'us-warehouse-1'),
      listingPolicies: {
        fulfillmentPolicyId: policies.fulfillmentPolicyId,
        paymentPolicyId: policies.paymentPolicyId,
        returnPolicyId: policies.returnPolicyId,
      },
    };

    let offerId = existingOfferId;
    if (existingOfferId) {
      try {
        await client.put(`/sell/inventory/v1/offer/${existingOfferId}`, offerPayload);
      } catch (putErr: any) {
        const putErrMsg = this.formatEbayError(putErr);
        logger.warn(`Could not update existing offer ${existingOfferId} for SKU ${sku}: ${putErrMsg}`);
        if (allowRepublishIfEnded) {
          if (existingStatus === 'PUBLISHED') {
            await client.post(`/sell/inventory/v1/offer/${existingOfferId}/withdraw`).catch(() => {});
          }
          await client.delete(`/sell/inventory/v1/offer/${existingOfferId}`).catch(() => {});
          existingListingId = undefined;
          existingStatus = undefined;
        }
        try {
          const postRes = await client.post('/sell/inventory/v1/offer', offerPayload);
          if (postRes.data?.offerId) {
            offerId = postRes.data.offerId;
          }
        } catch (postErr: any) {
          return { status: 'FAILED_OFFER_CREATE', error: this.formatEbayError(postErr) || putErrMsg };
        }
      }
    } else {
      try {
        const postRes = await client.post('/sell/inventory/v1/offer', offerPayload);
        offerId = postRes.data?.offerId;
      } catch (postErr: any) {
        const msg = this.formatEbayError(postErr);
        logger.error(`[eBay Offer Creation Rejection] Could not create offer for SKU ${sku}: ${msg}`, {
          payload: offerPayload,
          response: postErr.response?.data,
        });
        return { status: 'FAILED_OFFER_CREATE', error: msg };
      }
    }

    if (!offerId) {
      return { status: 'NO_OFFER_ID', error: 'eBay did not return a valid offerId' };
    }

    // If already published and active on eBay, the PUT update was enough
    if (existingStatus === 'PUBLISHED' && existingListingId && (!endedListingId || existingListingId !== endedListingId)) {
      return { offerId, listingId: existingListingId, status: 'PUBLISHED', reusedExistingPublishedOffer: true };
    }

    // Publish offer to make listing live on eBay
    try {
      const pubRes = await client.post(`/sell/inventory/v1/offer/${offerId}/publish`);
      const listingId = pubRes.data?.listingId || existingListingId;
      if (!listingId) {
        const noIdMsg = `Publish call succeeded for offer ${offerId} but eBay returned no listingId / ItemID`;
        logger.error(`[eBay Publish Rejection] ${noIdMsg}`);
        return { offerId, status: 'NO_LISTING_ID', error: noIdMsg };
      }
      logger.info(`Successfully published offer ${offerId} for SKU ${sku} on eBay! Listing ID: ${listingId}`);
      return { offerId, listingId, status: 'PUBLISHED' };
    } catch (pubErr: any) {
      if (allowRepublishIfEnded && existingOfferId) {
        try {
          logger.info(`[eBay Offer] Replacing stale offer ${offerId} for SKU ${sku} after publish failure`);
          await client.post(`/sell/inventory/v1/offer/${offerId}/withdraw`).catch(() => {});
          await client.delete(`/sell/inventory/v1/offer/${offerId}`).catch(() => {});
          const freshPost = await client.post('/sell/inventory/v1/offer', offerPayload);
          const freshOfferId = freshPost.data?.offerId;
          if (freshOfferId) {
            const freshPub = await client.post(`/sell/inventory/v1/offer/${freshOfferId}/publish`);
            const freshListingId = freshPub.data?.listingId;
            if (freshListingId) {
              logger.info(`Successfully published fresh offer ${freshOfferId} for SKU ${sku} on eBay! Listing ID: ${freshListingId}`);
              return { offerId: freshOfferId, listingId: freshListingId, status: 'PUBLISHED' };
            }
          }
        } catch (recreateErr: any) {
          logger.warn(`[eBay Offer] Fresh offer publish retry failed for SKU ${sku}: ${this.formatEbayError(recreateErr)}`);
        }
      }
      const errStr = JSON.stringify(pubErr.response?.data || {});
      // Auto-recover from Error 25019 / LP_Miscat_Cellphone_Accessories by re-resolving accessory leaf category
      if (
        errStr.includes('25019') ||
        errStr.includes('LP_Miscat_Cellphone_Accessories') ||
        errStr.toLowerCase().includes('mobile phone & pda accessories')
      ) {
        try {
          const suggestedCat =
            (await this.suggestLeafCategory(client, `${params.title} accessory`, marketplaceId)) ||
            this.resolveCategoryId(`${params.title} accessory`);
          if (suggestedCat && suggestedCat !== offerPayload.categoryId) {
            logger.info(`[eBay Error 25019 Auto-Recovery] Switching category ${offerPayload.categoryId} -> ${suggestedCat} for SKU ${sku}`);
            await client.put(`/sell/inventory/v1/offer/${offerId}`, {
              ...offerPayload,
              categoryId: suggestedCat,
            });
            const catRetryRes = await client.post(`/sell/inventory/v1/offer/${offerId}/publish`);
            const catListingId = catRetryRes.data?.listingId || existingListingId;
            if (catListingId) {
              return { offerId, listingId: catListingId, status: 'PUBLISHED' };
            }
          }
        } catch (catRetryErr: any) {
          logger.warn(`[eBay Error 25019 Auto-Recovery] Category retry failed for SKU ${sku}: ${this.formatEbayError(catRetryErr)}`);
        }
      }

      if (quantity > 1) {
        if (errStr.includes('25002') || errStr.toLowerCase().includes('exceed')) {
          try {
            logger.info(`[eBay Selling Limit] Attempting auto-fallback with quantity: 1 for SKU ${sku}`);
            await client.put(`/sell/inventory/v1/offer/${offerId}`, {
              ...offerPayload,
              availableQuantity: 1,
            });
            const retryPubRes = await client.post(`/sell/inventory/v1/offer/${offerId}/publish`);
            const retryListingId = retryPubRes.data?.listingId || existingListingId;
            if (retryListingId) {
              logger.info(`Successfully published offer ${offerId} for SKU ${sku} on eBay with adjusted quantity: 1! Listing ID: ${retryListingId}`);
              return { offerId, listingId: retryListingId, status: 'PUBLISHED' };
            }
          } catch (retryErr: any) {
            logger.warn(`Fallback publish with quantity: 1 still exceeded eBay limit: ${retryErr.message}`);
          }
        }
      }

      const errMsg = this.formatEbayError(pubErr);
      logger.error(`[eBay Publish Rejection] Publish offer ${offerId} for SKU ${sku} failed: ${errMsg}`, {
        offerId,
        sku,
        response: pubErr.response?.data,
      });
      return { offerId, status: 'FAILED_PUBLISH', error: errMsg };
    }
  }

  /**
   * Validate credentials live against eBay API
   */
  static async validateCredentials(host: string, token: string): Promise<boolean> {
    const client = this.getClient(host, token);
    try {
      const res = await client.get('/sell/inventory/v1/inventory_item?limit=1');
      return res.status >= 200 && res.status < 300;
    } catch (err: any) {
      const status = err.response?.status;

      if (status && status !== 401) {
        try {
          const fallbackRes = await client.get('/sell/account/v1/privilege');
          if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
            return true;
          }
        } catch {
          // fallback failed
        }
      }

      const errorMsg =
        err.response?.data?.errors?.[0]?.message ||
        err.response?.data?.errors?.[0]?.longMessage ||
        err.message;

      logger.warn(`eBay credential validation failed (${status}): ${errorMsg}`);
      const detailedError: any = new Error(
        `eBay Authentication Failed (${status || 'Connection Error'}): ${errorMsg}`
      );
      detailedError.status = status;
      throw detailedError;
    }
  }

  /**
   * Fetch a single inventory item with live offer pricing, listingId, and status from eBay
   */
  static async getInventoryItem(
    host: string,
    token: string,
    sku: string,
    connectionOrMarketplace?: any
  ): Promise<any | null> {
    const { locale, currency } = this.resolveMarketplace(connectionOrMarketplace);
    const client = this.getClient(host, token, locale);
    try {
      const res = await client.get(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
      const item = res.data;
      if (!item) return null;

      let price = 0;
      let itemCurrency = currency;
      let listingId = '';
      let offerStatus = 'UNPUBLISHED';
      let offerId = '';

      try {
        const offRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`);
        const offers = offRes.data?.offers || [];
        if (offers.length > 0) {
          const primaryOffer = offers.find((o: any) => o.status === 'PUBLISHED') || offers[0];
          offerId = primaryOffer.offerId;
          offerStatus = primaryOffer.status || 'UNPUBLISHED';
          listingId = primaryOffer.listing?.listingId || '';
          const pVal = primaryOffer.pricingSummary?.price?.value;
          if (pVal) {
            price = parseFloat(pVal);
          }
          if (primaryOffer.pricingSummary?.price?.currency) {
            itemCurrency = primaryOffer.pricingSummary.price.currency;
          }
        }
      } catch {
        // No offer found
      }

      const quantity =
        item.availability?.shipToLocationAvailability?.quantity ??
        item.availability?.shipToHomeQuantity ??
        0;

      return {
        sku: item.sku,
        title: item.product?.title || item.sku,
        description: item.product?.description || '',
        price,
        currency: itemCurrency,
        quantity,
        listingId,
        offerId,
        offerStatus,
        aspects: item.product?.aspects || {},
        images: item.product?.imageUrls || [],
        raw: item,
      };
    } catch (err: any) {
      logger.warn(`Failed to fetch eBay inventory item SKU ${sku}: ${err.message}`);
      return null;
    }
  }

  /**
   * Fetch inventory items with live offer pricing, listingId, and status from eBay
   */

  /**
   * Fetch all active listings on the user's eBay account using Trading API GetMyeBaySelling.
   * This retrieves listings created directly on eBay Seller Hub / website as well as API listings.
   */
  static async fetchActiveListingsFromTradingApi(
    host: string,
    token: string,
    connectionOrMarketplace?: any
  ): Promise<any[]> {
    const { items } = await this.fetchActiveListingsFromTradingApiWithStatus(host, token, connectionOrMarketplace);
    return items;
  }

  static async fetchActiveListingsFromTradingApiWithStatus(
    host: string,
    token: string,
    connectionOrMarketplace?: any
  ): Promise<{ items: any[]; hadError: boolean }> {
    const isSandbox = host.includes('sandbox');
    const endpoint = isSandbox
      ? 'https://api.sandbox.ebay.com/ws/api.dll'
      : 'https://api.ebay.com/ws/api.dll';

    const { siteId, currency } = this.resolveMarketplace(connectionOrMarketplace);
    const items: any[] = [];
    let hadError = false;
    let totalPages = 1;

    try {
      for (let pageNumber = 1; pageNumber <= totalPages && pageNumber <= 25; pageNumber++) {
        const xmlRequest = `<?xml version="1.0" encoding="utf-8"?>
<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ActiveList>
    <Include>true</Include>
    <Pagination>
      <EntriesPerPage>100</EntriesPerPage>
      <PageNumber>${pageNumber}</PageNumber>
    </Pagination>
  </ActiveList>
  <DetailLevel>ReturnAll</DetailLevel>
</GetMyeBaySellingRequest>`;

        const response = await axios.post(endpoint, xmlRequest, {
          headers: {
            'X-EBAY-API-CALL-NAME': 'GetMyeBaySelling',
            'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
            'X-EBAY-API-SITEID': String(siteId || '3'),
            'X-EBAY-API-IAF-TOKEN': token.trim(),
            'Content-Type': 'text/xml; charset=utf-8',
          },
          timeout: 25000,
        });

        const xml = response.data;
        if (!xml || typeof xml !== 'string') {
          hadError = true;
          break;
        }
        if (xml.includes('<Ack>Failure</Ack>')) {
          hadError = true;
          break;
        }

        const activeSectionMatch = xml.match(/<ActiveList>([\s\S]*?)<\/ActiveList>/i);
        const activeXml = activeSectionMatch ? activeSectionMatch[1] : xml;

        const totalPagesMatch = activeXml.match(/<TotalNumberOfPages>(\d+)<\/TotalNumberOfPages>/i) || xml.match(/<TotalNumberOfPages>(\d+)<\/TotalNumberOfPages>/i);
        if (totalPagesMatch) {
          totalPages = Math.max(1, parseInt(totalPagesMatch[1], 10) || 1);
        }

        const itemRegex = /<Item>([\s\S]*?)<\/Item>/gi;
        let match;
        let pageItemCount = 0;

        while ((match = itemRegex.exec(activeXml)) !== null) {
          pageItemCount++;
          const itemXml = match[1];

          const getItemTag = (tag: string) => {
            const m = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
            return m ? m[1].trim() : '';
          };

          const listingStatus = getItemTag('ListingStatus');
          if (listingStatus && listingStatus.toLowerCase() !== 'active') {
            continue;
          }

          const listingId = getItemTag('ItemID');
          if (!listingId) continue;

          const title = this.decodeHtmlEntities(getItemTag('Title') || `eBay Item ${listingId}`);
          let sku = getItemTag('SKU');
          if (!sku) {
            sku = `EBAY-${listingId}`;
          }

          // Price
          let price = 0;
          let itemCurrency = currency;
          const currentPriceMatch = itemXml.match(/<CurrentPrice[^>]*currencyID="([^"]+)"[^>]*>([\s\S]*?)<\/CurrentPrice>/i) ||
                                    itemXml.match(/<CurrentPrice[^>]*>([\s\S]*?)<\/CurrentPrice>/i);
          if (currentPriceMatch) {
            if (currentPriceMatch.length >= 3) {
              itemCurrency = currentPriceMatch[1] || currency;
              price = parseFloat(currentPriceMatch[2]) || 0;
            } else {
              price = parseFloat(currentPriceMatch[1]) || 0;
            }
          }
          if (price === 0) {
            const buyItNowMatch = itemXml.match(/<BuyItNowPrice[^>]*>([\s\S]*?)<\/BuyItNowPrice>/i);
            if (buyItNowMatch) price = parseFloat(buyItNowMatch[1]) || 0;
          }

          // Quantity
          let quantity = 0;
          const qtyAvail = getItemTag('QuantityAvailable');
          if (qtyAvail) {
            quantity = parseInt(qtyAvail, 10) || 0;
          } else {
            const totalQty = parseInt(getItemTag('Quantity'), 10) || 0;
            const soldQty = parseInt(getItemTag('QuantitySold'), 10) || 0;
            quantity = Math.max(0, totalQty - soldQty);
          }

          // Images
          const images: string[] = [];
          const picRegex = /<PictureURL>([\s\S]*?)<\/PictureURL>/gi;
          let picMatch;
          while ((picMatch = picRegex.exec(itemXml)) !== null) {
            if (picMatch[1] && picMatch[1].startsWith('http')) {
              images.push(picMatch[1].trim());
            }
          }

          // Check if item contains multi-variation entries
          const variationsMatch = itemXml.match(/<Variations>([\s\S]*?)<\/Variations>/i);
          let parsedVariations = 0;
          if (variationsMatch) {
            const varRegex = /<Variation>([\s\S]*?)<\/Variation>/gi;
            let vMatch;
            while ((vMatch = varRegex.exec(variationsMatch[1])) !== null) {
              const vXml = vMatch[1];
              const getVTag = (tag: string) => {
                const m = vXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
                return m ? m[1].trim() : '';
              };
              const variationSpecifics: Record<string, string> = {};
              const nvlRegex = /<NameValueList>([\s\S]*?)<\/NameValueList>/gi;
              let nvlMatch;
              while ((nvlMatch = nvlRegex.exec(vXml)) !== null) {
                const nameM = nvlMatch[1].match(/<Name[^>]*>([\s\S]*?)<\/Name>/i);
                const valM = nvlMatch[1].match(/<Value[^>]*>([\s\S]*?)<\/Value>/i);
                if (nameM && valM) {
                  variationSpecifics[this.decodeHtmlEntities(nameM[1].trim())] = this.decodeHtmlEntities(valM[1].trim());
                }
              }
              const vTitleSuffix = this.decodeHtmlEntities(getVTag('VariationTitle') || '');
              const vSku = buildStableVariationSku({
                parentSku: sku,
                explicitSku: getVTag('SKU'),
                variationTitle: vTitleSuffix,
                variationSpecifics,
                index: parsedVariations + 1,
              });
              const vPrice = parseFloat(getVTag('StartPrice')) || price;
              const vTotalQty = parseInt(getVTag('Quantity'), 10) || 0;
              const vSoldQty = parseInt(getVTag('QuantitySold'), 10) || 0;
              const vQuantity = Math.max(0, vTotalQty - vSoldQty);
              const vTitle = formatCleanVariationTitle({
                parentTitle: title,
                variationTitle: vTitleSuffix,
                variationSpecifics,
                sku: vSku,
              });

              items.push({
                sku: vSku,
                title: vTitle,
                parentTitle: title,
                isVariation: true,
                variationTitle: vTitleSuffix,
                variationSpecifics,
                description: title,
                price: vPrice,
                currency: itemCurrency,
                listingId,
                offerId: '',
                offerStatus: 'PUBLISHED',
                isPublished: true,
                quantity: vQuantity,
                images,
                aspects: {},
                raw: {
                  itemId: listingId,
                  sku: vSku,
                  title: vTitle,
                  parentTitle: title,
                  isVariation: true,
                  variationTitle: vTitleSuffix,
                  variationSpecifics,
                  price: vPrice,
                  quantity: vQuantity,
                  images,
                  source: 'TRADING_API_VARIATION',
                },
              });
              parsedVariations++;
            }
          }

          if (parsedVariations === 0) {
            items.push({
              sku,
              title,
              description: title,
              price,
              currency: itemCurrency,
              listingId,
              offerId: '',
              offerStatus: 'PUBLISHED',
              isPublished: true,
              quantity,
              images,
              aspects: {},
              raw: {
                itemId: listingId,
                sku,
                title,
                price,
                quantity,
                images,
                source: 'TRADING_API_ACTIVE_LIST',
              },
            });
          }
        }

        if (pageItemCount === 0) break;
      }

      logger.info(`[eBay Trading API] Retrieved ${items.length} active listings/variants from seller account`);
      return { items, hadError };
    } catch (tradingErr: any) {
      logger.warn(`[eBay Trading API] Could not fetch active listings via GetMyeBaySelling: ${tradingErr.message}`);
      return { items, hadError: true };
    }
  }

  /**
   * Fallback: update price and quantity on eBay using Trading API ReviseInventoryStatus.
   * Works for both traditional listings and Inventory API listings.
   */
  static async reviseTradingListing(
    host: string,
    token: string,
    params: {
      listingId?: string;
      sku?: string;
      quantity?: number;
      price?: number;
      siteId?: string;
      currency?: string;
      variationSpecifics?: Record<string, string>;
    }
  ): Promise<{ success: boolean; isEnded?: boolean; error?: string }> {
    const isSandbox = host.includes('sandbox');
    const endpoint = isSandbox
      ? 'https://api.sandbox.ebay.com/ws/api.dll'
      : 'https://api.ebay.com/ws/api.dll';

    const { listingId, sku, quantity, price, siteId = '3', currency, variationSpecifics } = params;
    if (!listingId && !sku) return { success: false, error: 'Missing listingId or sku' };

    const resolvedCurrency = currency || (siteId === '3' ? 'GBP' : (siteId === '77' ? 'EUR' : 'USD'));
    const isNumericItemId = Boolean(listingId && /^\d+$/.test(listingId.trim()));
    const escapeXmlVal = (val: string) =>
      String(val || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    const sendReviseRequest = async (includeBothIds: boolean): Promise<{ success: boolean; isEnded?: boolean; error?: string; errCode?: string }> => {
      let itemXml = '<InventoryStatus>';
      if (isNumericItemId) {
        itemXml += `<ItemID>${listingId!.trim()}</ItemID>`;
        if (includeBothIds && sku) {
          itemXml += `<SKU>${sku.trim()}</SKU>`;
        }
      } else if (sku) {
        itemXml += `<SKU>${sku.trim()}</SKU>`;
        if (listingId) itemXml += `<ItemID>${listingId.trim()}</ItemID>`;
      } else if (listingId) {
        itemXml += `<ItemID>${listingId.trim()}</ItemID>`;
      }

      if (typeof quantity === 'number') {
        itemXml += `<Quantity>${Math.max(0, quantity)}</Quantity>`;
      }
      if (typeof price === 'number' && price > 0) {
        itemXml += `<StartPrice currencyID="${resolvedCurrency}">${price.toFixed(2)}</StartPrice>`;
      }
      itemXml += '</InventoryStatus>';

      const xmlRequest = `<?xml version="1.0" encoding="utf-8"?>
<ReviseInventoryStatusRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  ${itemXml}
</ReviseInventoryStatusRequest>`;

      const response = await axios.post(endpoint, xmlRequest, {
        headers: {
          'X-EBAY-API-CALL-NAME': 'ReviseInventoryStatus',
          'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
          'X-EBAY-API-SITEID': siteId,
          'X-EBAY-API-IAF-TOKEN': token.trim(),
          'Content-Type': 'text/xml; charset=utf-8',
        },
        timeout: 20000,
      });

      const xml = response.data;
      if (typeof xml === 'string') {
        if (xml.includes('<Ack>Success</Ack>') || xml.includes('<Ack>Warning</Ack>')) {
          return { success: true };
        }

        const match = xml.match(/<LongMessage>(.*?)<\/LongMessage>/i) || xml.match(/<ShortMessage>(.*?)<\/ShortMessage>/i);
        const errMsg = match ? match[1] : 'eBay Trading API returned failure status';
        const codeMatch = xml.match(/<ErrorCode>(.*?)<\/ErrorCode>/i);
        const errCode = codeMatch ? codeMatch[1].trim() : '';
        const isEnded =
          errCode === '291' ||
          errCode === '1047' ||
          errCode === '17' ||
          /not allowed to revise an ended item|auction has (?:already )?been closed|listing is not active|\bended\b|\bdeleted\b/i.test(errMsg);
        const formattedMsg =
          typeof quantity === 'number' &&
          quantity === 0 &&
          !isEnded &&
          (/out[- ]of[- ]stock|quantity.*(?:greater than|at least|minimum|invalid|0)/i.test(errMsg) || errCode === '21919188')
            ? `${errMsg} (Tip: Enable "Use the out-of-stock option" in eBay Seller Hub → Selling Preferences to keep listings active at 0 quantity.)`
            : errMsg;
        return { success: false, isEnded, error: this.decodeHtmlEntities(formattedMsg), errCode };
      }
      return { success: false, error: 'Empty or non-string Trading API response' };
    };

    try {
      let result = await sendReviseRequest(false);
      // Multi-variation listings require both ItemID and SKU; retry with both if Trading API asks for SKU/variation
      if (!result.success && !result.isEnded && isNumericItemId && sku && /sku|variation/i.test(result.error || '')) {
        result = await sendReviseRequest(true);
      }

      // If ReviseInventoryStatus fails on a multi-variation listing whose variation lacks a Seller Hub <SKU>
      // (only VariationSpecifics exist), update ONLY that single variation's price & quantity via ReviseFixedPriceItem.
      if (
        !result.success &&
        !result.isEnded &&
        isNumericItemId &&
        variationSpecifics &&
        Object.keys(variationSpecifics).length > 0
      ) {
        const specEntries = Object.entries(variationSpecifics).filter(([k, v]) => k && v);
        if (specEntries.length > 0) {
          const specXml = specEntries
            .map(
              ([k, v]) =>
                `<NameValueList><Name>${escapeXmlVal(k)}</Name><Value>${escapeXmlVal(v)}</Value></NameValueList>`
            )
            .join('');
          let varBody = `<VariationSpecifics>${specXml}</VariationSpecifics>`;
          if (typeof quantity === 'number') {
            varBody += `<Quantity>${Math.max(0, quantity)}</Quantity>`;
          }
          if (typeof price === 'number' && price > 0) {
            varBody += `<StartPrice currencyID="${resolvedCurrency}">${price.toFixed(2)}</StartPrice>`;
          }
          const varXmlReq = `<?xml version="1.0" encoding="utf-8"?>
<ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <Item>
    <ItemID>${listingId!.trim()}</ItemID>
    <Variations>
      <Variation>${varBody}</Variation>
    </Variations>
  </Item>
</ReviseFixedPriceItemRequest>`;
          const varResp = await axios.post(endpoint, varXmlReq, {
            headers: {
              'X-EBAY-API-CALL-NAME': 'ReviseFixedPriceItem',
              'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
              'X-EBAY-API-SITEID': siteId,
              'X-EBAY-API-IAF-TOKEN': token.trim(),
              'Content-Type': 'text/xml; charset=utf-8',
            },
            timeout: 20000,
          });
          const varXml = varResp.data;
          if (typeof varXml === 'string' && (varXml.includes('<Ack>Success</Ack>') || varXml.includes('<Ack>Warning</Ack>'))) {
            logger.info(`[eBay Trading API] Revised multi-variation stock & price via VariationSpecifics (ItemID: ${listingId}, Qty: ${quantity}, Price: ${price} ${resolvedCurrency})`);
            return { success: true };
          }
          if (typeof varXml === 'string') {
            const m = varXml.match(/<LongMessage>(.*?)<\/LongMessage>/i) || varXml.match(/<ShortMessage>(.*?)<\/ShortMessage>/i);
            const c = varXml.match(/<ErrorCode>(.*?)<\/ErrorCode>/i);
            const vErr = m ? this.decodeHtmlEntities(m[1]) : result.error;
            const vCode = c ? c[1].trim() : '';
            const vIsEnded =
              vCode === '291' ||
              vCode === '1047' ||
              vCode === '17' ||
              /not allowed to revise an ended item|listing is not active|\bended\b/i.test(vErr || '');
            result = { success: false, isEnded: vIsEnded, error: vErr, errCode: vCode };
          }
        }
      }

      if (result.success) {
        logger.info(`[eBay Trading API] Successfully revised inventory status for SKU ${sku || 'N/A'} (ItemID: ${listingId || 'N/A'}, Qty: ${quantity}, Price: ${price} ${resolvedCurrency})`);
        return { success: true };
      }

      logger.warn(`[eBay Trading API] ReviseInventoryStatus rejected for ItemID ${listingId || 'N/A'} (SKU ${sku || 'N/A'}, Code ${result.errCode || 'N/A'}): ${result.error}`);
      return { success: false, isEnded: result.isEnded, error: result.error };
    } catch (err: any) {
      logger.warn(`[eBay Trading API] ReviseInventoryStatus network error for SKU ${sku || 'N/A'}: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  /**
   * Explicitly relist an ended eBay listing via Trading API RelistFixedPriceItem (with RelistItem fallback),
   * applying updated quantity and price while preserving eBay's original title, images, category, and aspects.
   */
  static async relistTradingItem(
    host: string,
    token: string,
    params: {
      listingId: string;
      sku?: string;
      quantity?: number;
      price?: number;
      siteId?: string;
      currency?: string;
    }
  ): Promise<{ success: boolean; listingId?: string; error?: string; errCode?: string }> {
    const { listingId, sku, quantity, price, siteId = '3', currency } = params;
    const trimmedListingId = String(listingId || '').trim();
    if (!trimmedListingId || !/^\d+$/.test(trimmedListingId)) {
      return { success: false, error: 'Missing numeric eBay ItemID to relist' };
    }

    const isSandbox = host.includes('sandbox');
    const endpoint = isSandbox
      ? 'https://api.sandbox.ebay.com/ws/api.dll'
      : 'https://api.ebay.com/ws/api.dll';
    const resolvedCurrency = currency || (siteId === '3' ? 'GBP' : (siteId === '77' ? 'EUR' : 'USD'));

    const callRelist = async (callName: 'RelistFixedPriceItem' | 'RelistItem') => {
      let itemBody = `<ItemID>${trimmedListingId}</ItemID>`;
      if (typeof quantity === 'number' && !isNaN(quantity)) {
        itemBody += `<Quantity>${Math.max(0, Math.floor(quantity))}</Quantity>`;
      }
      if (typeof price === 'number' && !isNaN(price) && price > 0) {
        itemBody += `<StartPrice currencyID="${resolvedCurrency}">${price.toFixed(2)}</StartPrice>`;
      }

      const xmlRequest = `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <Item>${itemBody}</Item>
</${callName}Request>`;

      const response = await axios.post(endpoint, xmlRequest, {
        headers: {
          'X-EBAY-API-CALL-NAME': callName,
          'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
          'X-EBAY-API-SITEID': String(siteId || '3'),
          'X-EBAY-API-IAF-TOKEN': token.trim(),
          'Content-Type': 'text/xml; charset=utf-8',
        },
        timeout: 25000,
      });

      const xml = response.data;
      if (typeof xml === 'string') {
        if (xml.includes('<Ack>Success</Ack>') || xml.includes('<Ack>Warning</Ack>')) {
          const idMatch = xml.match(/<ItemID>(\d+)<\/ItemID>/i);
          const newListingId = idMatch ? idMatch[1].trim() : trimmedListingId;
          return { success: true, listingId: newListingId };
        }
        const match = xml.match(/<LongMessage>(.*?)<\/LongMessage>/i) || xml.match(/<ShortMessage>(.*?)<\/ShortMessage>/i);
        const errMsg = this.decodeHtmlEntities(match ? match[1] : `${callName} failed`);
        const codeMatch = xml.match(/<ErrorCode>(.*?)<\/ErrorCode>/i);
        const errCode = codeMatch ? codeMatch[1].trim() : '';
        return { success: false, error: errMsg, errCode };
      }
      return { success: false, error: `Empty ${callName} Trading API response` };
    };

    try {
      let res = await callRelist('RelistFixedPriceItem');
      if (!res.success && /fixed price|auction|relistitem|item type/i.test(res.error || '')) {
        res = await callRelist('RelistItem');
      }
      if (res.success && res.listingId) {
        logger.info(`[eBay Trading API] Relisted ended item ${trimmedListingId} -> new live ItemID ${res.listingId} (SKU: ${sku || 'N/A'}, Qty: ${quantity ?? 'unchanged'}, Price: ${price ?? 'unchanged'})`);
        return { success: true, listingId: res.listingId };
      }
      logger.warn(`[eBay Trading API] Failed to relist ItemID ${trimmedListingId} (SKU ${sku || 'N/A'}): ${res.error}`);
      return { success: false, error: res.error, errCode: res.errCode };
    } catch (err: any) {
      const errMsg = this.formatEbayError(err);
      logger.warn(`[eBay Trading API] Relist network error for ItemID ${trimmedListingId}: ${errMsg}`);
      return { success: false, error: errMsg };
    }
  }

  /**
   * Update catalog details (title, description, images) on a live eBay listing
   * via Trading API ReviseFixedPriceItem (with ReviseItem / REST fallback).
   */
  static async reviseTradingItemDetails(
    host: string,
    token: string,
    params: {
      listingId?: string;
      sku?: string;
      title?: string;
      description?: string;
      images?: string[];
      brand?: string;
      category?: string;
      marketplaceId?: string;
      siteId?: string;
    }
  ): Promise<{ success: boolean; listingId?: string; isEnded?: boolean; error?: string }> {
    const { listingId, sku, title, description, images, brand, category, marketplaceId = 'EBAY_GB', siteId } = params;
    const resolved = this.resolveMarketplace(marketplaceId);
    const activeSiteId = siteId || resolved.siteId;
    const isSandbox = host.includes('sandbox');
    const endpoint = isSandbox
      ? 'https://api.sandbox.ebay.com/ws/api.dll'
      : 'https://api.ebay.com/ws/api.dll';

    const escapeXml = (val: string) =>
      String(val || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    const cleanTitle = title ? title.trim().slice(0, 80) : undefined;
    const validImages = (images || []).filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 12);

    if (listingId && /^\d+$/.test(listingId.trim())) {
      const callTradingRevise = async (callName: 'ReviseFixedPriceItem' | 'ReviseItem') => {
        let itemBody = `<ItemID>${listingId.trim()}</ItemID>`;
        if (cleanTitle) itemBody += `<Title>${escapeXml(cleanTitle)}</Title>`;
        if (description) itemBody += `<Description>${escapeXml(description)}</Description>`;
        if (validImages.length > 0) {
          itemBody += `<PictureDetails>${validImages.map((u) => `<PictureURL>${escapeXml(u)}</PictureURL>`).join('')}</PictureDetails>`;
        }

        const xmlRequest = `<?xml version="1.0" encoding="utf-8"?>
<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">
  <Item>${itemBody}</Item>
</${callName}Request>`;

        const response = await axios.post(endpoint, xmlRequest, {
          headers: {
            'X-EBAY-API-CALL-NAME': callName,
            'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
            'X-EBAY-API-SITEID': activeSiteId,
            'X-EBAY-API-IAF-TOKEN': token.trim(),
            'Content-Type': 'text/xml; charset=utf-8',
          },
          timeout: 20000,
        });

        const xml = response.data;
        if (typeof xml === 'string') {
          if (xml.includes('<Ack>Success</Ack>') || xml.includes('<Ack>Warning</Ack>')) {
            return { success: true };
          }
          const match = xml.match(/<LongMessage>(.*?)<\/LongMessage>/i) || xml.match(/<ShortMessage>(.*?)<\/ShortMessage>/i);
          const errMsg = match ? match[1] : `${callName} failed`;
          const codeMatch = xml.match(/<ErrorCode>(.*?)<\/ErrorCode>/i);
          const errCode = codeMatch ? codeMatch[1].trim() : '';
          const isEnded =
            errCode === '291' ||
            errCode === '1047' ||
            errCode === '17' ||
            /not allowed to revise an ended item|auction has (?:already )?been closed|listing is not active|\bended\b|\bdeleted\b/i.test(errMsg);
          return { success: false, isEnded, error: errMsg };
        }
        return { success: false, error: 'Empty Trading API response' };
      };

      try {
        let res = await callTradingRevise('ReviseFixedPriceItem');
        if (!res.success && !res.isEnded && /fixed price|reviseitem/i.test(res.error || '')) {
          res = await callTradingRevise('ReviseItem');
        }
        if (res.success) {
          logger.info(`[eBay Trading API] Updated catalog details for ItemID ${listingId} (${cleanTitle || sku || 'N/A'})`);
          return { success: true, listingId };
        }
        if (res.isEnded) {
          return { success: false, listingId, isEnded: true, error: res.error };
        }
      } catch (err: any) {
        logger.warn(`[eBay Trading API] Catalog revision failed for ItemID ${listingId}: ${err.message}`);
      }
    }

    // Fallback to REST inventory item update (only if inventory_item already exists, preserving availability/condition)
    if (sku) {
      try {
        const client = this.getClient(host, token, resolved.locale);
        const existingRes = await client.get(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
        const existing = existingRes.data || {};
        const aspects = this.resolveAspects(cleanTitle || sku, brand, existing.product?.aspects, category);
        await client.put(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, {
          ...existing,
          locale: existing.locale || resolved.locale,
          condition: existing.condition || 'NEW',
          product: {
            ...(existing.product || {}),
            ...(cleanTitle ? { title: cleanTitle } : {}),
            ...(description ? { description } : {}),
            ...(validImages.length > 0 ? { imageUrls: validImages } : {}),
            aspects,
          },
        });
        logger.info(`[eBay REST API] Updated inventory_item catalog details for SKU ${sku}`);
        return { success: true, listingId };
      } catch (restErr: any) {
        const errMsg = this.formatEbayError(restErr);
        logger.warn(`[eBay REST API] Catalog update failed for SKU ${sku}: ${errMsg}`);
        return { success: false, listingId, error: errMsg };
      }
    }

    return { success: false, listingId, error: 'Missing listingId or sku for eBay catalog update' };
  }

  /**
   * Dedicated fast price & inventory update on eBay.
   * Directly uses Trading API ReviseInventoryStatus without requiring business policies.
   */
  static async updatePriceAndInventory(
    host: string,
    token: string,
    params: {
      sku: string;
      listingId?: string;
      quantity?: number;
      price?: number;
      marketplaceId?: string;
      siteId?: string;
      currency?: string;
      variationSpecifics?: Record<string, string>;
    }
  ): Promise<{ success: boolean; listingId?: string; isEnded?: boolean; error?: string }> {
    const { sku, listingId, quantity, price, marketplaceId = 'EBAY_GB', siteId, currency, variationSpecifics } = params;
    const resolved = this.resolveMarketplace(marketplaceId);
    const activeSiteId = siteId || resolved.siteId;
    const activeCurrency = currency || resolved.currency;

    const effectivePrice = price !== undefined && price > 0 ? Number(price) : undefined;
    const effectiveQuantity = quantity !== undefined && quantity >= 0 ? Number(quantity) : undefined;

    // 1. Try Trading API ReviseInventoryStatus first (fastest, works on all listings)
    if (listingId || sku) {
      try {
        const revised = await this.reviseTradingListing(host, token, {
          listingId,
          sku,
          quantity: effectiveQuantity,
          price: effectivePrice,
          siteId: activeSiteId,
          currency: activeCurrency,
          variationSpecifics,
        });

        if (revised.success) {
          return { success: true, listingId };
        }
        if (revised.isEnded) {
          logger.warn(`[eBay] Listing ${listingId || 'N/A'} (SKU ${sku}) is ended on eBay; skipping REST publish to avoid resurrection.`);
          return { success: false, listingId, isEnded: true, error: revised.error || 'Listing ended on eBay' };
        }
      } catch (revErr: any) {
        logger.warn(`Trading API revision failed for SKU ${sku}: ${revErr.message}`);
      }
    }

    // 2. Fall back to REST Inventory API if Trading API didn't succeed
    try {
      const client = this.getClient(host, token, resolved.locale);
      let restSucceeded = false;
      let lastRestError = '';

      if (effectiveQuantity !== undefined) {
        try {
          const existingInvRes = await client.get(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`).catch(() => null);
          const existingInv = existingInvRes?.data;
          if (existingInv) {
            await client.put(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, {
              ...existingInv,
              availability: {
                ...(existingInv.availability || {}),
                shipToLocationAvailability: {
                  ...(existingInv.availability?.shipToLocationAvailability || {}),
                  quantity: Math.max(0, effectiveQuantity),
                },
              },
            });
            restSucceeded = true;
          }
        } catch (e: any) {
          lastRestError = this.formatEbayError(e);
          logger.warn(`REST inventory quantity update returned: ${lastRestError}`);
        }
      }

      const offRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`).catch(() => null);
      const offers = offRes?.data?.offers || [];
      const match = offers.find((o: any) => o.marketplaceId === resolved.marketplaceId) || offers[0];
      if (match?.offerId && match.status === 'PUBLISHED') {
        try {
          const { offerId: _offerId, status: _status, listing: _listing, ...editableOffer } = match;
          const updatedOfferPayload: any = {
            ...editableOffer,
            availableQuantity: effectiveQuantity !== undefined ? Math.max(0, effectiveQuantity) : match.availableQuantity,
          };
          if (effectivePrice !== undefined) {
            updatedOfferPayload.pricingSummary = {
              ...(match.pricingSummary || {}),
              price: {
                value: effectivePrice.toFixed(2),
                currency: activeCurrency,
              },
            };
          }
          await client.put(`/sell/inventory/v1/offer/${match.offerId}`, updatedOfferPayload);
          restSucceeded = true;
        } catch (e: any) {
          lastRestError = this.formatEbayError(e);
          logger.warn(`REST offer update returned: ${lastRestError}`);
        }
      }

      if (!restSucceeded) {
        return {
          success: false,
          listingId,
          error: lastRestError || `Could not update price or inventory on eBay for SKU ${sku}`,
        };
      }

      return { success: true, listingId };
    } catch (restErr: any) {
      const errMsg = this.formatEbayError(restErr);
      logger.error(`Failed to update price and inventory on eBay for SKU ${sku}: ${errMsg}`);
      return { success: false, error: errMsg };
    }
  }

  /**
   * End an active traditional eBay listing using Trading API EndItem.
   */
  static async endTradingListing(
    host: string,
    token: string,
    listingId: string,
    siteId: string = '3'
  ): Promise<boolean> {
    if (!listingId) return false;
    const isSandbox = host.includes('sandbox');
    const endpoint = isSandbox
      ? 'https://api.sandbox.ebay.com/ws/api.dll'
      : 'https://api.ebay.com/ws/api.dll';

    const xmlRequest = `<?xml version="1.0" encoding="utf-8"?>
<EndItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
  <ItemID>${listingId}</ItemID>
  <EndingReason>NotAvailable</EndingReason>
</EndItemRequest>`;

    try {
      const response = await axios.post(endpoint, xmlRequest, {
        headers: {
          'X-EBAY-API-CALL-NAME': 'EndItem',
          'X-EBAY-API-COMPATIBILITY-LEVEL': '967',
          'X-EBAY-API-SITEID': siteId,
          'X-EBAY-API-IAF-TOKEN': token.trim(),
          'Content-Type': 'text/xml; charset=utf-8',
        },
        timeout: 20000,
      });

      const xml = response.data;
      if (typeof xml === 'string') {
        if (xml.includes('<Ack>Success</Ack>') || xml.includes('<Ack>Warning</Ack>')) {
          logger.info(`[eBay Trading API] Successfully ended listing ItemID ${listingId}`);
          return true;
        }
        const msgMatch = xml.match(/<LongMessage>(.*?)<\/LongMessage>/i) || xml.match(/<ShortMessage>(.*?)<\/ShortMessage>/i);
        const errMsg = msgMatch ? msgMatch[1] : 'Unknown EndItem error';
        const codeMatch = xml.match(/<ErrorCode>(.*?)<\/ErrorCode>/i);
        const errCode = codeMatch ? codeMatch[1].trim() : '';
        // Error 1047: Auction has already been closed / listing already ended
        if (errCode === '1047' || errCode === '291' || /already been closed|ended|not active/i.test(errMsg)) {
          logger.info(`[eBay Trading API] Listing ItemID ${listingId} was already closed/ended on eBay (${errCode}: ${errMsg})`);
          return true;
        }
        logger.warn(`[eBay Trading API] EndItem rejected for ItemID ${listingId} (${errCode || 'N/A'}): ${errMsg}`);
      }
      return false;
    } catch (err: any) {
      logger.warn(`[eBay Trading API] EndItem failed for ItemID ${listingId}: ${err.message}`);
      return false;
    }
  }

  static async getInventoryItems(
    host: string,
    token: string,
    limit = 100,
    connectionOrMarketplace?: any
  ): Promise<any[]> {
    const { items } = await this.getInventoryItemsWithStatus(host, token, limit, connectionOrMarketplace);
    return items;
  }

  static async getInventoryItemsWithStatus(
    host: string,
    token: string,
    limit = 100,
    connectionOrMarketplace?: any
  ): Promise<{ items: any[]; hadError: boolean }> {
    const { locale, currency } = this.resolveMarketplace(connectionOrMarketplace);
    const client = this.getClient(host, token, locale);
    const itemsMap = new Map<string, any>();
    const pageSize = Math.min(Math.max(1, limit), 100);
    let invFetchFailed = false;
    let offerFetchFailed = false;
    let tradingFetchFailed = false;

    try {
      // 1. Fetch inventory items (paginated)
      try {
        let offset = 0;
        for (let page = 0; page < 25; page++) {
          const res = await client.get(`/sell/inventory/v1/inventory_item?limit=${pageSize}&offset=${offset}`);
          const rawItems = res.data?.inventoryItems || [];
          for (const item of rawItems) {
            const sku = (item.sku || '').trim();
            if (!sku) continue;
            const quantity =
              item.availability?.shipToLocationAvailability?.quantity ??
              item.availability?.shipToHomeQuantity ??
              0;
            itemsMap.set(sku.toUpperCase(), {
              sku,
              title: item.product?.title || sku,
              description: item.product?.description || '',
              price: 0,
              currency,
              listingId: '',
              offerId: '',
              offerStatus: 'UNPUBLISHED',
              isPublished: false,
              quantity,
              images: item.product?.imageUrls || [],
              aspects: item.product?.aspects || {},
              raw: item,
            });
          }
          const total = typeof res.data?.total === 'number' ? res.data.total : undefined;
          offset += rawItems.length;
          if (rawItems.length < pageSize || (!res.data?.next && (total === undefined || offset >= total))) {
            break;
          }
        }
      } catch (invErr: any) {
        invFetchFailed = true;
        logger.warn(`Could not fetch eBay inventory items: ${invErr.message}`);
      }

      // 2. Fetch offers to discover published listings and enrich items (paginated)
      try {
        let offset = 0;
        for (let page = 0; page < 25; page++) {
          const offRes = await client.get(`/sell/inventory/v1/offer?limit=${pageSize}&offset=${offset}`);
          const offers = offRes.data?.offers || [];
          for (const off of offers) {
            const offSku = (off.sku || '').trim().toUpperCase();
            const listingId = off.listing?.listingId || '';
            const offerPrice = off.pricingSummary?.price?.value ? parseFloat(off.pricingSummary.price.value) : 0;
            const offerCurrency = off.pricingSummary?.price?.currency || currency;
            const isPublished = off.status === 'PUBLISHED';

            if (offSku && itemsMap.has(offSku)) {
              const existing = itemsMap.get(offSku)!;
              existing.offerId = off.offerId;
              existing.offerStatus = off.status;
              existing.isPublished = isPublished;
              if (listingId) existing.listingId = listingId;
              if (offerPrice > 0) {
                existing.price = offerPrice;
                existing.currency = offerCurrency;
              }
            } else if (offSku) {
              itemsMap.set(offSku, {
                sku: off.sku,
                title: off.sku,
                description: '',
                price: offerPrice,
                currency: offerCurrency,
                listingId,
                offerId: off.offerId,
                offerStatus: off.status,
                isPublished,
                quantity: off.availableQuantity || 0,
                images: [],
                aspects: {},
                raw: off,
              });
            }
          }
          const total = typeof offRes.data?.total === 'number' ? offRes.data.total : undefined;
          offset += offers.length;
          if (offers.length < pageSize || (!offRes.data?.next && (total === undefined || offset >= total))) {
            break;
          }
        }
      } catch (offErr: any) {
        offerFetchFailed = true;
        logger.warn(`Could not list eBay offers during getInventoryItems: ${offErr.message}`);
      }

      // 3. For any items without offer info yet, query individual offer
      for (const item of itemsMap.values()) {
        if (!item.offerId && item.sku) {
          try {
            const singleOffRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(item.sku)}`);
            const singleOffers = singleOffRes.data?.offers || [];
            if (singleOffers.length > 0) {
              const primary = singleOffers.find((o: any) => o.status === 'PUBLISHED') || singleOffers[0];
              item.offerId = primary.offerId;
              item.offerStatus = primary.status;
              item.listingId = primary.listing?.listingId || '';
              item.isPublished = primary.status === 'PUBLISHED';
              if (primary.pricingSummary?.price?.value) {
                item.price = parseFloat(primary.pricingSummary.price.value);
              }
            }
          } catch {
            // 404 is expected for items without offer
          }
        }
      }

      // 4. Query Trading API GetMyeBaySelling to discover active listings created directly on eBay Seller Hub
      const matchedKeys = new Set<string>();
      try {
        const tradResult = await this.fetchActiveListingsFromTradingApiWithStatus(host, token, connectionOrMarketplace);
        tradingFetchFailed = tradResult.hadError;
        let varFallbackCounter = 0;
        for (const tItem of tradResult.items) {
          const tSku = (tItem.sku || '').trim().toUpperCase();
          const tListingId = (tItem.listingId || '').trim();
          const tPairKey = tListingId && tSku ? `${tListingId}::${tSku}` : '';

          let matchedKey: string | undefined;
          if (tPairKey && itemsMap.has(tPairKey)) {
            matchedKey = tPairKey;
          } else if (tSku && itemsMap.has(tSku)) {
            const candidate = itemsMap.get(tSku)!;
            const candidateListing = String(candidate.listingId || '').trim();
            // Only reuse a bare SKU entry when it belongs to the same listing (or an unlinked REST item),
            // never colliding distinct active Seller Hub listings sharing the same SKU (e.g. 6ZD17AE#LS1).
            if (!candidate.inTradingActiveList && (!candidateListing || !tListingId || candidateListing === tListingId)) {
              matchedKey = tSku;
            }
          }
          if (!matchedKey && !tItem.isVariation && tListingId) {
            for (const [k, existing] of itemsMap.entries()) {
              if (!existing.inTradingActiveList && !existing.isVariation && existing.listingId && existing.listingId === tListingId) {
                matchedKey = k;
                break;
              }
            }
          }

          if (matchedKey) {
            matchedKeys.add(matchedKey);
            const existing = itemsMap.get(matchedKey)!;
            existing.inTradingActiveList = true;
            existing.listingId = tListingId || existing.listingId;
            existing.isPublished = true;
            existing.offerStatus = 'PUBLISHED';
            if (tItem.isVariation) existing.isVariation = true;
            if (tItem.parentTitle) existing.parentTitle = tItem.parentTitle;
            if (tItem.variationTitle) existing.variationTitle = tItem.variationTitle;
            if (tItem.variationSpecifics) existing.variationSpecifics = tItem.variationSpecifics;
            if (tItem.title) existing.title = tItem.title;
            if (tItem.price > 0) {
              existing.price = tItem.price;
              existing.currency = tItem.currency || existing.currency;
            }
            if (typeof tItem.quantity === 'number') {
              existing.quantity = tItem.quantity;
            }
            if (existing.images.length === 0 && tItem.images.length > 0) existing.images = tItem.images;
          } else {
            let mapKey = tPairKey || tSku || (tItem.isVariation ? `ITEM-${tListingId}-VAR-${++varFallbackCounter}` : `ITEM-${tListingId}`);
            if (itemsMap.has(mapKey)) {
              mapKey = `${mapKey}-VAR-${++varFallbackCounter}`;
            }
            matchedKeys.add(mapKey);
            itemsMap.set(mapKey, {
              ...tItem,
              inTradingActiveList: true,
            });
          }
        }

        // When Trading API ActiveList succeeded cleanly, any REST-only inventory_item/offer NOT in ActiveList
        // is stale/ended/unpublished on the live eBay store and must NOT be treated as an active store listing.
        if (!tradingFetchFailed) {
          for (const [k, existing] of itemsMap.entries()) {
            if (!matchedKeys.has(k)) {
              existing.inTradingActiveList = false;
              existing.isPublished = false;
              existing.offerStatus = existing.offerStatus === 'PUBLISHED' ? 'ENDED' : (existing.offerStatus || 'UNPUBLISHED');
            }
          }
        }
      } catch (tradErr: any) {
        tradingFetchFailed = true;
        logger.warn(`Could not enrich active eBay listings from Trading API: ${tradErr.message}`);
      }

      // Trading API ActiveList is authoritative for what is actually listed on Seller Hub;
      // if it fails, treat fetch as errored so non-listed REST inventory/offers are never imported as active.
      const hadError = invFetchFailed || tradingFetchFailed || (offerFetchFailed && itemsMap.size === 0);
      return { items: Array.from(itemsMap.values()), hadError };
    } catch (err: any) {
      logger.warn(`Could not fetch eBay inventory items: ${err.message}`);
      return { items: Array.from(itemsMap.values()), hadError: true };
    }
  }

  /**
   * Look up full details of an active eBay listing by numeric ItemID or SKU from live Seller Hub ActiveList
   * (with REST inventory/offer fallback). Read-only: never creates or mutates listings on eBay.
   */
  static async findActiveItemDetails(
    host: string,
    token: string,
    params: {
      listingId?: string;
      sku?: string;
      connectionOrMarketplace?: any;
    }
  ): Promise<any | null> {
    const cleanListingId = String(params.listingId || '').trim();
    const cleanSku = (params.sku || '').toUpperCase().trim();
    if (!cleanListingId && !cleanSku) return null;

    const matchItem = (candidates: any[]) => {
      for (const item of candidates) {
        if (item.inTradingActiveList === false) continue;
        const isLive = Boolean(
          item.isPublished === true ||
          item.offerStatus === 'PUBLISHED' ||
          !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase())
        );
        if (!isLive) continue;
        const itemListingId = String(item.listingId || '').trim();
        const itemSku = (item.sku || '').toUpperCase().trim();
        if (cleanListingId && itemListingId === cleanListingId) {
          if (!cleanSku || itemSku === cleanSku) return item;
        }
      }
      for (const item of candidates) {
        if (item.inTradingActiveList === false) continue;
        const isLive = Boolean(
          item.isPublished === true ||
          item.offerStatus === 'PUBLISHED' ||
          !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase())
        );
        if (!isLive) continue;
        const itemListingId = String(item.listingId || '').trim();
        const itemSku = (item.sku || '').toUpperCase().trim();
        if ((cleanSku && itemSku === cleanSku) || (cleanListingId && itemListingId === cleanListingId)) {
          return item;
        }
      }
      return null;
    };

    try {
      const tradResult = await this.fetchActiveListingsFromTradingApiWithStatus(
        host,
        token,
        params.connectionOrMarketplace
      );
      if (!tradResult.hadError && tradResult.items.length > 0) {
        const hit = matchItem(tradResult.items);
        if (hit) return hit;
      }

      const { items } = await this.getInventoryItemsWithStatus(host, token, 100, params.connectionOrMarketplace);
      return matchItem(items);
    } catch (err: any) {
      logger.warn(`Could not look up active eBay item (${cleanListingId || cleanSku}): ${err.message}`);
      return null;
    }
  }

  /**
   * Look up a currently live eBay ItemID for a SKU when its stored ItemID has ended (Error 291)
   * because the seller relisted it on Seller Hub. Checks live Trading API ActiveList first by SKU
   * (with unique title fallback), falling back to combined inventory/offer items. Never mutates listings.
   */
  static async findActiveListingForEndedSku(
    host: string,
    token: string,
    params: {
      sku?: string;
      endedListingId?: string;
      title?: string;
      connectionOrMarketplace?: any;
    }
  ): Promise<string | null> {
    const cleanSku = (params.sku || '').toUpperCase().trim();
    const endedId = String(params.endedListingId || '').trim();
    const normTitle = (params.title || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    if (!cleanSku && !normTitle) return null;

    const skuMatch = cleanSku.match(/^EBAY-(\d{9,14})$/);
    const embeddedListingId = skuMatch ? skuMatch[1] : '';

    const matchFromList = (candidates: any[]): string | null => {
      const liveItems = candidates.filter((item) => {
        const itemListingId = String(item.listingId || '').trim();
        if (!itemListingId || itemListingId === endedId) return false;
        if (item.inTradingActiveList === false) return false;
        return Boolean(
          item.isPublished === true ||
          item.offerStatus === 'PUBLISHED' ||
          !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase())
        );
      });

      for (const item of liveItems) {
        const itemListingId = String(item.listingId || '').trim();
        const itemSku = (item.sku || '').toUpperCase().trim();
        if ((cleanSku && itemSku === cleanSku) || (embeddedListingId && itemListingId === embeddedListingId)) {
          return itemListingId;
        }
      }

      if (normTitle) {
        const titleMatches = liveItems.filter(
          (item) => (item.title || '').replace(/[^a-z0-9]/gi, '').toLowerCase() === normTitle
        );
        if (titleMatches.length === 1) {
          return String(titleMatches[0].listingId).trim();
        }
      }
      return null;
    };

    try {
      const tradResult = await this.fetchActiveListingsFromTradingApiWithStatus(host, token, params.connectionOrMarketplace);
      if (!tradResult.hadError && tradResult.items.length > 0) {
        const hit = matchFromList(tradResult.items);
        if (hit) return hit;
      }

      const { items } = await this.getInventoryItemsWithStatus(host, token, 100, params.connectionOrMarketplace);
      return matchFromList(items);
    } catch (err: any) {
      logger.warn(`Could not lookup replacement active eBay listing for SKU ${cleanSku}: ${err.message}`);
      return null;
    }
  }

  /**
   * Create or update an inventory item and published offer on eBay
   */
  static async setInventoryItem(
    host: string,
    token: string,
    sku: string,
    productData: {
      title: string;
      description?: string;
      quantity: number;
      price?: number;
      images?: string[];
      brand?: string;
      category?: string;
      categoryId?: string;
      marketplaceId?: string;
      aspects?: Record<string, string[]>;
      listingId?: string;
      endedListingId?: string;
      allowRepublishIfEnded?: boolean;
    }
  ): Promise<{ success: boolean; listingId?: string; offerId?: string; isEnded?: boolean; error?: string }> {
    const marketplace = productData.marketplaceId || (sku.includes('GB') || host.includes('uk') ? 'EBAY_GB' : 'EBAY_US');
    const { locale, currency, marketplaceId, siteId } = this.resolveMarketplace(marketplace);
    const client = this.getClient(host, token, locale);

    try {
      const effectivePrice = Math.max(0.99, Number(productData.price || 0.99));
      let knownEndedListingId: string | undefined = productData.endedListingId;

      // If this item is already mapped or has an existing eBay ItemID, update stock/price directly via Trading API
      if (productData.listingId) {
        try {
          const revised = await this.reviseTradingListing(host, token, {
            listingId: productData.listingId,
            sku,
            quantity: productData.quantity,
            price: effectivePrice,
            siteId,
          });
          if (revised.success) {
            logger.info(`[eBay Live Revision] Successfully revised live eBay listing ${productData.listingId} for SKU ${sku} (Qty: ${productData.quantity}, Price: ${effectivePrice})`);
            return {
              success: true,
              listingId: productData.listingId,
            };
          }
          if (revised.isEnded) {
            if (!productData.allowRepublishIfEnded) {
              logger.warn(`[eBay Live Revision] Listing ${productData.listingId} for SKU ${sku} is ended on eBay; refusing to create/republish offer.`);
              return {
                success: false,
                listingId: productData.listingId,
                isEnded: true,
                error: revised.error || 'Listing is already ended on eBay',
              };
            }
            knownEndedListingId = productData.listingId;
            logger.info(`[eBay Publish] Existing listing ${productData.listingId} for SKU ${sku} is ended on eBay; creating a new listing instead.`);
          }
        } catch (revErr: any) {
          logger.warn(`Direct revision failed for listing ${productData.listingId}, falling back to REST: ${revErr.message}`);
        }
      }

      const cleanTitle = (productData.title || sku).trim().slice(0, 80);
      const cleanDescription = (productData.description || cleanTitle).trim();

      const rawCategory = (productData.category || '').trim();
      const lowerCategory = rawCategory.toLowerCase();
      const genericCategories = new Set([
        'general',
        'electronics',
        'accessories',
        'uncategorized',
        'other',
        'default',
        'misc',
        'all',
      ]);
      const preferTitleForTaxonomy = !rawCategory || genericCategories.has(lowerCategory);

      let resolvedCategoryId = productData.categoryId;
      if (!resolvedCategoryId) {
        const primaryQuery = preferTitleForTaxonomy ? cleanTitle : `${cleanTitle} ${rawCategory}`.trim();
        let suggested = await this.suggestLeafCategory(client, primaryQuery, marketplaceId);
        if (!suggested && rawCategory && !preferTitleForTaxonomy) {
          suggested = await this.suggestLeafCategory(client, rawCategory, marketplaceId);
        }
        if (suggested) {
          resolvedCategoryId = suggested;
        }
      }
      if (!resolvedCategoryId) {
        resolvedCategoryId = this.resolveCategoryId(`${cleanTitle} ${rawCategory}`.trim());
      }

      let aspects = this.resolveAspects(cleanTitle, productData.brand, productData.aspects, productData.category);
      aspects = await this.enrichRequiredAspects(client, resolvedCategoryId, marketplaceId, aspects, cleanTitle, productData.brand);

      const validImages = (productData.images || []).filter((url) => typeof url === 'string' && url.startsWith('http'));
      if (validImages.length === 0) {
        validImages.push('https://i.ebayimg.com/images/g/default/s-l1600.jpg');
      }

      const payload: any = {
        locale,
        availability: {
          shipToLocationAvailability: {
            quantity: Math.max(0, productData.quantity),
          },
        },
        condition: 'NEW',
        product: {
          title: cleanTitle,
          description: cleanDescription,
          imageUrls: validImages,
          aspects,
        },
      };

      try {
        const invRes = await client.put(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, payload);
        if (invRes.status !== 204 && invRes.status !== 200) {
          const errMsg = `Failed to set inventory item (${invRes.status})`;
          logger.error(`[eBay Inventory Rejection] SKU ${sku}: ${errMsg}`);
          return { success: false, error: errMsg };
        }
      } catch (invErr: any) {
        const errMsg = this.formatEbayError(invErr);
        logger.error(`[eBay Inventory Rejection] Failed to set inventory item for SKU ${sku}: ${errMsg}`, {
          payload,
          status: invErr.response?.status,
        });
        return { success: false, error: errMsg };
      }

      const merchantLocationKey = await this.ensureMerchantLocation(client, marketplaceId);
      const policies = await this.ensureListingPolicies(client, marketplaceId);

      let offerResult = await this.createOrUpdateAndPublishOffer(client, sku, {
        marketplaceId,
        currency,
        price: effectivePrice,
        quantity: productData.quantity,
        title: cleanTitle,
        categoryId: resolvedCategoryId,
        policies,
        merchantLocationKey,
        endedListingId: knownEndedListingId,
        allowRepublishIfEnded: productData.allowRepublishIfEnded,
      });

      // If eBay REST Inventory API still had a stale PUBLISHED offer pointing to an ended ItemID, verify and replace it
      if (
        offerResult.status === 'PUBLISHED' &&
        offerResult.listingId &&
        offerResult.reusedExistingPublishedOffer &&
        productData.allowRepublishIfEnded &&
        (!knownEndedListingId || offerResult.listingId !== knownEndedListingId)
      ) {
        const verifyRes = await this.reviseTradingListing(host, token, {
          listingId: offerResult.listingId,
          sku,
          quantity: productData.quantity,
          price: effectivePrice,
          siteId,
        });
        if (verifyRes.isEnded) {
          knownEndedListingId = offerResult.listingId;
          logger.info(
            `[eBay Publish] Reused REST offer ${offerResult.offerId} points to ended listing ${offerResult.listingId} for SKU ${sku}; replacing offer and republishing.`
          );
          offerResult = await this.createOrUpdateAndPublishOffer(client, sku, {
            marketplaceId,
            currency,
            price: effectivePrice,
            quantity: productData.quantity,
            title: cleanTitle,
            categoryId: resolvedCategoryId,
            policies,
            merchantLocationKey,
            endedListingId: knownEndedListingId,
            allowRepublishIfEnded: true,
          });
        }
      }

      if (offerResult.status !== 'PUBLISHED' || !offerResult.listingId) {
        const { siteId } = this.resolveMarketplace(marketplace);
        const existingListingId = offerResult.listingId || (!knownEndedListingId ? productData.listingId : undefined);
        if (!productData.allowRepublishIfEnded && (existingListingId || sku)) {
          const revised = await this.reviseTradingListing(host, token, {
            listingId: existingListingId,
            sku,
            quantity: productData.quantity,
            price: effectivePrice,
            siteId,
          });
          if (revised.success) {
            return {
              success: true,
              listingId: existingListingId,
              offerId: offerResult.offerId,
            };
          }
          if (revised.isEnded) {
            return {
              success: false,
              listingId: existingListingId,
              offerId: offerResult.offerId,
              isEnded: true,
              error: revised.error || 'Listing is already ended on eBay',
            };
          }
        }

        const failureReason =
          offerResult.error ||
          `Offer ${offerResult.offerId || 'unknown'} could not be published to eBay (no confirmed ItemID returned)`;
        logger.error(`[eBay Listing Rejection] Listing creation for SKU ${sku} rejected: ${failureReason}`);
        return {
          success: false,
          error: failureReason,
          offerId: offerResult.offerId,
          listingId: offerResult.listingId,
        };
      }

      logger.info(`[eBay Publish Success] SKU ${sku} is live on eBay! ItemID: ${offerResult.listingId}`);
      return { success: true, listingId: offerResult.listingId, offerId: offerResult.offerId };
    } catch (err: any) {
      const errMsg = this.formatEbayError(err);
      logger.error(`Failed to set eBay inventory item for SKU ${sku}: ${errMsg}`);
      return { success: false, error: errMsg };
    }
  }

  /**
   * Delete an inventory item and associated offers from eBay (supports both REST and Trading API ItemID)
   */
  static async deleteInventoryItem(host: string, token: string, sku: string, listingId?: string, siteId: string = '3'): Promise<boolean> {
    const client = this.getClient(host, token);
    let deletedTrading = false;
    if (listingId) {
      try {
        deletedTrading = await this.endTradingListing(host, token, listingId, siteId);
      } catch (err: any) {
        logger.warn(`Could not end Trading listing ${listingId} during deleteInventoryItem: ${err.message}`);
      }
    }

    try {
      try {
        const offRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`);
        const offers = offRes.data?.offers || [];
        for (const o of offers) {
          if (o.status === 'PUBLISHED' && o.offerId) {
            await client.post(`/sell/inventory/v1/offer/${o.offerId}/withdraw`).catch(() => { });
          }
          if (o.offerId) {
            await client.delete(`/sell/inventory/v1/offer/${o.offerId}`).catch(() => { });
          }
        }
      } catch { }

      const res = await client.delete(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
      logger.info(`Successfully deleted eBay inventory item for SKU ${sku} on ${host}`);
      return res.status === 204 || res.status === 200 || deletedTrading;
    } catch (err: any) {
      if (err.response?.status === 404) {
        logger.info(`eBay inventory item for SKU ${sku} was already deleted or not found on ${host}`);
        return true;
      }
      logger.error(`Failed to delete eBay inventory item for SKU ${sku} on ${host}: ${err.message}`);
      return deletedTrading;
    }
  }

  /**
   * Automatically ingest and map an eBay item into the Master Catalog and Channel Products
   * (Delegates to dedicated EbayIngestionService)
   */
  static async ingestEbayProduct(params: {
    organizationId: any;
    connection: any;
    ebayItem: any;
  }): Promise<{ canonicalProductId: any; mappedCount: number }> {
    const result = await EbayIngestionService.ingestItem(params);
    return {
      canonicalProductId: result.canonicalProductId,
      mappedCount: result.mappingId ? 1 : 0,
    };
  }

  /**
   * Bulk import / sync all inventory items from an eBay store connection.
   * Ingests newly created or modified listings, and automatically reconciles
   * ended/unlisted items on eBay so platform status and mappings stay strictly in sync.
   */
  /**
   * Build a matcher for ENDED eBay ChannelProduct tombstones so locally deleted
   * or unmapped products are never resurrected by sync or import flows.
   */
  static async getEndedTombstoneMatcher(
    organizationId: any,
    channelConnectionId: any
  ): Promise<(cleanSku: string, listingId: string) => boolean> {
    const [endedProds, activeProds] = await Promise.all([
      ChannelProduct.find({
        organizationId,
        channelConnectionId,
        status: ChannelProductStatus.ENDED,
      })
        .select('sku externalProductId externalListingId externalVariantId')
        .lean(),
      ChannelProduct.find({
        organizationId,
        channelConnectionId,
        status: ChannelProductStatus.ACTIVE,
      })
        .select('sku externalProductId externalListingId externalVariantId')
        .lean(),
    ]);

    const activeSkus = new Set<string>();
    const activeListingIds = new Set<string>();
    const activePairs = new Set<string>();
    for (const ap of activeProds) {
      const apSku = (ap.sku || '').toUpperCase().trim();
      const apProdId = String(ap.externalProductId || '').trim();
      const apListId = String(ap.externalListingId || '').trim();
      if (apSku) activeSkus.add(apSku);
      if (apProdId) activeListingIds.add(apProdId);
      if (apListId) activeListingIds.add(apListId);
      if (apSku && apProdId) activePairs.add(`${apProdId}:${apSku}`);
      if (apSku && apListId) activePairs.add(`${apListId}:${apSku}`);
    }

    const endedSkus = new Set<string>();
    const endedListingIds = new Set<string>();
    const endedVariantPairs = new Set<string>();

    for (const ep of endedProds) {
      const epSku = (ep.sku || '').toUpperCase().trim();
      const epProdId = String(ep.externalProductId || '').trim();
      const epListId = String(ep.externalListingId || '').trim();
      const epVarId = String(ep.externalVariantId || '').toUpperCase().trim();
      if (!epProdId && !epListId && epSku && !activeSkus.has(epSku)) {
        endedSkus.add(epSku);
      }
      if (epProdId && epSku && !activePairs.has(`${epProdId}:${epSku}`) && !activeListingIds.has(epProdId)) {
        endedVariantPairs.add(`${epProdId}:${epSku}`);
      }
      if (epProdId && epVarId && !activePairs.has(`${epProdId}:${epVarId}`) && !activeListingIds.has(epProdId)) {
        endedVariantPairs.add(`${epProdId}:${epVarId}`);
      }
      if (epListId && epSku && !activePairs.has(`${epListId}:${epSku}`) && !activeListingIds.has(epListId)) {
        endedVariantPairs.add(`${epListId}:${epSku}`);
      }
      if (epListId && epVarId && !activePairs.has(`${epListId}:${epVarId}`) && !activeListingIds.has(epListId)) {
        endedVariantPairs.add(`${epListId}:${epVarId}`);
      }
      if (epProdId && (!epVarId || epVarId === epProdId.toUpperCase()) && !activeListingIds.has(epProdId)) {
        endedListingIds.add(epProdId);
      }
      if (
        epListId &&
        (!epVarId || epVarId === epListId.toUpperCase() || epSku === `EBAY-${epListId}`) &&
        !activeListingIds.has(epListId)
      ) {
        endedListingIds.add(epListId);
      }
    }

    return (cleanSku: string, listingId: string) => {
      if (listingId ? activeListingIds.has(listingId) : (cleanSku && activeSkus.has(cleanSku))) {
        return false;
      }
      return Boolean(
        (!listingId && cleanSku && endedSkus.has(cleanSku)) ||
          (listingId && cleanSku && endedVariantPairs.has(`${listingId}:${cleanSku}`)) ||
          (listingId && endedListingIds.has(listingId))
      );
    };
  }

  static async syncAllEbayProducts(
    connection: any,
    organizationId: any
  ): Promise<{ totalItems: number; syncedCount: number; endedCount: number }> {
    const { host, token } = await this.getValidCredentials(connection);
    const { items, hadError } = await this.getInventoryItemsWithStatus(host, token, 100, connection);
    let syncedCount = 0;
    let endedCount = 0;

    // Load locally ended tombstones so deleted/unmapped listings are NEVER resurrected into the platform
    const isItemTombstoned = await this.getEndedTombstoneMatcher(organizationId, connection._id);

    const activeSkus = new Set<string>();
    const activeListingIds = new Set<string>();

    for (const item of items) {
      const rawSku = (item.sku || '').trim();
      const listingId = String(item.listingId || '').trim();
      const cleanSku = (rawSku || (listingId ? `EBAY-${listingId}` : '')).toUpperCase().trim();
      const isLiveActive = Boolean(
        item.inTradingActiveList !== false &&
        (
          item.isPublished === true ||
          item.offerStatus === 'PUBLISHED' ||
          (listingId.length > 0 && !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase()))
        )
      );
      if (isLiveActive && !isItemTombstoned(cleanSku, listingId)) {
        if (cleanSku) activeSkus.add(cleanSku);
        if (listingId) activeListingIds.add(listingId);
      }
    }

    for (const item of items) {
      try {
        const rawSku = (item.sku || '').trim();
        const listingId = String(item.listingId || '').trim();
        const cleanSku = (rawSku || (listingId ? `EBAY-${listingId}` : '')).toUpperCase().trim();
        const isLiveActive = Boolean(
          item.inTradingActiveList !== false &&
          (
            item.isPublished === true ||
            item.offerStatus === 'PUBLISHED' ||
            (listingId.length > 0 && !['UNPUBLISHED', 'ENDED', 'INACTIVE', 'OUT_OF_STOCK'].includes(String(item.offerStatus || '').toUpperCase()))
          )
        );

        // Never resurrect an item that has an ENDED tombstone in our DB,
        // and NEVER auto-delete live listings from the eBay store during background sync.
        if (isItemTombstoned(cleanSku, listingId)) {
          continue;
        }

        // If the item on eBay is ended/unpublished/inactive, reconcile its ChannelProduct to ENDED
        // and NEVER auto-ingest it into the Master Catalog!
        if (!isLiveActive) {
          if (cleanSku || listingId) {
            await ChannelProduct.updateMany(
              {
                organizationId,
                channelConnectionId: connection._id,
                $or: [
                  ...(cleanSku ? [{ sku: cleanSku }] : []),
                  ...(listingId && cleanSku
                    ? [{ externalProductId: listingId, externalVariantId: cleanSku }, { externalListingId: listingId, sku: cleanSku }]
                    : listingId
                      ? [{ externalProductId: listingId }, { externalListingId: listingId }]
                      : []),
                ],
              },
              {
                $set: {
                  status: ChannelProductStatus.ENDED,
                  syncStatus: SyncStatus.OUT_OF_SYNC,
                },
              }
            );
          }
          continue;
        }

        const { mappedCount } = await this.ingestEbayProduct({
          organizationId,
          connection,
          ebayItem: item,
        });
        syncedCount += mappedCount;
      } catch (err: any) {
        logger.warn(`Failed to ingest eBay item SKU ${item.sku || 'N/A'}: ${err.message}`);
      }
    }

    // Bidirectional reconciliation: detect items that were ended or deleted directly on eBay
    // Skip if eBay fetch failed partially to avoid falsely ending live listings.
    if (!hadError) {
      try {
        const existingChannelProds = await ChannelProduct.find({
          organizationId,
          channelConnectionId: connection._id,
          status: { $in: [ChannelProductStatus.ACTIVE, ChannelProductStatus.DRAFT] },
        });

        const graceWindowMs = 3 * 60 * 1000;
        const nowMs = Date.now();

        for (const prod of existingChannelProds) {
          // Allow newly pushed/synced listings a brief grace window for eBay indexing
          if (prod.lastSyncedAt && nowMs - new Date(prod.lastSyncedAt).getTime() < graceWindowMs) {
            continue;
          }

          const prodSku = (prod.sku || '').toUpperCase().trim();
          const prodListingId = String(prod.externalListingId || prod.externalProductId || '').trim();

          const isStillActive =
            (prodSku && activeSkus.has(prodSku)) ||
            (prodListingId && activeListingIds.has(prodListingId));

          if (!isStillActive) {
            prod.status = ChannelProductStatus.ENDED;
            prod.syncStatus = SyncStatus.OUT_OF_SYNC;
            await prod.save();

            await ProductMapping.updateMany(
              {
                organizationId,
                channelProductId: prod._id,
                status: MappingStatus.MAPPED,
              },
              {
                $set: {
                  status: MappingStatus.UNMAPPED,
                  unmappedAt: new Date(),
                  unmappedReason: 'Listing ended or removed from eBay store',
                },
              }
            );
            endedCount++;
            logger.info(`[eBay Sync] Reconciled ended listing on eBay: SKU ${prod.sku} (ItemID: ${prodListingId}) marked ENDED and UNMAPPED`);
          }
        }

        // Reconcile any lingering MAPPED ProductMappings pointing to non-ACTIVE/missing ChannelProducts
        const mappedForConn = await ProductMapping.find({
          organizationId,
          channelConnectionId: connection._id,
          status: MappingStatus.MAPPED,
        })
          .select('_id channelProductId')
          .lean();
        if (mappedForConn.length > 0) {
          const cpIds = mappedForConn.map((m: any) => m.channelProductId).filter(Boolean);
          const activeCpDocs = await ChannelProduct.find({
            _id: { $in: cpIds },
            status: ChannelProductStatus.ACTIVE,
          })
            .select('_id')
            .lean();
          const activeCpSet = new Set(activeCpDocs.map((c: any) => String(c._id)));
          const staleMappingIds = mappedForConn
            .filter((m: any) => !m.channelProductId || !activeCpSet.has(String(m.channelProductId)))
            .map((m: any) => m._id);
          if (staleMappingIds.length > 0) {
            await ProductMapping.updateMany(
              { _id: { $in: staleMappingIds } },
              {
                $set: {
                  status: MappingStatus.UNMAPPED,
                  unmappedAt: new Date(),
                  unmappedReason: 'Stale mapping reconciled: listing not active on eBay',
                },
              }
            );
          }
        }

        await this.removeStaleEbayImportedCanonicalProducts({
          organizationId,
          channelConnectionId: connection._id,
          activeSkus,
          activeListingIds,
          respectGraceWindow: true,
        });
      } catch (recErr: any) {
        logger.warn(`Could not complete ended listings reconciliation: ${recErr.message}`);
      }
    }

    await ChannelConnection.findByIdAndUpdate(connection._id, {
      $set: { lastSyncAt: new Date() },
    }).catch(() => { });

    return { totalItems: items.length, syncedCount, endedCount };
  }

  /**
   * Remove stale eBay-imported CanonicalProducts that are no longer listed on the live eBay store
   * (zero remaining MAPPED channels and zero OrderLine references), while preserving manually-created
   * Master Catalog products and ENDED ChannelProduct tombstones.
   */
  static async removeStaleEbayImportedCanonicalProducts(params: {
    organizationId: any;
    channelConnectionId: any;
    activeSkus: Set<string>;
    activeListingIds: Set<string>;
    respectGraceWindow?: boolean;
  }): Promise<number> {
    const {
      organizationId,
      channelConnectionId,
      activeSkus,
      activeListingIds,
      respectGraceWindow = false,
    } = params;

    const deadChannelProds = await ChannelProduct.find({
      organizationId,
      channelConnectionId,
      channelType: ChannelType.EBAY,
      status: {
        $in: [
          ChannelProductStatus.ENDED,
          ChannelProductStatus.UNPUBLISHED,
          ChannelProductStatus.ERROR,
        ],
      },
    }).lean();

    if (deadChannelProds.length === 0) return 0;

    const nowMs = Date.now();
    const graceWindowMs = 3 * 60 * 1000;
    const confirmedDeadIds: any[] = [];
    const confirmedDeadSkus = new Set<string>();

    for (const cp of deadChannelProds as any[]) {
      const cpSku = (cp.sku || '').toUpperCase().trim();
      const cpListingId = String(cp.externalListingId || cp.externalProductId || '').trim();
      if (cpListingId ? activeListingIds.has(cpListingId) : (cpSku && activeSkus.has(cpSku))) {
        continue;
      }
      if (respectGraceWindow && cp.lastSyncedAt && nowMs - new Date(cp.lastSyncedAt).getTime() < graceWindowMs) {
        continue;
      }
      confirmedDeadIds.push(cp._id);
      if (cpSku) confirmedDeadSkus.add(cpSku);
    }

    if (confirmedDeadIds.length === 0) return 0;

    // Ensure no stale MAPPED pointers remain attached to confirmed dead ChannelProducts
    await ProductMapping.updateMany(
      {
        organizationId,
        channelConnectionId,
        channelProductId: { $in: confirmedDeadIds },
        status: MappingStatus.MAPPED,
      },
      {
        $set: {
          status: MappingStatus.UNMAPPED,
          unmappedAt: new Date(),
          unmappedReason: 'Listing ended or removed from eBay store',
        },
      }
    );

    const deadMappings = await ProductMapping.find({
      organizationId,
      channelConnectionId,
      channelProductId: { $in: confirmedDeadIds },
    })
      .select('canonicalProductId')
      .lean();

    const candidateProdIds = new Set<string>(
      deadMappings.map((m: any) => String(m.canonicalProductId)).filter(Boolean)
    );

    if (confirmedDeadSkus.size > 0) {
      const matchingVars = await ProductVariant.find({
        organizationId,
        sku: { $in: Array.from(confirmedDeadSkus) },
      })
        .select('canonicalProductId')
        .lean();
      for (const v of matchingVars as any[]) {
        if (v.canonicalProductId) candidateProdIds.add(String(v.canonicalProductId));
      }
    }

    let removedCount = 0;
    for (const prodId of candidateProdIds) {
      const prod: any = await CanonicalProduct.findOne({ _id: prodId, organizationId }).lean();
      if (!prod) continue;

      // Only clean up products that were imported from eBay; preserve merchant's own non-eBay catalog products
      const isEbayOriginated =
        /^ebay$/i.test(String(prod.brand || '').trim()) ||
        /^EBAY-/i.test(String(prod.masterSku || '').trim());
      if (!isEbayOriginated) continue;

      // Keep product if it still maps to any active channel (Shopify, Custom Store, or another active eBay listing)
      const activeMappingCount = await ProductMapping.countDocuments({
        organizationId,
        canonicalProductId: prod._id,
        status: MappingStatus.MAPPED,
      });
      if (activeMappingCount > 0) continue;

      const prodVars = await ProductVariant.find({
        organizationId,
        canonicalProductId: prod._id,
      })
        .select('_id')
        .lean();
      const varIds = prodVars.map((v: any) => v._id);

      // Protect historical orders / P&L integrity
      if (varIds.length > 0) {
        const hasOrders = await OrderLine.exists({
          organizationId,
          canonicalVariantId: { $in: varIds },
        });
        if (hasOrders) continue;
      }

      await ProductMapping.deleteMany({ organizationId, canonicalProductId: prod._id });
      if (varIds.length > 0) {
        await InventoryItem.deleteMany({ organizationId, canonicalVariantId: { $in: varIds } });
        await ProductVariant.deleteMany({ organizationId, canonicalProductId: prod._id });
      }
      await CanonicalProduct.deleteOne({ organizationId, _id: prod._id });
      removedCount++;
    }

    if (removedCount > 0) {
      logger.info(`[eBay Cleanup] Removed ${removedCount} unlisted eBay-imported catalog product(s) no longer present on live Seller Hub.`);
    }
    return removedCount;
  }

  /**
   * Status check and bidirectional reconciliation utility:
   * 1. Verifies that mapped items in the platform actually exist on eBay (supports both Trading and Inventory API).
   * 2. Resolves discrepancies automatically (marks unmapped if deleted/ended on eBay, updates live status).
   * 3. Discovers unmapped eBay items and safely ingests them into the platform catalog.
   */
  static async reconcileEbaySync(
    organizationId: any,
    connection: any
  ): Promise<{
    totalChecked: number;
    verifiedCount: number;
    discrepanciesResolvedCount: number;
    missingOnEbayCount: number;
    newlyIngestedCount: number;
    details: Array<{ sku: string; status: string; reason?: string }>;
  }> {
    const details: Array<{ sku: string; status: string; reason?: string }> = [];
    let verifiedCount = 0;
    let discrepanciesResolvedCount = 0;
    let missingOnEbayCount = 0;
    let newlyIngestedCount = 0;

    const { host, token } = await this.getValidCredentials(connection);
    const { locale } = this.resolveMarketplace(connection);
    const client = this.getClient(host, token, locale);

    // Fetch Trading API active listings once so traditional listings are never falsely marked 404
    let tradingActiveMap = new Map<string, any>();
    try {
      const tradingItems = await this.fetchActiveListingsFromTradingApi(host, token, connection);
      for (const t of tradingItems) {
        if (t.listingId) tradingActiveMap.set(String(t.listingId).trim(), t);
        if (t.sku) tradingActiveMap.set(t.sku.toUpperCase().trim(), t);
      }
    } catch (tradErr: any) {
      logger.warn(`Could not load Trading API active listings for reconciliation: ${tradErr.message}`);
    }

    // Fetch all active mappings for this connection
    const mappings = await ProductMapping.find({
      organizationId,
      channelConnectionId: connection._id,
      status: MappingStatus.MAPPED,
    }).populate('channelProductId');

    // 1. Check each mapped item against live eBay API
    for (const mapping of mappings) {
      const chProd: any = mapping.channelProductId;
      const sku = (chProd?.sku || '').trim();
      const listingId = String(chProd?.externalListingId || chProd?.externalProductId || '').trim();
      if (!sku && !listingId) continue;

      // Check if active via Trading API first
      const tradingMatch = (listingId && tradingActiveMap.get(listingId)) || (sku && tradingActiveMap.get(sku.toUpperCase()));
      if (tradingMatch) {
        verifiedCount++;
        if (
          chProd.status !== ChannelProductStatus.ACTIVE ||
          chProd.syncStatus !== SyncStatus.SYNCED
        ) {
          chProd.status = ChannelProductStatus.ACTIVE;
          chProd.syncStatus = SyncStatus.SYNCED;
          chProd.lastSyncedAt = new Date();
          await chProd.save();
        }
        details.push({ sku: sku || listingId, status: 'VERIFIED_ACTIVE', reason: `Active on eBay via Trading API (ItemID: ${tradingMatch.listingId || listingId})` });
        continue;
      }

      if (!sku) {
        details.push({
          sku: listingId,
          status: 'SKIPPED_NO_SKU',
          reason: 'Seller Hub listing has no SKU and was not matched in Trading API active listings',
        });
        continue;
      }

      try {
        const itemRes = await client.get(`/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`);
        const ebayItem = itemRes.data;

        // Check live offer status
        let isLiveListing = false;
        let confirmedListingId = chProd.externalProductId || chProd.externalListingId;
        try {
          const offRes = await client.get(`/sell/inventory/v1/offer?sku=${encodeURIComponent(sku)}`);
          const offers = offRes.data?.offers || [];
          const liveOffer = offers.find((o: any) => o.status === 'PUBLISHED');
          if (liveOffer) {
            isLiveListing = true;
            if (liveOffer.listing?.listingId) {
              confirmedListingId = liveOffer.listing.listingId;
            }
          }
        } catch {
          // No offer found
        }

        if (isLiveListing) {
          verifiedCount++;
          if (
            chProd.status !== ChannelProductStatus.ACTIVE ||
            chProd.syncStatus !== SyncStatus.SYNCED ||
            chProd.externalProductId !== confirmedListingId
          ) {
            chProd.status = ChannelProductStatus.ACTIVE;
            chProd.syncStatus = SyncStatus.SYNCED;
            chProd.externalProductId = confirmedListingId;
            chProd.externalListingId = confirmedListingId;
            chProd.lastSyncedAt = new Date();
            await chProd.save();
          }
          details.push({ sku, status: 'VERIFIED_ACTIVE', reason: `Item live on eBay (Listing ID: ${confirmedListingId})` });
        } else {
          chProd.status = ChannelProductStatus.UNPUBLISHED;
          chProd.syncStatus = SyncStatus.OUT_OF_SYNC;
          await chProd.save();
          discrepanciesResolvedCount++;
          details.push({ sku, status: 'UNPUBLISHED_ON_EBAY', reason: 'Inventory item exists but offer is not published' });
        }
      } catch (err: any) {
        if (err.response?.status === 404) {
          // Discrepancy: Item mapped in platform but deleted/missing on eBay
          missingOnEbayCount++;
          discrepanciesResolvedCount++;

          chProd.status = ChannelProductStatus.ENDED;
          chProd.syncStatus = SyncStatus.FAILED;
          chProd.rawPayload = { ...(chProd.rawPayload || {}), reconciliationError: 'Item not found on eBay (404)' };
          await chProd.save();

          mapping.status = MappingStatus.UNMAPPED;
          mapping.unmappedAt = new Date();
          mapping.unmappedReason = 'Item does not exist on eBay (verified via reconciliation check)';
          await mapping.save();

          logger.warn(`[eBay Reconciliation] Discrepancy resolved: SKU ${sku} marked unmapped because it does not exist on eBay`);
          details.push({ sku, status: 'RESOLVED_NOT_ON_EBAY', reason: 'Item not found on eBay; unmapped' });
        } else {
          details.push({ sku, status: 'CHECK_ERROR', reason: err.message });
        }
      }
    }

    // 2. Discover unmapped items on eBay and ingest them
    try {
      const ebayItems = await this.getInventoryItems(host, token, 100, connection);
      for (const item of ebayItems) {
        if (!item.sku || item.isPublished === false) continue;
        const cleanSku = item.sku.toUpperCase().trim();

        const matchedChProd = await ChannelProduct.findOne({
          organizationId,
          channelConnectionId: connection._id,
          sku: cleanSku,
        }).lean();

        if (matchedChProd?.status === ChannelProductStatus.ENDED) {
          continue;
        }

        const alreadyMapped = matchedChProd
          ? await ProductMapping.findOne({
              organizationId,
              channelConnectionId: connection._id,
              channelProductId: matchedChProd._id,
              status: { $in: [MappingStatus.MAPPED, MappingStatus.UNMAPPED] },
            }).lean()
          : null;

        if (!alreadyMapped) {
          const { isNewProduct } = await EbayIngestionService.ingestItem({
            organizationId,
            connection,
            ebayItem: item,
          });
          newlyIngestedCount++;
          details.push({
            sku: cleanSku,
            status: 'INGESTED',
            reason: isNewProduct ? 'New product created in catalog' : 'Matched and mapped to catalog product',
          });
        }
      }
    } catch (ingestErr: any) {
      logger.warn(`[eBay Reconciliation] Error during unmapped items discovery: ${ingestErr.message}`);
    }

    await ChannelConnection.findByIdAndUpdate(connection._id, {
      $set: { lastSyncAt: new Date() },
    }).catch(() => { });

    logger.info(
      `[eBay Reconciliation] Finished for ${connection.name}: Checked ${mappings.length}, Verified ${verifiedCount}, Resolved ${discrepanciesResolvedCount}, Newly Ingested ${newlyIngestedCount}`
    );

    return {
      totalChecked: mappings.length,
      verifiedCount,
      discrepanciesResolvedCount,
      missingOnEbayCount,
      newlyIngestedCount,
      details,
    };
  }

}
