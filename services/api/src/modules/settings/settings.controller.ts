import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Organization, User, ChannelConnection, CanonicalProduct } from '../../database/models';

export class SettingsController {
  static async getSettings(req: Request, res: Response) {
    try {
      let org = await Organization.findById(req.tenantId);
      if (!org && req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId) && req.user) {
        const userById = req.user.userId && mongoose.Types.ObjectId.isValid(req.user.userId)
          ? await User.findById(req.user.userId).lean()
          : null;
        const user = userById || (req.user.email ? await User.findOne({ email: req.user.email.toLowerCase() }).lean() : null);
        const hasTenantData = user
          ? true
          : Boolean(
              (await ChannelConnection.exists({ organizationId: req.tenantId })) ||
              (await CanonicalProduct.exists({ organizationId: req.tenantId }))
            );
        if (hasTenantData) {
          const fallbackName =
            (user && [user.firstName, user.lastName].filter(Boolean).join(' ').trim()) ||
            (req.user.email ? req.user.email.split('@')[0] : '') ||
            'My Store';
          org = await Organization.findOneAndUpdate(
            { _id: new mongoose.Types.ObjectId(req.tenantId) },
            {
              $setOnInsert: {
                name: fallbackName,
                slug: `workspace-${String(req.tenantId).slice(-8).toLowerCase()}`,
                defaultCurrency: 'GBP',
                timezone: 'UTC',
              },
            },
            { upsert: true, new: true }
          );
        }
      }
      if (!org) {
        return res.status(404).json({ success: false, error: { message: 'Organization not found' } });
      }

      return res.json({
        success: true,
        data: {
          name: org.name,
          slug: org.slug,
          defaultCurrency: org.defaultCurrency,
          timezone: org.timezone,
          settings: org.settings,
        },
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: { message: error.message } });
    }
  }

  static async updateSettings(req: Request, res: Response) {
    try {
      const { name, defaultCurrency, timezone, settings } = req.body;

      const updateFields: Record<string, any> = {};
      if (name !== undefined) updateFields.name = name;
      if (defaultCurrency !== undefined) updateFields.defaultCurrency = defaultCurrency;
      if (timezone !== undefined) updateFields.timezone = timezone;
      if (settings !== undefined && typeof settings === 'object' && !Array.isArray(settings)) {
        for (const [key, val] of Object.entries(settings)) {
          if (val !== undefined) {
            updateFields[`settings.${key}`] = val;
          }
        }
      }

      if (Object.keys(updateFields).length === 0) {
        return res.status(400).json({
          success: false,
          error: { message: 'No valid settings fields provided' },
        });
      }

      let org = await Organization.findByIdAndUpdate(
        req.tenantId,
        { $set: updateFields },
        { new: true }
      );
      if (!org && req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId) && req.user) {
        const userById = req.user.userId && mongoose.Types.ObjectId.isValid(req.user.userId)
          ? await User.findById(req.user.userId).lean()
          : null;
        const user = userById || (req.user.email ? await User.findOne({ email: req.user.email.toLowerCase() }).lean() : null);
        const hasTenantData = user
          ? true
          : Boolean(
              (await ChannelConnection.exists({ organizationId: req.tenantId })) ||
              (await CanonicalProduct.exists({ organizationId: req.tenantId }))
            );
        if (hasTenantData) {
          org = await Organization.findOneAndUpdate(
            { _id: new mongoose.Types.ObjectId(req.tenantId) },
            {
              $set: updateFields,
              $setOnInsert: {
                name:
                  name ||
                  (user && [user.firstName, user.lastName].filter(Boolean).join(' ').trim()) ||
                  (req.user.email ? req.user.email.split('@')[0] : '') ||
                  'My Store',
                slug: `workspace-${String(req.tenantId).slice(-8).toLowerCase()}`,
                defaultCurrency: defaultCurrency || 'GBP',
                timezone: timezone || 'UTC',
              },
            },
            { upsert: true, new: true }
          );
        }
      }

      return res.json({
        success: true,
        data: org,
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: { message: error.message } });
    }
  }
}
