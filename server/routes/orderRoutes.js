const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const QRCode = require('qrcode');
const OrderStore = require('../stores/orderStore');
const RoleStore = require('../stores/roleStore');
const SettingsStore = require('../stores/settingsStore');
const EmployeeStore = require('../stores/employeeStore');
const CustomerTelegramAccessStore = require('../stores/customerTelegramAccessStore');
const { requireAdminAccess, requireManagerAccess, requireWriteAccess } = require('../middleware/security');
const {
  normalizeDate,
  sanitizeCommentInput,
  sanitizeOrderAttachmentInput,
  sanitizeOrderInput,
  sanitizeOrderItemInput,
} = require('../utils/validators');
const { addTelegramDiagnosticLog } = require('../services/telegramDiagnostics');
const { addActivityLog, getRequestActor } = require('../services/activityLog');
const {
  notifyMaterialRequestWatchers,
  notifyOrderCreated,
  notifyStageWatchers,
  notifySupplyItemRequestCompleted,
  notifySupplyItemRequestReopened,
} = require('../services/orderNotifications');
const { supplyRequestKey } = require('../services/supplyMiniApp');

function shortFullName(fullName = '') {
  const raw = String(fullName || '').trim();
  if (!raw) return 'Сотрудник';
  const parts = raw.split(/\s+/).filter(Boolean).slice(0, 3);
  if (parts.length === 0) return raw;
  const surname = parts[0];
  const initials = parts.slice(1).map((part) => `${part.charAt(0).toUpperCase()}.`).join('');
  return initials ? `${surname} ${initials}` : surname;
}
const {
  getCustomerOrderChangedItemsText,
  getCustomerOrderUpdateItemText,
  notifyCustomerOrderArchived,
  notifyCustomerOrderCreated,
  notifyCustomerOrderRestored,
  notifyCustomerOrderStatusText,
} = require('../services/customerTelegramService');
const { ensureOrderSupergroupTopic } = require('../services/telegramSupergroupService');
const {
  resolveTelegramWebAppUser,
  verifyTelegramEmployeeSessionToken,
  getTelegramEmployeeSessionTokenInfo,
} = require('../services/telegramWebAppAuth');
const { getRoleDefinitions } = require('../config/roles');
const router = express.Router();

const ORDER_ATTACHMENTS_ROOT = path.join(__dirname, '..', 'uploads', 'order-attachments');
const ORDER_ATTACHMENT_FILE_SIZE_LIMIT = 20 * 1024 * 1024;
const ORDER_ATTACHMENT_ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
]);
const ORDER_ATTACHMENT_ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
]);
const ORDER_ATTACHMENT_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
]);
const ORDER_ATTACHMENT_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
]);
const ORDER_PRIMARY_HEADERS = [
  'Номер заказа',
  'Заказчик',
  'Помещение',
  '№ помещения',
  '№ изделия в заказе',
  'Кол-во изделй',
  'Наименование',
  'Карточка заказа',
  'Комплектация заказа',
  'Примечания',
  '',
  'Отгрузка до',
  'СТОЛЯР',
  'Заявки на расходники',
  'Покраска',
  'Начало изготовления изделия',
  'Окончание изготовления изделия',
  'Время изготовления изделий',
  'Время изготовления заказа',
];
const ORDER_COLUMN_KEY_TO_PRIMARY_INDEX = {
  orderNumber: ORDER_PRIMARY_HEADERS.indexOf('Номер заказа'),
  customer: ORDER_PRIMARY_HEADERS.indexOf('Заказчик'),
  room: ORDER_PRIMARY_HEADERS.indexOf('Помещение'),
  roomNumber: ORDER_PRIMARY_HEADERS.indexOf('№ помещения'),
  itemNumber: ORDER_PRIMARY_HEADERS.indexOf('№ изделия в заказе'),
  quantity: ORDER_PRIMARY_HEADERS.indexOf('Кол-во изделй'),
  name: ORDER_PRIMARY_HEADERS.indexOf('Наименование'),
  orderCard: ORDER_PRIMARY_HEADERS.indexOf('Карточка заказа'),
  packageName: ORDER_PRIMARY_HEADERS.indexOf('Комплектация заказа'),
  notes: ORDER_PRIMARY_HEADERS.indexOf('Примечания'),
  preAssembly: (() => {
    const notes = ORDER_PRIMARY_HEADERS.indexOf('Примечания');
    const delivery = ORDER_PRIMARY_HEADERS.indexOf('Отгрузка до');
    if (notes >= 0 && delivery >= 0 && delivery - notes > 1) {
      for (let i = notes + 1; i < delivery; i += 1) {
        if (String(ORDER_PRIMARY_HEADERS[i] ?? '').trim() === '') return i;
      }
    }
    return -1;
  })(),
  deliveryDate: ORDER_PRIMARY_HEADERS.indexOf('Отгрузка до'),
  carpenter: ORDER_PRIMARY_HEADERS.indexOf('СТОЛЯР'),
  materialRequests: ORDER_PRIMARY_HEADERS.indexOf('Заявки на расходники'),
  paint: ORDER_PRIMARY_HEADERS.indexOf('Покраска'),
  itemStartDate: ORDER_PRIMARY_HEADERS.indexOf('Начало изготовления изделия'),
  itemEndDate: ORDER_PRIMARY_HEADERS.indexOf('Окончание изготовления изделия'),
  itemDuration: ORDER_PRIMARY_HEADERS.indexOf('Время изготовления изделий'),
  duration: ORDER_PRIMARY_HEADERS.indexOf('Время изготовления заказа'),
};
const LEGACY_ORDER_COLUMN_KEY_MAP = {
  photoLink: 'materialRequests',
};

function normalizeOrderColumnKey(columnKey = '') {
  const normalizedColumnKey = String(columnKey || '').trim();
  return LEGACY_ORDER_COLUMN_KEY_MAP[normalizedColumnKey] || normalizedColumnKey;
}

function getAttachmentScope(req = {}) {
  const raw = String(req.query?.scope || req.body?.scope || '').trim().toLowerCase();
  if (raw === 'paint') return 'paint';
  if (raw === 'render') return 'render';
  return 'order';
}

function getAttachmentScopeLabel(scope = '') {
  if (scope === 'paint') return 'покраски';
  if (scope === 'render') return 'изображения изделия';
  return 'карточки заказа';
}

function ensureDirectoryExists(directoryPath) {
  fs.mkdirSync(directoryPath, { recursive: true });
}

function sanitizeFileNameBase(fileName = '') {
  const extension = path.extname(fileName || '').toLowerCase();
  const baseName = path.basename(fileName || '', extension)
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return {
    baseName: baseName || 'file',
    extension,
  };
}

function normalizeUploadedFileName(fileName = '') {
  const normalized = String(fileName || '').trim();
  if (!normalized) return 'file';
  if (!/[ÐÑÃ]/.test(normalized)) {
    return normalized;
  }
  try {
    const decoded = Buffer.from(normalized, 'latin1').toString('utf8').trim();
    if (!decoded) return normalized;
    if (/[А-Яа-яЁё]/.test(decoded)) {
      return decoded;
    }
    return normalized;
  } catch {
    return normalized;
  }
}

function isAllowedAttachmentFile(file = {}) {
  const mimeType = String(file.mimetype || '').trim().toLowerCase();
  const extension = path.extname(normalizeUploadedFileName(file.originalname || '')).toLowerCase();
  return ORDER_ATTACHMENT_ALLOWED_MIME_TYPES.has(mimeType) || ORDER_ATTACHMENT_ALLOWED_EXTENSIONS.has(extension);
}

function isImageAttachmentFile(file = {}) {
  const mimeType = String(file.mimetype || '').trim().toLowerCase();
  const extension = path.extname(normalizeUploadedFileName(file.originalname || '')).toLowerCase();
  return ORDER_ATTACHMENT_IMAGE_MIME_TYPES.has(mimeType) || ORDER_ATTACHMENT_IMAGE_EXTENSIONS.has(extension);
}

function getFileNameWithoutExtension(fileName = '') {
  const normalized = String(fileName || '').trim();
  if (!normalized) return '';
  return path.basename(normalized, path.extname(normalized)).trim();
}

function createAttachmentUploadError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function getStageLegendKeyForPrimaryColumn(columnIndex = -1, secondaryHeaders = []) {
  if (columnIndex < 0) return '';
  let currentIndex = 0;
  for (const cell of Array.isArray(secondaryHeaders) ? secondaryHeaders : []) {
    const span = Number(cell?.colSpan) || 1;
    if (columnIndex >= currentIndex && columnIndex < currentIndex + span) {
      return String(cell?.legendKey || '').trim();
    }
    currentIndex += span;
  }
  return '';
}

function getSecondaryHeaderForPrimaryColumn(columnIndex = -1, secondaryHeaders = []) {
  if (columnIndex < 0) return null;
  let currentIndex = 0;
  for (const cell of Array.isArray(secondaryHeaders) ? secondaryHeaders : []) {
    const span = Number(cell?.colSpan) || 1;
    if (columnIndex >= currentIndex && columnIndex < currentIndex + span) {
      return cell || null;
    }
    currentIndex += span;
  }
  return null;
}

function resolveLegendKeyForManualStageColumn(columnKey = '', secondaryHeaders = []) {
  const primaryColumnIndex = ORDER_COLUMN_KEY_TO_PRIMARY_INDEX[normalizeOrderColumnKey(columnKey)];
  if (!Number.isInteger(primaryColumnIndex)) return '';
  return getStageLegendKeyForPrimaryColumn(primaryColumnIndex, secondaryHeaders);
}

function getManualStageCellLabel(columnKey = '', settings = {}) {
  const secondaryHeaders = settings?.orderStageLegendConfig?.secondaryHeaders || [];
  const primaryColumnIndex = ORDER_COLUMN_KEY_TO_PRIMARY_INDEX[normalizeOrderColumnKey(columnKey)];
  if (!Number.isInteger(primaryColumnIndex)) {
    return String(columnKey || '').trim();
  }
  const header = getSecondaryHeaderForPrimaryColumn(primaryColumnIndex, secondaryHeaders);
  return String(header?.label || ORDER_PRIMARY_HEADERS[primaryColumnIndex] || columnKey || '').trim();
}

function getManualStageLegendLabel(columnKey = '', settings = {}) {
  const legendKey = resolveLegendKeyForManualStageColumn(columnKey, settings?.orderStageLegendConfig?.secondaryHeaders || []);
  const stages = Array.isArray(settings?.orderStageLegendConfig?.stages) ? settings.orderStageLegendConfig.stages : [];
  const stage = stages.find((item) => String(item?.key || '').trim() === legendKey);
  return String(stage?.label || getManualStageCellLabel(columnKey, settings) || columnKey || '').trim();
}

function getOrderStatusSummary(order = {}) {
  if (String(order?.archivedAt || '').trim()) {
    return 'в архиве';
  }
  const overallStatus = String(OrderStore.getOrderOverallStatus(order) || '').trim();
  if (overallStatus === 'completed') return 'завершен';
  if (overallStatus === 'in_progress') return 'в работе';
  return 'ожидает запуска';
}

function buildCustomerStageUpdateMessages(updatedOrders = [], selections = [], settings = {}, { clear = false, source = 'manager', actorName = '' } = {}) {
  const groupedSelections = new Map();
  for (const selection of Array.isArray(selections) ? selections : []) {
    const orderId = String(selection?.orderId || '').trim();
    if (!orderId) continue;
    if (!groupedSelections.has(orderId)) {
      groupedSelections.set(orderId, []);
    }
    groupedSelections.get(orderId).push(selection);
  }

  return (Array.isArray(updatedOrders) ? updatedOrders : [])
    .map((order) => {
      const orderSelections = groupedSelections.get(String(order?._id || '').trim()) || [];
      if (orderSelections.length === 0) return null;
      const changedItems = orderSelections
        .map((selection) => {
          const item = OrderStore.getOrderItem(order, selection.itemId);
          if (!item) return null;
          return {
            item,
            stageLabel: getManualStageCellLabel(selection.columnKey, settings),
            legendKey: selection.legendKey || '',
            actorName: selection.actorName || actorName || '',
          };
        })
        .filter(Boolean);
      if (changedItems.length === 0) return null;

      return {
        order,
        text: changedItems.length === 1
          ? getCustomerOrderUpdateItemText(order, changedItems[0].item, changedItems[0].stageLabel, {
              clear,
              actorName: changedItems[0].actorName || actorName || '',
              legendKey: changedItems[0].legendKey || '',
            })
          : getCustomerOrderChangedItemsText(order, changedItems, {
              clear,
              actorName: actorName || changedItems[0]?.actorName || '',
              legendKey: changedItems[0]?.legendKey || '',
            }),
      };
    })
    .filter(Boolean);
}

function getActorAllowedManualColumns(actor = {}) {
  const permissions = actor?.permissions && typeof actor.permissions === 'object' ? actor.permissions : null;
  const canManageOrders = Boolean(
    actor?.fullAccess
    || (permissions && permissions.orders)
    || (permissions && permissions.requests)
    || (permissions && permissions.archive)
    || (permissions && permissions.customers)
  );
  if (canManageOrders) return null;

  const normalizedEmployeeId = String(actor?.employeeId || '').trim();
  if (normalizedEmployeeId) {
    const employee = EmployeeStore.findById(normalizedEmployeeId);
    if (!employee) {
      const error = new Error('Сотрудник пользователя не найден.');
      error.status = 403;
      throw error;
    }
    if (Array.isArray(employee.allowedColumns)) {
      return new Set(employee.allowedColumns);
    }
    return null;
  }

  const normalizedRole = String(actor?.role || '').trim();
  if (!normalizedRole || normalizedRole === 'admin') {
    return null;
  }

  const role = RoleStore.findByKey(normalizedRole, { includeDeleted: true });
  if (!role || role.isDeleted) {
    return null;
  }

  return new Set(Array.isArray(role.allowedColumns) ? role.allowedColumns : []);
}

