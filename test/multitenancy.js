/* eslint-env mocha */
'use strict';

const http = require('node:http');
const { once } = require('node:events');
const request = require('./formio-supertest');
const assert = require('node:assert');

// supertest drops a #fragment from the URL, so send the request line as it is.
const rawGet = async (app, path, headers) => {
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path, headers });
    const [
      res,
    ] = await once(req, 'response');
    res.resume();
    await once(res, 'end');
    return res.statusCode;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

/**
 * Formsflow multi-tenancy (FWF-6955): all tenants share one forms server, so form and role listings
 * must stay inside the caller's tenant and a tenant must not write another tenant's forms.
 */
module.exports = function multitenancyTests(app, template, hook) {
  describe('Multi-tenancy (FWF-6955)', function () {
    const created = { roles: [], forms: [] };
    const roles = {};
    const forms = {};
    const tokens = {};
    let previousMultiTenancy;

    const url = (path) => hook.alter('url', path, template);
    const adminToken = () => template.users.admin.token;
    const ids = (items) => items.map((item) => item._id.toString());

    // Tenant tokens are minted by the admin API: external, with the user resource as the form.
    const tenantToken = (userId, roleIds, tenantKey) => {
      const payload = {
        external: true,
        form: { _id: template.resources.user._id.toString() },
        user: { _id: userId, roles: roleIds.map((id) => id.toString()) },
      };
      if (tenantKey) {
        payload.tenantKey = tenantKey;
      }
      return app.formio.auth.getToken(payload);
    };

    const createRole = async (title, tenantKey) => {
      const res = await request(app)
        .post(url('/role'))
        .set('x-jwt-token', adminToken())
        .send({ title, tenantKey, description: `${title} role` })
        .expect(201);
      created.roles.push(res.body._id);
      return res.body;
    };

    const createForm = async (form) => {
      const res = await request(app)
        .post(url('/form'))
        .set('x-jwt-token', adminToken())
        .send({
          type: 'form',
          display: 'form',
          components: [
            {
              type: 'textfield',
              key: 'firstName',
              label: 'First Name',
              input: true,
            },
          ],
          ...form,
        })
        .expect(201);
      created.forms.push(res.body._id);
      return res.body;
    };

    const loadForm = (id) => app.formio.resources.form.model.findById(id).lean().exec();

    // The role ids offered by the Role Assignment action settings.
    const roleSettingsIds = (settingsForm) =>
      settingsForm.components
        .flatMap(
          (component) =>
            component.components || [
              component,
            ],
        )
        .flatMap(
          (component) =>
            component.components || [
              component,
            ],
        )
        .find((component) => component.key === 'role')
        .data.json.map((role) => role._id.toString());

    before(async function () {
      previousMultiTenancy = process.env.MULTI_TENANCY_ENABLED;
      process.env.MULTI_TENANCY_ENABLED = 'true';

      roles.a = await createRole('mtTenantADesigner', 'tA');
      roles.b = await createRole('mtTenantBDesigner', 'tB');
      const anonymousRole = template.roles.anonymous._id.toString();

      forms.a = await createForm({
        title: 'MT Tenant A Form',
        name: 'mtTenantAForm',
        path: 'mttenantaform',
        tenantKey: 'tA',
        access: [
          {
            type: 'read_all',
            roles: [
              roles.a._id,
            ],
          },
          {
            type: 'update_all',
            roles: [
              roles.a._id,
            ],
          },
        ],
        submissionAccess: [],
      });
      forms.aPublic = await createForm({
        title: 'MT Tenant A Public Form',
        name: 'mtTenantAPublicForm',
        path: 'mttenantapublicform',
        tenantKey: 'tA',
        access: [
          {
            type: 'read_all',
            roles: [
              anonymousRole,
              roles.a._id,
            ],
          },
        ],
        submissionAccess: [
          {
            type: 'create_own',
            roles: [
              anonymousRole,
            ],
          },
        ],
      });
      // Tenant B's form deliberately grants tenant A's role too (a misconfigured or shared role),
      // so only the tenant checks, not the role checks, keep tenant A out of it.
      forms.b = await createForm({
        title: 'MT Tenant B Form',
        name: 'mtTenantBForm',
        path: 'mttenantbform',
        tenantKey: 'tB',
        access: [
          {
            type: 'read_all',
            roles: [
              roles.b._id,
              roles.a._id,
            ],
          },
          {
            type: 'update_all',
            roles: [
              roles.b._id,
              roles.a._id,
            ],
          },
          {
            type: 'delete_all',
            roles: [
              roles.b._id,
              roles.a._id,
            ],
          },
        ],
        submissionAccess: [],
      });

      // A form without a tenant that the authenticated role may edit, so a tenant-less token can
      // reach its action settings.
      forms.noTenantEditable = await createForm({
        title: 'MT No Tenant Editable Form',
        name: 'mtNoTenantEditableForm',
        path: 'mtnotenanteditableform',
        access: [
          {
            type: 'update_all',
            roles: [
              template.roles.authenticated._id.toString(),
            ],
          },
        ],
        submissionAccess: [],
      });

      tokens.a = tenantToken(
        '6f0000000000000000000a01',
        [
          roles.a._id,
        ],
        'tA',
      );
      tokens.noTenant = tenantToken('6f0000000000000000000a02', [
        template.roles.authenticated._id,
      ]);
    });

    after(async function () {
      if (previousMultiTenancy === undefined) {
        delete process.env.MULTI_TENANCY_ENABLED;
      } else {
        process.env.MULTI_TENANCY_ENABLED = previousMultiTenancy;
      }
      await app.formio.resources.submission.model.deleteMany({ form: { $in: created.forms } });
      await app.formio.resources.form.model.deleteMany({ _id: { $in: created.forms } });
      await app.formio.resources.role.model.deleteMany({ _id: { $in: created.roles } });
    });

    describe('Form index', function () {
      [
        '/form',
        '/form/',
        '/FORM',
        '/form?limit=1&select=_id',
      ].forEach((path) => {
        it(`An anonymous user gets 401 for GET ${path}`, function () {
          return request(app).get(url(path)).expect(401);
        });
      });

      [
        '/form',
        '/form/',
        '/form?tenantKey=tB&tenantKey__regex=.',
        '/form?tenantKey__ne=x',
        '/form?tenantKey__in=tA,tB',
      ].forEach((path) => {
        it(`A tenant user only sees forms of their own tenant for GET ${path}`, async function () {
          const res = await request(app).get(url(path)).set('x-jwt-token', tokens.a);
          assert(
            [
              200,
              206,
            ].includes(res.status),
            `Unexpected status ${res.status}`,
          );
          const listed = ids(res.body);
          assert(listed.includes(forms.a._id), 'Tenant A form is missing');
          assert(!listed.includes(forms.b._id), 'Tenant B form is listed');
          res.body.forEach((form) => assert.equal(form.tenantKey, 'tA'));
        });
      });

      it('A token without a tenant gets 401', function () {
        return request(app).get(url('/form')).set('x-jwt-token', tokens.noTenant).expect(401);
      });

      it('A tenant user cannot read another tenant form through formIds', async function () {
        const res = await request(app)
          .get(url(`/form?formIds=${forms.a._id},${forms.b._id}`))
          .set('x-jwt-token', tokens.a);
        assert(
          [
            200,
            206,
          ].includes(res.status),
          `Unexpected status ${res.status}`,
        );
        assert.deepEqual(ids(res.body), [
          forms.a._id,
        ]);
      });

      it('An admin still lists the forms of every tenant', async function () {
        const res = await request(app)
          .get(url('/form?tenantKey__in=tA,tB&select=_id,tenantKey'))
          .set('x-jwt-token', adminToken());
        assert(
          [
            200,
            206,
          ].includes(res.status),
          `Unexpected status ${res.status}`,
        );
        const listed = ids(res.body);
        assert(listed.includes(forms.a._id));
        assert(listed.includes(forms.b._id));
      });
    });

    describe('Admin keys', function () {
      let previousAdminKey;
      let previousApiKeys;

      before(function () {
        previousAdminKey = process.env.ADMIN_KEY;
        previousApiKeys = process.env.API_KEYS;
        process.env.ADMIN_KEY = 'mt-test-admin-key';
        process.env.API_KEYS = 'mt-test-api-key';
      });

      after(function () {
        const restore = (name, value) => {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        };
        restore('ADMIN_KEY', previousAdminKey);
        restore('API_KEYS', previousApiKeys);
      });

      [
        [
          'x-admin-key',
          'mt-test-admin-key',
        ],
        [
          'x-token',
          'mt-test-api-key',
        ],
      ].forEach(
        ([
          header,
          value,
        ]) => {
          it(`The ${header} header lists the forms of every tenant`, async function () {
            const res = await request(app)
              .get(url('/form?tenantKey__in=tA,tB&select=_id,tenantKey'))
              .set(header, value);
            assert(
              [
                200,
                206,
              ].includes(res.status),
              `Unexpected status ${res.status}`,
            );
            const listed = ids(res.body);
            assert(listed.includes(forms.a._id));
            assert(listed.includes(forms.b._id));
          });

          it(`The ${header} header sees the roles of every tenant in /access`, async function () {
            const res = await request(app).get(url('/access')).set(header, value).expect(200);
            const roleIds = new Set(
              Object.values(res.body.roles).map((role) => role._id.toString()),
            );
            assert(roleIds.has(roles.a._id));
            assert(roleIds.has(roles.b._id));
          });
        },
      );
    });

    describe('Access information (/access)', function () {
      it('An anonymous user gets 401', function () {
        return request(app).get(url('/access')).expect(401);
      });

      it('A non-admin token without a tenant gets 401', function () {
        return request(app).get(url('/access')).set('x-jwt-token', tokens.noTenant).expect(401);
      });

      it('A tenant user only sees the roles and forms of their own tenant', async function () {
        const res = await request(app).get(url('/access')).set('x-jwt-token', tokens.a).expect(200);
        const roleIds = new Set(Object.values(res.body.roles).map((role) => role._id.toString()));
        assert(roleIds.has(roles.a._id), 'Tenant A role is missing');
        assert(roleIds.has(template.roles.anonymous._id.toString()), 'Anonymous role is missing');
        assert(!roleIds.has(roles.b._id), 'Tenant B role is listed');
        assert(
          !roleIds.has(template.roles.administrator._id.toString()),
          'Administrator role is listed',
        );
        const formIds = new Set(Object.values(res.body.forms).map((form) => form._id.toString()));
        assert(formIds.has(forms.a._id), 'Tenant A form is missing');
        assert(!formIds.has(forms.b._id), 'Tenant B form is listed');
      });

      it('An admin still sees the roles of every tenant', async function () {
        const res = await request(app)
          .get(url('/access'))
          .set('x-jwt-token', adminToken())
          .expect(200);
        const roleIds = new Set(Object.values(res.body.roles).map((role) => role._id.toString()));
        assert(roleIds.has(roles.a._id));
        assert(roleIds.has(roles.b._id));
      });
    });

    describe('Form action settings', function () {
      it('An anonymous user cannot read the role action settings of a public resource', function () {
        return request(app)
          .get(url(`/form/${template.resources.user._id}/actions/role`))
          .expect(401);
      });

      it('A user who can only read a form cannot read its action settings', function () {
        return request(app)
          .get(url(`/form/${forms.aPublic._id}/actions/role`))
          .set('x-jwt-token', tokens.a)
          .expect(401);
      });

      [
        'ACTIONS',
        'Actions',
      ].forEach((segment) => {
        it(`An anonymous user cannot read role action settings through /${segment}/role`, function () {
          return request(app)
            .get(url(`/form/${template.resources.user._id}/${segment}/role`))
            .expect(401);
        });
      });

      [
        '/ACTIONS/role',
        '/actions?x=1',
        '/actions/role?x=1',
      ].forEach((suffix) => {
        it(`A user who can only read a form gets 401 for ${suffix}`, function () {
          return request(app)
            .get(url(`/form/${forms.aPublic._id}${suffix}`))
            .set('x-jwt-token', tokens.a)
            .expect(401);
        });
      });

      it('A user who can only read a form gets 401 for /actions#fragment', async function () {
        const status = await rawGet(app, url(`/form/${forms.aPublic._id}/actions#fragment`), {
          'x-jwt-token': tokens.a,
        });
        assert.equal(status, 401);
      });

      describe('the action permission rule', function () {
        // Read access for everyone, no update access: a GET passes only if the rule does not apply.
        const access = {
          form: {
            read_all: [
              '000000000000000000000000',
            ],
          },
          roles: [
            '000000000000000000000000',
          ],
        };
        const canGet = (path) =>
          app.formio.access.hasAccess(
            { method: 'GET', url: path, headers: {}, user: null },
            access,
            { type: 'form', id: 'abc' },
          );

        [
          '/form/abc/action',
          '/form/abc/action/def',
          '/form/abc/Action',
          '/form/abc/action?x=1',
          '/form/abc/action#x',
          '/form/abc/actions',
          '/form/abc/actions/role',
          '/form/abc/ACTIONS/role',
          '/form/abc/Actions/role',
          '/form/abc/actions?x=1',
          '/form/abc/actions#x',
        ].forEach((path) => {
          it(`needs update access for ${path}`, function () {
            assert.equal(canGet(path), false);
          });
        });

        [
          '/form/abc',
          '/form/abc?action=1',
          '/form/abc/actionItem',
          '/form/abc/transactions',
          '/form/abc/submission',
        ].forEach((path) => {
          it(`keeps read access for ${path}`, function () {
            assert.equal(canGet(path), true);
          });
        });
      });

      it('The role action settings list only the anonymous role to a token without a tenant', async function () {
        const res = await request(app)
          .get(url(`/form/${forms.noTenantEditable._id}/actions/role`))
          .set('x-jwt-token', tokens.noTenant)
          .expect(200);
        assert.deepEqual(roleSettingsIds(res.body.settingsForm), [
          template.roles.anonymous._id.toString(),
        ]);
      });

      it('The role action settings list every role to an admin', async function () {
        const res = await request(app)
          .get(url(`/form/${forms.a._id}/actions/role`))
          .set('x-jwt-token', adminToken())
          .expect(200);
        const roleIds = roleSettingsIds(res.body.settingsForm);
        assert(roleIds.includes(roles.a._id), 'Tenant A role is missing');
        assert(roleIds.includes(roles.b._id), 'Tenant B role is missing');
      });

      it('The role action settings only list the roles of the caller tenant', async function () {
        const res = await request(app)
          .get(url(`/form/${forms.a._id}/actions/role`))
          .set('x-jwt-token', tokens.a)
          .expect(200);
        const roleIds = roleSettingsIds(res.body.settingsForm);
        assert(roleIds.includes(roles.a._id), 'Tenant A role is missing');
        assert(
          roleIds.includes(template.roles.anonymous._id.toString()),
          'Anonymous role is missing',
        );
        assert(!roleIds.includes(roles.b._id), 'Tenant B role is listed');
      });
    });

    describe('Form writes', function () {
      // Tenant B's form grants tenant A's role, so the permissions pass and the tenant check answers.
      it('A tenant user cannot update a form of another tenant', async function () {
        await request(app)
          .put(url(`/form/${forms.b._id}`))
          .set('x-jwt-token', tokens.a)
          .send({ title: 'Changed by tenant A' })
          .expect(403);
        const stored = await loadForm(forms.b._id);
        assert.equal(stored.title, 'MT Tenant B Form');
        assert.equal(stored.tenantKey, 'tB');
      });

      it('A tenant user cannot delete a form of another tenant', async function () {
        await request(app)
          .delete(url(`/form/${forms.b._id}`))
          .set('x-jwt-token', tokens.a)
          .expect(403);
        const stored = await loadForm(forms.b._id);
        assert.equal(stored.deleted, null);
      });

      it('A tenant user cannot move their form to another tenant', async function () {
        await request(app)
          .put(url(`/form/${forms.a._id}`))
          .set('x-jwt-token', tokens.a)
          .send({ title: 'MT Tenant A Form', tenantKey: 'tB' })
          .expect(200);
        const stored = await loadForm(forms.a._id);
        assert.equal(stored.tenantKey, 'tA');
      });

      it('A tenant user cannot create forms with the stock permissions', async function () {
        await request(app)
          .post(url('/form'))
          .set('x-jwt-token', tokens.a)
          .send({
            title: 'MT Denied Form',
            name: 'mtDeniedForm',
            path: 'mtdeniedform',
            tenantKey: 'tB',
            components: [],
          })
          .expect(401);
        const stored = await app.formio.resources.form.model.findOne({ name: 'mtDeniedForm' });
        assert.equal(stored, null);
      });

      describe('when tenant users are allowed to create forms', function () {
        // Only admins pass the stock POST /form permission check. Grant tenant tokens create access
        // the way a deployment hook would, to prove the tenant is still forced on the new form.
        before(function () {
          app.formio.hooks.alter.hasAccess = (hasAccess, req, access, entity) =>
            hasAccess ||
            (req.method === 'POST' && entity?.type === 'form' && entity.id === '' && !!req.token);
        });

        after(function () {
          delete app.formio.hooks.alter.hasAccess;
        });

        it('A form created by a tenant user always belongs to their tenant', async function () {
          const res = await request(app)
            .post(url('/form'))
            .set('x-jwt-token', tokens.a)
            .send({
              title: 'MT Spoofed Form',
              name: 'mtSpoofedForm',
              path: 'mtspoofedform',
              type: 'form',
              tenantKey: 'tB',
              components: [],
            })
            .expect(201);
          created.forms.push(res.body._id);
          const stored = await loadForm(res.body._id);
          assert.equal(stored.tenantKey, 'tA');
        });

        it('A token without a tenant cannot create forms', async function () {
          await request(app)
            .post(url('/form'))
            .set('x-jwt-token', tokens.noTenant)
            .send({
              title: 'MT No Tenant Form',
              name: 'mtNoTenantForm',
              path: 'mtnotenantform',
              type: 'form',
              components: [],
            })
            .expect(401);
          const stored = await app.formio.resources.form.model.findOne({ name: 'mtNoTenantForm' });
          assert.equal(stored, null);
        });
      });

      it('An admin may create a form for any tenant', async function () {
        const res = await request(app)
          .post(url('/form'))
          .set('x-jwt-token', adminToken())
          .send({
            title: 'MT Admin Form',
            name: 'mtAdminForm',
            path: 'mtadminform',
            type: 'form',
            tenantKey: 'tB',
            components: [],
          })
          .expect(201);
        created.forms.push(res.body._id);
        const stored = await loadForm(res.body._id);
        assert.equal(stored.tenantKey, 'tB');
      });
    });

    describe('Public forms keep working', function () {
      it('An anonymous user can read a public form by id', function () {
        return request(app)
          .get(url(`/form/${forms.aPublic._id}`))
          .expect(200);
      });

      it('An anonymous user can read a public form by path', function () {
        return request(app)
          .get(url(`/${forms.aPublic.path}`))
          .expect(200);
      });

      it('An anonymous user can read the user resource by alias', function () {
        return request(app).get(url('/user')).expect(200);
      });

      it('An anonymous user can submit a public form', function () {
        return request(app)
          .post(url(`/form/${forms.aPublic._id}/submission`))
          .send({ data: { firstName: 'Anonymous' } })
          .expect(201);
      });

      it('An anonymous user cannot read a form that is not public', function () {
        return request(app)
          .get(url(`/form/${forms.a._id}`))
          .expect(401);
      });
    });
  });
};
