import mongoose, { Schema, Document } from 'mongoose';
import { ChannelType, MappingConfidence, MappingStatus } from '@multichannel/shared';

export interface ILastPricingSnapshot {
  costPrice: number;
  profit: number;
  basePrice: number;
  shippingCharge: number;
  markupPercent: number;
  vatEnabled: boolean;
  vatRate: number;
  finalStorePrice: number;
  stock: number;
  syncedAt: Date;
}

export interface IProductMappingDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  canonicalProductId: mongoose.Types.ObjectId;
  canonicalVariantId: mongoose.Types.ObjectId;
  channelConnectionId: mongoose.Types.ObjectId;
  channelProductId: mongoose.Types.ObjectId;
  channelType: ChannelType;
  mappingConfidence: MappingConfidence;
  syncPrice: boolean;
  syncInventory: boolean;
  priceModifier?: {
    type: 'FIXED' | 'PERCENTAGE';
    value: number;
  };
  lastPricingSnapshot?: ILastPricingSnapshot;
  ebayMaxDisplayQty?: number | null;
  status: MappingStatus;
  unmappedAt?: Date;
  unmappedReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ProductMappingSchema = new Schema<IProductMappingDocument>(
  {
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    canonicalProductId: {
      type: Schema.Types.ObjectId,
      ref: 'CanonicalProduct',
      required: true,
      index: true,
    },
    canonicalVariantId: {
      type: Schema.Types.ObjectId,
      ref: 'ProductVariant',
      required: true,
      index: true,
    },
    channelConnectionId: {
      type: Schema.Types.ObjectId,
      ref: 'ChannelConnection',
      required: true,
      index: true,
    },
    channelProductId: {
      type: Schema.Types.ObjectId,
      ref: 'ChannelProduct',
      required: true,
      index: true,
    },
    channelType: {
      type: String,
      enum: Object.values(ChannelType),
      required: true,
      index: true,
    },
    mappingConfidence: {
      type: String,
      enum: Object.values(MappingConfidence),
      default: MappingConfidence.EXACT_SKU,
    },
    syncPrice: {
      type: Boolean,
      default: true,
    },
    syncInventory: {
      type: Boolean,
      default: true,
    },
    priceModifier: {
      type: {
        type: String,
        enum: ['FIXED', 'PERCENTAGE'],
      },
      value: {
        type: Number,
      },
    },
    lastPricingSnapshot: {
      _id: false,
      costPrice: { type: Number },
      profit: { type: Number },
      basePrice: { type: Number },
      shippingCharge: { type: Number },
      markupPercent: { type: Number },
      vatEnabled: { type: Boolean },
      vatRate: { type: Number },
      finalStorePrice: { type: Number },
      stock: { type: Number },
      syncedAt: { type: Date },
    },
    ebayMaxDisplayQty: {
      type: Number,
      default: null,
    },
    status: {
      type: String,
      enum: Object.values(MappingStatus),
      default: MappingStatus.MAPPED,
      index: true,
    },
    unmappedAt: {
      type: Date,
    },
    unmappedReason: {
      type: String,
    },
  },
  {
    timestamps: true,
  }
);

ProductMappingSchema.index(
  {
    organizationId: 1,
    channelProductId: 1,
  },
  { unique: true }
);

// Prevent duplicate active mappings between the same canonical variant and channel connection
ProductMappingSchema.index(
  {
    organizationId: 1,
    canonicalVariantId: 1,
    channelConnectionId: 1,
  },
  {
    unique: true,
    partialFilterExpression: { status: 'MAPPED' },
  }
);

ProductMappingSchema.index({ organizationId: 1, canonicalVariantId: 1 });
ProductMappingSchema.index({ organizationId: 1, canonicalProductId: 1 });
ProductMappingSchema.index({ organizationId: 1, status: 1 });

export const ProductMapping = mongoose.model<IProductMappingDocument>(
  'ProductMapping',
  ProductMappingSchema
);