function ensureActorCanUseManualColumns(actor = {}, selections = []) {
  const allowedColumns = getActorAllowedManualColumns(actor);
  if (!allowedColumns) return;

  const forbiddenSelection = selections.find((selection) => !allowedColumns.has(normalizeOrderColumnKey(selection?.columnKey)));
  if (!forbiddenSelection) return;

  const error = new Error(`У роли нет доступа к колонке "${forbiddenSelection.columnKey}".`);
  error.status = 403;
  throw error;
}

ensureDirectoryExists(ORDER_ATTACHMENTS_ROOT);

const attachmentStorage = multer.diskStorage({
  destination(req, file, cb) {
    try {
      const orderId = String(req.params?.id || '').trim();
      if (!orderId) {
        return cb(createAttachmentUploadError('Не указан заказ для загрузки файла.'));
      }
      const order = OrderStore.findById(orderId);
      if (!order) {
        return cb(createAttachmentUploadError('Заказ не найден.', 404));
      }
      const targetDirectory = path.join(ORDER_ATTACHMENTS_ROOT, orderId);
      ensureDirectoryExists(targetDirectory);
      return cb(null, targetDirectory);
    } catch (error) {
      return cb(error);
    }
  },
  filename(req, file, cb) {
    const normalizedOriginalName = normalizeUploadedFileName(file.originalname || 'file');
    file.originalname = normalizedOriginalName;
    const { baseName, extension } = sanitizeFileNameBase(normalizedOriginalName);
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${baseName}${extension}`);
  },
});

const uploadOrderAttachment = multer({
  storage: attachmentStorage,
  limits: { fileSize: ORDER_ATTACHMENT_FILE_SIZE_LIMIT, files: 1 },
  fileFilter(req, file, cb) {
    if (!isAllowedAttachmentFile(file)) {
      return cb(createAttachmentUploadError('Разрешены только PDF, Word, Excel и изображения.'));
    }
    return cb(null, true);
  },
});

function maskTelegramValue(value, { tail = 6 } = {}) {
  const normalized = String(value || '').trim();
  if (!normalized) return '';
  if (normalized.length <= tail) return normalized;
  return `...${normalized.slice(-tail)}`;
}

function getTelegramPayloadDebug(payload = {}) {
  const initData = String(payload.initData || '').trim();
  const unsafeUserId = String(payload.unsafeUser?.id || '').trim();
  const sessionToken = String(payload.sessionToken || '').trim();

  return {
    hasInitData: Boolean(initData),
    initDataLength: initData.length,
    hasUnsafeUser: Boolean(unsafeUserId),
    unsafeUserId: unsafeUserId || '',
    hasSessionToken: Boolean(sessionToken),
    sessionTokenLength: sessionToken.length,
    sessionTokenTail: maskTelegramValue(sessionToken),
  };
}

function logTelegramOrderDebug(event, details = {}) {
  addTelegramDiagnosticLog('telegram-order', event, details);
  console.log(`[telegram-order] ${event}`, JSON.stringify(details));
}

function getTelegramEmployeeDisplayName(employee, telegramUser = null) {
  const fullName = String(employee?.fullName || '').trim();
  if (fullName) return fullName;

  const employeeTelegramName = [
    String(employee?.telegramFirstName || '').trim(),
    String(employee?.telegramLastName || '').trim(),
  ].filter(Boolean).join(' ').trim();
  if (employeeTelegramName) return employeeTelegramName;

  const telegramUserName = [
    String(telegramUser?.first_name || '').trim(),
    String(telegramUser?.last_name || '').trim(),
  ].filter(Boolean).join(' ').trim();
  if (telegramUserName) return telegramUserName;

  const username = String(employee?.telegramUsername || telegramUser?.username || '').trim();
  if (username) {
    return username.startsWith('@') ? username : `@${username}`;
  }

  return '';
}

function getTelegramActivityActor(employee = {}) {
  return {
    type: 'telegram',
    role: employee.role,
    name: employee.fullName,
    label: String(employee.fullName || '').trim(),
  };
}

function getEmployeeAllowedColumns(employee = {}) {
  const ownAllowedColumns = Array.isArray(employee?.allowedColumns) ? employee.allowedColumns : null;
  if (ownAllowedColumns) {
    return new Set(ownAllowedColumns);
  }

  const roleDefinitions = getRoleDefinitions(SettingsStore.get());
  const roleDefinition = roleDefinitions.find((role) => role.key === String(employee?.role || '').trim());
  return new Set(Array.isArray(roleDefinition?.allowedColumns) ? roleDefinition.allowedColumns : []);
}

function resolveTelegramEmployee(token, payload, context = {}) {
  const payloadDebug = getTelegramPayloadDebug(payload);
  let employee = null;
  let telegramUser = null;
  if (payload?.sessionToken) {
    const tokenInfo = getTelegramEmployeeSessionTokenInfo(payload.sessionToken);
    try {
      const normalized = String(payload.sessionToken || '').trim();
      let sessionPayload = null;
      let validateError = null;
      try {
        sessionPayload = verifyTelegramEmployeeSessionToken(token, normalized);
      } catch (verifyErr) {
        validateError = verifyErr;
      }
      if (!sessionPayload && tokenInfo && tokenInfo.employeeId) {
        const candidate = EmployeeStore.findById(tokenInfo.employeeId);
        const sigMatches = (() => {
          try {
            if (!normalized) return false;
            const [payloadPart, signaturePart] = normalized.split('.');
            if (!payloadPart || !signaturePart) return false;
            const crypto = require('crypto');
            const expected = crypto
              .createHmac('sha256', String(token || '').trim())
              .update(payloadPart)
              .digest('hex');
            const lenOk = Buffer.from(signaturePart, 'hex').length === Buffer.from(expected, 'hex').length;
            if (!lenOk) return false;
            return crypto.timingSafeEqual(Buffer.from(signaturePart, 'hex'), Buffer.from(expected, 'hex'));
          } catch (_) { return false; }
        })();
        if (candidate && sigMatches) {
          const authorizedAtMs = candidate.telegramAuthorizedAt ? Number(new Date(candidate.telegramAuthorizedAt)) : 0;
          const fiveYearsAgoMs = Date.now() - (5 * 365 * 24 * 60 * 60 * 1000);
          const authorizedFresh = authorizedAtMs >= fiveYearsAgoMs;
          const userIdMatches = !tokenInfo.telegramUserId
            || !candidate.telegramUserId
            || String(tokenInfo.telegramUserId) === String(candidate.telegramUserId);
          if (authorizedFresh && userIdMatches) {
            logTelegramOrderDebug('resolve.session-token-expired-but-server-refreshed', {
              ...context,
              ...payloadDebug,
              employeeId: candidate._id,
              employeeRole: candidate.role,
              tokenDaysLeft: tokenInfo.daysLeft,
              tokenExpired: tokenInfo.expired,
              authorizedAtMs,
              authorizedFresh,
              sigMatches,
              userIdMatches,
            });
            sessionPayload = {
              employeeId: candidate._id,
              telegramUserId: String(candidate.telegramUserId || tokenInfo.telegramUserId || ''),
              role: candidate.role || tokenInfo.role || '',
              exp: Date.now() + (5 * 365 * 24 * 60 * 60 * 1000),
              _serverRefreshed: true,
            };
          }
        }
      }
      if (!sessionPayload && validateError) {
        throw validateError;
      }
      const employeeBySession = EmployeeStore.findById(sessionPayload.employeeId);
      const sessionTelegramUserId = String(sessionPayload.telegramUserId || '');
      const employeeTelegramUserId = String(employeeBySession?.telegramUserId || '');
      const telegramUserIdMatch = !sessionTelegramUserId
        || !employeeTelegramUserId
        || sessionTelegramUserId === employeeTelegramUserId;
      if (!employeeBySession || !telegramUserIdMatch) {
        logTelegramOrderDebug('resolve.session-mismatch', {
          ...context,
          ...payloadDebug,
          employeeId: sessionPayload.employeeId,
          telegramUserId: sessionTelegramUserId,
          employeeFound: Boolean(employeeBySession),
          employeeTelegramUserId,
          telegramUserIdMatch,
        });
        if (!employeeBySession
          || (employeeTelegramUserId && sessionTelegramUserId && sessionTelegramUserId !== employeeTelegramUserId)) {
          throw new Error('Сотрудник Telegram не найден или session token устарел.');
        }
      }
      employee = employeeBySession;
      logTelegramOrderDebug('resolve.session-token-ok', {
        ...context,
        ...payloadDebug,
        employeeId: employee._id,
        employeeRole: employee.role,
        tokenDaysLeft: tokenInfo?.daysLeft,
        tokenExpired: tokenInfo?.expired,
        serverRefreshed: Boolean(sessionPayload._serverRefreshed),
      });
      telegramUser = {
        id: employee.telegramUserId || sessionTelegramUserId || undefined,
        username: employee.telegramUsername || '',
        first_name: employee.telegramFirstName || '',
        last_name: employee.telegramLastName || '',
      };
    } catch (sessionError) {
      const hasTelegramAuthPayload = Boolean(String(payload?.initData || '').trim() || payload?.unsafeUser?.id);
      logTelegramOrderDebug('resolve.session-token-failed', {
        ...context,
        ...payloadDebug,
        hasTelegramAuthPayload,
        message: sessionError.message || 'Session token validation failed.',
        tokenDaysLeft: tokenInfo?.daysLeft,
        tokenExpired: tokenInfo?.expired,
      });
      if (!hasTelegramAuthPayload) {
        throw sessionError;
      }
      try {
        telegramUser = resolveTelegramWebAppUser(token, payload || {});
      } catch (resolveErr) {
        logTelegramOrderDebug('resolve.resolve-initData-failed', {
          ...context,
          ...payloadDebug,
          resolveError: String(resolveErr?.message || resolveErr || ''),
          unsafeUserId: String(payload?.unsafeUser?.id || ''),
        });
        const unsafeUserIdRaw = String(payload?.unsafeUser?.id || '').trim();
        if (unsafeUserIdRaw) {
          telegramUser = {
            id: unsafeUserIdRaw,
            username: String(payload?.unsafeUser?.username || ''),
            first_name: String(payload?.unsafeUser?.first_name || ''),
            last_name: String(payload?.unsafeUser?.last_name || ''),
            _unsafeUserFallback: true,
          };
        } else {
          throw resolveErr;
        }
      }
      employee = EmployeeStore.findByTelegramUserId(telegramUser.id);
      if (!employee) {
        const existingByTokenEmployee = tokenInfo?.employeeId ? EmployeeStore.findById(tokenInfo.employeeId) : null;
        if (existingByTokenEmployee
          && String(existingByTokenEmployee.telegramUserId || '') === String(telegramUser.id || '')) {
          employee = existingByTokenEmployee;
          logTelegramOrderDebug('resolve.token-userid-match-fallback', {
            ...context,
            ...payloadDebug,
            employeeId: employee._id,
            resolvedTelegramUserId: String(telegramUser.id || ''),
          });
        }
      }
      logTelegramOrderDebug('resolve.payload-fallback', {
        ...context,
        ...payloadDebug,
        resolvedTelegramUserId: String(telegramUser?.id || ''),
        employeeFound: Boolean(employee),
      });
    }
  } else {
    try {
      telegramUser = resolveTelegramWebAppUser(token, payload || {});
    } catch (resolveErr) {
      logTelegramOrderDebug('resolve.payload-only-resolve-failed', {
        ...context,
        ...payloadDebug,
        resolveError: String(resolveErr?.message || resolveErr || ''),
        unsafeUserId: String(payload?.unsafeUser?.id || ''),
      });
      const unsafeUserIdRaw = String(payload?.unsafeUser?.id || '').trim();
      if (unsafeUserIdRaw) {
        telegramUser = {
          id: unsafeUserIdRaw,
          username: String(payload?.unsafeUser?.username || ''),
          first_name: String(payload?.unsafeUser?.first_name || ''),
          last_name: String(payload?.unsafeUser?.last_name || ''),
          _unsafeUserFallback: true,
        };
      } else {
        throw resolveErr;
      }
    }
    employee = EmployeeStore.findByTelegramUserId(telegramUser.id);
    logTelegramOrderDebug('resolve.payload', {
      ...context,
      ...payloadDebug,
      resolvedTelegramUserId: String(telegramUser?.id || ''),
      employeeFound: Boolean(employee),
      employeeId: employee?._id || '',
      employeeRole: employee?.role || '',
    });
  }

  if (!employee) return employee;

  EmployeeStore.touchTelegramUser(employee._id, {
    telegramUsername: telegramUser?.username ? `@${String(telegramUser.username).replace(/^@+/, '')}` : employee.telegramUsername || '',
    telegramFirstName: telegramUser?.first_name || employee.telegramFirstName || '',
    telegramLastName: telegramUser?.last_name || employee.telegramLastName || '',
  });

  return {
    ...employee,
    fullName: getTelegramEmployeeDisplayName(employee, telegramUser),
  };
}

function fail(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function parseLegacyDataUrl(dataUrl = '') {
  const normalized = String(dataUrl || '').trim();
  const match = normalized.match(/^data:([^;]+);base64,(.+)$/i);
  if (!match) {
    return null;
  }
  return {
    mimeType: match[1],
    buffer: Buffer.from(match[2], 'base64'),
  };
}

function resolveOrderAttachmentAbsolutePath(relativePath = '') {
  const normalized = String(relativePath || '').trim().replace(/\\/g, '/');
  if (!normalized) return '';
  const absolutePath = path.resolve(ORDER_ATTACHMENTS_ROOT, normalized);
  const rootWithSeparator = `${path.resolve(ORDER_ATTACHMENTS_ROOT)}${path.sep}`;
  if (absolutePath !== path.resolve(ORDER_ATTACHMENTS_ROOT) && !absolutePath.startsWith(rootWithSeparator)) {
    return '';
  }
  return absolutePath;
}

function deleteStoredAttachmentFile(attachment = {}) {
  const absolutePath = resolveOrderAttachmentAbsolutePath(attachment.relativePath);
  if (!absolutePath || !fs.existsSync(absolutePath)) return;
  fs.unlinkSync(absolutePath);
}

function preserveRequestMetadata(items, previousItems = [], author) {
  const previousById = new Map(previousItems.map(item => [item.id, item]));
  return items.map(item => {
    const previous = previousById.get(item.id);
    if (!previous) return author ? { ...item, createdBy: author } : item;
    return {
      ...item,
      requestNumber: previous.requestNumber,
      createdAt: previous.createdAt,
      createdBy: previous.createdBy,
      ...(item.isCompleted && previous.isCompleted ? {
        completedAt: previous.completedAt,
        completedBy: previous.completedBy,
      } : {}),
    };
  });
}

function sanitizeOrderItemsPayload(payload, req, previousItems = []) {
  if (payload === undefined) return undefined;
  if (!Array.isArray(payload)) {
    fail('Список изделий должен быть массивом.');
  }
  const author = req.auth?.employeeId ? {
    employeeId: req.auth.employeeId,
    employeeName: req.auth.employeeName || req.auth.name || '',
    role: req.auth.employeeRole || req.auth.role || '',
  } : null;
  const previousById = new Map(previousItems.map(item => [item.itemId, item]));
  return payload.map((item, index) => {
    const validated = sanitizeOrderItemInput(item || {});
    const previous = previousById.get(validated.itemId);
    return {
      ...validated,
      itemNumber: String(item?.itemNumber || index + 1).trim() || String(index + 1),
      packageItems: preserveRequestMetadata(validated.packageItems, previous?.packageItems, author),
      materialRequestItems: preserveRequestMetadata(validated.materialRequestItems, previous?.materialRequestItems, author),
    };
  });
}

function diffAddedItemsByName(prevItems = [], nextItems = []) {
  const prevList = Array.isArray(prevItems) ? prevItems : [];
  const nextList = Array.isArray(nextItems) ? nextItems : [];
  const prevIdSet = new Set(
    prevList
      .map((it) => String(it?.id || '').trim())
      .filter(Boolean)
  );
  const prevKeySet = new Set(
    prevList.map((it) => String((it?.name || '') + '|' + (it?.kind || '')).trim().toLowerCase())
  );
  const added = [];
  const seen = new Set();
  for (const item of nextList) {
    const idKey = String(item?.id || '').trim();
    if (idKey && seen.has('id::' + idKey)) continue;
    const nameKey = String((item?.name || '') + '|' + (item?.kind || '')).trim().toLowerCase();
    if (!idKey && seen.has('name::' + nameKey)) continue;
    if (idKey) seen.add('id::' + idKey);
    else seen.add('name::' + nameKey);
    if (idKey && !prevIdSet.has(idKey)) {
      added.push(item);
      continue;
    }
    if (!nameKey) continue;
    if (!prevKeySet.has(nameKey)) added.push(item);
  }
  return added;
}

function diffOrderItemsAddedMaterialData(prevOrder, nextOrder) {
  const prevItems = Array.isArray(prevOrder?.items) ? prevOrder.items : [];
  const nextItems = Array.isArray(nextOrder?.items) ? nextOrder.items : [];
  const byItemId = new Map();
  for (const item of prevItems) byItemId.set(String(item?.itemId || '').trim(), { package: [], material: [] });
  const result = [];
  for (const nextItem of nextItems) {
    const id = String(nextItem?.itemId || '').trim();
    if (!id) continue;
    const prevData = byItemId.get(id);
    const prevPackage = prevData
      ? (prevItems.find((it) => String(it?.itemId || '').trim() === id)?.packageItems || [])
      : [];
    const prevMaterial = prevData
      ? (prevItems.find((it) => String(it?.itemId || '').trim() === id)?.materialRequestItems || [])
      : [];
    const addedPackage = diffAddedItemsByName(prevPackage, nextItem?.packageItems || []);
    const addedMaterial = diffAddedItemsByName(prevMaterial, nextItem?.materialRequestItems || []);
    if (addedPackage.length || addedMaterial.length) {
      result.push({
        itemId: id,
        itemName: nextItem?.name || '',
        itemNumber: nextItem?.itemNumber || '',
        room: nextItem?.room || '',
        addedPackage,
        addedMaterial,
      });
    }
  }
  return result;
}

function buildMaterialRequestWatchersManagerUpdateText(order, diffs) {
  if (!order || !Array.isArray(diffs) || !diffs.length) return '';
  const chunks = [];
  for (const diff of diffs) {
    if (!diff) continue;
    const itemHeader = [
      diff.room,
      diff.itemNumber ? `изд. ${diff.itemNumber}` : '',
      diff.itemName,
    ].filter(Boolean).join(' • ');
    if (diff.addedPackage && diff.addedPackage.length) {
      chunks.push(`— Позиции комплектации ${itemHeader ? `(${itemHeader})` : ''}:`);
      chunks.push(diff.addedPackage.map((p) => `  • ${p?.name || '—'}`).join('\n'));
    }
    if (diff.addedMaterial && diff.addedMaterial.length) {
      chunks.push(`— Заявки на расходники ${itemHeader ? `(${itemHeader})` : ''}:`);
      chunks.push(diff.addedMaterial.map((p) => `  • ${p?.name || '—'}${p?.kind === 'photo' ? ' (Фото)' : ''}`).join('\n'));
    }
  }
  if (!chunks.length) return '';
  return [
    'Новые позиции заявки (админка):',
    `Заказ: ${order.orderNumber || 'не указан'}`,
    `Заказчик: ${order.customer || 'не указан'}`,
    '',
    ...chunks,
  ].join('\n');
}

function buildMaterialRequestToggleText(order, item, target, source, nextStatusValue = false) {
  const label = source === 'package' ? 'Позиция комплектации' : 'Заявка на расходники';
  const stateLabel = nextStatusValue ? 'Взята в работу ✔️' : 'Отмена взятия ↩️';
  const itemHeader = [
    item?.room,
    item?.itemNumber ? `изд. ${item.itemNumber}` : '',
    item?.name,
  ].filter(Boolean).join(' • ');
  return [
    `Изменение статуса заявки: ${stateLabel}`,
    `Тип: ${label}`,
    `Заказ: ${order?.orderNumber || 'не указан'}`,
    `Заказчик: ${order?.customer || 'не указан'}`,
    itemHeader ? `Изделие: ${itemHeader}` : null,
    `Наименование: ${target?.name || target?.text || '—'}`,
  ].filter(Boolean).join('\n');
}

function buildMaterialRequestDeleteText(order, item, target, source) {
  const label = source === 'package' ? 'Позиция комплектации' : 'Заявка на расходники';
  const itemHeader = [
    item?.room,
    item?.itemNumber ? `изд. ${item.itemNumber}` : '',
    item?.name,
  ].filter(Boolean).join(' • ');
  return [
    'Заявка удалена 🗑️',
    `Тип: ${label}`,
    `Заказ: ${order?.orderNumber || 'не указан'}`,
    `Заказчик: ${order?.customer || 'не указан'}`,
    itemHeader ? `Изделие: ${itemHeader}` : null,
    `Наименование: ${target?.name || target?.text || '—'}`,
  ].filter(Boolean).join('\n');
}

function buildWorkshopRequestStatusText(request, nextStatusValue = false) {
  const stateLabel = nextStatusValue ? 'Взята в работу ✔️' : 'Отмена взятия ↩️';
  return [
    `Изменение статуса заявки: ${stateLabel}`,
    `Автор: ${request?.employeeName || 'неизвестно'}`,
    `Название: ${request?.text || '—'}`,
  ].filter(Boolean).join('\n');
}

function buildWorkshopRequestDeleteText(request) {
  return [
    'Заявка удалена 🗑️',
    `Автор: ${request?.employeeName || 'неизвестно'}`,
    `Название: ${request?.text || '—'}`,
  ].filter(Boolean).join('\n');
}

function hasMaterialRequestChangesBetweenOrders(prevOrder, nextOrder) {
  const prevItems = Array.isArray(prevOrder?.items) ? prevOrder.items : [];
  const nextItems = Array.isArray(nextOrder?.items) ? nextOrder.items : [];
  const serialize = (items) => JSON.stringify(
    items.map((it) => ({
      itemId: String(it?.itemId || '').trim(),
      packageItems: (Array.isArray(it?.packageItems) ? it.packageItems : [])
        .map((p) => ({ id: String(p?.id || '').trim(), name: String(p?.name || '').trim() })),
      materialRequestItems: (Array.isArray(it?.materialRequestItems) ? it.materialRequestItems : [])
        .map((m) => ({
          id: String(m?.id || '').trim(),
          name: String(m?.name || '').trim(),
          kind: String(m?.kind || '').trim(),
        })),
    })),
  );
  return serialize(prevItems) !== serialize(nextItems);
}

function buildSupplyNotifyFromIncomingPayload(orderNumber, customer, incomingItems, { notifySource, notifyItemId } = {}) {
  const source = String(notifySource || '').trim().toLowerCase();
  const itemId = String(notifyItemId || '').trim();
  if (!source || !itemId || !Array.isArray(incomingItems)) return '';

  const targetItem = incomingItems.find((it) => String(it?.itemId || '').trim() === itemId) || null;
  if (!targetItem) return '';

  let addedNames = [];
  if (source === 'package') {
    const list = Array.isArray(targetItem.packageItems) ? targetItem.packageItems : [];
    if (!list.length) return '';
    addedNames = list
      .filter((p) => !p?.isCompleted)
      .map((p) => String(p?.name || '').trim())
      .filter(Boolean);
  } else if (source === 'material') {
    const list = Array.isArray(targetItem.materialRequestItems) ? targetItem.materialRequestItems : [];
    if (!list.length) return '';
    addedNames = list
      .filter((p) => !p?.isCompleted)
      .map((p) => String(p?.name || '').trim())
      .filter(Boolean);
  }

  if (!addedNames.length) return '';
  return addedNames.map((name) => [
    'Новая заявка:',
    name,
    'Сотрудник: Админка',
  ].join('\n')).join('\n\n');
}


function getOrderItemOrFail(order, itemId) {
  const item = OrderStore.getOrderItem(order, itemId);
  if (!item) {
    fail('Изделие заказа не найдено.', 404);
  }
  return item;
}

router.get('/orders', (req, res) => {
  try {
    const orders = OrderStore.findAll().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(orders);
  } catch (error) {
    res.status(500).json({ message: error.message || 'Не удалось загрузить заказы.' });
  }
});

router.get('/orders/:id', (req, res) => {
  try {
    const order = OrderStore.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    res.json(order);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.post('/orders/:id/comments', requireWriteAccess, (req, res) => {
  try {
    const itemId = String(req.body?.itemId || '').trim();
    const { role, text } = sanitizeCommentInput(req.body || {});
    const comments = itemId
      ? OrderStore.addComment(req.params.id, itemId, role, text)
      : OrderStore.addComment(req.params.id, role, text);
    if (!comments) return res.status(404).json({ message: 'Order not found' });
    const order = OrderStore.findById(req.params.id);
    const item = OrderStore.getOrderItem(order, itemId);
    addActivityLog({
      action: 'order.comment.upsert',
      entityType: 'order',
      entityId: req.params.id,
      entityName: item?.name || order?.name || '',
      actor: getRequestActor(req, { label: 'Сотрудник' }),
      message: `Комментарий по роли "${role}" сохранен.`,
      details: { role, itemId: item?.itemId || '', textLength: text.length },
    });
    res.status(201).json(comments);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

function handleManualStageMarks(req, res) {
  try {
    const legendKey = String(req.body?.legendKey || '').trim();
    const selections = Array.isArray(req.body?.selections) ? req.body.selections : [];
    const settings = SettingsStore.get();
    const secondaryHeaders = settings?.orderStageLegendConfig?.secondaryHeaders || [];
    const isClearRequest = !legendKey && selections.every(
      (selection) => !String(selection?.legendKey || '').trim(),
    );

    if (selections.length === 0) {
      return res.status(400).json({ message: 'Не выбраны ячейки для обновления.' });
    }

    const normalizedSelections = selections.map((selection) => ({
      orderId: String(selection?.orderId || '').trim(),
      itemId: String(selection?.itemId || '').trim(),
      columnKey: String(selection?.columnKey || '').trim(),
      storageColumnKey: String(selection?.storageColumnKey || selection?.columnKey || '').trim(),
      legendKey: isClearRequest
        ? ''
        : (
            String(selection?.legendKey || '').trim()
            || resolveLegendKeyForManualStageColumn(selection?.columnKey, secondaryHeaders)
          ),
    })).filter(selection => selection.orderId && selection.itemId && selection.columnKey);

    if (normalizedSelections.length === 0) {
      return res.status(400).json({ message: 'Некорректный список ячеек.' });
    }

    ensureActorCanUseManualColumns(req.auth || { role: 'admin' }, normalizedSelections);

    const requestActor = getRequestActor(req);
    const cellLabelByColumnKey = normalizedSelections.reduce((acc, selection) => {
      acc[selection.columnKey] = getManualStageCellLabel(selection.columnKey, settings);
      return acc;
    }, {});
    const updatedOrders = OrderStore.setManualStageMarks(
      normalizedSelections,
      legendKey,
      requestActor.label || requestActor.name || 'Сотрудник',
      {
        actorLabel: requestActor.label || requestActor.name || 'Сотрудник',
        actorRole: req.auth?.role || requestActor.role || '',
        actorEmployeeId: req.auth?.employeeId || requestActor.employeeId || '',
        actorFullAccess: Boolean(req.auth?.fullAccess),
        actorPermissions: req.auth?.permissions || null,
      }
    );

    if (updatedOrders === false) {
      return res.status(400).json({ message: 'Не удалось обновить ручные этапные отметки.' });
    }

    const updatedOrdersById = new Map(
      (Array.isArray(updatedOrders) ? updatedOrders : []).map((order) => [String(order?._id || '').trim(), order]),
    );
    const isApplyAction = Boolean(legendKey || normalizedSelections.some((selection) => selection.legendKey));

    for (const selection of normalizedSelections) {
      const targetOrder = updatedOrdersById.get(selection.orderId) || OrderStore.findById(selection.orderId);
      const targetItem = OrderStore.getOrderItem(targetOrder, selection.itemId);
      addActivityLog({
        action: isApplyAction ? 'order.manual-stage.apply' : 'order.manual-stage.clear',
        entityType: 'orderItem',
        entityId: selection.itemId,
        entityName: targetItem?.name || '',
        actor: requestActor,
        message: isApplyAction
          ? `Ячейка "${cellLabelByColumnKey[selection.columnKey] || selection.columnKey}" закрашена вручную.`
          : `Ячейка "${cellLabelByColumnKey[selection.columnKey] || selection.columnKey}" сброшена вручную.`,
        details: {
          orderId: selection.orderId,
          itemId: selection.itemId,
          columnKey: selection.columnKey,
          legendKey: selection.legendKey || legendKey || '',
          clear: !isApplyAction,
        },
      });
    }

    const customerMessages = buildCustomerStageUpdateMessages(updatedOrders, normalizedSelections, settings, {
      clear: !isApplyAction,
      source: 'manager',
      actorName: requestActor?.label || requestActor?.name || '',
    });
    Promise.allSettled(
      customerMessages.map(({ order, text }) => notifyCustomerOrderStatusText(order, text, {
        type: isApplyAction ? 'order.stage.apply' : 'order.stage.clear',
        meta: { source: 'manager' },
      }))
    ).catch(() => {});

    Promise.allSettled(
      (Array.isArray(updatedOrders) ? updatedOrders : []).map((order) => {
        const orderItemsUpdate = normalizedSelections
          .filter((selection) => String(selection?.orderId || '').trim() === String(order?._id || '').trim())
          .map((selection) => {
            const targetItem = OrderStore.getOrderItem(order, selection.itemId);
            return {
              room: targetItem?.room || '',
              roomNumber: targetItem?.roomNumber || '',
              itemNumber: targetItem?.itemNumber || '',
              itemName: targetItem?.name || '',
              stageLabel: getManualStageCellLabel(selection.columnKey, settings) || selection.columnKey,
              legendKey: (selection.legendKey || legendKey || '') || '',
              actorName: requestActor?.label || requestActor?.name || '',
            };
          });
        return notifyStageWatchers(order, orderItemsUpdate, {
          source: 'manager',
          clear: !isApplyAction,
        });
      })
    ).catch(() => {});

    res.json({
      ok: true,
      updatedOrders,
    });
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message || 'Не удалось обновить ручные этапные отметки.' });
  }
}

function handleManualDateOverrides(req, res) {
  try {
    const columnKey = String(req.body?.columnKey || '').trim();
    const selections = Array.isArray(req.body?.selections) ? req.body.selections : [];
    const settings = SettingsStore.get();
    const secondaryHeaders = settings?.orderStageLegendConfig?.secondaryHeaders || [];

    if (!['itemStartDate', 'itemEndDate', 'duration'].includes(columnKey)) {
      return res.status(400).json({ message: 'Редактирование дат доступно только для последних датных колонок.' });
    }
    if (selections.length === 0) {
      return res.status(400).json({ message: 'Не выбраны ячейки для изменения даты.' });
    }

    const normalizedSelections = selections.map((selection) => ({
      orderId: String(selection?.orderId || '').trim(),
      itemId: String(selection?.itemId || '').trim(),
      columnKey: String(selection?.columnKey || columnKey).trim(),
      legendKey: String(selection?.legendKey || '').trim()
        || resolveLegendKeyForManualStageColumn(selection?.columnKey || columnKey, secondaryHeaders),
    })).filter(selection => selection.orderId && (selection.itemId || columnKey === 'duration'));

    if (normalizedSelections.length === 0) {
      return res.status(400).json({ message: 'Некорректный список ячеек для изменения даты.' });
    }

    ensureActorCanUseManualColumns(req.auth || { role: 'admin' }, normalizedSelections);

    const requestActor = getRequestActor(req);
    const cellLabelByColumnKey = normalizedSelections.reduce((acc, selection) => {
      acc[selection.columnKey] = getManualStageCellLabel(selection.columnKey, settings);
      return acc;
    }, {});
    const payload = {
      columnKey,
      actor: {
        label: requestActor.label || requestActor.name || 'Сотрудник',
        role: req.auth?.role || requestActor.role || '',
        employeeId: req.auth?.employeeId || requestActor.employeeId || '',
        fullAccess: Boolean(req.auth?.fullAccess),
        permissions: req.auth?.permissions || null,
      },
    };
    if (columnKey === 'duration') {
      const startDate = normalizeDate(req.body?.startDate ?? '', 'startDate', { allowUndefined: false });
      const endDate = normalizeDate(req.body?.endDate ?? '', 'endDate', { allowUndefined: false });
      if (!startDate && !endDate) {
        return res.status(400).json({ message: 'Укажите хотя бы одну дату для последнего столбца.' });
      }
      if (startDate && endDate && endDate < startDate) {
        return res.status(400).json({ message: 'Дата окончания не может быть раньше даты начала.' });
      }
      payload.startDate = startDate || '';
      payload.endDate = endDate || '';
    } else {
      const date = normalizeDate(req.body?.date ?? '', 'date', { allowUndefined: false });
      if (!date) {
        return res.status(400).json({ message: 'Укажите дату для выбранных ячеек.' });
      }
      payload.date = date;
    }

    const updatedOrders = OrderStore.setManualDateOverrides(normalizedSelections, payload);
    if (!Array.isArray(updatedOrders) || updatedOrders.length === 0) {
      return res.status(400).json({ message: 'Не удалось применить дату. Проверьте выбранные ячейки и попробуйте снова.' });
    }
    const updatedOrdersById = new Map(
      (Array.isArray(updatedOrders) ? updatedOrders : []).map((order) => [String(order?._id || '').trim(), order]),
    );

    for (const selection of normalizedSelections) {
      const targetOrder = updatedOrdersById.get(selection.orderId) || OrderStore.findById(selection.orderId);
      const targetItem = selection.itemId ? OrderStore.getOrderItem(targetOrder, selection.itemId) : null;
      addActivityLog({
        action: 'order.manual-date.apply',
        entityType: selection.columnKey === 'duration' ? 'order' : 'orderItem',
        entityId: selection.columnKey === 'duration' ? selection.orderId : selection.itemId,
        entityName: targetItem?.name || OrderStore.getOrderPrimaryName(targetOrder) || '',
        actor: requestActor,
        message: `Ячейка "${cellLabelByColumnKey[selection.columnKey] || selection.columnKey}" обновлена вручную.`,
        details: {
          orderId: selection.orderId,
          itemId: selection.itemId,
          columnKey: selection.columnKey,
          date: payload.date || '',
          startDate: payload.startDate || '',
          endDate: payload.endDate || '',
        },
      });
    }

    res.json({
      ok: true,
      updatedOrders,
    });
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message || 'Не удалось обновить даты.' });
  }
}

router.patch('/orders/manual-stage-marks', requireManagerAccess(), handleManualStageMarks);
router.post('/orders/manual-stage-marks', requireManagerAccess(), handleManualStageMarks);
router.patch('/orders/manual-date-overrides', requireManagerAccess(), handleManualDateOverrides);
router.post('/orders/manual-date-overrides', requireManagerAccess(), handleManualDateOverrides);

router.post('/orders/:id/telegram-comment', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-comment',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-comment.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }

    const { role, text } = sanitizeCommentInput({
      role: employee.role,
      text: req.body?.text,
    });

    const comments = context.itemId
      ? OrderStore.addComment(req.params.id, context.itemId, role, text)
      : OrderStore.addComment(req.params.id, role, text);
    if (!comments) return res.status(404).json({ message: 'Order not found' });
    const order = OrderStore.findById(req.params.id);
    const item = getOrderItemOrFail(order, context.itemId);

    logTelegramOrderDebug('telegram-comment.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
    });

    addActivityLog({
      action: 'order.comment.telegram',
      entityType: 'order',
      entityId: req.params.id,
      entityName: item.name || order?.name || '',
      actor: {
        type: 'telegram',
        role: employee.role,
        name: employee.fullName,
        label: String(employee.fullName || '').trim(),
      },
      message: 'Комментарий сохранен из Telegram.',
      details: { role: employee.role, itemId: item.itemId, textLength: text.length },
    });

    res.status(201).json({
      ok: true,
      comments,
      item,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-comment.error', {
      route: 'telegram-comment',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось сохранить комментарий из Telegram.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось сохранить комментарий из Telegram.' });
  }
});

router.post('/orders/:id/telegram-item-scan', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-item-scan',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-item-scan.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }

    const updatedOrder = OrderStore.markItemRoleInProgress(req.params.id, context.itemId, employee.role, {
      _id: employee._id,
      fullName: employee.fullName,
    });
    if (!updatedOrder) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    logTelegramOrderDebug('telegram-item-scan.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
    });

    addActivityLog({
      action: 'order.item.scan.telegram',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: 'Изделие открыто сотрудником по QR-коду.',
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        role: employee.role,
      },
    });

    res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-item-scan.error', {
      route: 'telegram-item-scan',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось отметить изделие как взятое в работу.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось отметить изделие как взятое в работу.' });
  }
});

router.post('/orders/:id/telegram-stage-mark', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-stage-mark',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      columnKey: normalizeOrderColumnKey(req.body?.columnKey),
      columnKeys: Array.isArray(req.body?.columnKeys)
        ? req.body.columnKeys.map((columnKey) => normalizeOrderColumnKey(columnKey)).filter(Boolean)
        : [],
      clear: Boolean(req.body?.clear),
    };
    if (context.columnKeys.length === 0 && context.columnKey) {
      context.columnKeys = [context.columnKey];
    }
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-stage-mark.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (context.columnKeys.length === 0) {
      return res.status(400).json({ message: 'Не указана колонка этапа.' });
    }
    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, context.columnKeys.map((columnKey) => ({ columnKey })));

    const settings = SettingsStore.get();
    const selections = context.columnKeys.map((columnKey) => ({
      orderId: req.params.id,
      itemId: context.itemId,
      columnKey,
      legendKey: context.clear ? '' : resolveLegendKeyForManualStageColumn(columnKey, settings?.orderStageLegendConfig?.secondaryHeaders || []),
    }));
    const legendKey = String(selections[0]?.legendKey || '').trim();
    const stageActorName = getTelegramEmployeeDisplayName(employee) || employee.role || 'telegram';
    if (!context.clear && selections.some((selection) => !selection.legendKey)) {
      return res.status(400).json({ message: 'Для выбранной колонки не найден цветовой этап.' });
    }

    const updatedOrders = OrderStore.setManualStageMarks(selections, '', stageActorName, {
      actorLabel: stageActorName,
      actorRole: employee.role || '',
      actorEmployeeId: employee._id || '',
    });

    if (!Array.isArray(updatedOrders) || updatedOrders.length === 0) {
      if (context.clear) {
        const currentOrder = OrderStore.findById(req.params.id);
        const currentItem = OrderStore.getOrderItem(currentOrder, context.itemId) || null;
        const hasActiveStageMark = context.columnKeys.some((columnKey) => {
          const stageMark = currentItem?.manualStageMarks?.[columnKey] || null;
          const stageCleared = Boolean(currentItem?.manualStageClears?.[columnKey]);
          return Boolean(stageMark && !stageCleared);
        });

        // Treat repeated "clear" requests as successful when the stage is already unmarked.
        if (currentOrder && currentItem && !hasActiveStageMark) {
          const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

          return res.json({
            ok: true,
            order: currentOrder,
            item: currentItem,
            employee: {
              _id: employee._id,
              fullName: employee.fullName,
              role: employee.role,
              allowedColumns,
            },
          });
        }
      }
      return res.status(400).json({ message: 'Не удалось отметить этап.' });
    }

    const updatedOrder = updatedOrders.find((order) => order._id === req.params.id) || OrderStore.findById(req.params.id);
    const updatedItem = OrderStore.getOrderItem(updatedOrder, context.itemId) || null;
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-stage-mark.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
      legendKey,
    });

    addActivityLog({
      action: context.clear ? 'order.manual-stage.telegram.clear' : 'order.manual-stage.telegram',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: context.clear
        ? `Этап "${getManualStageLegendLabel(context.columnKeys[0], settings)}" отменен из Telegram.`
        : `Этап "${getManualStageLegendLabel(context.columnKeys[0], settings)}" отмечен из Telegram.`,
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        columnKey: context.columnKeys[0],
        columnKeys: context.columnKeys,
        legendKey: context.clear ? '' : legendKey,
        clear: context.clear,
      },
    });

    const customerMessages = buildCustomerStageUpdateMessages([updatedOrder], selections, settings, {
      clear: context.clear,
      source: 'telegram',
      actorName: employee?.fullName || stageActorName || '',
    });
    Promise.allSettled(
      customerMessages.map(({ order, text }) => notifyCustomerOrderStatusText(order, text, {
        type: context.clear ? 'order.stage.telegram.clear' : 'order.stage.telegram.apply',
        meta: { source: 'telegram' },
      }))
    ).catch(() => {});

    notifyStageWatchers(
      updatedOrder,
      selections.map((selection) => ({
        room: updatedItem?.room || '',
        roomNumber: updatedItem?.roomNumber || '',
        itemNumber: updatedItem?.itemNumber || '',
        itemName: updatedItem?.name || '',
        stageLabel: getManualStageCellLabel(selection.columnKey, settings) || selection.columnKey,
        legendKey: selection.legendKey || legendKey || '',
        actorName: employee?.fullName || stageActorName || '',
      })),
      {
        source: 'telegram',
        clear: context.clear,
      }
    ).catch(() => {});

    res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-stage-mark.error', {
      route: 'telegram-stage-mark',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      columnKey: String(req.body?.columnKey || '').trim(),
      clear: Boolean(req.body?.clear),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось отметить этап из Telegram.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось отметить этап из Telegram.' });
  }
});

router.post('/orders/:id/telegram-package-items', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-package-item-add',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-package-item-add.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }

    const itemName = String(req.body?.name || '').trim();
    if (!itemName) {
      return res.status(400).json({ message: 'Введите название позиции комплектации.' });
    }

    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, [{ columnKey: 'packageName' }]);

    const updatedOrder = OrderStore.addPackageItem(req.params.id, context.itemId, {
      name: itemName,
    }, { employeeId: employee._id, employeeName: employee.fullName, role: employee.role });
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Не удалось добавить позицию комплектации.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-package-item-add.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
      itemName,
    });

    addActivityLog({
      action: 'order.package-item.telegram.add',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: 'Позиция комплектации добавлена из Telegram.',
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        itemName,
      },
    });

    notifyMaterialRequestWatchers([
      'Новая заявка:',
      `${itemName}`,
      `Сотрудник: ${shortFullName(employee.fullName)}`,
    ].join('\n'), {
      supplyRequestKey: supplyRequestKey('package', updatedOrder._id, updatedItem.itemId, updatedItem.packageItems.at(-1)?.id),
    }).catch(() => {});

    res.status(201).json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-package-item-add.error', {
      route: 'telegram-package-item-add',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось добавить позицию комплектации из Telegram.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось добавить позицию комплектации из Telegram.' });
  }
});

router.post('/orders/:id/telegram-package-items/:packageItemId/toggle', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-package-item-toggle',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      packageItemId: String(req.params.packageItemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-package-item-toggle.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!context.packageItemId) {
      return res.status(400).json({ message: 'Не указана позиция комплектации.' });
    }

    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, [{ columnKey: 'packageName' }]);

    const updatedOrder = OrderStore.togglePackageItem(req.params.id, context.itemId, context.packageItemId);
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Некорректная позиция комплектации.' });
    }
    if (updatedOrder === 'package_item_not_found') {
      return res.status(404).json({ message: 'Позиция комплектации не найдена.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-package-item-toggle.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
    });

    addActivityLog({
      action: 'order.package-item.telegram.toggle',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: 'Позиция комплектации отмечена из Telegram.',
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        packageItemId: context.packageItemId,
      },
    });

    res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-package-item-toggle.error', {
      route: 'telegram-package-item-toggle',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      packageItemId: String(req.params.packageItemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось изменить позицию комплектации из Telegram.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось изменить позицию комплектации из Telegram.' });
  }
});

router.post('/orders/:id/telegram-material-request-items', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-material-request-item-add',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-material-request-item-add.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }

    const itemName = String(req.body?.name || '').trim();
    if (!itemName) {
      return res.status(400).json({ message: 'Введите название заявки на расходники.' });
    }

    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, [{ columnKey: 'materialRequests' }]);

    const updatedOrder = OrderStore.addMaterialRequestItem(req.params.id, context.itemId, {
      name: itemName,
    }, { employeeId: employee._id, employeeName: employee.fullName, role: employee.role });
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Не удалось добавить заявку на расходники.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-material-request-item-add.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
      itemName,
    });

    try {
      addActivityLog({
        action: 'order.material-request.telegram.add',
        entityType: 'orderItem',
        entityId: updatedItem?.itemId || context.itemId,
        entityName: updatedItem?.name || '',
        actor: getTelegramActivityActor(employee),
        message: 'Заявка на расходники добавлена из Telegram.',
        details: {
          orderId: req.params.id,
          itemId: updatedItem?.itemId || context.itemId,
          itemName,
        },
      });
    } catch (activityLogError) {
      logTelegramOrderDebug('telegram-material-request-item-add.activity-log-error', {
        ...context,
        employeeId: employee._id,
        message: activityLogError.message || 'Не удалось записать activity log.',
      });
    }

    notifyMaterialRequestWatchers([
      'Новая заявка:',
      `${itemName}`,
      `Сотрудник: ${shortFullName(employee.fullName)}`,
    ].join('\n'), {
      supplyRequestKey: supplyRequestKey('material', updatedOrder._id, updatedItem.itemId, updatedItem.materialRequestItems.at(-1)?.id),
    }).catch(() => {});

    res.status(201).json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    const fallbackMessage = 'Не удалось добавить заявку на расходники из Telegram.';
    const details = [
      error?.message ? `Причина: ${error.message}` : '',
      req.params.id ? `Заказ: ${String(req.params.id).trim()}` : '',
      req.body?.itemId ? `Изделие: ${String(req.body.itemId).trim()}` : '',
      req.body?.name ? `Заявка: ${String(req.body.name).trim()}` : '',
      'Проверьте авторизацию сотрудника в Telegram и повторите попытку.',
    ].filter(Boolean).join('\n');
    logTelegramOrderDebug('telegram-material-request-item-add.error', {
      route: 'telegram-material-request-item-add',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || fallbackMessage,
    });
    res.status(error.status || 400).json({
      message: error.message || fallbackMessage,
      details,
    });
  }
});

router.post('/orders/:id/telegram-material-request-photo-items', (req, res) => {
  uploadOrderAttachment.single('file')(req, res, (uploadError) => {
    try {
      const token = String(SettingsStore.get().telegramBotToken || '').trim();
      if (!token) {
        return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
      }

      const context = {
        route: 'telegram-material-request-photo-item-add',
        orderId: String(req.params.id || ''),
        itemId: String(req.body?.itemId || '').trim(),
      };

      if (uploadError) {
        throw uploadError;
      }

      const employee = resolveTelegramEmployee(token, req.body || {}, context);
      if (!employee) {
        logTelegramOrderDebug('telegram-material-request-photo-item-add.reject.employee-not-found', context);
        return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
      }
      if (!context.itemId) {
        return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'Выберите фотографию для загрузки.' });
      }

      ensureActorCanUseManualColumns({
        employeeId: employee._id,
        role: employee.role,
      }, [{ columnKey: 'materialRequests' }]);

      if (!isImageAttachmentFile(req.file)) {
        throw createAttachmentUploadError('Для заявок на расходники разрешены только изображения.');
      }

      const normalizedFileName = normalizeUploadedFileName(req.file.originalname || '');
      const relativePath = path.relative(ORDER_ATTACHMENTS_ROOT, req.file.path).replace(/\\/g, '/');
      const attachment = sanitizeOrderAttachmentInput({
        name: normalizedFileName,
        type: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        storedName: req.file.filename,
        relativePath,
        uploadedAt: new Date().toISOString(),
      });

      const updatedOrder = OrderStore.addMaterialRequestItem(req.params.id, context.itemId, {
        kind: 'photo',
        name: String(req.body?.name || '').trim() || getFileNameWithoutExtension(normalizedFileName) || 'Фото',
        attachments: [attachment],
      }, { employeeId: employee._id, employeeName: employee.fullName, role: employee.role });
      if (updatedOrder === null) {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Заказ не найден.' });
      }
      if (updatedOrder === false) {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Изделие заказа не найдено.' });
      }
      if (updatedOrder === 'invalid') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(400).json({ message: 'Не удалось добавить фото в заявки на расходники.' });
      }

      const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
      const createdPhotoItem = (updatedItem.materialRequestItems || [])
        .find((requestItem) => (
          String(requestItem.kind || '').trim() === 'photo'
          && Array.isArray(requestItem.attachments)
          && requestItem.attachments.some((itemAttachment) => itemAttachment?.attachmentId === attachment.attachmentId)
        )) || null;
      const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

      logTelegramOrderDebug('telegram-material-request-photo-item-add.success', {
        ...context,
        employeeId: employee._id,
        employeeRole: employee.role,
        attachmentName: attachment.name || normalizedFileName,
      });

      addActivityLog({
        action: 'order.material-request.telegram.photo.add',
        entityType: 'orderItem',
        entityId: updatedItem?.itemId || context.itemId,
        entityName: updatedItem?.name || '',
        actor: getTelegramActivityActor(employee),
        message: 'Фото в заявках на расходники добавлено из Telegram.',
        details: {
          orderId: req.params.id,
          itemId: updatedItem?.itemId || context.itemId,
          materialRequestItemId: createdPhotoItem?.id || '',
          attachmentId: attachment.attachmentId || '',
          fileName: attachment.name || normalizedFileName,
        },
      });

      notifyMaterialRequestWatchers(
        [
          'Новая заявка:',
          `${createdPhotoItem?.name || attachment.name || normalizedFileName || 'Фото'}`,
          `Сотрудник: ${shortFullName(employee.fullName)}`,
        ].join('\n'),
        {
          supplyRequestKey: supplyRequestKey('material', updatedOrder._id, updatedItem.itemId, createdPhotoItem?.id),
          attachments: (Array.isArray(createdPhotoItem?.attachments) ? createdPhotoItem.attachments : []).map((itemAttachment) => ({
            relativePath: String(itemAttachment.relativePath || '').trim(),
            resolver: resolveOrderAttachmentAbsolutePath,
            name: String(itemAttachment.name || 'Фото заявки').trim(),
            mimeType: String(itemAttachment.type || 'image/jpeg').trim() || 'image/jpeg',
          })),
        }
      ).catch(() => {});

      return res.status(201).json({
        ok: true,
        order: updatedOrder,
        item: updatedItem,
        materialRequestItem: createdPhotoItem,
        employee: {
          _id: employee._id,
          fullName: employee.fullName,
          role: employee.role,
          allowedColumns,
        },
      });
    } catch (error) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      const isMulterLimit = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
      logTelegramOrderDebug('telegram-material-request-photo-item-add.error', {
        route: 'telegram-material-request-photo-item-add',
        orderId: String(req.params.id || ''),
        itemId: String(req.body?.itemId || '').trim(),
        ...getTelegramPayloadDebug(req.body || {}),
        message: error.message || 'Не удалось добавить фото в заявки на расходники из Telegram.',
      });
      return res.status(error.status || (isMulterLimit ? 400 : 500)).json({
        message: isMulterLimit
          ? `Размер файла не должен превышать ${Math.round(ORDER_ATTACHMENT_FILE_SIZE_LIMIT / (1024 * 1024))} МБ.`
          : (error.message || 'Не удалось добавить фото в заявки на расходники из Telegram.'),
      });
    }
  });
});

router.post('/orders/:id/telegram-material-request-items/:materialRequestItemId/toggle', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-material-request-item-toggle',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-material-request-item-toggle.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!context.materialRequestItemId) {
      return res.status(400).json({ message: 'Не указана заявка на расходники.' });
    }

    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, [{ columnKey: 'materialRequests' }]);

    const updatedOrder = OrderStore.toggleMaterialRequestItem(req.params.id, context.itemId, context.materialRequestItemId);
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (updatedOrder === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-material-request-item-toggle.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
    });

    addActivityLog({
      action: 'order.material-request.telegram.toggle',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: 'Заявка на расходники отмечена из Telegram.',
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        materialRequestItemId: context.materialRequestItemId,
      },
    });

    res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-material-request-item-toggle.error', {
      route: 'telegram-material-request-item-toggle',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось изменить заявку на расходники из Telegram.',
    });
    res.status(error.status || 400).json({ message: error.message || 'Не удалось изменить заявку на расходники из Telegram.' });
  }
});

router.patch('/orders/:id/material-request-items/:materialRequestItemId/toggle', requireManagerAccess(), (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const itemId = String(req.body?.itemId || '').trim();
    const materialRequestItemId = String(req.params.materialRequestItemId || '').trim();

    if (!orderId) {
      return res.status(400).json({ message: 'Не указан заказ.' });
    }
    if (!itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!materialRequestItemId) {
      return res.status(400).json({ message: 'Не указана заявка на расходники.' });
    }

    const orderBefore = OrderStore.findById(orderId);
    const itemBefore = orderBefore ? getOrderItemOrFail(orderBefore, itemId) : null;
    const targetBefore = itemBefore
      ? (Array.isArray(itemBefore.materialRequestItems) ? itemBefore.materialRequestItems.find((m) => String(m?.id || '').trim() === materialRequestItemId) || null : null)
      : null;
    const previousCompleted = targetBefore ? Boolean(targetBefore.isCompleted) : false;

    const toggleActor = {
      employeeId: req.auth?.employeeId || '',
      employeeName: req.auth?.employeeName || req.auth?.name || '',
      role: req.auth?.role || '',
    };
    const updatedOrder = OrderStore.toggleMaterialRequestItem(orderId, itemId, materialRequestItemId, toggleActor);
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (updatedOrder === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, itemId);
    const updatedTarget = Array.isArray(updatedItem.materialRequestItems)
      ? updatedItem.materialRequestItems.find((m) => String(m?.id || '').trim() === materialRequestItemId) || targetBefore
      : targetBefore;

    addActivityLog({
      action: 'order.material-request.manager.toggle',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getRequestActor(req),
      message: 'Статус заявки на расходники изменен из сводной таблицы.',
      details: {
        orderId,
        itemId: updatedItem.itemId,
        materialRequestItemId,
      },
    });

    if (updatedTarget) {
      const nextCompleted = Boolean(updatedTarget.isCompleted);
      const nextReopened = previousCompleted === true && nextCompleted === false;
      const requestKey = supplyRequestKey('material', orderId, itemId, materialRequestItemId);
      if (nextCompleted) {
        notifySupplyItemRequestCompleted(updatedTarget, {
          supplyRequestKey: requestKey,
          executorName: String(toggleActor.employeeName || '').trim(),
        }).catch(() => {});
      } else if (nextReopened) {
        notifySupplyItemRequestReopened(updatedTarget, {
          supplyRequestKey: requestKey,
          executorName: String(toggleActor.employeeName || '').trim(),
        }).catch(() => {});
      } else {
        notifyMaterialRequestWatchers(
          buildMaterialRequestToggleText(updatedOrder, updatedItem, updatedTarget, 'material', nextCompleted)
        ).catch(() => {});
      }
    }

    return res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      message: error.message || 'Не удалось изменить статус заявки на расходники.',
    });
  }
});

router.patch('/orders/:id/package-items/:packageItemId/toggle', requireManagerAccess(), (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const itemId = String(req.body?.itemId || '').trim();
    const packageItemId = String(req.params.packageItemId || '').trim();

    if (!orderId) {
      return res.status(400).json({ message: 'Не указан заказ.' });
    }
    if (!itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!packageItemId) {
      return res.status(400).json({ message: 'Не указана позиция комплектации.' });
    }

    const orderBefore = OrderStore.findById(orderId);
    const itemBefore = orderBefore ? getOrderItemOrFail(orderBefore, itemId) : null;
    const targetBefore = itemBefore
      ? (Array.isArray(itemBefore.packageItems) ? itemBefore.packageItems.find((p) => String(p?.id || '').trim() === packageItemId) || null : null)
      : null;
    const previousCompleted = targetBefore ? Boolean(targetBefore.isCompleted) : false;

    const toggleActor = {
      employeeId: req.auth?.employeeId || '',
      employeeName: req.auth?.employeeName || req.auth?.name || '',
      role: req.auth?.role || '',
    };
    const updatedOrder = OrderStore.togglePackageItem(orderId, itemId, packageItemId, toggleActor);
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Некорректная позиция комплектации.' });
    }
    if (updatedOrder === 'package_item_not_found') {
      return res.status(404).json({ message: 'Позиция комплектации не найдена.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, itemId);
    const updatedTarget = Array.isArray(updatedItem.packageItems)
      ? updatedItem.packageItems.find((p) => String(p?.id || '').trim() === packageItemId) || targetBefore
      : targetBefore;

    addActivityLog({
      action: 'order.package-item.manager.toggle',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getRequestActor(req),
      message: 'Статус позиции комплектации изменен из сводной таблицы.',
      details: {
        orderId,
        itemId: updatedItem.itemId,
        packageItemId,
      },
    });

    if (updatedTarget) {
      const nextCompleted = Boolean(updatedTarget.isCompleted);
      const nextReopened = previousCompleted === true && nextCompleted === false;
      const requestKey = supplyRequestKey('package', orderId, itemId, packageItemId);
      if (nextCompleted) {
        notifySupplyItemRequestCompleted(updatedTarget, {
          supplyRequestKey: requestKey,
          executorName: String(toggleActor.employeeName || '').trim(),
        }).catch(() => {});
      } else if (nextReopened) {
        notifySupplyItemRequestReopened(updatedTarget, {
          supplyRequestKey: requestKey,
          executorName: String(toggleActor.employeeName || '').trim(),
        }).catch(() => {});
      } else {
        notifyMaterialRequestWatchers(
          buildMaterialRequestToggleText(updatedOrder, updatedItem, updatedTarget, 'package', nextCompleted)
        ).catch(() => {});
      }
    }

    return res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      message: error.message || 'Не удалось изменить статус позиции комплектации.',
    });
  }
});

router.delete('/orders/:id/package-items/:packageItemId', requireManagerAccess(), (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const itemId = String(req.body?.itemId || req.query?.itemId || '').trim();
    const packageItemId = String(req.params.packageItemId || '').trim();

    if (!orderId) {
      return res.status(400).json({ message: 'Не указан заказ.' });
    }
    if (!itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!packageItemId) {
      return res.status(400).json({ message: 'Не указана позиция комплектации.' });
    }

    const orderBefore = OrderStore.findById(orderId);
    const itemBefore = orderBefore ? getOrderItemOrFail(orderBefore, itemId) : null;
    const deletedTargetBefore = itemBefore
      ? (Array.isArray(itemBefore.packageItems) ? itemBefore.packageItems.find((p) => String(p?.id || '').trim() === packageItemId) || null : null)
      : null;

    const result = OrderStore.deletePackageItem(orderId, itemId, packageItemId);
    if (result === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (result === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (result === 'invalid') {
      return res.status(400).json({ message: 'Некорректная позиция комплектации.' });
    }
    if (result === 'package_item_not_found') {
      return res.status(404).json({ message: 'Позиция комплектации не найдена.' });
    }

    const deletedTarget = result.deletedPackageItem || deletedTargetBefore;
    addActivityLog({
      action: 'order.package-item.manager.delete',
      entityType: 'orderItem',
      entityId: result.item.itemId,
      entityName: deletedTarget?.name || result.item.name || '',
      actor: getRequestActor(req),
      message: 'Позиция комплектации удалена из сводной таблицы.',
      details: {
        orderId,
        itemId: result.item.itemId,
        packageItemId,
      },
    });

    if (deletedTarget) {
      notifyMaterialRequestWatchers(
        buildMaterialRequestDeleteText(result.order, result.item, deletedTarget, 'package')
      ).catch(() => {});
    }

    return res.json({
      ok: true,
      order: result.order,
      item: result.item,
      deletedItem: result.deletedPackageItem,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      message: error.message || 'Не удалось удалить позицию комплектации.',
    });
  }
});

router.delete('/orders/:id/material-request-items/:materialRequestItemId', requireManagerAccess(), (req, res) => {
  try {
    const orderId = String(req.params.id || '').trim();
    const itemId = String(req.body?.itemId || req.query?.itemId || '').trim();
    const materialRequestItemId = String(req.params.materialRequestItemId || '').trim();

    if (!orderId) {
      return res.status(400).json({ message: 'Не указан заказ.' });
    }
    if (!itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!materialRequestItemId) {
      return res.status(400).json({ message: 'Не указана заявка на расходники.' });
    }

    const orderBefore = OrderStore.findById(orderId);
    const itemBefore = orderBefore ? getOrderItemOrFail(orderBefore, itemId) : null;
    const deletedTargetBefore = itemBefore
      ? (Array.isArray(itemBefore.materialRequestItems) ? itemBefore.materialRequestItems.find((m) => String(m?.id || '').trim() === materialRequestItemId) || null : null)
      : null;

    const result = OrderStore.deleteMaterialRequestItem(orderId, itemId, materialRequestItemId);
    if (result === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (result === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (result === 'invalid') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (result === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }

    const deletedTarget = result.deletedMaterialRequestItem || deletedTargetBefore;
    addActivityLog({
      action: 'order.material-request.manager.delete',
      entityType: 'orderItem',
      entityId: result.item.itemId,
      entityName: deletedTarget?.name || result.item.name || '',
      actor: getRequestActor(req),
      message: 'Заявка на расходники удалена из сводной таблицы.',
      details: {
        orderId,
        itemId: result.item.itemId,
        materialRequestItemId,
      },
    });

    if (deletedTarget) {
      notifyMaterialRequestWatchers(
        buildMaterialRequestDeleteText(result.order, result.item, deletedTarget, 'material')
      ).catch(() => {});
    }

    return res.json({
      ok: true,
      order: result.order,
      item: result.item,
      deletedItem: result.deletedMaterialRequestItem,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      message: error.message || 'Не удалось удалить заявку на расходники.',
    });
  }
});

router.post('/orders/:id/telegram-material-request-items/:materialRequestItemId/name', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-material-request-item-name-update',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, req.body || {}, context);
    if (!employee) {
      logTelegramOrderDebug('telegram-material-request-item-name-update.reject.employee-not-found', context);
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }
    if (!context.itemId) {
      return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
    }
    if (!context.materialRequestItemId) {
      return res.status(400).json({ message: 'Не указана заявка на расходники.' });
    }

    ensureActorCanUseManualColumns({
      employeeId: employee._id,
      role: employee.role,
    }, [{ columnKey: 'materialRequests' }]);

    const updatedOrder = OrderStore.updateMaterialRequestItemName(
      req.params.id,
      context.itemId,
      context.materialRequestItemId,
      req.body?.name,
    );
    if (updatedOrder === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (updatedOrder === false) {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (updatedOrder === 'invalid') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (updatedOrder === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }
    if (updatedOrder === 'empty_name') {
      return res.status(400).json({ message: 'Укажите название заявки.' });
    }

    const updatedItem = getOrderItemOrFail(updatedOrder, context.itemId);
    const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

    logTelegramOrderDebug('telegram-material-request-item-name-update.success', {
      ...context,
      employeeId: employee._id,
      employeeRole: employee.role,
    });

    addActivityLog({
      action: 'order.material-request.telegram.name.update',
      entityType: 'orderItem',
      entityId: updatedItem.itemId,
      entityName: updatedItem.name || '',
      actor: getTelegramActivityActor(employee),
      message: 'Название заявки на расходники обновлено из Telegram.',
      details: {
        orderId: req.params.id,
        itemId: updatedItem.itemId,
        materialRequestItemId: context.materialRequestItemId,
      },
    });

    return res.json({
      ok: true,
      order: updatedOrder,
      item: updatedItem,
      employee: {
        _id: employee._id,
        fullName: employee.fullName,
        role: employee.role,
        allowedColumns,
      },
    });
  } catch (error) {
    logTelegramOrderDebug('telegram-material-request-item-name-update.error', {
      route: 'telegram-material-request-item-name-update',
      orderId: String(req.params.id || ''),
      itemId: String(req.body?.itemId || '').trim(),
      materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
      ...getTelegramPayloadDebug(req.body || {}),
      message: error.message || 'Не удалось обновить название заявки на расходники из Telegram.',
    });
    return res.status(error.status || 400).json({ message: error.message || 'Не удалось обновить название заявки на расходники из Telegram.' });
  }
});

router.get('/orders/:id/items/:itemId/material-request-items/:materialRequestItemId/attachments/:attachmentId/file', requireWriteAccess, (req, res) => {
  try {
    const attachment = OrderStore.getMaterialRequestAttachment(
      req.params.id,
      req.params.itemId,
      req.params.materialRequestItemId,
      req.params.attachmentId,
    );
    if (attachment === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (attachment === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (attachment === 'invalid_material_request_item') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (attachment === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }
    if (attachment === false) {
      return res.status(404).json({ message: 'Фото заявки на расходники не найдено.' });
    }

    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || 'attachment')}`);
    if (attachment.type) {
      res.type(attachment.type);
    }

    if (attachment.url) {
      return res.status(400).json({ message: 'Это вложение является ссылкой. Откройте его как ссылку.' });
    }

    if (attachment.content) {
      const legacyFile = parseLegacyDataUrl(attachment.content);
      if (!legacyFile) {
        return res.status(404).json({ message: 'Фото заявки на расходники повреждено.' });
      }
      if (!attachment.type) {
        res.type(legacyFile.mimeType);
      }
      return res.send(legacyFile.buffer);
    }

    const absolutePath = resolveOrderAttachmentAbsolutePath(attachment.relativePath);
    if (!absolutePath || !fs.existsSync(absolutePath)) {
      return res.status(404).json({ message: 'Фото заявки на расходники не найдено на диске.' });
    }
    return res.sendFile(absolutePath);
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message || 'Не удалось открыть фото заявки на расходники.' });
  }
});

