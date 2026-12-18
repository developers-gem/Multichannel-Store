import { Router } from 'express';
import { MappingsController } from './mappings.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/', MappingsController.list);
router.get('/unmapped', MappingsController.listUnmapped);
router.get('/suggestions', MappingsController.getSuggestions);
router.post('/map', requireRole(UserRole.MEMBER), MappingsController.map);
router.post('/bulk-map', requireRole(UserRole.MEMBER), MappingsController.bulkMap);
router.post('/:id/remap', requireRole(UserRole.MEMBER), MappingsController.remap);
router.delete('/', requireRole(UserRole.MANAGER), MappingsController.unmapAll);
router.delete('/:id/permanent', requireRole(UserRole.MANAGER), MappingsController.deletePermanent);
router.delete('/:id', requireRole(UserRole.MANAGER), MappingsController.unmap);

export default router;
