import { Router } from 'express';
import { OrdersController } from './orders.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/', OrdersController.list);
router.get('/:id', OrdersController.getById);
router.post('/:id/fulfill', requireRole(UserRole.MEMBER), OrdersController.fulfill);
router.post('/:id/cancel', requireRole(UserRole.MANAGER), OrdersController.cancel);

export default router;