router.post('/orders/:id/telegram-material-request-items/:materialRequestItemId/attachments', (req, res) => {
  uploadOrderAttachment.single('file')(req, res, (uploadError) => {
    try {
      const token = String(SettingsStore.get().telegramBotToken || '').trim();
      if (!token) {
        return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
      }

      const context = {
        route: 'telegram-material-request-attachment-add',
        orderId: String(req.params.id || ''),
        itemId: String(req.body?.itemId || '').trim(),
        materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
      };

      if (uploadError) {
        throw uploadError;
      }

      const employee = resolveTelegramEmployee(token, req.body || {}, context);
      if (!employee) {
        logTelegramOrderDebug('telegram-material-request-attachment-add.reject.employee-not-found', context);
        return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
      }
      if (!context.itemId) {
        return res.status(400).json({ message: 'Не указан идентификатор изделия.' });
      }
      if (!context.materialRequestItemId) {
        return res.status(400).json({ message: 'Не указана заявка на расходники.' });
      }
      if (!req.file) {
        return res.status(400).json({ message: 'Выберите фотографию для загрузки.' });
      }

      ensureActorCanUseManualColumns({
        employeeId: employee._id,
        role: employee.role,
      }, [{ columnKey: 'materialRequests' }]);

      if (!isImageAttachmentFile(req.file)) {
        throw createAttachmentUploadError('Для заявок на расходники разрешены только изображения.');
      }

      const normalizedFileName = normalizeUploadedFileName(req.file.originalname || '');
      const relativePath = path.relative(ORDER_ATTACHMENTS_ROOT, req.file.path).replace(/\\/g, '/');
      const attachment = sanitizeOrderAttachmentInput({
        name: normalizedFileName,
        type: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        storedName: req.file.filename,
        relativePath,
        uploadedAt: new Date().toISOString(),
      });

      const attachmentResult = OrderStore.saveMaterialRequestAttachment(
        req.params.id,
        context.itemId,
        context.materialRequestItemId,
        attachment,
      );

      if (attachmentResult.status === 'order_not_found') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Заказ не найден.' });
      }
      if (attachmentResult.status === 'item_not_found') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Изделие заказа не найдено.' });
      }
      if (attachmentResult.status === 'material_request_item_not_found') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
      }
      if (attachmentResult.status === 'invalid_material_request_item') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
      }
      if (attachmentResult.status === 'invalid_attachment') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(400).json({ message: 'Не удалось сохранить фотографию заявки на расходники.' });
      }

      const updatedOrder = attachmentResult.order;
      const updatedItem = attachmentResult.item || getOrderItemOrFail(updatedOrder, context.itemId);
      const allowedColumns = Array.from(getEmployeeAllowedColumns(employee));

      logTelegramOrderDebug('telegram-material-request-attachment-add.success', {
        ...context,
        employeeId: employee._id,
        employeeRole: employee.role,
        attachmentName: attachmentResult.attachment?.name || normalizedFileName,
      });

      addActivityLog({
        action: 'order.material-request.telegram.attachment.add',
        entityType: 'orderItem',
        entityId: updatedItem?.itemId || context.itemId,
        entityName: updatedItem?.name || '',
        actor: getTelegramActivityActor(employee),
        message: 'Фото к заявке на расходники добавлено из Telegram.',
        details: {
          orderId: req.params.id,
          itemId: updatedItem?.itemId || context.itemId,
          materialRequestItemId: context.materialRequestItemId,
          attachmentId: attachmentResult.attachment?.attachmentId || '',
          fileName: attachmentResult.attachment?.name || normalizedFileName,
        },
      });

      return res.status(201).json({
        ok: true,
        attachment: attachmentResult.attachment,
        materialRequestItem: attachmentResult.materialRequestItem,
        order: updatedOrder,
        item: updatedItem,
        employee: {
          _id: employee._id,
          fullName: employee.fullName,
          role: employee.role,
          allowedColumns,
        },
      });
    } catch (error) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      const isMulterLimit = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
      logTelegramOrderDebug('telegram-material-request-attachment-add.error', {
        route: 'telegram-material-request-attachment-add',
        orderId: String(req.params.id || ''),
        itemId: String(req.body?.itemId || '').trim(),
        materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
        ...getTelegramPayloadDebug(req.body || {}),
        message: error.message || 'Не удалось добавить фото к заявке на расходники из Telegram.',
      });
      return res.status(error.status || (isMulterLimit ? 400 : 500)).json({
        message: isMulterLimit
          ? `Размер файла не должен превышать ${Math.round(ORDER_ATTACHMENT_FILE_SIZE_LIMIT / (1024 * 1024))} МБ.`
          : (error.message || 'Не удалось добавить фото к заявке на расходники из Telegram.'),
      });
    }
  });
});

