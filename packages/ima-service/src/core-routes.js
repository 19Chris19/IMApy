'use strict';

const { createAdminAuthMiddleware } = require('./admin-routes');
const { readControlFile, callControl } = require('./ops/control-channel');
const { CONTROL_ENV } = require('./ops/manager/state');
const { RELEASES } = require('./ops/manager/releases');

const ROOT = '/api/admin/core';
const postPaths = ['check', 'update', 'rollback'].map(action => ROOT + '/' + action);
const errors = { login_busy: 409, operation_in_progress: 409, core_version_changed: 409, arguments_invalid: 400, manager_not_running: 503,
  manager_unreachable: 503 };

function registerCoreRoutes(app, config) {
  const file = process.env[CONTROL_ENV];
  delete process.env[CONTROL_ENV];
  const auth = createAdminAuthMiddleware(config.security?.adminToken);
  const noStore = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };
  const fallback = {
    schema: 'imapy_core_v1', managed: Boolean(file),
    current: { version: config.release.version.replace(/^v/u, ''), revision: config.release.revision, installedAt: null },
    latest: null, updateAvailable: null, checkedAt: null, checkError: file ? 'manager_unreachable' : null,
    previous: null, canRollback: null, operation: null, repository: RELEASES,
  };
  const fromManager = async (method, route, options) => {
    const control = file && readControlFile(file);
    return control && await callControl(control, method, route, { includeErrors: true, ...options });
  };

  app.get(ROOT, noStore, auth, async (_req, res) => {
    const value = await fromManager('GET', '/status');
    if (!value?.ok) return res.json(fallback);
    const { ok, ...state } = value;
    res.json({ ...state, repository: RELEASES });
  });

  for (const action of ['check', 'update', 'rollback']) {
    app.post(ROOT + '/' + action, noStore, auth, async (req, res) => {
      const body = req.body;
      if (Object.keys(req.query).length) return res.status(400).json({ error: 'arguments_invalid' });
      if (action !== 'check' && (!body || Object.keys(body).length !== 1 || typeof body.version !== 'string')) {
        return res.status(400).json({ error: 'arguments_invalid' });
      }
      if (action === 'check' && body != null && Object.keys(body).length) return res.status(400).json({ error: 'arguments_invalid' });
      const enrollment = action !== 'check' && app.locals.enrollmentManager?.getActive();
      if (enrollment) return res.status(409).json({ error: 'login_busy', accountName: enrollment.matchedAccount || enrollment.name });
      if (!file) return res.status(503).json({ error: 'manager_not_running' });
      const value = await fromManager('POST', '/' + action,
        action === 'check' ? { timeoutMs: 35_000 } : { body: { version: body.version } });
      if (!value) return res.status(503).json({ error: 'manager_unreachable' });
      if (!value.ok) {
        const error = Object.hasOwn(errors, value.error) ? value.error : 'manager_unreachable';
        return res.status(errors[error]).json({ error });
      }
      const { ok, ...result } = value;
      res.status(action === 'check' ? 200 : 202).json(action === 'check' ? { ...result, repository: RELEASES } : result);
    });
  }

  // The existing global JSON parser runs before these routes.
  app.use((error, req, res, next) => {
    if (req.method !== 'POST' || !postPaths.includes(req.path)) return next(error);
    noStore(req, res, () => auth(req, res, () => {
      res.status(error.type === 'entity.too.large' ? 413 : 400).json({ error: 'arguments_invalid' });
    }));
  });
}

module.exports = { registerCoreRoutes };
