const express = require('express');
const SettingsStore = require('../stores/settingsStore');
const { requireAdminAccess } = require('../middleware/security');
const { addActivityLog, getRequestActor } = require('../services/activityLog');
const { sanitizeSettingsInput } = require('../utils/validators');

const router = express.Router();

router.get('/appearance', (_req, res) => {
  res.set('Cache-Control', 'no-store').json(SettingsStore.getAppearance());
});

router.get('/settings', requireAdminAccess(), (req, res) => {
  res.json(SettingsStore.get());
});

router.put('/settings', requireAdminAccess(), (req, res) => {
  try {
    const updates = sanitizeSettingsInput(req.body || {}, { partial: true });
    const settings = SettingsStore.update(updates);
    addActivityLog({
      action: 'settings.update',
      entityType: 'settings',
      entityName: 'Общие настройки',
      actor: getRequestActor(req),
      message: 'Общие настройки проекта обновлены.',
      details: { changedFields: Object.keys(updates) },
    });
    res.json(settings);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

module.exports = router;