router.get('/orders/:id/items/:itemId/material-request-items/:materialRequestItemId/attachments/:attachmentId/telegram-file', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const context = {
      route: 'telegram-material-request-attachment-file',
      orderId: String(req.params.id || ''),
      itemId: String(req.params.itemId || '').trim(),
      materialRequestItemId: String(req.params.materialRequestItemId || '').trim(),
      attachmentId: String(req.params.attachmentId || '').trim(),
    };
    const employee = resolveTelegramEmployee(token, {
      sessionToken: String(req.query?.sessionToken || '').trim(),
    }, context);
    if (!employee) {
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }

    const attachment = OrderStore.getMaterialRequestAttachment(
      req.params.id,
      req.params.itemId,
      req.params.materialRequestItemId,
      req.params.attachmentId,
    );
    if (attachment === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (attachment === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (attachment === 'invalid_material_request_item') {
      return res.status(400).json({ message: 'Некорректная заявка на расходники.' });
    }
    if (attachment === 'material_request_item_not_found') {
      return res.status(404).json({ message: 'Заявка на расходники не найдена.' });
    }
    if (attachment === false) {
      return res.status(404).json({ message: 'Фото заявки на расходники не найдено.' });
    }

    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || 'attachment')}`);
    if (attachment.type) {
      res.type(attachment.type);
    }

    if (attachment.url) {
      return res.status(400).json({ message: 'Это вложение является ссылкой. Откройте его как ссылку.' });
    }

    if (attachment.content) {
      const legacyFile = parseLegacyDataUrl(attachment.content);
      if (!legacyFile) {
        return res.status(404).json({ message: 'Фото заявки на расходники повреждено.' });
      }
      if (!attachment.type) {
        res.type(legacyFile.mimeType);
      }
      return res.send(legacyFile.buffer);
    }

    const absolutePath = resolveOrderAttachmentAbsolutePath(attachment.relativePath);
    if (!absolutePath || !fs.existsSync(absolutePath)) {
      return res.status(404).json({ message: 'Фото заявки на расходники не найдено на диске.' });
    }
    return res.sendFile(absolutePath);
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message || 'Не удалось открыть фото заявки на расходники.' });
  }
});

router.delete('/orders/:id/comments/:role', requireWriteAccess, (req, res) => {
  try {
    const itemId = String(req.query?.itemId || '').trim();
    const role = String(req.params.role || '').trim();
    if (!role) {
      return res.status(400).json({ message: 'Role is required' });
    }
    const comments = itemId
      ? OrderStore.deleteComment(req.params.id, itemId, role)
      : OrderStore.deleteComment(req.params.id, role);
    if (comments === null) return res.status(404).json({ message: 'Order not found' });
    if (comments === false) return res.status(404).json({ message: 'Comment not found' });
    const order = OrderStore.findById(req.params.id);
    const item = OrderStore.getOrderItem(order, itemId);
    addActivityLog({
      action: 'order.comment.delete',
      entityType: 'order',
      entityId: req.params.id,
      entityName: item?.name || order?.name || '',
      actor: getRequestActor(req, { label: 'Сотрудник' }),
      message: `Комментарий по роли "${role}" удален.`,
      details: { role, itemId: item?.itemId || '' },
    });
    res.json(comments);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

router.post('/orders', requireManagerAccess(), async (req, res) => {
  try {
    const {
      orderNumber,
      customer,
      customerId,
      name,
      quantity,
      material,
      notes,
      orderDate,
      startDate,
      endDate,
    } = sanitizeOrderInput(req.body || {});
    const items = sanitizeOrderItemsPayload(req.body?.items, req) || [];
    const order = OrderStore.create({
      orderNumber,
      customer,
      customerId,
      orderDate: orderDate || new Date().toISOString().split('T')[0],
      startDate,
      endDate,
      items,
    });
    addActivityLog({
      action: 'order.create',
      entityType: 'order',
      entityId: order._id,
      entityName: OrderStore.getOrderPrimaryName(order) || '',
      actor: getRequestActor(req),
      message: 'Создан новый заказ.',
      details: {
        orderNumber: order.orderNumber || '',
        customer: order.customer || '',
        items: (order.items || []).length,
      },
    });
    notifyOrderCreated(order).catch(() => {});
    notifyCustomerOrderCreated(order).catch(() => {});
    ensureOrderSupergroupTopic(order, { sendStarterMessage: true }).catch((error) => {
      addTelegramDiagnosticLog('telegram-supergroup', 'topic.create.failed', {
        orderId: order._id,
        orderNumber: order.orderNumber || '',
        message: error.message || 'Не удалось создать topic для заказа.',
      });
      console.error('Telegram supergroup topic creation error:', error.message);
    });
    res.status(201).json(order);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

router.post('/orders/:id/telegram-topic/ensure', requireManagerAccess(), async (req, res) => {
  const order = OrderStore.findById(req.params.id);
  if (!order) {
    return res.status(404).json({ message: 'Заказ не найден.' });
  }

  try {
    const result = await ensureOrderSupergroupTopic(order, {
      sendStarterMessage: true,
      requireEnabled: false,
    });
    if (!result?.ok) {
      const reason = String(result?.reason || '').trim();
      const message = reason === 'SUPERGROUP_CHAT_ID_NOT_CONFIGURED'
        ? 'Не указан chat id супергруппы Telegram в настройках.'
        : reason === 'SUPERGROUP_BRIDGE_DISABLED'
          ? 'Мост супергруппы Telegram выключен в настройках.'
        : reason === 'BOT_TOKEN_NOT_CONFIGURED'
          ? 'Токен Telegram-бота не настроен.'
          : 'Не удалось подготовить topic для заказа.';
      return res.status(400).json({ message, reason });
    }

    addActivityLog({
      action: result.created ? 'order.telegram-topic.create' : 'order.telegram-topic.ensure',
      entityType: 'order',
      entityId: result.order._id,
      entityName: OrderStore.getOrderPrimaryName(result.order) || '',
      actor: getRequestActor(req),
      message: result.created
        ? 'Для заказа создан topic в супергруппе Telegram.'
        : 'Проверена привязка topic в супергруппе Telegram.',
      details: {
        orderNumber: result.order.orderNumber || '',
        topicChatId: result.topic?.chatId || '',
        topicThreadId: result.topic?.messageThreadId || 0,
        topicTitle: result.topic?.title || '',
      },
    });

    return res.json({
      ok: true,
      created: Boolean(result.created),
      message: result.created
        ? 'Topic для заказа создан в супергруппе Telegram.'
        : 'Topic для заказа уже подключен.',
      order: result.order,
      topic: result.topic,
    });
  } catch (error) {
    addTelegramDiagnosticLog('telegram-supergroup', 'topic.ensure.failed', {
      orderId: order._id,
      orderNumber: order.orderNumber || '',
      message: error.message || 'Не удалось подготовить topic для заказа.',
    });
    return res.status(400).json({ message: error.message || 'Не удалось подготовить topic для заказа.' });
  }
});

router.put('/orders/:id', requireManagerAccess(), (req, res) => {
  try {
    const updates = sanitizeOrderInput(req.body || {}, { partial: true });
    const previousOrder = OrderStore.findById(req.params.id);
    if (!previousOrder) return res.status(404).json({ message: 'Order not found' });
    const items = sanitizeOrderItemsPayload(req.body?.items, req, previousOrder.items);
    const previousItems = { items: previousOrder.items };
    const previousCustomerId = String(previousOrder.customerId || '').trim();
    const nextOrder = OrderStore.update(req.params.id, {
      ...updates,
      ...(items ? { items } : {}),
    });
    if (updates.customerId !== undefined && previousCustomerId !== String(nextOrder?.customerId || '').trim()) {
      CustomerTelegramAccessStore.revokeByOrderId(req.params.id);
    }
    addActivityLog({
      action: 'order.update',
      entityType: 'order',
      entityId: req.params.id,
      entityName: OrderStore.getOrderPrimaryName(nextOrder) || '',
      actor: getRequestActor(req),
      message: 'Заказ обновлен.',
      details: {
        changedFields: Object.keys({ ...updates, ...(items ? { items: true } : {}) }),
        orderNumber: nextOrder?.orderNumber || '',
        notesChanged: OrderStore.getOrderPrimaryNotes(previousOrder) !== OrderStore.getOrderPrimaryNotes(nextOrder),
      },
    });

    let notifyText = '';
    const supplyNotifySource = String(req.body?._supplyNotifySource || '').trim().toLowerCase();
    const supplyNotifyItemId = String(req.body?._supplyNotifyItemId || '').trim();
    if (supplyNotifySource && supplyNotifyItemId && Array.isArray(req.body?.items)) {
      const displayOrderNumber = String(req.body?.orderNumber || nextOrder?.orderNumber || previousOrder?.orderNumber || '').trim();
      const displayCustomer = String(req.body?.customer || nextOrder?.customer || previousOrder?.customer || '').trim();
      notifyText = buildSupplyNotifyFromIncomingPayload(
        displayOrderNumber,
        displayCustomer,
        req.body.items,
        { notifySource: supplyNotifySource, notifyItemId: supplyNotifyItemId }
      );
    }

    const addedDiff = items ? diffOrderItemsAddedMaterialData(previousItems, nextOrder) : [];
    if (!notifyText && items) {
      notifyText = buildMaterialRequestWatchersManagerUpdateText(nextOrder, addedDiff);
      if (!notifyText && hasMaterialRequestChangesBetweenOrders(previousOrder, nextOrder)) {
        notifyText = [
          'Обновление заявок на закупку (админка):',
          `Заказ: ${nextOrder.orderNumber || 'не указан'}`,
          `Заказчик: ${nextOrder.customer || 'не указан'}`,
          'Состав комплектации или заявок на расходники был изменен.',
        ].join('\n');
      }
    }

    if (notifyText) {
      const requestKeys = addedDiff.flatMap(change => [
        ...change.addedPackage.map(entry => supplyRequestKey('package', nextOrder._id, change.itemId, entry.id)),
        ...change.addedMaterial.map(entry => supplyRequestKey('material', nextOrder._id, change.itemId, entry.id)),
      ]);
      notifyMaterialRequestWatchers(notifyText, {
        supplyRequestKey: requestKeys.length === 1 ? requestKeys[0] : '',
      }).catch(() => {});
    }

    res.json(nextOrder);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

router.patch('/orders/:id/items', requireManagerAccess(), (req, res) => {
  try {
    const { items, removedItemIds = [] } = req.body || {};
    if (!Array.isArray(items) || !Array.isArray(removedItemIds)) {
      fail('Передайте списки изменённых и удалённых изделий.');
    }
    if (removedItemIds.some((itemId) => typeof itemId !== 'string' || !itemId.trim() || itemId.length > 80)) {
      fail('Некорректный идентификатор удаляемого изделия.');
    }
    const itemIds = new Set(removedItemIds.map((itemId) => itemId.trim()));
    const removedIds = [...itemIds];
    const changes = items.map((item) => {
      const validated = sanitizeOrderItemInput(item || {}, { partial: true });
      const itemId = validated.itemId || '';
      const newItemId = String(item?.newItemId || '').trim();
      if (itemId ? newItemId : !/^room-item-[0-9a-f]{32}$/.test(newItemId)) {
        fail('Некорректный идентификатор изделия.');
      }
      if (!itemId && !validated.room && !validated.roomNumber) fail('Укажите помещение или его номер.');
      if ((!itemId || validated.name !== undefined) && !validated.name) fail('Укажите наименование изделия.');
      if ((!itemId || validated.quantity !== undefined) && !validated.quantity) fail('Укажите количество изделий.');
      const key = itemId || newItemId;
      if (itemIds.has(key)) fail('Изделие передано несколько раз.');
      itemIds.add(key);
      const fields = {};
      for (const field of ['room', 'roomNumber', 'name', 'quantity', 'material', 'deliveryDate', 'notes']) {
        if (validated[field] !== undefined) fields[field] = validated[field] ?? '';
      }
      return { itemId, newItemId, ...fields };
    });

    const result = OrderStore.updateRoomItems(req.params.id, changes, removedIds);
    if (!result) return res.status(404).json({ message: 'Заказ не найден.' });
    const { order, changed } = result;
    if (changed) {
      addActivityLog({
        action: 'order.update',
        entityType: 'order',
        entityId: order._id,
        entityName: OrderStore.getOrderPrimaryName(order) || '',
        actor: getRequestActor(req),
        message: 'Помещения или изделия заказа обновлены.',
        details: { orderNumber: order.orderNumber || '', changedFields: ['items'] },
      });
    }
    res.json(order);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message });
  }
});

router.post('/orders/:id/archive', requireManagerAccess(), (req, res) => {
  try {
    const archiveResult = OrderStore.archive(req.params.id, {
      role: req.auth?.role || 'manager',
      name: '',
    });
    if (!archiveResult) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (archiveResult.status !== 'archived') {
      return res.status(400).json({
        message: archiveResult.message || 'Не удалось перенести заказ в архив.',
      });
    }

    addActivityLog({
      action: 'order.archive',
      entityType: 'order',
      entityId: req.params.id,
      entityName: OrderStore.getOrderPrimaryName(archiveResult.order) || '',
      actor: getRequestActor(req),
      message: 'Заказ перенесен в архив.',
      details: {
        orderNumber: archiveResult.order?.orderNumber || '',
        archivedAt: archiveResult.order?.archivedAt || '',
      },
    });
    notifyCustomerOrderArchived(archiveResult.order).catch(() => {});

    res.json({
      ok: true,
      order: archiveResult.order,
    });
  } catch (error) {
    res.status(error.status || 400).json({
      message: error.message || 'Не удалось перенести заказ в архив.',
    });
  }
});

router.post('/orders/:id/restore', requireManagerAccess(), (req, res) => {
  try {
    const restoreResult = OrderStore.restore(req.params.id);
    if (!restoreResult) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (restoreResult.status !== 'restored') {
      return res.status(400).json({
        message: restoreResult.message || 'Не удалось вернуть заказ в работу.',
      });
    }

    addActivityLog({
      action: 'order.restore',
      entityType: 'order',
      entityId: req.params.id,
      entityName: OrderStore.getOrderPrimaryName(restoreResult.order) || '',
      actor: getRequestActor(req),
      message: 'Заказ возвращен в работу.',
      details: {
        orderNumber: restoreResult.order?.orderNumber || '',
      },
    });
    notifyCustomerOrderRestored(restoreResult.order).catch(() => {});

    res.json({
      ok: true,
      order: restoreResult.order,
    });
  } catch (error) {
    res.status(error.status || 400).json({
      message: error.message || 'Не удалось вернуть заказ в работу.',
    });
  }
});

router.get('/orders/:id/items/:itemId/attachments/:attachmentId/file', requireWriteAccess, (req, res) => {
  try {
    const attachmentScope = getAttachmentScope(req);
    const attachmentScopeLabel = getAttachmentScopeLabel(attachmentScope);
    const attachment = OrderStore.getAttachment(req.params.id, req.params.itemId, req.params.attachmentId, { scope: attachmentScope });
    if (attachment === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (attachment === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (attachment === false) {
      return res.status(404).json({ message: `Файл ${attachmentScopeLabel} не найден.` });
    }

    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || 'attachment')}`);
    if (attachment.type) {
      res.type(attachment.type);
    }

    if (attachment.url) {
      return res.status(400).json({ message: 'Это вложение является ссылкой. Откройте его как ссылку.' });
    }

    if (attachment.content) {
      const legacyFile = parseLegacyDataUrl(attachment.content);
      if (!legacyFile) {
        return res.status(404).json({ message: `Файл ${attachmentScopeLabel} поврежден.` });
      }
      if (!attachment.type) {
        res.type(legacyFile.mimeType);
      }
      return res.send(legacyFile.buffer);
    }

    const absolutePath = resolveOrderAttachmentAbsolutePath(attachment.relativePath);
    if (!absolutePath || !fs.existsSync(absolutePath)) {
      return res.status(404).json({ message: `Файл ${attachmentScopeLabel} не найден на диске.` });
    }
    return res.sendFile(absolutePath);
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message || 'Не удалось открыть вложение.' });
  }
});

