import { Request, Response } from 'express';
import { Membership, User } from '../../database/models';
import { UserRole, MembershipStatus } from '@multichannel/shared';

export class TeamsController {
  static async list(req: Request, res: Response) {
    try {
      const members = await Membership.find({
        organizationId: req.tenantId,
      })
        .populate('userId', 'email firstName lastName isActive lastLoginAt')
        .lean();

      return res.json({
        success: true,
        data: members,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to list team members' },
      });
    }
  }

  static async updateRole(req: Request, res: Response) {
    try {
      const { memberId } = req.params;
      const { role } = req.body;

      if (!Object.values(UserRole).includes(role)) {
        return res.status(400).json({
          success: false,
          error: { message: 'Invalid role provided' },
        });
      }

      const target = await Membership.findOne({
        _id: memberId,
        organizationId: req.tenantId,
      });

      if (!target) {
        return res.status(404).json({
          success: false,
          error: { message: 'Member not found' },
        });
      }

      // Prevent privilege escalation: only OWNER can assign OWNER or modify an OWNER's role
      if (target.role === UserRole.OWNER && req.user?.role !== UserRole.OWNER) {
        return res.status(403).json({
          success: false,
          error: { message: 'Only organization owner can modify an owner role', code: 'FORBIDDEN' },
        });
      }

      if (role === UserRole.OWNER && req.user?.role !== UserRole.OWNER) {
        return res.status(403).json({
          success: false,
          error: { message: 'Only organization owner can assign OWNER role', code: 'FORBIDDEN' },
        });
      }

      target.role = role;
      await target.save();

      return res.json({
        success: true,
        data: target,
      });
    } catch (error: any) {
      return res.status(500).json({
        success: false,
        error: { message: error.message || 'Failed to update member role' },
      });
    }
  }
}
