const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const EmployeeStore = require('../stores/employeeStore');
const OrderStore = require('../stores/orderStore');
const SettingsStore = require('../stores/settingsStore');
const { WorkshopRequestStore } = require('../stores/workshopRequestStore');
const { load, save } = require('../stores/store');

const SUPPLY_MINI_APP_PATH = '/telegram-supply';
const SUPPLY_MENU_LABEL = 'Список заявок';

const appFiles = path.join(__dirname, '..', 'telegram-supply');
const assets = new Map();
let html = fs.readFileSync(path.join(appFiles, 'index.html'), 'utf8');
for (const name of ['mini-app.css', 'mini-app.js']) {
  const contents = fs.readFileSync(path.join(appFiles, name));
  const revision = createHash('sha256').update(contents).digest('hex').slice(0, 16);
  assets.set(name, { contents, revision });
  html = html.replaceAll(
    SUPPLY_MINI_APP_PATH + '/' + name,
    SUPPLY_MINI_APP_PATH + '/assets/' + revision + '/' + name
  );
}
const supplyMiniAppPage = { html, assets, revision: createHash('sha256').update(html).digest('hex').slice(0, 16) };

function getSupplyMiniAppToken(settings = SettingsStore.get()) {
  const token = String(settings.telegramSupplyBotToken || '').trim();
  return token !== String(settings.telegramBotToken || '').trim() ? token : '';
}

function getSupplyMiniAppUrl(requestKey, settings = SettingsStore.get()) {
  if (!getSupplyMiniAppToken(settings)) return '';
  try {
    const url = new URL(SUPPLY_MINI_APP_PATH, settings.publicBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    url.searchParams.set('v', supplyMiniAppPage.revision);
    if (requestKey) url.searchParams.set('request', requestKey);
    return url.toString();
  } catch {
    return '';
  }
}

function canOpenSupplyMiniApp(employee, chatId, settings = SettingsStore.get()) {
  return Boolean(employee
    && /^[1-9]\d*$/.test(String(chatId))
    && String(employee.telegramUserId) === String(chatId)
    && String(employee.telegramChatId) === String(chatId)
    && EmployeeStore.employeeHasBotKind(employee, 'supply')
    && settings.telegramRequestNotificationEmployeeIds.includes(String(employee._id)));
}

function supplyRequestKey(source, ...ids) {
  if (ids.some(id => !id)) return '';
  return [source, ...ids].map(id => encodeURIComponent(id)).join(':');
}

function workshopRequest(request) {
  return {
    key: supplyRequestKey('workshop', request._id),
    source: 'workshop',
    number: request.requestNumber,
    title: request.text,
    status: request.status,
    author: request.employeeName,
    createdAt: request.createdAt,
    completedAt: request.resolvedAt,
    attachments: request.attachments,
  };
}

function orderRequest({ entry, kind, orderId, orderNumber, itemNumber, itemId, orderCreatedAt }) {
  const title = kind === 'material' ? OrderStore.getMaterialRequestItemDisplayName(entry) : entry.name;
  return {
    key: supplyRequestKey(kind, orderId, itemId, entry.id || entry.packageItemId),
    source: kind,
    number: Number(entry.requestNumber) || 0,
    title,
    description: entry.comment !== title ? entry.comment : '',
    status: entry.isCompleted ? 'completed' : 'open',
    author: entry.createdBy?.employeeName,
    createdAt: entry.createdAt || orderCreatedAt,
    completedAt: entry.completedAt,
    orderNumber,
    itemNumber,
    attachments: Array.isArray(entry.attachments) ? entry.attachments : [],
  };
}

function getCompletionComment(request) {
  const comment = load().supplyCompletionComments[request.key];
  return request.status === 'completed' && comment?.completedAt === request.completedAt ? comment?.text || '' : '';
}

function getSupplyRequests() {
  const workshop = WorkshopRequestStore.findAll({ assignMissingNumbers: false }).map(workshopRequest);
  const orderRequests = OrderStore.getSupplyRequestEntries().filter(({ entry }) => entry?.name).map(orderRequest);
  return [...workshop, ...orderRequests].filter(request => request.key).map(request => ({
    ...request,
    completionComment: getCompletionComment(request),
  })).sort((left, right) => (
    (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0)
    || right.number - left.number
  ));
}

function completeSupplyRequest(key, actor, comment) {
  let parts;
  try {
    parts = key.split(':').map(decodeURIComponent);
  } catch {
    return null;
  }
  const [kind, orderOrRequestId, itemId, entryId] = parts;
  if (supplyRequestKey(kind, ...parts.slice(1)) !== key) return null;
  let request;
  let authorEmployeeId;
  let authorChatId;
  if (kind === 'workshop' && parts.length === 2) {
    const existing = WorkshopRequestStore.findById(orderOrRequestId, { assignMissingNumbers: false });
    if (!existing) return null;
    if (existing.status === 'completed') {
      return { changed: false, completionComment: getCompletionComment(workshopRequest(existing)) };
    }
    request = workshopRequest(WorkshopRequestStore.updateStatus(orderOrRequestId, 'completed', actor));
    authorEmployeeId = existing.employeeId;
    authorChatId = existing.telegramChatId;
  } else if ((kind === 'material' || kind === 'package') && parts.length === 4) {
    const context = OrderStore.getSupplyRequestEntries().find(row => (
      row.kind === kind && row.orderId === orderOrRequestId && row.itemId === itemId
      && row.entry?.name && (row.entry.id || row.entry.packageItemId) === entryId
    ));
    if (!context) return null;
    if (context.entry.isCompleted) {
      return { changed: false, completionComment: getCompletionComment(orderRequest(context)) };
    }
    const update = kind === 'material' ? OrderStore.toggleMaterialRequestItem : OrderStore.togglePackageItem;
    const order = update(orderOrRequestId, itemId, entryId, actor, { completeOnly: true });
    const field = kind === 'material' ? 'materialRequestItems' : 'packageItems';
    const entry = OrderStore.getOrderItem(order, itemId)?.[field]?.find(item => item.id === entryId);
    if (!entry?.isCompleted) return null;
    request = orderRequest({ ...context, entry });
    authorEmployeeId = context.entry.createdBy?.employeeId;
  } else {
    return null;
  }

  const comments = load().supplyCompletionComments;
  if (comment) comments[key] = { completedAt: request.completedAt, text: comment };
  else delete comments[key];
  save();
  return { changed: true, request, completionComment: comment, authorEmployeeId, authorChatId };
}

module.exports = {
  SUPPLY_MINI_APP_PATH,
  SUPPLY_MENU_LABEL,
  canOpenSupplyMiniApp,
  completeSupplyRequest,
  getSupplyMiniAppToken,
  getSupplyMiniAppUrl,
  getSupplyRequests,
  supplyMiniAppPage,
  supplyRequestKey,
};