router.get('/orders/:id/items/:itemId/attachments/:attachmentId/telegram-file', (req, res) => {
  try {
    const token = String(SettingsStore.get().telegramBotToken || '').trim();
    if (!token) {
      return res.status(400).json({ message: 'Токен Telegram-бота не настроен.' });
    }

    const attachmentScope = getAttachmentScope(req);
    const context = {
      route: 'telegram-attachment-file',
      orderId: String(req.params.id || ''),
      itemId: String(req.params.itemId || '').trim(),
      attachmentId: String(req.params.attachmentId || '').trim(),
      scope: attachmentScope,
    };
    const employee = resolveTelegramEmployee(token, {
      sessionToken: String(req.query?.sessionToken || '').trim(),
    }, context);
    if (!employee) {
      return res.status(403).json({ message: 'Сотрудник Telegram не найден или не авторизован.' });
    }

    const attachmentScopeLabel = getAttachmentScopeLabel(attachmentScope);
    const attachment = OrderStore.getAttachment(req.params.id, req.params.itemId, req.params.attachmentId, { scope: attachmentScope });
    if (attachment === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (attachment === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (attachment === false) {
      return res.status(404).json({ message: `Файл ${attachmentScopeLabel} не найден.` });
    }

    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || 'attachment')}`);
    if (attachment.type) {
      res.type(attachment.type);
    }

    if (attachment.url) {
      return res.status(400).json({ message: 'Это вложение является ссылкой. Откройте его как ссылку.' });
    }

    if (attachment.content) {
      const legacyFile = parseLegacyDataUrl(attachment.content);
      if (!legacyFile) {
        return res.status(404).json({ message: `Файл ${attachmentScopeLabel} поврежден.` });
      }
      if (!attachment.type) {
        res.type(legacyFile.mimeType);
      }
      return res.send(legacyFile.buffer);
    }

    const absolutePath = resolveOrderAttachmentAbsolutePath(attachment.relativePath);
    if (!absolutePath || !fs.existsSync(absolutePath)) {
      return res.status(404).json({ message: `Файл ${attachmentScopeLabel} не найден на диске.` });
    }
    return res.sendFile(absolutePath);
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message || 'Не удалось открыть вложение.' });
  }
});

router.post('/orders/:id/items/:itemId/attachments', requireManagerAccess(), (req, res) => {
  uploadOrderAttachment.single('file')(req, res, (uploadError) => {
    try {
      const attachmentScope = getAttachmentScope(req);
      const attachmentScopeLabel = getAttachmentScopeLabel(attachmentScope);
      if (uploadError) {
        throw uploadError;
      }
      if (!req.file) {
        fail('Выберите файл для загрузки.');
      }

      const normalizedFileName = normalizeUploadedFileName(req.file.originalname || '');
      const relativePath = path.relative(ORDER_ATTACHMENTS_ROOT, req.file.path).replace(/\\/g, '/');
      const overwriteRequested = ['1', 'true', 'yes'].includes(String(req.query?.overwrite || req.body?.overwrite || '').trim().toLowerCase());
      const attachment = sanitizeOrderAttachmentInput({
        name: normalizedFileName,
        type: req.file.mimetype || 'application/octet-stream',
        size: req.file.size,
        storedName: req.file.filename,
        relativePath,
        uploadedAt: new Date().toISOString(),
      });
      const attachmentResult = OrderStore.saveAttachment(req.params.id, req.params.itemId, attachment, {
        overwrite: overwriteRequested,
        scope: attachmentScope,
      });
      if (attachmentResult.status === 'order_not_found') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Заказ не найден.' });
      }
      if (attachmentResult.status === 'item_not_found') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(404).json({ message: 'Изделие заказа не найдено.' });
      }
      if (attachmentResult.status === 'invalid') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(400).json({ message: `Не удалось сохранить файл ${attachmentScopeLabel}.` });
      }
      if (attachmentResult.status === 'conflict') {
        deleteStoredAttachmentFile({ relativePath });
        return res.status(409).json({
          message: `Файл "${normalizedFileName}" уже загружен в разделе ${attachmentScopeLabel}. Подтвердите перезапись.`,
          code: 'ATTACHMENT_NAME_EXISTS',
          existingAttachment: attachmentResult.existingAttachment || null,
        });
      }

      if (attachmentResult.status === 'overwritten' && attachmentResult.replacedAttachment) {
        deleteStoredAttachmentFile(attachmentResult.replacedAttachment);
      }

      const savedAttachment = attachmentResult.attachment;

      addActivityLog({
        action: attachmentResult.status === 'overwritten' ? 'order.attachment.overwrite' : 'order.attachment.create',
        entityType: 'order',
        entityId: req.params.id,
        entityName: savedAttachment?.name || attachment.name || '',
        actor: getRequestActor(req),
        message: attachmentResult.status === 'overwritten'
          ? `Файл ${attachmentScopeLabel} перезаписан.`
          : `Файл ${attachmentScopeLabel} загружен.`,
        details: {
          itemId: req.params.itemId || '',
          attachmentId: savedAttachment?.attachmentId || '',
          fileName: savedAttachment?.name || '',
          size: savedAttachment?.size || 0,
          type: savedAttachment?.type || '',
          overwritten: attachmentResult.status === 'overwritten',
          scope: attachmentScope,
        },
      });

      res.status(attachmentResult.status === 'overwritten' ? 200 : 201).json({
        ...savedAttachment,
        overwritten: attachmentResult.status === 'overwritten',
      });
    } catch (error) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        fs.unlinkSync(req.file.path);
      }
      const isMulterLimit = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE';
      res.status(error.status || (isMulterLimit ? 400 : 500)).json({
        message: isMulterLimit
          ? `Размер файла не должен превышать ${Math.round(ORDER_ATTACHMENT_FILE_SIZE_LIMIT / (1024 * 1024))} МБ.`
          : (error.message || 'Не удалось сохранить вложение.'),
      });
    }
  });
});

router.post('/orders/:id/items/:itemId/attachments/link', requireManagerAccess(), (req, res) => {
  try {
    const attachmentScope = getAttachmentScope(req);
    const attachmentScopeLabel = getAttachmentScopeLabel(attachmentScope);
    const overwriteRequested = ['1', 'true', 'yes'].includes(String(req.query?.overwrite || req.body?.overwrite || '').trim().toLowerCase());
    const attachment = sanitizeOrderAttachmentInput({
      name: req.body?.name,
      type: 'text/uri-list',
      uploadedAt: new Date().toISOString(),
      url: req.body?.url,
    });
    const attachmentResult = OrderStore.saveAttachment(req.params.id, req.params.itemId, attachment, {
      overwrite: overwriteRequested,
      scope: attachmentScope,
    });
    if (attachmentResult.status === 'order_not_found') {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (attachmentResult.status === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (attachmentResult.status === 'invalid') {
      return res.status(400).json({ message: `Не удалось сохранить ссылку ${attachmentScopeLabel}.` });
    }
    if (attachmentResult.status === 'conflict') {
      return res.status(409).json({
        message: `Вложение "${attachment.name}" уже загружено в разделе ${attachmentScopeLabel}. Подтвердите перезапись.`,
        code: 'ATTACHMENT_NAME_EXISTS',
        existingAttachment: attachmentResult.existingAttachment || null,
      });
    }

    const savedAttachment = attachmentResult.attachment;
    addActivityLog({
      action: attachmentResult.status === 'overwritten' ? 'order.attachment.overwrite' : 'order.attachment.create',
      entityType: 'order',
      entityId: req.params.id,
      entityName: savedAttachment?.name || attachment.name || '',
      actor: getRequestActor(req),
      message: attachmentResult.status === 'overwritten'
        ? `Ссылка ${attachmentScopeLabel} перезаписана.`
        : `Ссылка ${attachmentScopeLabel} добавлена.`,
      details: {
        itemId: req.params.itemId || '',
        attachmentId: savedAttachment?.attachmentId || '',
        fileName: savedAttachment?.name || '',
        url: savedAttachment?.url || '',
        overwritten: attachmentResult.status === 'overwritten',
        scope: attachmentScope,
      },
    });

    res.status(attachmentResult.status === 'overwritten' ? 200 : 201).json({
      ...savedAttachment,
      overwritten: attachmentResult.status === 'overwritten',
    });
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message || 'Не удалось сохранить ссылку.' });
  }
});

router.delete('/orders/:id/items/:itemId/attachments/:attachmentId', requireManagerAccess(), (req, res) => {
  try {
    const attachmentScope = getAttachmentScope(req);
    const attachmentScopeLabel = getAttachmentScopeLabel(attachmentScope);
    const deletedAttachment = OrderStore.deleteAttachment(req.params.id, req.params.itemId, req.params.attachmentId, { scope: attachmentScope });
    if (deletedAttachment === null) {
      return res.status(404).json({ message: 'Заказ не найден.' });
    }
    if (deletedAttachment === 'item_not_found') {
      return res.status(404).json({ message: 'Изделие заказа не найдено.' });
    }
    if (deletedAttachment === false) {
      return res.status(404).json({ message: `Файл ${attachmentScopeLabel} не найден.` });
    }

    deleteStoredAttachmentFile(deletedAttachment);

    addActivityLog({
      action: 'order.attachment.delete',
      entityType: 'order',
      entityId: req.params.id,
      entityName: deletedAttachment.name || req.params.attachmentId,
      actor: getRequestActor(req),
      message: `Файл ${attachmentScopeLabel} удален.`,
      details: {
        itemId: req.params.itemId || '',
        attachmentId: deletedAttachment.attachmentId,
        fileName: deletedAttachment.name,
        scope: attachmentScope,
      },
    });

    res.json({ ok: true });
  } catch (error) {
    res.status(error.status || 400).json({ message: error.message || 'Не удалось удалить вложение.' });
  }
});

router.delete('/orders/:id', requireManagerAccess(), (req, res) => {
  try {
    const db = require('../stores/store');
    const data = db.load();
    const idx = data.orders.findIndex(o => o._id === req.params.id);
    if (idx === -1) return res.status(404).json({ message: 'Order not found' });
    const deletedOrder = data.orders[idx];
    for (const item of deletedOrder.items || []) {
      for (const attachment of item.attachments || []) {
        deleteStoredAttachmentFile(attachment);
      }
    }
    data.orders.splice(idx, 1);
    db.save();
    CustomerTelegramAccessStore.revokeByOrderId(req.params.id);
    addActivityLog({
      action: 'order.delete',
      entityType: 'order',
      entityId: req.params.id,
      entityName: OrderStore.getOrderPrimaryName(deletedOrder) || '',
      actor: getRequestActor(req),
      message: 'Заказ удален.',
      details: {
        orderNumber: deletedOrder?.orderNumber || '',
        customer: deletedOrder?.customer || '',
      },
    });
    res.json({ message: 'Deleted' });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
});

router.get('/orders/:id/items/:itemId/qrcode', async (req, res) => {
  try {
    const order = OrderStore.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    const item = OrderStore.getOrderItem(order, req.params.itemId);
    if (!item) return res.status(404).json({ message: 'Order item not found' });
    const publicBaseUrl = SettingsStore.get().publicBaseUrl;
    const url = new URL(`/order/${order._id}/item/${item.itemId}`, publicBaseUrl).toString();
    const png = await QRCode.toBuffer(url, { width: 400, margin: 2 });
    res.type('image/png').send(png);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

router.get('/orders/:id/qrcode', async (req, res) => {
  try {
    const order = OrderStore.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    const item = OrderStore.getOrderItem(order);
    if (!item) return res.status(404).json({ message: 'Order item not found' });
    const publicBaseUrl = SettingsStore.get().publicBaseUrl;
    const url = new URL(`/order/${order._id}/item/${item.itemId}`, publicBaseUrl).toString();
    const png = await QRCode.toBuffer(url, { width: 400, margin: 2 });
    res.type('image/png').send(png);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
});

module.exports = router;
