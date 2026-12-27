import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getNotificationCapabilities,
  getNotificationRoleCapabilities,
} from './inboxAccessService.js';

const businessId = '123e4567-e89b-12d3-a456-426614174001';
const userId = '123e4567-e89b-12d3-a456-426614174002';

const enabledFeatures = [
  {
    moduleId: 'notifications-module-id',
    id: 'push-id',
    code: 'notifications.push',
    isPremium: false,
  },
  {
    moduleId: 'notifications-module-id',
    id: 'email-id',
    code: 'notifications.email',
    isPremium: true,
  },
];

function dbQuery(text) {
  if (text.includes('FROM public.business_modules bm')) {
    return Promise.resolve({ rows: enabledFeatures });
  }
  if (text.includes('FROM public.business_users bu')) {
    return Promise.resolve({ rows: [] });
  }
  if (text.includes('FROM "tenant_access_test".users')) {
    return Promise.resolve({
      rows: [{
        permissions: [{
          modulo: 'notifications',
          features: [
            { id: 'push-id', actions: ['read', 'update'] },
            { id: 'email-id', actions: ['read'] },
          ],
        }],
      }],
    });
  }
  throw new Error(`Unexpected SQL in test: ${text}`);
}

test('notification channel capabilities follow active business features', async () => {
  const capabilities = await getNotificationCapabilities(businessId, dbQuery);

  assert.equal(capabilities.moduleEnabled, true);
  assert.equal(capabilities.push, true);
  assert.equal(capabilities.email, true);
  assert.equal(capabilities.scheduled, false);
});

test('configuration access and edit rights come from the tenant role permission actions', async () => {
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery,
  });

  assert.equal(access.canConfigure, true);
  assert.equal(access.canView, true);
  assert.deepEqual(access.canEdit, {
    push: true,
    email: false,
    scheduled: false,
  });
  assert.deepEqual(access.permissions, {
    push: true,
    email: true,
    scheduled: false,
  });
});

test('business owners and admins can configure every active notification channel by default', async () => {
  for (const membership of [
    { isOwner: true, roleCode: 'owner' },
    { isOwner: false, roleCode: 'admin' },
  ]) {
    const privilegedQuery = async text => {
      if (text.includes('FROM public.business_modules bm')) {
        return { rows: enabledFeatures };
      }
      if (text.includes('FROM public.business_users bu')) {
        return { rows: [membership] };
      }
      if (text.includes('FROM "tenant_access_test".users')) {
        return { rows: [{ roleName: 'Operador', permissions: [] }] };
      }
      throw new Error(`Unexpected SQL in test: ${text}`);
    };

    const access = await getNotificationRoleCapabilities({
      businessId,
      schemaName: 'tenant_access_test',
      userId,
      dbQuery: privilegedQuery,
    });

    assert.equal(access.canConfigure, true);
    assert.equal(access.canView, true);
    assert.deepEqual(access.canEdit, {
      push: true,
      email: true,
      scheduled: false,
    });
  }
});

test('tenant administrator role name grants notification configuration when no membership exists', async () => {
  const adminQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return { rows: enabledFeatures };
    }
    if (text.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }
    if (text.includes('FROM "tenant_access_test".users')) {
      return { rows: [{ roleName: 'Administrador', permissions: [] }] };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: adminQuery,
  });

  assert.equal(access.canConfigure, true);
  assert.equal(access.canView, true);
  assert.deepEqual(access.canEdit, {
    push: true,
    email: true,
    scheduled: false,
  });
});

test('cashier without notification read permission cannot view inbox', async () => {
  const cashierQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return { rows: enabledFeatures };
    }
    if (text.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }
    if (text.includes('FROM "tenant_access_test".users')) {
      return { rows: [{ roleName: 'Cajero', permissions: [] }] };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: cashierQuery,
  });

  assert.equal(access.canView, false);
  assert.equal(access.enabledInbox, false);
  assert.equal(access.canConfigure, false);
  assert.deepEqual(access.permissions, {
    push: false,
    email: false,
    scheduled: false,
  });
});

test('owner cannot view inbox when notifications.push is not active', async () => {
  const ownerQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return {
        rows: [{
          moduleId: 'notifications-module-id',
          id: 'email-id',
          code: 'notifications.email',
          isPremium: true,
        }],
      };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: ownerQuery,
  });

  assert.equal(access.moduleEnabled, true);
  assert.equal(access.email, true);
  assert.equal(access.canView, false);
  assert.equal(access.canConfigure, false);
});

test('business without the notifications module has no inbox access', async () => {
  const noModuleQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) return { rows: [] };
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: noModuleQuery,
  });

  assert.equal(access.moduleEnabled, false);
  assert.equal(access.canView, false);
});

test('read permission enables inbox without granting configuration', async () => {
  const readOnlyQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return { rows: enabledFeatures };
    }
    if (text.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }
    if (text.includes('FROM "tenant_access_test".users')) {
      return {
        rows: [{
          roleName: 'Supervisor',
          permissions: [{
            modulo: 'notifications',
            features: [{ id: 'push-id', actions: ['read'] }],
          }],
        }],
      };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: readOnlyQuery,
  });

  assert.equal(access.canView, true);
  assert.equal(access.canConfigure, false);
  assert.deepEqual(access.canEdit, {
    push: false,
    email: false,
    scheduled: false,
  });
  assert.deepEqual(access.permissions, {
    push: true,
    email: false,
    scheduled: false,
  });
});

test('update permission without read does not grant inbox access', async () => {
  const updateOnlyQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return { rows: enabledFeatures };
    }
    if (text.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }
    if (text.includes('FROM "tenant_access_test".users')) {
      return {
        rows: [{
          roleName: 'Supervisor',
          permissions: [{
            modulo: 'notifications',
            features: [{ id: 'push-id', actions: ['update'] }],
          }],
        }],
      };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: updateOnlyQuery,
  });

  assert.equal(access.canView, false);
  assert.equal(access.canConfigure, true);
  assert.equal(access.canEdit.push, true);
});

test('notification permission under another module does not grant inbox access', async () => {
  const unrelatedModuleQuery = async text => {
    if (text.includes('FROM public.business_modules bm')) {
      return { rows: enabledFeatures };
    }
    if (text.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }
    if (text.includes('FROM "tenant_access_test".users')) {
      return {
        rows: [{
          roleName: 'Cajero',
          permissions: [{
            modulo: 'inventory-module-id',
            features: [{ id: 'push-id', actions: ['read'] }],
          }],
        }],
      };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };
  const access = await getNotificationRoleCapabilities({
    businessId,
    schemaName: 'tenant_access_test',
    userId,
    dbQuery: unrelatedModuleQuery,
  });

  assert.equal(access.canView, false);
  assert.equal(access.canConfigure, false);
});
