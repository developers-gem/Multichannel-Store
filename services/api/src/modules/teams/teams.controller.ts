import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Membership, User, ChannelConnection, CanonicalProduct, Organization } from '../../database/models';
import { UserRole, MembershipStatus } from '@multichannel/shared';

export class TeamsController {
  static async list(req: Request, res: Response) {
    try {
      let members = await Membership.find({
        organizationId: req.tenantId,
      })
        .populate('userId', 'email firstName lastName isActive lastLoginAt')
        .lean();

      if (members.length === 0 && req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId) && req.user) {
        const userById =
          req.user.userId && mongoose.Types.ObjectId.isValid(req.user.userId)
            ? await User.findById(req.user.userId)
                .select('email firstName lastName isActive lastLoginAt')
                .lean()
            : null;
        const userDoc =
          userById ||
          (req.user.email
            ? await User.findOne({ email: req.user.email.toLowerCase() })
                .select('email firstName lastName isActive lastLoginAt')
                .lean()
            : null);

        if (userDoc) {
          const healed = await Membership.findOneAndUpdate(
            {
              organizationId: new mongoose.Types.ObjectId(req.tenantId),
              userId: userDoc._id,
            },
            {
              $setOnInsert: {
                role: req.user.role || UserRole.OWNER,
                status: MembershipStatus.ACTIVE,
              },
            },
            { upsert: true, new: true }
          ).lean();
          if (healed) {
            members = [{ ...healed, userId: userDoc } as any];
          }
        } else {
          const hasTenantData = Boolean(
            (await Organization.exists({ _id: req.tenantId })) ||
            (await ChannelConnection.exists({ organizationId: req.tenantId })) ||
            (await CanonicalProduct.exists({ organizationId: req.tenantId }))
          );
          if (hasTenantData && req.user.email) {
            const label = req.user.email.split('@')[0] || 'Workspace';
            members = [
              {
                _id: String(req.user.userId || req.tenantId),
                organizationId: req.tenantId,
                role: req.user.role || UserRole.OWNER,
                status: MembershipStatus.ACTIVE,
                createdAt: new Date(),
                userId: {
                  _id: req.user.userId,
                  email: req.user.email,
                  firstName: label,
                  lastName: 'Owner',
                  isActive: true,
                },
              } as any,
            ];
          }
        }
      }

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
