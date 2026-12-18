import { Router } from 'express';
import { SyncController } from './sync.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/jobs', SyncController.listJobs);
router.get('/jobs/:id', SyncController.getJobById);
router.post('/trigger', requireRole(UserRole.MEMBER), SyncController.triggerSync);
router.post('/import-to-canonical', requireRole(UserRole.MEMBER), SyncController.importToCanonical);
router.post('/reconcile-ebay', requireRole(UserRole.MEMBER), SyncController.reconcileEbay);
router.post('/jobs/:id/retry', requireRole(UserRole.MEMBER), SyncController.retryJob);
router.delete('/jobs', requireRole(UserRole.MANAGER), SyncController.clearJobs);

export default router;
