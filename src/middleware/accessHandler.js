'use strict';
/*eslint max-statements: 0*/

const util = require('../util/util');
const logger = require('../util/logger')('formio:middleware:accessHandler');

/**
 * The Access handler returns access information for forms and roles.
 *
 * Results are limited according to the requesting user's access level.
 *
 * @param router
 */
module.exports = function (router) {
  const hook = require('../util/hook')(router.formio);
  const promisify = require('util').promisify;
  const _ = require('lodash');

  /**
   * Formsflow multi-tenancy (FWF-6955): /access is not behind the permission handler, so decide here
   * which tenant the caller may see. Admins (admin role, x-admin-key, API key) see every tenant,
   * a tenant token sees its own tenant, anyone else gets nothing.
   *
   * @returns {Promise<{allowed: boolean, tenantKey: (string|null)}>}
   *   tenantKey is null when the caller may see every tenant.
   */
  const getTenantScope = async (req) => {
    const hasAdminKey =
      Boolean(process.env.ADMIN_KEY) && process.env.ADMIN_KEY === req.headers['x-admin-key'];
    if (req.isAdmin || hasAdminKey) {
      return { allowed: true, tenantKey: null };
    }

    const userRoles = _.map(_.get(req, 'user.roles', []), util.idToString);
    if (userRoles.length) {
      const adminRoles = await router.formio.resources.role.model
        .find({ admin: true, deleted: { $eq: null } })
        .select({ _id: 1 })
        .lean()
        .exec();
      if (adminRoles.some((role) => userRoles.includes(util.idToString(role._id)))) {
        return { allowed: true, tenantKey: null };
      }
    }

    const tenantKey = _.get(req, 'token.tenantKey');
    return { allowed: Boolean(tenantKey), tenantKey: tenantKey || null };
  };

  return async function accessHandler(req, res, _next) {
    let tenantKey = null;
    if (process.env.MULTI_TENANCY_ENABLED === 'true') {
      try {
        const scope = await getTenantScope(req);
        if (!scope.allowed) {
          return res.sendStatus(401);
        }
        tenantKey = scope.tenantKey;
      } catch (err) {
        logger.exception('Failed to resolve the tenant scope for access information', err);
        return res.status(400).send('Could not load the Roles.');
      }
    }

    // Load all the roles.
    const roles = {};

    try {
      let roleQuery = hook.alter('roleQuery', { deleted: { $eq: null } }, req);
      if (tenantKey) {
        // The tenant's roles plus the anonymous role, which all tenants share.
        roleQuery = {
          $and: [
            roleQuery,
            {
              $or: [
                { tenantKey },
                { default: true },
              ],
            },
          ],
        };
      }
      const roleResult = await router.formio.resources.role.model
        .find(roleQuery)
        .select({ title: 1, admin: 1, default: 1 })
        .lean()
        .exec();

      if (!roleResult) {
        return res.status(400).send('Could not load the Roles.');
      }

      roleResult.forEach((role) => {
        if (role.title) {
          roles[role.title.replace(/\s/g, '').toLowerCase()] = role;
        }
      });
    } catch (ignoreErr) {
      return res.status(400).send('Could not load the Roles.');
    }

    // Load all the forms.
    const forms = {};

    try {
      const formQuery = await hook.alter('formQuery', { deleted: { $eq: null } }, req);
      if (tenantKey) {
        formQuery.tenantKey = tenantKey;
      }
      const formResult = await router.formio.resources.form.model
        .find(formQuery)
        .select({ title: 1, name: 1, path: 1, access: 1, submissionAccess: 1 })
        .lean()
        .exec();

      if (!formResult) {
        return res.status(400).send('Could not load the Forms.');
      }

      formResult.forEach((form) => (forms[form.name] = form));
    } catch (ignoreErr) {
      return res.status(400).send('Could not load the Forms.');
    }

    try {
      // Fetch current user's access

      req.userAccess = await promisify(router.formio.access.getAccess)(req, res);

      // Allow other systems to add to the access information or disable filtering
      const accessInfo = await promisify(hook.alter)('accessInfo', {
        roles,
        forms,
        req,
        filterEnabled: true,
      });

      // Perform access filtering if still enabled
      if (accessInfo.filterEnabled) {
        // Only include forms where the requester's roles have overlap with form definition read access roles
        accessInfo.forms = _.pickBy(accessInfo.forms, (form) => {
          const formDefinitionAccess = form.access.find((perm) => perm.type === 'read_all') || {};
          const formDefinitionAccessRoles = (formDefinitionAccess.roles || []).map((id) =>
            id.toString(),
          );

          return _.intersection(req.userAccess.roles, formDefinitionAccessRoles).length > 0;
        });
      }

      res.status(200).json({ roles: accessInfo.roles, forms: accessInfo.forms });
    } catch (err) {
      return res.status(400).send(err.toString());
    }
  };
};
