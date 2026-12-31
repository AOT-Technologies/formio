"use strict";

require('dotenv').config();

// Query parameters that filter on tenantKey: tenantKey, tenantKey__regex, tenantKey__ne, tenantKey.x...
const TENANT_KEY_QUERY = /^tenantKey($|__|\.)/;

/**
 * Middleware function to handle /form route.
 *
 * @param router
 *
 * @returns {Function}
 */
module.exports = function (router) {
  return async function (req, res, next) {
    // Run for the form index only. Express also routes /form/ and /FORM to the index, so check the
    // route instead of the path: item routes (/form/:formId) always have a formId parameter.
    if (req.method === "GET" && !req.params?.formId) {
      try {
        // Formsflow: the form index is never public (FWF-6955). Upstream Form.io lists the forms
        // anonymous users can read. req.isAdmin is set for admin roles, x-admin-key and API keys.
        if (!req.token && !req.isAdmin) {
          return res.sendStatus(401);
        }

        // Handle formIds filter — set directly on modelQuery/countQuery to bypass resourcejs
        if (req.query.formIds) {
          const ids = req.query.formIds.split(",");
          const idFilter = { _id: { $in: ids } };
          req.modelQuery = (req.modelQuery || router.formio.resources.form.model).find(idFilter);
          req.countQuery = (req.countQuery || router.formio.resources.form.model).find(idFilter);
          delete req.query.formIds;
        }

        // Apply role-based access filter for authenticated non-admin users.
        // Admin users see all forms (no filter).
        if (req.user?.roles && !req.isAdmin) {
          // Include the anonymous (default) role so authenticated users also see
          // forms accessible to unauthenticated users.
          const defaultRole = await router.formio.resources.role.model
            .findOne({ default: true, deleted: { $eq: null } })
            .lean()
            .select('_id')
            .exec();

          const rolesToCheck = [...(req.user.roles || [])];
          if (defaultRole) {
            rolesToCheck.push(defaultRole._id);
          }

          // Show forms where:
          //   (a) the user's effective roles have explicit read_all access, OR
          //   (b) the form has no read_all restriction at all.
          const accessFilter = {
            $or: [
              { access: { $elemMatch: { type: 'read_all', roles: { $in: rolesToCheck } } } },
              { 'access.type': { $nin: ['read_all'] } },
            ],
          };

          req.modelQuery = (req.modelQuery || router.formio.resources.form.model).find(accessFilter);
          req.countQuery = (req.countQuery || router.formio.resources.form.model).find(accessFilter);
        }

        // Multi-tenancy filter: restrict to the user's tenant.
        if (process.env.MULTI_TENANCY_ENABLED == "true" && !req.isAdmin) {
          if (!req.token.tenantKey) {
            return res.sendStatus(401);
          }

          // Filter on the model query, not on req.query: resourcejs lets a later query parameter
          // such as tenantKey__regex replace a req.query filter, but never a model query field.
          Object.keys(req.query)
            .filter((key) => TENANT_KEY_QUERY.test(key))
            .forEach((key) => delete req.query[key]);
          const tenantFilter = { tenantKey: req.token.tenantKey };
          req.modelQuery = (req.modelQuery || router.formio.resources.form.model).find(tenantFilter);
          req.countQuery = (req.countQuery || router.formio.resources.form.model).find(tenantFilter);
        }
      }
      catch (err) {
        return next(err);
      }
    }
    next();
  };
};
