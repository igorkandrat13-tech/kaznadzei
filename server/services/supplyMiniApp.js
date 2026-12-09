const EmployeeStore = require('../stores/employeeStore');
const OrderStore = require('../stores/orderStore');
const SettingsStore = require('../stores/settingsStore');
const { WorkshopRequestStore } = require('../stores/workshopRequestStore');

const SUPPLY_MINI_APP_PATH = '/telegram-supply';

function getSupplyMiniAppToken(settings = SettingsStore.get()) {
  const token = String(settings.telegramSupplyBotToken || '').trim();
  return token !== String(settings.telegramBotToken || '').trim() ? token : '';
}

function getSupplyMiniAppUrl(requestKey, settings = SettingsStore.get()) {
  if (!getSupplyMiniAppToken(settings)) return '';
  try {
    const url = new URL(SUPPLY_MINI_APP_PATH, settings.publicBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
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

function getSupplyRequests() {
  const workshop = WorkshopRequestStore.findAll({ assignMissingNumbers: false }).map(request => ({
    key: supplyRequestKey('workshop', request._id),
    source: 'workshop',
    number: request.requestNumber,
    title: request.text,
    status: request.status,
    author: request.employeeName,
    createdAt: request.createdAt,
    attachments: request.attachments,
  }));
  const orderRequests = OrderStore.getSupplyRequestEntries().filter(({ entry }) => entry?.name).map(context => {
    const { entry, kind, orderId, orderNumber, itemNumber, itemId, orderCreatedAt } = context;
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
      orderNumber,
      itemNumber,
      attachments: Array.isArray(entry.attachments) ? entry.attachments : [],
    };
  });
  return [...workshop, ...orderRequests].filter(request => request.key).sort((left, right) => (
    (Date.parse(right.createdAt) || 0) - (Date.parse(left.createdAt) || 0)
    || right.number - left.number
  ));
}

module.exports = {
  SUPPLY_MINI_APP_PATH,
  canOpenSupplyMiniApp,
  getSupplyMiniAppToken,
  getSupplyMiniAppUrl,
  getSupplyRequests,
  supplyRequestKey,
};
