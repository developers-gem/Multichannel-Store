import { Router } from 'express';
import { ProductsController } from './products.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { validate } from '../../middlewares/validate';
import { CreateProductSchema, UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/', ProductsController.list);
router.get('/summary-counts', ProductsController.getSummaryCounts);
router.get('/zero-mapped', ProductsController.listZeroMapped);
router.post('/bulk-publish', requireRole(UserRole.MEMBER), ProductsController.bulkPublish);
router.post('/bulk-delete', requireRole(UserRole.MANAGER), ProductsController.bulkDelete);
router.get('/:id', ProductsController.getById);
router.post('/', requireRole(UserRole.MEMBER), validate(CreateProductSchema), ProductsController.create);
router.put('/:id', requireRole(UserRole.MEMBER), ProductsController.update);
router.post('/:id/publish', requireRole(UserRole.MEMBER), ProductsController.publish);
router.post('/:id/link-channel', requireRole(UserRole.MEMBER), ProductsController.linkChannel);
router.post('/:id/unmap-channel', requireRole(UserRole.MANAGER), ProductsController.unmapChannel);
router.post('/:id/unmap-all-channels', requireRole(UserRole.MANAGER), ProductsController.unmapAllChannels);
router.post('/:id/unmap-and-delete', requireRole(UserRole.MANAGER), ProductsController.unmapAndDelete);
router.delete('/:id', requireRole(UserRole.MANAGER), ProductsController.delete);

export default router;
