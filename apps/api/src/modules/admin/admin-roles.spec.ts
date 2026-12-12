import 'reflect-metadata';
import { ROLES_KEY } from '@app/common';
import { AdminController } from './admin.controller';
import { AdminCommerceController } from './commerce/admin-commerce.controller';
import { AdminEngagementController } from './engagement/admin-engagement.controller';
import { AdminPayoutsController } from './payouts/admin-payouts.controller';
import { AdminComplianceController } from '../compliance/compliance.controller';

/** Every /v1/admin controller must require an admin role at class level (RolesGuard). */
describe('admin route authorization', () => {
  it.each([
    AdminController,
    AdminPayoutsController,
    AdminEngagementController,
    AdminCommerceController,
    AdminComplianceController,
  ])('%p requires admin/super_admin', (ctrl) => {
    const roles = Reflect.getMetadata(ROLES_KEY, ctrl) as string[] | undefined;
    expect(roles).toBeDefined();
    expect(roles).not.toContain('user');
    expect(roles).toEqual(expect.arrayContaining(['admin']));
    const path = Reflect.getMetadata('path', ctrl) as string;
    expect(path).toBe('v1/admin');
  });
});
