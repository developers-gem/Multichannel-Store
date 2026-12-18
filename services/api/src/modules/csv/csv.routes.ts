import { Router } from 'express';
import { CsvController } from './csv.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { UserRole } from '@multichannel/shared';

const router = Router();

router.use(requireAuth);
router.use(enforceTenantIsolation);

router.post('/preview', CsvController.preview);
router.post('/inspect', CsvController.inspect);
router.post('/import', requireRole(UserRole.MEMBER), CsvController.import);
router.get('/jobs', CsvController.getJobs);
router.get('/export', CsvController.export);

export default router;
