const express = require('express');
const { createHash } = require('node:crypto');
const fs = require('fs');
const path = require('path');
const EmployeeStore = require('../stores/employeeStore');
const SettingsStore = require('../stores/settingsStore');
const { getTelegramWebAppUser } = require('../services/telegramWebAppAuth');
const { notifySupplyRequestAuthor } = require('../services/orderNotifications');
const { addActivityLog } = require('../services/activityLog');
const { WORKSHOP_REQUEST_ATTACHMENTS_ROOT } = require('../services/workshopRequestAttachments');
const {
  SUPPLY_MINI_APP_PATH,
  canOpenSupplyMiniApp,
  completeSupplyRequest,
  getSupplyMiniAppToken,
  getSupplyRequests,
} = require('../services/supplyMiniApp');

const router = express.Router();
const appFiles = path.join(__dirname, '..', 'telegram-supply');
const orderFiles = path.join(__dirname, '..', 'uploads', 'order-attachments');
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);
const initDataMaxAgeSeconds = 12 * 60 * 60;
const apiPath = '/api/telegram/supply/mini-app';

let appPage = fs.readFileSync(path.join(appFiles, 'index.html'), 'utf8');
const assets = new Map();
for (const name of ['mini-app.css', 'mini-app.js']) {
  const contents = fs.readFileSync(path.join(appFiles, name));
  const revision = createHash('sha256').update(contents).digest('hex').slice(0, 16);
  assets.set(name, { contents, revision });
  appPage = appPage.replaceAll(
    SUPPLY_MINI_APP_PATH + '/' + name,
    SUPPLY_MINI_APP_PATH + '/assets/' + revision + '/' + name
  );
}

router.get(SUPPLY_MINI_APP_PATH, (req, res) => {
  res.removeHeader('X-Frame-Options');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://telegram.org",
    "img-src 'self' blob:",
    "frame-ancestors https://web.telegram.org",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '));
  res.type('html').send(appPage);
});

router.get(SUPPLY_MINI_APP_PATH + '/assets/:revision/:name', (req, res) => {
  const asset = assets.get(req.params.name);
  if (!asset || asset.revision !== req.params.revision) {
    return res.set('Cache-Control', 'no-store').sendStatus(404);
  }
  return res.set('Cache-Control', 'public, max-age=31536000, immutable')
    .type(path.extname(req.params.name))
    .send(asset.contents);
});

for (const [name, asset] of assets) {
  router.get(SUPPLY_MINI_APP_PATH + '/' + name, (req, res) => (
    res.set('Cache-Control', 'no-store').type(path.extname(name)).send(asset.contents)
  ));
}

function requireSupplyEmployee(req, res, next) {
  res.setHeader('Cache-Control', 'private, no-store');
  const settings = SettingsStore.get();
  const token = getSupplyMiniAppToken(settings);
  if (!token) return res.status(503).json({ message: 'Бот снабжения не настроен.' });

  const authorization = req.get('Authorization') || '';
  const initData = authorization.startsWith('tma ') ? authorization.slice(4) : '';
  let user;
  try {
    user = getTelegramWebAppUser(token, initData);
  } catch {
    return res.status(401).json({ message: 'Откройте приложение из бота снабжения.' });
  }
  const authDate = Number(new URLSearchParams(initData).get('auth_date'));
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (!Number.isSafeInteger(authDate) || age < -60 || age > initDataMaxAgeSeconds) {
    return res.status(401).json({ message: 'Откройте приложение заново. Сессия Telegram истекла.' });
  }

  const employee = EmployeeStore.findByTelegramUserId(user.id, { botKind: 'supply' });
  if (!canOpenSupplyMiniApp(employee, user.id, settings)) {
    return res.status(403).json({ message: 'Доступ есть у получателей заявок, привязанных к боту снабжения.' });
  }
  req.supplyEmployee = employee;
  return next();
}

function getPhotoType(attachment) {
  const type = String(attachment.type || '').trim().toLowerCase();
  const legacyType = typeof attachment.content === 'string'
    ? /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(attachment.content)?.[1]?.toLowerCase()
    : '';
  const detected = type || legacyType || '';
  return detected === 'image/jpg' ? 'image/jpeg' : detected;
}

function getPhotos(request) {
  return request.attachments.filter(attachment => (
    attachment?.attachmentId && !attachment.url && (attachment.relativePath || attachment.content)
    && imageTypes.has(getPhotoType(attachment))
  ));
}

router.get(apiPath + '/requests', requireSupplyEmployee, (req, res) => {
  const items = getSupplyRequests().map(({ attachments, ...request }) => ({
    ...request,
    photos: getPhotos({ attachments }).map(attachment => ({
      id: attachment.attachmentId,
      name: attachment.name || 'Фото заявки',
    })),
  }));
  return res.json({ items });
});

router.patch(apiPath + '/requests/:key/complete', requireSupplyEmployee, async (req, res, next) => {
  const rawComment = req.body?.comment ?? '';
  if (typeof rawComment !== 'string' || rawComment.length > 1000) {
    return res.status(400).json({ message: 'Комментарий должен содержать не более 1000 символов.' });
  }
  const employee = req.supplyEmployee;
  try {
    const result = completeSupplyRequest(req.params.key, {
      employeeId: employee._id,
      employeeName: employee.fullName,
      role: employee.role,
    }, rawComment.trim());
    if (!result) return res.status(404).json({ message: 'Заявка не найдена.' });
    let notification = 'unchanged';
    if (result.changed) {
      addActivityLog({
        action: 'supply-request.complete',
        entityType: 'supplyRequest',
        entityId: result.request.key,
        entityName: result.request.title,
        actor: { type: 'telegram', role: employee.role, name: employee.fullName },
        message: 'Заявка выполнена в Mini App снабжения.',
      });
      notification = await notifySupplyRequestAuthor(result);
    }
    return res.json({ status: 'completed', completionComment: result.completionComment, notification });
  } catch (error) {
    return next(error);
  }
});

router.get(apiPath + '/requests/:key/photos/:photoId', requireSupplyEmployee, (req, res, next) => {
  const notFound = () => res.status(404).json({ message: 'Фото заявки не найдено.' });
  const request = getSupplyRequests().find(item => item.key === req.params.key);
  const photo = request && getPhotos(request).find(item => String(item.attachmentId) === req.params.photoId);
  if (!photo) return notFound();

  if (photo.content) {
    const encoded = /^data:image\/[a-z0-9.+-]+;base64,([a-z0-9+/=]+)$/i.exec(photo.content)?.[1];
    return encoded ? res.type(getPhotoType(photo)).send(Buffer.from(encoded, 'base64')) : notFound();
  }

  const root = request.source === 'workshop' ? WORKSHOP_REQUEST_ATTACHMENTS_ROOT : orderFiles;
  let absolutePath;
  try {
    const realRoot = fs.realpathSync(root);
    absolutePath = fs.realpathSync(path.resolve(realRoot, photo.relativePath.replace(/\\/g, '/')));
    const relative = path.relative(realRoot, absolutePath);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return notFound();
    if (!fs.statSync(absolutePath).isFile()) return notFound();
  } catch {
    return notFound();
  }
  res.type(getPhotoType(photo));
  return res.sendFile(absolutePath, { cacheControl: false }, error => {
    if (!error || error.code === 'ECONNABORTED' || req.aborted || res.destroyed) return;
    if (error.status === 404 && !res.headersSent) {
      res.removeHeader('Content-Type');
      return notFound();
    }
    return next(error);
  });
});

module.exports = router;
