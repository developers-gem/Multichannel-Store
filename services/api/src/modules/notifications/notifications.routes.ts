import { Router } from 'express';
import { NotificationsController } from './notifications.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/', NotificationsController.list);
router.put('/:id/read', requireRole(UserRole.MEMBER), NotificationsController.markAsRead);
router.put('/read-all', requireRole(UserRole.MEMBER), NotificationsController.markAllAsRead);
router.delete('/clear-all', requireRole(UserRole.MEMBER), NotificationsController.clearAll);
router.delete('/:id', requireRole(UserRole.MEMBER), NotificationsController.delete);

export default router;
