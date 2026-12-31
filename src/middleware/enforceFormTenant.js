'use strict';

/**
 * Formsflow multi-tenancy (FWF-6955): keep form writes inside the caller's tenant.
 *
 * A non-admin caller can only create forms in the tenant of their token, and can only update or
 * delete forms of that tenant. Admin and service callers (admin role, x-admin-key, API key) are
 * exempt: forms-flow-api and the admin API create forms for every tenant with the root token.
 * req.isAdmin is set for those callers by the tokenHandler and permissionHandler middleware.
 *
 * @param router
 *
 * @returns {Function}
 */
module.exports = function createEnforceFormTenant(router) {
  return async function enforceFormTenant(req, res, next) {
    if (process.env.MULTI_TENANCY_ENABLED !== 'true' || req.isAdmin) {
      return next();
    }

    const formId = req.params?.formId;
    const isCreate = req.method === 'POST' && !formId;
    const isChange = (req.method === 'PUT' || req.method === 'DELETE') && !!formId;
    if (!isCreate && !isChange) {
      return next();
    }

    const tenantKey = req.token?.tenantKey;
    if (!tenantKey) {
      return res.sendStatus(401);
    }

    try {
      if (isChange) {
        const form = await router.formio.resources.form.model
          .findOne({ _id: formId, deleted: { $eq: null } })
          .select({ tenantKey: 1 })
          .lean()
          .exec();
        if (form?.tenantKey && form.tenantKey !== tenantKey) {
          return res.sendStatus(403);
        }
      }

      // Whatever tenant the caller sent, the form belongs to the caller's tenant.
      if (req.method !== 'DELETE' && req.body) {
        req.body.tenantKey = tenantKey;
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
};
