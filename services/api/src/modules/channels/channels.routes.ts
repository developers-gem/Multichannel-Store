import { Router } from 'express';
import { ChannelsController } from './channels.controller';
import { requireAuth } from '../../middlewares/auth';
import { enforceTenantIsolation } from '../../middlewares/tenant';
import { requireRole } from '../../middlewares/rbac';
import { validate } from '../../middlewares/validate';
import { CreateChannelConnectionSchema, UpdateChannelSettingsSchema, UserRole } from '@multichannel/shared';

const router = Router();

// Public callback endpoint for OAuth redirection (eBay and Shopify redirect user browser here)
router.get('/ebay/callback', ChannelsController.handleEbayCallback);
router.get('/shopify/callback', ChannelsController.handleShopifyCallback);

// Authenticated and tenant-isolated routes
router.use(requireAuth);
router.use(enforceTenantIsolation);

router.get('/ebay/auth-url', requireRole(UserRole.ADMIN), ChannelsController.getEbayAuthUrl);
router.post('/ebay/exchange-code', requireRole(UserRole.ADMIN), ChannelsController.exchangeEbayCode);

router.get('/shopify/auth-url', requireRole(UserRole.ADMIN), ChannelsController.getShopifyAuthUrl);
router.post('/shopify/exchange-code', requireRole(UserRole.ADMIN), ChannelsController.exchangeShopifyCode);

router.get('/', ChannelsController.list);
router.post('/', requireRole(UserRole.ADMIN), validate(CreateChannelConnectionSchema), ChannelsController.create);
router.get('/:id', ChannelsController.getById);
router.patch('/:id', requireRole(UserRole.MANAGER), validate(UpdateChannelSettingsSchema), ChannelsController.updateSettings);
router.patch('/:id/settings', requireRole(UserRole.MANAGER), validate(UpdateChannelSettingsSchema), ChannelsController.updateSettings);
router.post('/:id/test', requireRole(UserRole.MANAGER), ChannelsController.testConnection);
router.delete('/:id', requireRole(UserRole.ADMIN), ChannelsController.delete);

export default router;

