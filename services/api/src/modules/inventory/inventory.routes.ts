import { Router } from 'express';
import { InventoryController } from './inventory.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { validate } from '../../middlewares/validate';
import { UpdateInventorySchema, UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/', InventoryController.list);
router.get('/movements', InventoryController.getMovements);
router.post('/:variantId/adjust', requireRole(UserRole.MEMBER), validate(UpdateInventorySchema), InventoryController.adjust);
router.post('/:variantId/sync-channels', requireRole(UserRole.MEMBER), InventoryController.syncChannels);
router.put('/:variantId/allocations', requireRole(UserRole.MANAGER), InventoryController.setAllocation);

export default router;
