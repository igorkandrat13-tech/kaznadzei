const { load, save, id } = require('./store');
const SettingsStore = require('./settingsStore');
const ProcessStepStore = require('./processStepStore');
const RoleStore = require('./roleStore');
const EmployeeStore = require('./employeeStore');
const { canAccessRole } = require('../services/appAuth');

function normalizeMaterialRequestNumber(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isInteger(numeric)) {
    return 0;
  }
  return numeric;
}

function takeNextMaterialRequestNumber() {
  const db = load();
  if (!db.settings || typeof db.settings !== 'object') {
    db.settings = {};
  }
  const currentMax = Math.max(
    ...(Array.isArray(db.orders) ? db.orders : []).flatMap((order) => {
      const items = Array.isArray(order?.items) ? order.items : [];
      return items.flatMap((item) => {
        const packageNumbers = (Array.isArray(item?.packageItems) ? item.packageItems : [])
          .map((entry) => normalizeMaterialRequestNumber(entry?.requestNumber));
        const materialNumbers = (Array.isArray(item?.materialRequestItems) ? item.materialRequestItems : [])
          .map((entry) => normalizeMaterialRequestNumber(entry?.requestNumber));
        return [...packageNumbers, ...materialNumbers];
      });
    }),
    normalizeMaterialRequestNumber(db?.settings?.materialRequestCounter),
    0,
  );
  const next = currentMax + 1;
  db.settings.materialRequestCounter = next;
  save();
  return next;
}

function collectOrderItemMaterialEntries(db) {
  const orders = Array.isArray(db?.orders) ? db.orders : [];
  const entries = [];
  orders.forEach((order) => {
    const items = Array.isArray(order?.items) ? order.items : [];
    const orderCreatedAt = String(order?.createdAt || order?.updatedAt || '').trim();
    items.forEach((item, itemIndex) => {
      const itemNumber = String(item?.itemNumber || item?.orderItemNumber || itemIndex + 1).trim();
      const packageItems = Array.isArray(item?.packageItems) ? item.packageItems : [];
      packageItems.forEach((entry, entryIndex) => {
        entries.push({
          kind: 'package',
          orderId: String(order?._id || '').trim(),
          orderCreatedAt,
          orderNumber: String(order?.orderNumber || '').trim(),
          itemId: String(item?.itemId || item?._id || `${order?._id || ''}-item-${itemIndex}`).trim(),
          itemNumber,
          itemIndex,
          entryIndex,
          entry,
        });
      });
      const materialItems = Array.isArray(item?.materialRequestItems) ? item.materialRequestItems : [];
      materialItems.forEach((entry, entryIndex) => {
        entries.push({
          kind: 'material',
          orderId: String(order?._id || '').trim(),
          orderCreatedAt,
          orderNumber: String(order?.orderNumber || '').trim(),
          itemId: String(item?.itemId || item?._id || `${order?._id || ''}-item-${itemIndex}`).trim(),
          itemNumber,
          itemIndex,
          entryIndex,
          entry,
        });
      });
    });
  });
  return entries;
}

function compareMaterialEntriesForMigrationAsc(a, b) {
  const aCreated = String(a?.entry?.createdAt || a?.orderCreatedAt || '').trim();
  const bCreated = String(b?.entry?.createdAt || b?.orderCreatedAt || '').trim();
  if (aCreated && bCreated && aCreated !== bCreated) {
    return aCreated < bCreated ? -1 : 1;
  }
  if (aCreated !== bCreated) {
    return aCreated ? -1 : 1;
  }
  if (a.itemIndex !== b.itemIndex) return a.itemIndex - b.itemIndex;
  if (a.entryIndex !== b.entryIndex) return a.entryIndex - b.entryIndex;
  return 0;
}

function ensureMaterialRequestNumbers() {
  const db = load();
  if (!db) return;
  const entries = collectOrderItemMaterialEntries(db);
  const existingNumbers = new Set();
  entries.forEach(({ entry }) => {
    const number = normalizeMaterialRequestNumber(entry?.requestNumber);
    if (number > 0) existingNumbers.add(number);
  });
  const missingEntries = entries.filter(({ entry }) => normalizeMaterialRequestNumber(entry?.requestNumber) <= 0);
  if (missingEntries.length === 0) {
    if (!normalizeMaterialRequestNumber(db?.settings?.materialRequestCounter)) {
      const maxExisting = existingNumbers.size ? Math.max(...Array.from(existingNumbers)) : 0;
      db.settings = db.settings || {};
      if (!Number.isFinite(Number(db.settings.materialRequestCounter)) || Number(db.settings.materialRequestCounter) < maxExisting) {
        db.settings.materialRequestCounter = maxExisting;
        save();
      }
    }
    return;
  }
  missingEntries.sort(compareMaterialEntriesForMigrationAsc);
  let counter = normalizeMaterialRequestNumber(db?.settings?.materialRequestCounter);
  if (existingNumbers.size && counter <= Math.max(...Array.from(existingNumbers))) {
    counter = Math.max(...Array.from(existingNumbers));
  }
  let changed = false;
  missingEntries.forEach(({ orderId, itemId, kind, entryIndex, entry, itemIndex }) => {
    const order = db.orders.find((o) => String(o?._id || '').trim() === orderId);
    if (!order) return;
    const item = (Array.isArray(order.items) ? order.items : []).find((it) => {
      const id = String(it?.itemId || it?._id || `${order._id}-item-${itemIndex}`).trim();
      return id === itemId;
    });
    if (!item) return;
    const listField = kind === 'package' ? 'packageItems' : 'materialRequestItems';
    const list = Array.isArray(item[listField]) ? item[listField] : [];
    if (!list[entryIndex]) return;
    counter += 1;
    while (existingNumbers.has(counter)) counter += 1;
    const nextNumber = counter;
    list[entryIndex] = {
      ...(list[entryIndex] || {}),
      requestNumber: nextNumber,
    };
    existingNumbers.add(nextNumber);
    changed = true;
  });
  if (changed || !Number.isFinite(Number(db?.settings?.materialRequestCounter)) || Number(db.settings.materialRequestCounter) < counter) {
    db.settings = db.settings || {};
    db.settings.materialRequestCounter = counter;
    save();
  }
}

const MANUAL_STAGE_ORDER = ['unprocessed', 'brief', 'drafting', 'approved', 'kitting', 'stock', 'assembly', 'paint', 'postpaint', 'qc', 'logistics', 'ready'];
const MANUAL_STAGE_STATUS = {
  unprocessed: 'pending',
  ready: 'completed',
};
const ORDER_MANUFACTURING_EXCLUDED_COLUMN_KEYS = new Set([
  'orderNumber',
  'customer',
]);
const ORDER_MANUFACTURING_START_TRIGGER_COLUMN_KEY = 'room';
const ORDER_MANUFACTURING_REQUIRED_COLUMN_KEYS = [
  'room',
  'roomNumber',
  'itemNumber',
  'quantity',
  'name',
  'orderCard',
  'packageName',
  'notes',
  'deliveryDate',
  'carpenter',
  'materialRequests',
  'paint',
];
const LEGACY_ORDER_COLUMN_KEY_MAP = {
  photoLink: 'materialRequests',
};

function normalizeOrderColumnKey(columnKey = '') {
  const normalizedColumnKey = String(columnKey || '').trim();
  return LEGACY_ORDER_COLUMN_KEY_MAP[normalizedColumnKey] || normalizedColumnKey;
}

function compareSteps(a, b) {
  const roleOrder = RoleStore.findAll({ includeDeleted: true }).map(role => role.key);
  const aIndex = roleOrder.indexOf(a.role);
  const bIndex = roleOrder.indexOf(b.role);
  const roleDiff = (aIndex === -1 ? Number.MAX_SAFE_INTEGER : aIndex) - (bIndex === -1 ? Number.MAX_SAFE_INTEGER : bIndex);
  if (roleDiff !== 0) return roleDiff;
  return a.order - b.order;
}

function getEmployeeDisplayName(employee) {
  const fullName = String(employee?.fullName || '').trim();
  if (fullName) return fullName;

  const telegramName = [
    String(employee?.telegramFirstName || '').trim(),
    String(employee?.telegramLastName || '').trim(),
  ].filter(Boolean).join(' ').trim();
  if (telegramName) return telegramName;

  const username = String(employee?.telegramUsername || '').trim();
  if (username) {
    return username.startsWith('@') ? username : `@${username}`;
  }

  return '';
}

function resolveEmployeeByActorLabel(actorLabel = '') {
  const normalizedLabel = String(actorLabel || '').trim();
  if (!normalizedLabel) return null;

  return EmployeeStore.findAll().find((employee) => {
    const employeeId = String(employee?._id || '').trim();
    const fullName = String(employee?.fullName || '').trim();
    const displayName = getEmployeeDisplayName(employee);
    return employeeId === normalizedLabel || fullName === normalizedLabel || displayName === normalizedLabel;
  }) || null;
}

function normalizeStageActorMeta(actorLabel = '', options = {}) {
  const normalizedLabel = String(options?.actorLabel || actorLabel || '').trim();
  const normalizedEmployeeId = String(options?.actorEmployeeId || options?.employeeId || '').trim();
  const normalizedRole = String(options?.actorRole || options?.role || '').trim();
  const permissions = options?.actorPermissions && typeof options.actorPermissions === 'object'
    ? options.actorPermissions
    : null;
  const fullAccess = Boolean(options?.actorFullAccess || options?.fullAccess);
  const matchedEmployee = normalizedEmployeeId
    ? EmployeeStore.findById(normalizedEmployeeId)
    : resolveEmployeeByActorLabel(normalizedLabel);

  return {
    label: normalizedLabel || getEmployeeDisplayName(matchedEmployee) || '',
    employeeId: normalizedEmployeeId || String(matchedEmployee?._id || '').trim(),
    role: normalizedRole,
    fullAccess,
    permissions,
  };
}

function canBypassStageOwnership(actorMeta = {}, settings = {}) {
  if (Boolean(actorMeta?.fullAccess)) return true;
  if (canAccessRole(String(actorMeta?.role || '').trim(), 'admin')) return true;

  const bypassIds = new Set(
    (Array.isArray(settings?.stageOwnershipBypassEmployeeIds) ? settings.stageOwnershipBypassEmployeeIds : [])
      .map((item) => String(item || '').trim())
      .filter(Boolean),
  );
  return Boolean(String(actorMeta?.employeeId || '').trim() && bypassIds.has(String(actorMeta.employeeId || '').trim()));
}

