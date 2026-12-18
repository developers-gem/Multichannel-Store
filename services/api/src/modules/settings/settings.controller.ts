import { Request, Response } from 'express';
import { Organization } from '../../database/models';

export class SettingsController {
  static async getSettings(req: Request, res: Response) {
    try {
      const org = await Organization.findById(req.tenantId);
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

      const org = await Organization.findByIdAndUpdate(
        req.tenantId,
        { $set: updateFields },
        { new: true }
      );

      return res.json({
        success: true,
        data: org,
      });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: { message: error.message } });
    }
  }
}
