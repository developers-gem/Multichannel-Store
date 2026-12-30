import { z } from 'zod';
import { ChannelType, UserRole, AllocationType } from '../enums';

export const RegisterSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  firstName: z.string().min(1, 'First name is required'),
  lastName: z.string().min(1, 'Last name is required'),
  organizationName: z.string().min(2, 'Organization name must be at least 2 characters'),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1, 'Password is required'),
});

export const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(1),
});

export const CreateProductSchema = z.object({
  title: z.string().min(1, 'Title is required'),
  masterSku: z.string().min(1, 'SKU is required'),
  description: z.string().optional(),
  brand: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
  images: z.array(z.any()).optional(),
  defaultCostPrice: z.number().nonnegative().default(0),
  defaultProfit: z.number().nonnegative().optional(),
  profit: z.number().nonnegative().optional(),
  defaultRetailPrice: z.number().nonnegative().default(0),
  defaultShippingPrice: z.number().nonnegative().optional(),
  shippingCharge: z.number().nonnegative().optional(),
  shippingPrice: z.number().nonnegative().optional(),
  defaultVatEnabled: z.boolean().optional(),
  vatEnabled: z.boolean().optional(),
  defaultVatRate: z.number().min(0).max(100).optional(),
  vatRate: z.number().min(0).max(100).optional(),
  defaultInitialStock: z.number().int().nonnegative().default(0).optional(),
  channelConnectionId: z.string().optional(),
  variants: z.array(
    z.object({
      sku: z.string().min(1),
      barcode: z.string().optional(),
      title: z.string().min(1),
      options: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
      costPrice: z.number().nonnegative(),
      profit: z.number().nonnegative().optional(),
      retailPrice: z.number().nonnegative(),
      compareAtPrice: z.number().optional(),
      shippingCharge: z.number().nonnegative().optional(),
      shippingPrice: z.number().nonnegative().optional(),
      vatEnabled: z.boolean().optional(),
      vatRate: z.number().min(0).max(100).optional(),
      weight: z.number().nonnegative().optional(),
      weightUnit: z.enum(['g', 'kg', 'oz', 'lb']).optional(),
      initialStock: z.number().int().nonnegative().default(0),
    })
  ).optional().default([]),
});

export const UpdateInventorySchema = z.object({
  trackedStock: z.number().int().nonnegative().optional(),
  safetyStock: z.number().int().nonnegative().optional(),
  retailPrice: z.number().nonnegative().optional(),
  costPrice: z.number().nonnegative().optional(),
  profit: z.number().nonnegative().optional(),
  shippingCharge: z.number().nonnegative().optional(),
  vatEnabled: z.boolean().optional(),
  vatRate: z.number().min(0).max(100).optional(),
  status: z.string().optional(),
  reason: z.string().optional(),
  channelConnectionId: z.string().optional(),
});

export const CreateChannelConnectionSchema = z.object({
  channelType: z.nativeEnum(ChannelType),
  name: z.string().min(1),
  config: z.record(z.any()),
  credentials: z.record(z.any()).optional(),
  vatEnabled: z.boolean().optional(),
  vatRate: z.number().min(0).max(100).optional(),
});

export const UpdateChannelSettingsSchema = z.object({
  name: z.string().min(1).optional(),
  vatEnabled: z.boolean().optional(),
  vatRate: z.number().min(0).max(100).optional(),
  ebayMaxDisplayQty: z.number().int().min(0).nullable().optional(),
  config: z.record(z.any()).optional(),
  recalculatePrices: z.boolean().optional(),
});

export const MapProductSchema = z.object({
  canonicalVariantId: z.string().min(1),
  channelProductId: z.string().min(1),
  syncPrice: z.boolean().default(true),
  syncInventory: z.boolean().default(true),
  priceModifier: z
    .object({
      type: z.enum(['FIXED', 'PERCENTAGE']),
      value: z.number(),
    })
    .optional(),
});