function getManualStageOwnerDisplayName(mark = {}) {
  const ownerId = String(mark?.ownerId || '').trim();
  const ownerName = String(mark?.ownerName || mark?.updatedBy || '').trim();
  if (ownerName) return ownerName;
  if (!ownerId) return '';
  const matchedOwner = EmployeeStore.findById(ownerId);
  return getEmployeeDisplayName(matchedOwner) || ownerId;
}

function getStageEmployeeName(stage = {}) {
  const currentName = String(stage.employeeName || '').trim();
  if (currentName) return currentName;

  const employeeId = String(stage.employeeId || '').trim();
  if (!employeeId) return '';

  return getEmployeeDisplayName(EmployeeStore.findById(employeeId));
}

function compareNaturalTextAsc(leftValue = '', rightValue = '') {
  const left = String(leftValue || '').trim();
  const right = String(rightValue || '').trim();
  if (!left && !right) return 0;
  if (!left) return 1;
  if (!right) return -1;
  return left.localeCompare(right, 'ru', {
    numeric: true,
    sensitivity: 'base',
  });
}

function compareOrderItemsByRoomNumberAsc(leftItem = {}, rightItem = {}) {
  const roomNumberDiff = compareNaturalTextAsc(leftItem?.roomNumber, rightItem?.roomNumber);
  if (roomNumberDiff !== 0) return roomNumberDiff;

  const roomDiff = compareNaturalTextAsc(leftItem?.room, rightItem?.room);
  if (roomDiff !== 0) return roomDiff;

  const itemNumberDiff = compareNaturalTextAsc(leftItem?.itemNumber, rightItem?.itemNumber);
  if (itemNumberDiff !== 0) return itemNumberDiff;

  return compareNaturalTextAsc(leftItem?.name, rightItem?.name);
}

function sortOrderItemsByRoomNumber(items = []) {
  return (Array.isArray(items) ? items : []).slice().sort(compareOrderItemsByRoomNumberAsc);
}

function normalizeTelegramTopic(topic = {}) {
  if (!topic || typeof topic !== 'object' || Array.isArray(topic)) {
    return {
      chatId: '',
      messageThreadId: 0,
      title: '',
      createdAt: '',
      starterMessageId: 0,
    };
  }

  return {
    chatId: String(topic.chatId || '').trim(),
    messageThreadId: Number.isInteger(Number(topic.messageThreadId)) && Number(topic.messageThreadId) > 0
      ? Number(topic.messageThreadId)
      : 0,
    title: String(topic.title || '').trim(),
    createdAt: String(topic.createdAt || '').trim(),
    starterMessageId: Number.isInteger(Number(topic.starterMessageId)) && Number(topic.starterMessageId) > 0
      ? Number(topic.starterMessageId)
      : 0,
  };
}

function normalizeWorkerAssignments(source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};

  return Object.entries(source).reduce((acc, [role, assignment]) => {
    const roleKey = String(role || '').trim();
    if (!roleKey || !assignment || typeof assignment !== 'object') return acc;

    const employeeId = String(assignment.employeeId || assignment._id || '').trim();
    const employeeName = String(assignment.employeeName || assignment.fullName || assignment.name || '').trim();
    const scannedAt = assignment.scannedAt || assignment.startedAt || assignment.takenAt || null;
    if (!employeeId && !employeeName && !scannedAt) return acc;

    acc[roleKey] = {
      employeeId,
      employeeName,
      scannedAt,
    };
    return acc;
  }, {});
}

function getWorkerAssignmentsFromStages(stages = []) {
  if (!Array.isArray(stages) || stages.length === 0) return {};

  return stages.reduce((acc, stage) => {
    const role = String(stage?.role || '').trim();
    if (!role) return acc;

    const employeeId = String(stage?.employeeId || '').trim();
    const employeeName = getStageEmployeeName(stage);
    const scannedAt = stage?.startedAt || null;
    if (!employeeId && !employeeName && !scannedAt) return acc;

    const current = acc[role];
    const nextAssignment = { employeeId, employeeName, scannedAt };
    const currentHasName = Boolean(String(current?.employeeName || '').trim());
    const nextHasName = Boolean(String(employeeName || '').trim());
    const currentIsActive = Boolean(current?.scannedAt);
    const nextIsActive = stage?.status === 'in_progress' || Boolean(scannedAt);

    if (!current || (!currentHasName && nextHasName) || (!currentIsActive && nextIsActive)) {
      acc[role] = nextAssignment;
    }

    return acc;
  }, {});
}

function mergeWorkerAssignments(sourceAssignments = {}, stages = []) {
  return {
    ...getWorkerAssignmentsFromStages(stages),
    ...normalizeWorkerAssignments(sourceAssignments),
  };
}

function normalizeManualStageMarks(source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};

  return Object.entries(source).reduce((acc, [columnKey, mark]) => {
    const normalizedColumnKey = normalizeOrderColumnKey(columnKey);
    if (!normalizedColumnKey || !mark || typeof mark !== 'object') return acc;

    const legendKey = String(mark.legendKey || '').trim();
    if (!legendKey || !MANUAL_STAGE_ORDER.includes(legendKey)) return acc;
    const updatedBy = String(mark.updatedBy || '').trim();
    const matchedOwner = String(mark.ownerId || '').trim()
      ? EmployeeStore.findById(String(mark.ownerId || '').trim())
      : resolveEmployeeByActorLabel(mark.ownerName || updatedBy);
    const ownerId = String(mark.ownerId || matchedOwner?._id || '').trim();
    const ownerName = String(mark.ownerName || updatedBy || getEmployeeDisplayName(matchedOwner) || '').trim();

    acc[normalizedColumnKey] = {
      legendKey,
      updatedAt: mark.updatedAt || new Date().toISOString(),
      updatedBy,
      ownerId,
      ownerName,
    };
    return acc;
  }, {});
}

function normalizeManualStageClears(source = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};

  return Object.entries(source).reduce((acc, [columnKey, clearMeta]) => {
    const normalizedColumnKey = normalizeOrderColumnKey(columnKey);
    if (!normalizedColumnKey || !clearMeta || typeof clearMeta !== 'object') return acc;

    acc[normalizedColumnKey] = {
      updatedAt: clearMeta.updatedAt || new Date().toISOString(),
      updatedBy: String(clearMeta.updatedBy || '').trim(),
    };
    return acc;
  }, {});
}

function getLatestTimestamp(...timestamps) {
  return timestamps
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .sort()
    .at(-1) || '';
}

function getEarliestTimestamp(...timestamps) {
  return timestamps
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .sort()
    .at(0) || '';
}

function getItemActiveRoleStage(item = {}, role = '') {
  return (Array.isArray(item?.stages) ? item.stages : []).find((stage) => stage.role === role && stage.status === 'in_progress') || null;
}

function getItemActiveStage(item = {}) {
  return (Array.isArray(item?.stages) ? item.stages : []).find((stage) => stage.status === 'in_progress') || null;
}

function getItemAssignedStage(item = {}) {
  const stages = Array.isArray(item?.stages) ? item.stages : [];
  const stagesWithEmployee = stages.filter((stage) => getStageEmployeeName(stage));
  if (stagesWithEmployee.length === 0) return null;

  const inProgressStages = stagesWithEmployee.filter((stage) => stage.status === 'in_progress');
  const candidates = inProgressStages.length > 0 ? inProgressStages : stagesWithEmployee;

  return candidates.reduce((currentStage, stage) => {
    if (!currentStage) return stage;
    const currentTs = Date.parse(currentStage.startedAt || currentStage.completedAt || '') || 0;
    const nextTs = Date.parse(stage.startedAt || stage.completedAt || '') || 0;
    return nextTs >= currentTs ? stage : currentStage;
  }, null);
}

function getItemEffectiveManufacturingTimestamp(item = {}, columnKey = '', helpers = {}) {
  const manualStageMarks = helpers.manualStageMarks || normalizeManualStageMarks(item?.manualStageMarks);
  const manualStageClears = helpers.manualStageClears || normalizeManualStageClears(item?.manualStageClears);
  if (manualStageClears[columnKey]) return '';

  const manualMark = manualStageMarks[columnKey] || null;
  const manualMarkLegendKey = String(manualMark?.legendKey || '').trim();
  if ((columnKey === 'itemStartDate' || columnKey === 'itemEndDate') && manualMarkLegendKey) {
    return '';
  }

  const updatedAt = String(manualMark?.updatedAt || '').trim();
  if (updatedAt) return updatedAt;

  if (columnKey === 'orderAttachments' || columnKey === 'paintAttachments' || columnKey === 'orderCard' || columnKey === 'paint') {
    const fieldName = columnKey === 'paintAttachments' || columnKey === 'paint'
      ? 'paintAttachments'
      : 'attachments';
    const attachments = Array.isArray(item?.[fieldName]) ? item[fieldName] : [];
    return getLatestTimestamp(
      ...attachments.map((attachment) => attachment?.uploadedAt || ''),
    );
  }

  if (columnKey === 'packageName' || columnKey === 'materialRequests') return '';

  if (columnKey !== 'carpenter') return '';

  const workerAssignments = helpers.workerAssignments || mergeWorkerAssignments(item?.workerAssignments, item?.stages);
  const carpenterAssignment = workerAssignments.carpenter || null;
  const carpenterActiveStage = getItemActiveRoleStage(item, 'carpenter');
  const activeStage = getItemActiveStage(item);
  const assignedStage = getItemAssignedStage(item);
  const workerStageForText = assignedStage || carpenterActiveStage || activeStage || null;
  const earliestAutoAt = getEarliestTimestamp(
    carpenterAssignment?.scannedAt,
    carpenterActiveStage?.startedAt,
    workerStageForText?.startedAt,
  );
  return (carpenterAssignment || workerStageForText)
    ? earliestAutoAt
    : '';
}

function normalizeOrderAttachments(source = []) {
  if (!Array.isArray(source)) return [];

  return source.reduce((acc, attachment) => {
    if (!attachment || typeof attachment !== 'object') return acc;

    const rawName = String(attachment.name || '').trim();
    const name = /[ÐÑÃ]/.test(rawName)
      ? (() => {
          try {
            const decoded = Buffer.from(rawName, 'latin1').toString('utf8').trim();
            return /[А-Яа-яЁё]/.test(decoded) ? decoded : rawName;
          } catch {
            return rawName;
          }
        })()
      : rawName;
    const content = String(attachment.content || '').trim();
    const relativePath = String(attachment.relativePath || '').trim().replace(/\\/g, '/');
    const url = String(attachment.url || '').trim();
    if (!name || (!content && !relativePath && !url)) return acc;

    acc.push({
      attachmentId: String(attachment.attachmentId || attachment._id || id()).trim(),
      name,
      type: String(attachment.type || '').trim(),
      size: Number(attachment.size) || 0,
      storedName: String(attachment.storedName || '').trim(),
      relativePath,
      content,
      url,
      uploadedAt: attachment.uploadedAt || new Date().toISOString(),
    });
    return acc;
  }, []);
}

function getAttachmentNameKey(fileName = '') {
  return String(fileName || '').trim().toLowerCase();
}

function findAttachmentIndexByName(attachments = [], attachmentName = '') {
  const targetKey = getAttachmentNameKey(attachmentName);
  if (!targetKey) return -1;
  return normalizeOrderAttachments(attachments).findIndex((attachment) => (
    getAttachmentNameKey(attachment.name) === targetKey
  ));
}

function getAttachmentFieldName(scope = '') {
  const normalized = String(scope || '').trim().toLowerCase();
  if (normalized === 'paint') return 'paintAttachments';
  if (normalized === 'render') return 'renderImages';
  return 'attachments';
}

function getManualStageLegendKey(manualStageMarks = {}) {
  const marks = Object.values(normalizeManualStageMarks(manualStageMarks));
  if (marks.length === 0) return '';

  return marks.reduce((currentKey, mark) => {
    if (!currentKey) return mark.legendKey;
    return MANUAL_STAGE_ORDER.indexOf(mark.legendKey) > MANUAL_STAGE_ORDER.indexOf(currentKey)
      ? mark.legendKey
      : currentKey;
  }, '');
}

function getManualStageStatus(manualStageMarks = {}) {
  const legendKey = getManualStageLegendKey(manualStageMarks);
  if (!legendKey) return '';
  return MANUAL_STAGE_STATUS[legendKey] || 'in_progress';
}

function isIsoAfter(left = '', right = '') {
  const leftValue = String(left || '').trim();
  const rightValue = String(right || '').trim();
  if (!leftValue || !rightValue) return false;
  const leftTime = Date.parse(leftValue);
  const rightTime = Date.parse(rightValue);
  if (Number.isNaN(leftTime) || Number.isNaN(rightTime)) {
    return leftValue > rightValue;
  }
  return leftTime > rightTime;
}

function clearOutdatedAutoStageClears(order = {}) {
  const items = Array.isArray(order?.items) ? order.items : [];
  const primaryItem = items[0] || null;
  if (!primaryItem) return false;

  let changed = false;
  const manufacturingMeta = deriveOrderManufacturingMeta(order);
  const metaClears = normalizeManualStageClears(primaryItem.manualStageClears);

  if (metaClears.startDate && isIsoAfter(manufacturingMeta.startAt, metaClears.startDate.updatedAt)) {
    delete metaClears.startDate;
    changed = true;
  }
  if (metaClears.endDate && isIsoAfter(manufacturingMeta.endAt, metaClears.endDate.updatedAt)) {
    delete metaClears.endDate;
    changed = true;
  }
  if (metaClears.duration && isIsoAfter(manufacturingMeta.endAt || manufacturingMeta.startAt, metaClears.duration.updatedAt)) {
    delete metaClears.duration;
    changed = true;
  }
  if (changed) {
    primaryItem.manualStageClears = normalizeManualStageClears(metaClears);
  }

  return changed;
}

function calculateItemOverallStatus(stages, manualStageMarks = {}) {
  const manualStatus = getManualStageStatus(manualStageMarks);
  if (manualStatus) return manualStatus;
  return calculateOverallStatus(stages);
}

function buildInitialStages() {
  const activateFirstStage = arguments[0]?.activateFirstStage === true;
  const steps = ProcessStepStore.findAll().slice().sort(compareSteps);
  return steps.map((step, index) => ({
    stepId: step._id,
    stepName: step.stepName,
    role: step.role,
    status: activateFirstStage && index === 0 ? 'in_progress' : 'pending',
    completedAt: null,
    employeeId: '',
    employeeName: '',
    startedAt: activateFirstStage && index === 0 ? new Date().toISOString() : null,
  }));
}

function calculateOverallStatus(stages) {
  if (!Array.isArray(stages) || stages.length === 0) return 'pending';
  if (stages.every(stage => stage.status === 'completed')) return 'completed';
  if (stages.every(stage => stage.status === 'pending')) return 'pending';
  return 'in_progress';
}

function getStageMatchIndex(stages, step) {
  return stages.findIndex((stage) => (
    stage.stepId === step._id
    || (stage.stepName === step.stepName && stage.role === step.role)
    || stage.stepName === step.stepName
  ));
}

function syncSingleOrderStages(order, steps) {
  const sourceStages = Array.isArray(order.stages) ? order.stages.slice() : [];
  const remainingStages = sourceStages.slice();
  const nextStages = steps.map((step) => {
    const matchIndex = getStageMatchIndex(remainingStages, step);
    if (matchIndex === -1) {
      return {
        stepId: step._id,
        stepName: step.stepName,
        role: step.role,
        status: 'pending',
        completedAt: null,
        employeeId: '',
        employeeName: '',
        startedAt: null,
      };
    }

    const [matchedStage] = remainingStages.splice(matchIndex, 1);
    return {
      ...matchedStage,
      stepId: step._id,
      stepName: step.stepName,
      role: step.role,
      employeeId: String(matchedStage?.employeeId || '').trim(),
      employeeName: getStageEmployeeName(matchedStage),
      startedAt: matchedStage?.startedAt || null,
    };
  });

  if (sourceStages.length === 0 && nextStages.length > 0 && nextStages.every((stage) => stage.status === 'pending')) {
    nextStages[0].status = 'in_progress';
  }

  return nextStages;
}

function normalizeComments(source = []) {
  if (!Array.isArray(source)) return [];
  return source
    .map(comment => ({
      role: String(comment?.role || '').trim(),
      text: String(comment?.text || '').trim(),
      createdAt: comment?.createdAt || new Date().toISOString(),
    }))
    .filter(comment => comment.role && comment.text);
}

function normalizeChecklistItems(source = [], legacyValue = '', options = {}) {
  const sourceItems = Array.isArray(source) ? source : [];
  const mapExtraFields = typeof options.mapExtraFields === 'function'
    ? options.mapExtraFields
    : null;
  const now = new Date().toISOString();
  const normalizedItems = sourceItems.reduce((acc, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return acc;
    const name = String(item.name || '').trim();
    if (!name) return acc;
    const rawCreatedAt = String(item.createdAt || now).trim();
    acc.push({
      id: String(item.id || item.packageItemId || id()).trim(),
      requestNumber: normalizeMaterialRequestNumber(item.requestNumber || 0),
      name,
      isCompleted: Boolean(item.isCompleted),
      completedAt: item.isCompleted ? (item.completedAt || (new Date().toISOString().split('T')[0])) : null,
      createdAt: rawCreatedAt,
      createdBy: item.createdBy && typeof item.createdBy === 'object' ? {
        employeeId: String(item.createdBy.employeeId || '').trim(),
        employeeName: String(item.createdBy.employeeName || '').trim(),
        role: String(item.createdBy.role || '').trim(),
      } : (item.createdBy ? {
        employeeId: String(item.createdBy || '').trim(),
        employeeName: '',
        role: '',
      } : null),
      completedBy: item.completedBy && typeof item.completedBy === 'object' ? {
        employeeId: String(item.completedBy.employeeId || '').trim(),
        employeeName: String(item.completedBy.employeeName || '').trim(),
        role: String(item.completedBy.role || '').trim(),
      } : (item.isCompleted && (item.updatedBy || item.actor) ? {
        employeeId: String(item.updatedBy?.employeeId || item.actor?.employeeId || '').trim(),
        employeeName: String(item.updatedBy?.employeeName || item.actor?.employeeName || item.updatedBy || item.actor || '').trim(),
        role: String(item.updatedBy?.role || item.actor?.role || '').trim(),
      } : null),
      ...(mapExtraFields ? mapExtraFields(item) : {}),
    });
    return acc;
  }, []);
  if (normalizedItems.length > 0) {
    return normalizedItems;
  }

  const legacyTokens = String(legacyValue || '')
    .split(/[\n,;]+/g)
    .map((token) => token.trim())
    .filter(Boolean);
  if (legacyTokens.length === 0) return [];

  return legacyTokens.map((token) => {
    const isCompleted = /^(\+|\[x\]|x\s+|✓\s+|✔\s+)/i.test(token);
    const normalizedName = token
      .replace(/^(\+|\-|\[x\]|\[\s\]|x\s+|✓\s+|✔\s+)/i, '')
      .trim();
    return {
      id: id(),
      requestNumber: 0,
      name: normalizedName || token,
      isCompleted,
      completedAt: isCompleted ? new Date().toISOString().split('T')[0] : null,
      createdAt: now,
      createdBy: null,
      completedBy: null,
    };
  }).filter((item) => item.name).map((item) => ({
    id: id(),
    ...item,
  }));
}

function normalizePackageItems(source = [], legacyPackageName = '') {
  return normalizeChecklistItems(source, legacyPackageName);
}

function normalizeMaterialRequestItems(source = [], legacyRequests = '') {
  return normalizeChecklistItems(source, legacyRequests, {
    mapExtraFields: (item) => ({
      kind: String(item.kind || (Array.isArray(item.attachments) && item.attachments.length > 0 ? 'photo' : 'text')).trim() || 'text',
      comment: String(item.comment || '').trim(),
      attachments: normalizeOrderAttachments(item.attachments),
    }),
  });
}

function getMaterialRequestItemDisplayName(item = {}) {
  const normalizedName = String(item.name || '').trim();
  if (normalizedName && normalizedName.toLowerCase() !== 'фото') return normalizedName;
  const legacyComment = String(item.comment || '').trim();
  if (legacyComment) return legacyComment;
  const firstAttachmentName = String(item.attachments?.[0]?.name || '').trim();
  if (firstAttachmentName) return firstAttachmentName;
  return normalizedName || 'Фото';
}

function getChecklistSummary(items = []) {
  return normalizeChecklistItems(items)
    .map((item) => `${item.isCompleted ? '+' : '-'} ${item.name}`)
    .join('; ');
}

function getPackageSummary(packageItems = []) {
  return getChecklistSummary(packageItems);
}

function getMaterialRequestSummary(materialRequestItems = []) {
  return normalizeMaterialRequestItems(materialRequestItems)
    .map((item) => {
      const summaryName = item.kind === 'photo'
        ? getMaterialRequestItemDisplayName(item)
        : item.name;
      return `${item.isCompleted ? '+' : '-'} ${summaryName}`;
    })
    .join('; ');
}

function updateItemChecklistState(item, nextItems = [], {
  itemsField,
  legacyField,
  clearColumnKey,
  normalizeItems,
  getSummary,
} = {}) {
  const normalizedNextItems = normalizeItems(nextItems);
  const currentItems = normalizeItems(item?.[itemsField], item?.[legacyField]);
  if (JSON.stringify(currentItems) === JSON.stringify(normalizedNextItems)) {
    return false;
  }

  item[itemsField] = normalizedNextItems;
  item[legacyField] = getSummary(normalizedNextItems);

  const nextManualStageClears = normalizeManualStageClears(item?.manualStageClears);
  if (
    normalizedNextItems.length > 0
    && normalizedNextItems.every((entry) => entry.isCompleted)
    && nextManualStageClears[clearColumnKey]
  ) {
    delete nextManualStageClears[clearColumnKey];
    item.manualStageClears = normalizeManualStageClears(nextManualStageClears);
  }

  item.updatedAt = new Date().toISOString();
  return true;
}

function updateItemPackageState(item, nextPackageItems = []) {
  return updateItemChecklistState(item, nextPackageItems, {
    itemsField: 'packageItems',
    legacyField: 'packageName',
    clearColumnKey: 'packageName',
    normalizeItems: normalizePackageItems,
    getSummary: getPackageSummary,
  });
}

function updateItemMaterialRequestState(item, nextMaterialRequestItems = []) {
  return updateItemChecklistState(item, nextMaterialRequestItems, {
    itemsField: 'materialRequestItems',
    legacyField: 'materialRequests',
    clearColumnKey: 'materialRequests',
    normalizeItems: normalizeMaterialRequestItems,
    getSummary: getMaterialRequestSummary,
  });
}

function cloneStages(stages = []) {
  return Array.isArray(stages)
    ? stages.map(stage => ({
      stepId: stage.stepId,
      stepName: stage.stepName,
      role: stage.role,
      status: stage.status,
      completedAt: stage.completedAt || null,
      employeeId: stage.employeeId || '',
      employeeName: getStageEmployeeName(stage),
      startedAt: stage.startedAt || null,
    }))
    : [];
}

function getDefaultItemNumber(index = 0) {
  return String(index + 1);
}

function getNextOrderItemNumber(items) {
  let nextNumber = 1n;
  for (const item of items) {
    const itemNumber = String(item.itemNumber || '').trim();
    if (!/^\d+$/.test(itemNumber)) continue;
    const number = BigInt(itemNumber);
    if (number >= nextNumber) nextNumber = number + 1n;
  }
  return nextNumber;
}

function buildOrderItem(source = {}, options = {}) {
  const steps = ProcessStepStore.findAll().slice().sort(compareSteps);
  const hasSourceStages = Array.isArray(source.stages) && source.stages.length > 0;
  const stages = hasSourceStages
    ? syncSingleOrderStages({ stages: source.stages }, steps)
    : buildInitialStages({ activateFirstStage: options.activateFirstStage === true });
  const workerAssignments = mergeWorkerAssignments(source.workerAssignments, stages);
  const manualStageMarks = normalizeManualStageMarks(source.manualStageMarks);
  const manualStageClears = normalizeManualStageClears(source.manualStageClears);
  const quantity = Number(source.quantity) || 1;
  const packageItems = normalizePackageItems(source.packageItems, source.packageName || source.package);
  const materialRequestItems = normalizeMaterialRequestItems(source.materialRequestItems, source.materialRequests || source.photoLink);
  return {
    itemId: String(source.itemId || source._id || id()).trim(),
    itemNumber: String(source.itemNumber || source.orderItemNumber || options.defaultItemNumber || '').trim() || getDefaultItemNumber(options.index || 0),
    productNumber: String(source.productNumber || source.productCode || '').trim(),
    room: String(source.room || '').trim(),
    roomNumber: String(source.roomNumber || '').trim(),
    quantity: quantity > 0 ? quantity : 1,
    name: String(source.name || '').trim(),
    deliveryDate: String(source.deliveryDate || source.shipmentDate || '').trim(),
    material: String(source.material || '').trim(),
    packageName: getPackageSummary(packageItems),
    packageItems,
    materialRequests: getMaterialRequestSummary(materialRequestItems),
    materialRequestItems,
    notes: String(source.notes || '').trim(),
    attachments: normalizeOrderAttachments(source.attachments),
    paintAttachments: normalizeOrderAttachments(source.paintAttachments),
    renderImages: normalizeOrderAttachments(source.renderImages),
    comments: normalizeComments(source.comments),
    workerAssignments,
    manualStageMarks,
    manualStageClears,
    stages,
    overallStatus: calculateItemOverallStatus(stages, manualStageMarks),
    createdAt: source.createdAt || new Date().toISOString(),
    updatedAt: source.updatedAt || source.createdAt || new Date().toISOString(),
  };
}

function getOrderPrimaryItem(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  return items[0] || null;
}

function getOrderStages(order) {
  const primaryItem = getOrderPrimaryItem(order);
  if (Array.isArray(primaryItem?.stages)) return primaryItem.stages;
  return Array.isArray(order?.stages) ? cloneStages(order.stages) : [];
}

function getOrderComments(order) {
  const primaryItem = getOrderPrimaryItem(order);
  if (Array.isArray(primaryItem?.comments)) return normalizeComments(primaryItem.comments);
  return normalizeComments(order?.comments);
}

function getOrderOverallStatus(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) {
    return calculateOverallStatus(getOrderStages(order));
  }
  if (items.every(item => item?.overallStatus === 'completed')) return 'completed';
  if (items.every(item => (item?.overallStatus || 'pending') === 'pending')) return 'pending';
  return 'in_progress';
}

function getOrderPrimaryName(order) {
  const primaryItem = getOrderPrimaryItem(order);
  return String(primaryItem?.name || order?.name || '').trim();
}

function getOrderPrimaryQuantity(order) {
  const primaryItem = getOrderPrimaryItem(order);
  return Number(primaryItem?.quantity || order?.quantity) || 1;
}

function getOrderPrimaryMaterial(order) {
  const primaryItem = getOrderPrimaryItem(order);
  return String(primaryItem?.material || order?.material || '').trim();
}

function getOrderPrimaryNotes(order) {
  const primaryItem = getOrderPrimaryItem(order);
  return String(primaryItem?.notes || order?.notes || '').trim();
}

function normalizeOrderManualDateOverrides(source = {}) {
  return {
    startDate: String(source?.startDate || '').trim(),
    endDate: String(source?.endDate || '').trim(),
  };
}

function normalizeArchivedBy(source = {}) {
  return {
    role: String(source?.role || '').trim(),
    name: String(source?.name || '').trim(),
  };
}

function hasLegacyPrimaryItemData(order = {}) {
  return Boolean(
    String(order?.name || '').trim()
    || Number(order?.quantity)
    || String(order?.material || '').trim()
    || String(order?.notes || '').trim()
    || (Array.isArray(order?.comments) && order.comments.length > 0)
    || (Array.isArray(order?.stages) && order.stages.length > 0)
    || (order?.manualStageMarks && Object.keys(order.manualStageMarks).length > 0)
    || (order?.manualStageClears && Object.keys(order.manualStageClears).length > 0)
  );
}

function deriveOrderManufacturingMeta(order = {}) {
  const items = Array.isArray(order?.items) ? order.items : [];
  const startTimestamps = [];
  const endTimestamps = [];
  const manualDateOverrides = normalizeOrderManualDateOverrides(order?.manualDateOverrides);

  for (const item of items) {
    const manualStageMarks = normalizeManualStageMarks(item?.manualStageMarks);
    const manualStageClears = normalizeManualStageClears(item?.manualStageClears);
    const workerAssignments = mergeWorkerAssignments(item?.workerAssignments, item?.stages);

    const explicitStartAt = getItemEffectiveManufacturingTimestamp(item, 'itemStartDate', {
      manualStageMarks,
      manualStageClears,
      workerAssignments,
    });
    const triggerStartAt = getItemEffectiveManufacturingTimestamp(item, ORDER_MANUFACTURING_START_TRIGGER_COLUMN_KEY, {
      manualStageMarks,
      manualStageClears,
      workerAssignments,
    });
    const itemStartAt = explicitStartAt || triggerStartAt || '';
    if (itemStartAt) {
      startTimestamps.push(itemStartAt);
    }

    const explicitEndAt = getItemEffectiveManufacturingTimestamp(item, 'itemEndDate', {
      manualStageMarks,
      manualStageClears,
      workerAssignments,
    });
    const completionTimestamps = ORDER_MANUFACTURING_REQUIRED_COLUMN_KEYS.map((columnKey) => (
      getItemEffectiveManufacturingTimestamp(item, columnKey, {
        manualStageMarks,
        manualStageClears,
        workerAssignments,
      })
    ));
    if (explicitEndAt) {
      endTimestamps.push(explicitEndAt);
    } else if (completionTimestamps.every(Boolean)) {
      endTimestamps.push(getLatestTimestamp(...completionTimestamps));
    }
  }

  let startAt = getEarliestTimestamp(...startTimestamps);
  const autoCompleted = items.length > 0 && endTimestamps.length === items.length;
  let endAt = autoCompleted ? getLatestTimestamp(...endTimestamps) : '';

  if (manualDateOverrides.startDate) {
    startAt = `${manualDateOverrides.startDate}T00:00:00.000Z`;
  }
  if (manualDateOverrides.endDate) {
    endAt = `${manualDateOverrides.endDate}T00:00:00.000Z`;
  }

  const isCompleted = Boolean(startAt && endAt);

  return {
    startAt,
    endAt,
    startDate: startAt ? startAt.split('T')[0] : '',
    endDate: endAt ? endAt.split('T')[0] : '',
    isCompleted,
  };
}

function isOrderArchived(order = {}) {
  return Boolean(String(order?.archivedAt || '').trim());
}

function getOrderArchiveEligibility(order = {}) {
  if (!order || typeof order !== 'object') {
    return { isEligible: false, reason: 'Заказ не найден.' };
  }
  if (isOrderArchived(order)) {
    return { isEligible: false, reason: 'Заказ уже находится в архиве.' };
  }
  if (!String(order.orderNumber || '').trim()) {
    return { isEligible: false, reason: 'Укажите номер заказа.' };
  }
  if (!String(order.orderDate || '').trim()) {
    return { isEligible: false, reason: 'Укажите дату заказа.' };
  }
  if (!Array.isArray(order.items) || order.items.length === 0) {
    return { isEligible: false, reason: 'В заказе пока нет изделий.' };
  }
  if (!deriveOrderManufacturingMeta(order).isCompleted) {
    return {
      isEligible: false,
      reason: 'Не все обязательные ячейки заполнены, закрашены и исполнены по счетчикам.',
    };
  }
  return { isEligible: true, reason: '' };
}

function cleanupLegacyOrderFields(order) {
  const legacyKeys = ['name', 'quantity', 'material', 'notes', 'comments', 'stages', 'overallStatus'];
  let changed = false;

  for (const key of legacyKeys) {
    if (Object.prototype.hasOwnProperty.call(order, key)) {
      delete order[key];
      changed = true;
    }
  }

  return changed;
}

function ensureOrderShape(order) {
  if (!order || typeof order !== 'object') return false;
  let changed = false;

  const normalizedTelegramTopic = normalizeTelegramTopic(order.telegramTopic);
  if (JSON.stringify(order.telegramTopic || {}) !== JSON.stringify(normalizedTelegramTopic)) {
    order.telegramTopic = normalizedTelegramTopic;
    changed = true;
  }

  const normalizedManualDateOverrides = normalizeOrderManualDateOverrides(order.manualDateOverrides);
  if (JSON.stringify(order.manualDateOverrides || {}) !== JSON.stringify(normalizedManualDateOverrides)) {
    order.manualDateOverrides = normalizedManualDateOverrides;
    changed = true;
  }

  const sourceItems = Array.isArray(order.items) ? order.items : [];

  if (!Array.isArray(order.items) || order.items.length === 0) {
    const normalizedItems = hasLegacyPrimaryItemData(order)
      ? [
          buildOrderItem({
            itemNumber: '1',
            quantity: order.quantity,
            name: order.name,
            material: order.material,
            notes: order.notes,
            comments: order.comments,
            manualStageMarks: order.manualStageMarks,
            manualStageClears: order.manualStageClears,
            stages: order.stages,
            overallStatus: order.overallStatus,
            createdAt: order.createdAt,
          }, { defaultItemNumber: '1', index: 0 }),
        ]
      : [];

    if (JSON.stringify(sourceItems) !== JSON.stringify(normalizedItems)) {
      order.items = normalizedItems;
      changed = true;
    }
  } else {
    const normalizedItems = order.items.map((item, index) => buildOrderItem({
      ...item,
      name: item?.name || (index === 0 ? order.name : item?.name),
      quantity: item?.quantity || (index === 0 ? order.quantity : item?.quantity),
      material: item?.material || (index === 0 ? order.material : item?.material),
      notes: item?.notes || (index === 0 ? order.notes : item?.notes),
      comments: Array.isArray(item?.comments) ? item.comments : (index === 0 ? order.comments : []),
      manualStageMarks: item?.manualStageMarks || (index === 0 ? order.manualStageMarks : {}),
      manualStageClears: item?.manualStageClears || (index === 0 ? order.manualStageClears : {}),
      stages: Array.isArray(item?.stages) ? item.stages : (index === 0 ? order.stages : []),
      createdAt: item?.createdAt || order.createdAt,
    }, { defaultItemNumber: getDefaultItemNumber(index), index }));

    if (JSON.stringify(sourceItems) !== JSON.stringify(normalizedItems)) {
      order.items = normalizedItems;
      changed = true;
    }
  }

  const legacyOrderAttachments = normalizeOrderAttachments(order.attachments);
  if (legacyOrderAttachments.length > 0 && Array.isArray(order.items) && order.items.length > 0) {
    const primaryItem = order.items[0];
    const primaryAttachments = normalizeOrderAttachments(primaryItem.attachments);
    if (primaryAttachments.length === 0) {
      primaryItem.attachments = legacyOrderAttachments;
      primaryItem.updatedAt = new Date().toISOString();
      changed = true;
    }
  }

  if (!order.orderDate) {
    order.orderDate = order.createdAt ? String(order.createdAt).split('T')[0] : '';
    changed = true;
  }
  if (!order.customer) {
    order.customer = '';
    changed = true;
  }
  const normalizedCustomerId = String(order.customerId || '').trim();
  if (order.customerId !== normalizedCustomerId) {
    order.customerId = normalizedCustomerId;
    changed = true;
  }
  if (JSON.stringify(order.attachments || []) !== JSON.stringify([])) {
    order.attachments = [];
    changed = true;
  }
  const normalizedArchivedAt = String(order.archivedAt || '').trim();
  if (order.archivedAt !== normalizedArchivedAt) {
    order.archivedAt = normalizedArchivedAt;
    changed = true;
  }
  const nextArchivedBy = normalizeArchivedBy(order.archivedBy);
  if (JSON.stringify(order.archivedBy || {}) !== JSON.stringify(nextArchivedBy)) {
    order.archivedBy = nextArchivedBy;
    changed = true;
  }
  const manufacturingMeta = deriveOrderManufacturingMeta(order);
  const nextStartDate = manufacturingMeta.startDate || '';
  const nextEndDate = manufacturingMeta.endDate || '';
  if (order.startDate !== nextStartDate) {
    order.startDate = nextStartDate;
    changed = true;
  }
  if (order.endDate !== nextEndDate) {
    order.endDate = nextEndDate;
    changed = true;
  }
  if (clearOutdatedAutoStageClears(order)) {
    changed = true;
  }

  if (cleanupLegacyOrderFields(order)) {
    changed = true;
  }

  return changed;
}

function ensureOrders(db) {
  let changed = false;
  db.orders = Array.isArray(db.orders) ? db.orders : [];
  for (const order of db.orders) {
    if (ensureOrderShape(order)) {
      changed = true;
    }
  }
  ensureMaterialRequestNumbers();
  return changed;
}

function getOrderItem(order, itemId) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (!items.length) return null;
  const normalizedItemId = String(itemId || '').trim();
  if (!normalizedItemId) return items[0];
  return items.find(item => item.itemId === normalizedItemId) || null;
}

function syncOrderStatus(order) {
  if (!order) return;
  ensureOrderShape(order);
}

const OrderStore = {
  getSupplyRequestEntries() {
    return collectOrderItemMaterialEntries(load());
  },

  findAll() {
    const db = load();
    ensureOrders(db);
    return db.orders;
  },

  findById(orderId) {
    const db = load();
    ensureOrders(db);
    return db.orders.find(o => o._id === orderId);
  },

  create(data) {
    const db = load();
    const createdAt = new Date().toISOString();
    const sourceItems = Array.isArray(data?.items)
      ? data.items
      : (hasLegacyPrimaryItemData(data)
        ? [{
            itemNumber: '1',
            quantity: data.quantity,
            name: data.name,
            material: data.material,
            notes: data.notes,
            comments: data.comments,
            stages: data.stages,
          }]
        : []);
    const items = sortOrderItemsByRoomNumber(sourceItems.map((item, index) => buildOrderItem(item, {
      defaultItemNumber: getDefaultItemNumber(index),
      index,
    })));
    const order = {
      _id: id(),
      orderNumber: data.orderNumber || '',
      customer: data.customer || '',
      customerId: String(data.customerId || '').trim(),
      orderDate: data.orderDate || '',
      startDate: '',
      endDate: '',
      manualDateOverrides: { startDate: '', endDate: '' },
      archivedAt: '',
      archivedBy: { role: '', name: '' },
      createdAt,
      telegramTopic: normalizeTelegramTopic(data.telegramTopic),
      attachments: [],
      items,
    };
    if (Array.isArray(order.items) && order.items.length > 0 && Array.isArray(data.attachments) && data.attachments.length > 0) {
      order.items[0].attachments = normalizeOrderAttachments(data.attachments);
    }
    syncOrderStatus(order);
    db.orders.push(order);
    save();
    return order;
  },

  insertMany(arr) {
    const db = load();
    const orders = arr.map(d => ({ _id: id(), ...d, createdAt: new Date().toISOString() }));
    db.orders.push(...orders);
    save();
    return orders;
  },

  deleteMany() {
    const db = load();
    db.orders = [];
    save();
  },

  addComment(orderId, itemIdOrRole, roleOrText, maybeText) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find(o => o._id === orderId);
    if (!order) return null;
    const hasItemId = maybeText !== undefined;
    const item = getOrderItem(order, hasItemId ? itemIdOrRole : '');
    if (!item) return null;
    const role = hasItemId ? roleOrText : itemIdOrRole;
    const text = hasItemId ? maybeText : roleOrText;
    item.comments = normalizeComments(item.comments).filter(c => c.role !== role);
    item.comments.push({ role, text, createdAt: new Date().toISOString() });
    item.updatedAt = new Date().toISOString();
    syncOrderStatus(order);
    save();
    return item.comments;
  },

  deleteComment(orderId, itemIdOrRole, maybeRole) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find(o => o._id === orderId);
    if (!order) return null;
    const hasItemId = maybeRole !== undefined;
    const item = getOrderItem(order, hasItemId ? itemIdOrRole : '');
    if (!item || !Array.isArray(item.comments)) {
      return false;
    }
    const role = hasItemId ? maybeRole : itemIdOrRole;
    const nextComments = item.comments.filter(comment => comment.role !== role);
    if (nextComments.length === item.comments.length) {
      return false;
    }
    item.comments = nextComments;
    item.updatedAt = new Date().toISOString();
    syncOrderStatus(order);
    save();
    return item.comments;
  },

  markItemRoleInProgress(orderId, itemId, role, employee = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find(o => o._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;
    let changed = false;
    const employeeId = String(employee.employeeId || employee._id || '').trim();
    const employeeName = String(employee.employeeName || employee.fullName || '').trim();
    const scannedAt = new Date().toISOString();

    item.workerAssignments = mergeWorkerAssignments(item.workerAssignments, item.stages);
    const currentAssignment = item.workerAssignments[role] || {};
    const nextAssignment = {
      employeeId,
      employeeName,
      scannedAt,
    };
    if (JSON.stringify(currentAssignment) !== JSON.stringify(nextAssignment)) {
      item.workerAssignments[role] = nextAssignment;
      changed = true;
    }

    const roleStages = (item.stages || []).filter(stage => stage.role === role);
    const stageToActivate = roleStages.find(stage => stage.status === 'in_progress')
      || roleStages.find(stage => stage.status === 'pending')
      || null;
    if (stageToActivate) {
      if (stageToActivate.status !== 'in_progress') {
        stageToActivate.status = 'in_progress';
        stageToActivate.completedAt = null;
        changed = true;
      }
      if (employeeId && stageToActivate.employeeId !== employeeId) {
        stageToActivate.employeeId = employeeId;
        changed = true;
      }
      if (employeeName && stageToActivate.employeeName !== employeeName) {
        stageToActivate.employeeName = employeeName;
        changed = true;
      }
      if (!stageToActivate.startedAt) {
        stageToActivate.startedAt = scannedAt;
        changed = true;
      }
    }
    if (changed) {
      const currentClears = normalizeManualStageClears(item.manualStageClears);
      if (role === 'carpenter' && currentClears.carpenter) {
        delete currentClears.carpenter;
        item.manualStageClears = normalizeManualStageClears(currentClears);
      }
      item.overallStatus = calculateItemOverallStatus(item.stages, item.manualStageMarks);
      item.updatedAt = new Date().toISOString();
      syncOrderStatus(order);
      save();
    }
    return order;
  },

  update(orderId, updates = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find(o => o._id === orderId);
    if (!order) return null;

    if (updates.orderNumber !== undefined) order.orderNumber = updates.orderNumber;
    if (updates.customer !== undefined) order.customer = updates.customer;
    if (updates.customerId !== undefined) order.customerId = String(updates.customerId || '').trim();
    if (updates.orderDate !== undefined) order.orderDate = updates.orderDate;
    if (updates.telegramTopic !== undefined) {
      order.telegramTopic = normalizeTelegramTopic(updates.telegramTopic);
    }
    if (updates.manualDateOverrides !== undefined) {
      order.manualDateOverrides = normalizeOrderManualDateOverrides(updates.manualDateOverrides);
    }
    if (updates.attachments !== undefined) {
      const primaryItem = getOrderItem(order);
      if (primaryItem) {
        primaryItem.attachments = normalizeOrderAttachments(updates.attachments);
        primaryItem.updatedAt = new Date().toISOString();
      }
    }

    if (Array.isArray(updates.items)) {
      const currentItems = Array.isArray(order.items) ? order.items : [];
      order.items = sortOrderItemsByRoomNumber(updates.items.map((item, index) => {
        const itemId = String(item?.itemId || '').trim();
        const currentItem = itemId ? currentItems.find(existingItem => existingItem.itemId === itemId) : null;
        return buildOrderItem({
          ...currentItem,
          ...item,
          workerAssignments: item?.workerAssignments || currentItem?.workerAssignments || {},
          manualStageMarks: item?.manualStageMarks || currentItem?.manualStageMarks || {},
          manualStageClears: item?.manualStageClears || currentItem?.manualStageClears || {},
        }, {
          defaultItemNumber: getDefaultItemNumber(index),
          index,
        });
      }));
    } else {
      const primaryItem = getOrderItem(order);
      if (primaryItem) {
        if (updates.name !== undefined) primaryItem.name = updates.name;
        if (updates.quantity !== undefined) primaryItem.quantity = Number(updates.quantity) || 1;
        if (updates.material !== undefined) primaryItem.material = updates.material;
        if (updates.notes !== undefined) primaryItem.notes = updates.notes;
        primaryItem.updatedAt = new Date().toISOString();
      }
    }

    ensureOrderShape(order);
    save();
    return order;
  },

  updateRoomItems(orderId, changes, removedItemIds) {
    const order = this.findById(orderId);
    if (!order) return null;
    if (isOrderArchived(order)) {
      throw Object.assign(new Error('Заказ уже находится в архиве.'), { status: 409 });
    }

    const currentItems = new Map(order.items.map((item) => [item.itemId, item]));
    const editedItems = new Map();
    const addedItems = [];
    const removedIds = new Set(removedItemIds);
    let nextNumber = getNextOrderItemNumber(order.items);

    for (const { itemId, newItemId, ...fields } of changes) {
      if (itemId) {
        const currentItem = currentItems.get(itemId);
        if (!currentItem) {
          throw Object.assign(new Error('Изделие больше не входит в заказ. Обновите список заказов.'), { status: 409 });
        }
        if (Object.entries(fields).some(([key, value]) => currentItem[key] !== value)) {
          const nextItem = { ...currentItem, ...fields, updatedAt: new Date().toISOString() };
          if (('room' in fields || 'roomNumber' in fields) && !nextItem.room && !nextItem.roomNumber) {
            throw Object.assign(new Error('Укажите помещение или его номер.'), { status: 400 });
          }
          editedItems.set(itemId, nextItem);
        }
      } else if (!currentItems.has(newItemId)) {
        const itemNumber = String(nextNumber);
        if (itemNumber.length > 40) {
          throw Object.assign(new Error('Не удалось назначить следующий номер изделия.'), { status: 409 });
        }
        addedItems.push(buildOrderItem({ ...fields, itemId: newItemId, itemNumber }));
        nextNumber += 1n;
      }
    }

    const remainingItems = order.items.filter((item) => !removedIds.has(item.itemId));
    const changed = Boolean(addedItems.length || editedItems.size || remainingItems.length !== order.items.length);
    if (changed) {
      order.items = [
        ...remainingItems.map((item) => editedItems.get(item.itemId) || item),
        ...addedItems,
      ];
      syncOrderStatus(order);
      save();
    }
    return { order, changed };
  },

  addPackageItem(orderId, itemId, packageItem = {}, actor = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const itemName = String(packageItem?.name || '').trim();
    if (!itemName) return 'invalid';

    const nextNumber = normalizeMaterialRequestNumber(packageItem?.requestNumber || 0) || takeNextMaterialRequestNumber();
    const now = new Date().toISOString();
    const normalizedActor = actor && typeof actor === 'object' ? {
      employeeId: String(actor.employeeId || actor.id || '').trim(),
      employeeName: String(actor.employeeName || actor.fullName || actor.name || '').trim(),
      role: String(actor.role || '').trim(),
    } : null;

    const nextPackageItems = [
      ...normalizePackageItems(item.packageItems, item.packageName),
      {
        id: String(packageItem?.id || id()).trim(),
        requestNumber: nextNumber,
        name: itemName,
        isCompleted: Boolean(packageItem?.isCompleted),
        completedAt: packageItem?.isCompleted
          ? (String(packageItem?.completedAt || '').trim() || now)
          : null,
        createdAt: String(packageItem?.createdAt || now).trim(),
        createdBy: packageItem?.createdBy || normalizedActor,
        completedBy: packageItem?.isCompleted ? (packageItem?.completedBy || normalizedActor) : null,
      },
    ];

    if (!updateItemPackageState(item, nextPackageItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return order;
  },

  togglePackageItem(orderId, itemId, packageItemId, actor = {}, { completeOnly = false } = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const normalizedPackageItemId = String(packageItemId || '').trim();
    if (!normalizedPackageItemId) return 'invalid';

    const currentPackageItems = normalizePackageItems(item.packageItems, item.packageName);
    const hasTargetItem = currentPackageItems.some((packageItem) => packageItem.id === normalizedPackageItemId);
    if (!hasTargetItem) return 'package_item_not_found';

    const normalizedActor = actor && typeof actor === 'object' ? {
      employeeId: String(actor.employeeId || actor.id || '').trim(),
      employeeName: String(actor.employeeName || actor.fullName || actor.name || '').trim(),
      role: String(actor.role || '').trim(),
    } : null;
    const now = new Date().toISOString();

    const nextPackageItems = currentPackageItems.map((packageItem) => {
      if (packageItem.id !== normalizedPackageItemId || (completeOnly && packageItem.isCompleted)) return packageItem;
      const nextCompleted = !packageItem.isCompleted;
      const currentNumber = normalizeMaterialRequestNumber(packageItem.requestNumber || 0);
      const nextNumber = currentNumber > 0 ? currentNumber : takeNextMaterialRequestNumber();
      return {
        ...packageItem,
        requestNumber: nextNumber,
        isCompleted: nextCompleted,
        completedAt: nextCompleted ? (String(packageItem.completedAt || now).trim() || now) : null,
        completedBy: nextCompleted ? (packageItem.completedBy || normalizedActor) : null,
        createdAt: String(packageItem.createdAt || now).trim(),
        createdBy: completeOnly ? packageItem.createdBy : (packageItem.createdBy || normalizedActor),
      };
    });

    if (!updateItemPackageState(item, nextPackageItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return order;
  },

  deletePackageItem(orderId, itemId, packageItemId) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const normalizedPackageItemId = String(packageItemId || '').trim();
    if (!normalizedPackageItemId) return 'invalid';

    const currentPackageItems = normalizePackageItems(item.packageItems, item.packageName);
    const deletedPackageItem = currentPackageItems.find((packageItem) => packageItem.id === normalizedPackageItemId) || null;
    if (!deletedPackageItem) return 'package_item_not_found';

    const nextPackageItems = currentPackageItems.filter((packageItem) => packageItem.id !== normalizedPackageItemId);
    if (!updateItemPackageState(item, nextPackageItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return {
      order,
      item,
      deletedPackageItem,
    };
  },

  addMaterialRequestItem(orderId, itemId, materialRequestItem = {}, actor = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const attachmentList = normalizeOrderAttachments(materialRequestItem?.attachments);
    const normalizedKind = String(materialRequestItem?.kind || (attachmentList.length > 0 ? 'photo' : 'text')).trim().toLowerCase() === 'photo'
      ? 'photo'
      : 'text';
    const itemName = String(materialRequestItem?.name || '').trim() || (normalizedKind === 'photo' ? 'Фото' : '');
    if (!itemName) return 'invalid';

    const nextNumber = normalizeMaterialRequestNumber(materialRequestItem?.requestNumber || 0) || takeNextMaterialRequestNumber();
    const now = new Date().toISOString();
    const normalizedActor = actor && typeof actor === 'object' ? {
      employeeId: String(actor.employeeId || actor.id || '').trim(),
      employeeName: String(actor.employeeName || actor.fullName || actor.name || '').trim(),
      role: String(actor.role || '').trim(),
    } : null;

    const nextMaterialRequestItems = [
      ...normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests),
      {
        id: String(materialRequestItem?.id || id()).trim(),
        requestNumber: nextNumber,
        name: itemName,
        kind: normalizedKind,
        comment: String(materialRequestItem?.comment || '').trim(),
        isCompleted: Boolean(materialRequestItem?.isCompleted),
        completedAt: materialRequestItem?.isCompleted
          ? (String(materialRequestItem?.completedAt || '').trim() || now)
          : null,
        createdAt: String(materialRequestItem?.createdAt || now).trim(),
        createdBy: materialRequestItem?.createdBy || normalizedActor,
        completedBy: materialRequestItem?.isCompleted ? (materialRequestItem?.completedBy || normalizedActor) : null,
        attachments: attachmentList,
      },
    ];

    if (!updateItemMaterialRequestState(item, nextMaterialRequestItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return order;
  },

  updateMaterialRequestItemName(orderId, itemId, materialRequestItemId, name = '') {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const normalizedMaterialRequestItemId = String(materialRequestItemId || '').trim();
    if (!normalizedMaterialRequestItemId) return 'invalid';

    const currentMaterialRequestItems = normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests);
    const hasTargetItem = currentMaterialRequestItems.some((requestItem) => requestItem.id === normalizedMaterialRequestItemId);
    if (!hasTargetItem) return 'material_request_item_not_found';

    const normalizedName = String(name || '').trim();
    if (!normalizedName) return 'empty_name';
    const nextMaterialRequestItems = currentMaterialRequestItems.map((requestItem) => (
      requestItem.id === normalizedMaterialRequestItemId
        ? {
            ...requestItem,
            name: normalizedName,
          }
        : requestItem
    ));

    if (!updateItemMaterialRequestState(item, nextMaterialRequestItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return order;
  },

  saveMaterialRequestAttachment(orderId, itemId, materialRequestItemId, attachment = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return { status: 'order_not_found' };
    const item = getOrderItem(order, itemId);
    if (!item) return { status: 'item_not_found' };

    const normalizedMaterialRequestItemId = String(materialRequestItemId || '').trim();
    if (!normalizedMaterialRequestItemId) return { status: 'invalid_material_request_item' };

    const currentMaterialRequestItems = normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests);
    const materialRequestItemIndex = currentMaterialRequestItems.findIndex((requestItem) => requestItem.id === normalizedMaterialRequestItemId);
    if (materialRequestItemIndex === -1) {
      return { status: 'material_request_item_not_found' };
    }

    const normalizedAttachment = normalizeOrderAttachments([attachment])[0];
    if (!normalizedAttachment) {
      return { status: 'invalid_attachment' };
    }

    const nextMaterialRequestItems = currentMaterialRequestItems.map((requestItem, index) => {
      if (index !== materialRequestItemIndex) return requestItem;
      return {
        ...requestItem,
        attachments: normalizeOrderAttachments([...(requestItem.attachments || []), normalizedAttachment]),
      };
    });

    if (!updateItemMaterialRequestState(item, nextMaterialRequestItems)) {
      return { status: 'unchanged' };
    }

    syncOrderStatus(order);
    save();
    return {
      status: 'created',
      attachment: normalizedAttachment,
      materialRequestItem: normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests)
        .find((requestItem) => requestItem.id === normalizedMaterialRequestItemId) || null,
      item,
      order,
    };
  },

  getMaterialRequestAttachment(orderId, itemId, materialRequestItemId, attachmentId) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return 'item_not_found';

    const normalizedMaterialRequestItemId = String(materialRequestItemId || '').trim();
    if (!normalizedMaterialRequestItemId) return 'invalid_material_request_item';

    const materialRequestItem = normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests)
      .find((requestItem) => requestItem.id === normalizedMaterialRequestItemId);
    if (!materialRequestItem) return 'material_request_item_not_found';

    const normalizedAttachmentId = String(attachmentId || '').trim();
    if (!normalizedAttachmentId) return false;

    return normalizeOrderAttachments(materialRequestItem.attachments)
      .find((attachment) => attachment.attachmentId === normalizedAttachmentId) || false;
  },

  toggleMaterialRequestItem(orderId, itemId, materialRequestItemId, actor = {}, { completeOnly = false } = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const normalizedMaterialRequestItemId = String(materialRequestItemId || '').trim();
    if (!normalizedMaterialRequestItemId) return 'invalid';

    const currentMaterialRequestItems = normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests);
    const hasTargetItem = currentMaterialRequestItems.some((requestItem) => requestItem.id === normalizedMaterialRequestItemId);
    if (!hasTargetItem) return 'material_request_item_not_found';

    const normalizedActor = actor && typeof actor === 'object' ? {
      employeeId: String(actor.employeeId || actor.id || '').trim(),
      employeeName: String(actor.employeeName || actor.fullName || actor.name || '').trim(),
      role: String(actor.role || '').trim(),
    } : null;
    const now = new Date().toISOString();

    const nextMaterialRequestItems = currentMaterialRequestItems.map((requestItem) => {
      if (requestItem.id !== normalizedMaterialRequestItemId || (completeOnly && requestItem.isCompleted)) return requestItem;
      const nextCompleted = !requestItem.isCompleted;
      const currentNumber = normalizeMaterialRequestNumber(requestItem.requestNumber || 0);
      const nextNumber = currentNumber > 0 ? currentNumber : takeNextMaterialRequestNumber();
      return {
        ...requestItem,
        requestNumber: nextNumber,
        isCompleted: nextCompleted,
        completedAt: nextCompleted ? (String(requestItem.completedAt || now).trim() || now) : null,
        completedBy: nextCompleted ? (requestItem.completedBy || normalizedActor) : null,
        createdAt: String(requestItem.createdAt || now).trim(),
        createdBy: completeOnly ? requestItem.createdBy : (requestItem.createdBy || normalizedActor),
      };
    });

    if (!updateItemMaterialRequestState(item, nextMaterialRequestItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return order;
  },

  deleteMaterialRequestItem(orderId, itemId, materialRequestItemId) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return false;

    const normalizedMaterialRequestItemId = String(materialRequestItemId || '').trim();
    if (!normalizedMaterialRequestItemId) return 'invalid';

    const currentMaterialRequestItems = normalizeMaterialRequestItems(item.materialRequestItems, item.materialRequests);
    const deletedMaterialRequestItem = currentMaterialRequestItems
      .find((requestItem) => requestItem.id === normalizedMaterialRequestItemId) || null;
    if (!deletedMaterialRequestItem) return 'material_request_item_not_found';

    const nextMaterialRequestItems = currentMaterialRequestItems
      .filter((requestItem) => requestItem.id !== normalizedMaterialRequestItemId);
    if (!updateItemMaterialRequestState(item, nextMaterialRequestItems)) {
      return order;
    }

    syncOrderStatus(order);
    save();
    return {
      order,
      item,
      deletedMaterialRequestItem,
    };
  },

  getArchiveEligibility(order) {
    return getOrderArchiveEligibility(order);
  },

  archive(orderId, actor = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;

    const eligibility = getOrderArchiveEligibility(order);
    if (!eligibility.isEligible) {
      return {
        status: 'invalid',
        message: eligibility.reason,
        order,
      };
    }

    order.archivedAt = new Date().toISOString();
    order.archivedBy = normalizeArchivedBy(actor);
    save();

    return {
      status: 'archived',
      order,
    };
  },

  restore(orderId) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    if (!isOrderArchived(order)) {
      return {
        status: 'invalid',
        message: 'Заказ уже находится в работе.',
        order,
      };
    }

    order.archivedAt = '';
    order.archivedBy = normalizeArchivedBy({});
    save();

    return {
      status: 'restored',
      order,
    };
  },

  setManualStageMarks(entries = [], legendKey = '', actor = '', options = {}) {
    const db = load();
    ensureOrders(db);
    const normalizedLegendKey = String(legendKey || '').trim();
    const hasGlobalLegendKey = Boolean(normalizedLegendKey);
    if (hasGlobalLegendKey && !MANUAL_STAGE_ORDER.includes(normalizedLegendKey)) {
      return false;
    }

    const settings = SettingsStore.get();
    const actorMeta = normalizeStageActorMeta(actor, options);
    const actorCanBypassOwnership = canBypassStageOwnership(actorMeta, settings);

    let changed = false;
    const touchedOrderIds = new Set();

    for (const entry of Array.isArray(entries) ? entries : []) {
      const orderId = String(entry?.orderId || '').trim();
      const itemId = String(entry?.itemId || '').trim();
      const displayColumnKey = String(entry?.columnKey || '').trim();
      const columnKey = String(entry?.storageColumnKey || entry?.columnKey || '').trim();
      const entryLegendKey = String(entry?.legendKey || '').trim();
      const effectiveLegendKey = entryLegendKey || normalizedLegendKey;
      const shouldClear = !effectiveLegendKey;
      if (!shouldClear && !MANUAL_STAGE_ORDER.includes(effectiveLegendKey)) {
        continue;
      }
      if (!orderId || !itemId || !displayColumnKey || !columnKey) continue;

      const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
      if (!order) continue;
      const item = getOrderItem(order, itemId);
      if (!item) continue;

      const currentMarks = normalizeManualStageMarks(item.manualStageMarks);
      const currentClears = normalizeManualStageClears(item.manualStageClears);
      item.manualStageMarks = { ...currentMarks };
      item.manualStageClears = { ...currentClears };
      const currentMark = item.manualStageMarks[columnKey];
      const currentClear = item.manualStageClears[columnKey];
      let itemChanged = false;

      if (shouldClear) {
        if (currentMark) {
          if (Boolean(settings?.strictStageOwnershipEnabled) && !actorCanBypassOwnership) {
            const actorEmployeeId = String(actorMeta.employeeId || '').trim();
            const actorLabel = String(actorMeta.label || actor || '').trim();
            const ownerId = String(currentMark.ownerId || '').trim();
            const ownerLabel = String(currentMark.ownerName || currentMark.updatedBy || '').trim();
            const isOwner = ownerId
              ? Boolean(actorEmployeeId) && actorEmployeeId === ownerId
              : Boolean(ownerLabel) && actorLabel === ownerLabel;
            if (!isOwner) {
              const ownerDisplayName = getManualStageOwnerDisplayName(currentMark) || ownerLabel || 'исполнитель';
              const err = new Error(`Отменить этап может только исполнитель: ${ownerDisplayName}.`);
              err.status = 403;
              err.ownershipError = true;
              throw err;
            }
          }
          delete item.manualStageMarks[columnKey];
          itemChanged = true;
        }
        if (!currentClear) {
          item.manualStageClears[columnKey] = {
            updatedAt: new Date().toISOString(),
            updatedBy: String(actorMeta.label || actor || '').trim(),
          };
          itemChanged = true;
        } else if (!currentClear.updatedAt || currentClear.updatedBy !== String(actorMeta.label || actor || '').trim()) {
          item.manualStageClears[columnKey] = {
            ...currentClear,
            updatedAt: currentClear.updatedAt || new Date().toISOString(),
            updatedBy: String(actorMeta.label || actor || '').trim(),
          };
          itemChanged = true;
        }
      } else {
        const nextMark = {
          legendKey: effectiveLegendKey,
          updatedAt: new Date().toISOString(),
          updatedBy: String(actorMeta.label || actor || '').trim(),
          ownerId: String(actorMeta.employeeId || '').trim(),
          ownerName: String(actorMeta.label || actor || '').trim(),
        };
        if (currentClear) {
          delete item.manualStageClears[columnKey];
          itemChanged = true;
        }
        if (JSON.stringify({ ...currentMark, updatedAt: undefined }) !== JSON.stringify({ ...nextMark, updatedAt: undefined })) {
          item.manualStageMarks[columnKey] = nextMark;
          itemChanged = true;
        } else if (!currentMark?.updatedAt) {
          item.manualStageMarks[columnKey] = nextMark;
          itemChanged = true;
        }
      }

      if (itemChanged) {
        item.manualStageMarks = normalizeManualStageMarks(item.manualStageMarks);
        item.manualStageClears = normalizeManualStageClears(item.manualStageClears);
        item.overallStatus = calculateItemOverallStatus(item.stages, item.manualStageMarks);
        item.updatedAt = new Date().toISOString();
        touchedOrderIds.add(orderId);
        changed = true;
      }
    }

    if (!changed) return [];

    for (const orderId of touchedOrderIds) {
      const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
      if (order) {
        syncOrderStatus(order);
      }
    }

    save();
    return db.orders.filter(order => touchedOrderIds.has(order._id));
  },

  setManualDateOverrides(entries = [], payload = {}) {
    const db = load();
    ensureOrders(db);
    const columnKey = String(payload?.columnKey || '').trim();
    const date = String(payload?.date || '').trim();
    const startDate = String(payload?.startDate || '').trim();
    const endDate = String(payload?.endDate || '').trim();
    const actorMeta = normalizeStageActorMeta(payload?.actor?.label || payload?.actor || '', payload?.actor || {});
    const actorLabel = String(actorMeta.label || payload?.actor?.label || payload?.actor || '').trim();
    const touchedOrderIds = new Set();
    let changed = false;

    for (const entry of Array.isArray(entries) ? entries : []) {
      const orderId = String(entry?.orderId || '').trim();
      const itemId = String(entry?.itemId || '').trim();
      if (!orderId) continue;

      const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
      if (!order) continue;

      if (columnKey === 'duration') {
        const currentOverrides = normalizeOrderManualDateOverrides(order.manualDateOverrides);
        const nextOverrides = {
          startDate: startDate || '',
          endDate: endDate || '',
        };
        if (JSON.stringify(currentOverrides) !== JSON.stringify(nextOverrides)) {
          order.manualDateOverrides = nextOverrides;
          changed = true;
        }
        touchedOrderIds.add(orderId);
        continue;
      }

      if ((columnKey !== 'itemStartDate' && columnKey !== 'itemEndDate') || !itemId || !date) {
        continue;
      }

      const item = getOrderItem(order, itemId);
      if (!item) continue;
      const currentOverrides = normalizeOrderManualDateOverrides(order.manualDateOverrides);
      const currentMarks = normalizeManualStageMarks(item.manualStageMarks);
      const currentClears = normalizeManualStageClears(item.manualStageClears);
      const nextLegendKey = (columnKey === 'itemStartDate' || columnKey === 'itemEndDate')
        ? ''
        : String(entry?.legendKey || currentMarks[columnKey]?.legendKey || '').trim();
      const nextMark = {
        ...(currentMarks[columnKey] || {}),
        legendKey: nextLegendKey,
        updatedAt: new Date(`${date}T00:00:00.000Z`).toISOString(),
        updatedBy: actorLabel,
        ownerId: String(actorMeta.employeeId || currentMarks[columnKey]?.ownerId || '').trim(),
        ownerName: actorLabel || String(currentMarks[columnKey]?.ownerName || '').trim(),
      };

      if (JSON.stringify(currentMarks[columnKey] || {}) !== JSON.stringify(nextMark)) {
        item.manualStageMarks = {
          ...currentMarks,
          [columnKey]: nextMark,
        };
        changed = true;
      }
      if (currentClears[columnKey]) {
        const nextClears = { ...currentClears };
        delete nextClears[columnKey];
        item.manualStageClears = nextClears;
        changed = true;
      }
      if (currentOverrides.startDate || currentOverrides.endDate) {
        order.manualDateOverrides = { startDate: '', endDate: '' };
        changed = true;
      }
      item.updatedAt = new Date().toISOString();
      touchedOrderIds.add(orderId);
    }

    if (!changed) return db.orders.filter(order => touchedOrderIds.has(order._id));

    for (const orderId of touchedOrderIds) {
      const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
      if (order) {
        syncOrderStatus(order);
      }
    }

    save();
    return db.orders.filter(order => touchedOrderIds.has(order._id));
  },

  syncStagesWithProcessSteps() {
    const db = load();
    ensureOrders(db);
    const steps = ProcessStepStore.findAll().slice().sort(compareSteps);
    let changed = false;

    for (const order of db.orders) {
      for (const item of order.items || []) {
        const nextStages = syncSingleOrderStages(item, steps);
        const nextOverallStatus = calculateItemOverallStatus(nextStages, item.manualStageMarks);
        const currentStages = JSON.stringify(item.stages || []);

        if (currentStages !== JSON.stringify(nextStages)) {
          item.stages = nextStages;
          changed = true;
        }

        if (item.overallStatus !== nextOverallStatus) {
          item.overallStatus = nextOverallStatus;
          changed = true;
        }
      }
      if (cleanupLegacyOrderFields(order)) {
        changed = true;
      }
      for (const item of order.items || []) {
        const currentAttachments = JSON.stringify(item.attachments || []);
        const nextAttachments = JSON.stringify(normalizeOrderAttachments(item.attachments));
        if (currentAttachments !== nextAttachments) {
          item.attachments = JSON.parse(nextAttachments);
          changed = true;
        }
        const currentPaintAttachments = JSON.stringify(item.paintAttachments || []);
        const nextPaintAttachments = JSON.stringify(normalizeOrderAttachments(item.paintAttachments));
        if (currentPaintAttachments !== nextPaintAttachments) {
          item.paintAttachments = JSON.parse(nextPaintAttachments);
          changed = true;
        }
      }
      const manufacturingMeta = deriveOrderManufacturingMeta(order);
      if (order.startDate !== manufacturingMeta.startDate) {
        order.startDate = manufacturingMeta.startDate;
        changed = true;
      }
      if (order.endDate !== manufacturingMeta.endDate) {
        order.endDate = manufacturingMeta.endDate;
        changed = true;
      }
    }

    if (changed) {
      save();
    }

    return changed;
  },

  count() {
    return this.findAll().length;
  },

  saveAttachment(orderId, itemId, attachment = {}, { overwrite = false, scope = '' } = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) {
      return { status: 'order_not_found' };
    }
    const item = getOrderItem(order, itemId);
    if (!item) {
      return { status: 'item_not_found' };
    }

    const normalizedAttachment = normalizeOrderAttachments([attachment])[0];
    if (!normalizedAttachment) {
      return { status: 'invalid' };
    }

    const normalizedScope = String(scope || '').trim().toLowerCase();
    const attachmentFieldName = getAttachmentFieldName(scope);
    const isSingleImageField = normalizedScope === 'render';
    const currentAttachments = normalizeOrderAttachments(item[attachmentFieldName]);
    const duplicateIndex = findAttachmentIndexByName(currentAttachments, normalizedAttachment.name);

    if (isSingleImageField && overwrite) {
      const existingAttachment = Array.isArray(currentAttachments) && currentAttachments.length ? currentAttachments[0] : null;
      item[attachmentFieldName] = normalizeOrderAttachments([normalizedAttachment]);
      item.updatedAt = new Date().toISOString();
      syncOrderStatus(order);
      save();
      return {
        status: existingAttachment ? 'overwritten' : 'created',
        attachment: normalizedAttachment,
        replacedAttachment: existingAttachment,
      };
    }

    if (duplicateIndex !== -1) {
      const existingAttachment = currentAttachments[duplicateIndex];
      if (!overwrite) {
        return {
          status: 'conflict',
          existingAttachment,
        };
      }

      const overwrittenAttachment = {
        ...normalizedAttachment,
        attachmentId: existingAttachment.attachmentId,
      };
      currentAttachments[duplicateIndex] = overwrittenAttachment;
      item[attachmentFieldName] = normalizeOrderAttachments(currentAttachments);
      item.updatedAt = new Date().toISOString();
      syncOrderStatus(order);
      save();
      return {
        status: 'overwritten',
        attachment: overwrittenAttachment,
        replacedAttachment: existingAttachment,
      };
    }

    item[attachmentFieldName] = normalizeOrderAttachments([...(item[attachmentFieldName] || []), normalizedAttachment]);
    item.updatedAt = new Date().toISOString();
    syncOrderStatus(order);
    save();
    return {
      status: 'created',
      attachment: normalizedAttachment,
      replacedAttachment: null,
    };
  },

  deleteAttachment(orderId, itemId, attachmentId, { scope = '' } = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return 'item_not_found';

    const normalizedAttachmentId = String(attachmentId || '').trim();
    const attachmentFieldName = getAttachmentFieldName(scope);
    const currentAttachments = normalizeOrderAttachments(item[attachmentFieldName]);
    const deletedAttachment = currentAttachments.find((attachment) => attachment.attachmentId === normalizedAttachmentId) || null;
    const nextAttachments = currentAttachments.filter((attachment) => attachment.attachmentId !== normalizedAttachmentId);
    if (!deletedAttachment) return false;

    item[attachmentFieldName] = nextAttachments;
    item.updatedAt = new Date().toISOString();
    syncOrderStatus(order);
    save();
    return deletedAttachment;
  },

  getAttachment(orderId, itemId, attachmentId, { scope = '' } = {}) {
    const db = load();
    ensureOrders(db);
    const order = db.orders.find((currentOrder) => currentOrder._id === orderId);
    if (!order) return null;
    const item = getOrderItem(order, itemId);
    if (!item) return 'item_not_found';

    const normalizedAttachmentId = String(attachmentId || '').trim();
    const attachmentFieldName = getAttachmentFieldName(scope);
    return normalizeOrderAttachments(item[attachmentFieldName]).find((attachment) => attachment.attachmentId === normalizedAttachmentId) || false;
  },

  buildInitialStages,
  calculateOverallStatus,
  calculateItemOverallStatus,
  getOrderComments,
  getMaterialRequestItemDisplayName,
  getOrderItem,
  getOrderOverallStatus,
  getOrderPrimaryItem,
  getOrderPrimaryMaterial,
  getOrderPrimaryName,
  getOrderPrimaryNotes,
  getOrderPrimaryQuantity,
  getOrderStages,
  deriveOrderManufacturingMeta,
  getManualStageLegendKey,
  ensureOrders,
};

module.exports = OrderStore;
