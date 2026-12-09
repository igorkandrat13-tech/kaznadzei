import React, { useCallback, useMemo, useState } from 'react';
import { generatePinCode } from '../adminUI';
import { Button, Modal, ModalHeader } from '../ui';
import { apiFetch, parseJsonSafely } from '../api';

function hexToRgb(hex) {
  const normalized = String(hex || '').trim().replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) return null;
  return {
    r: parseInt(normalized.slice(0, 2), 16),
    g: parseInt(normalized.slice(2, 4), 16),
    b: parseInt(normalized.slice(4, 6), 16),
  };
}

function getReadableTextColor(backgroundHex) {
  const rgb = hexToRgb(backgroundHex);
  if (!rgb) return '#173857';
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
  return luminance > 0.62 ? '#173857' : '#F7FBFF';
}

function toRgba(hex, alpha) {
  const rgb = hexToRgb(hex);
  if (!rgb) return `rgba(23, 56, 87, ${alpha})`;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`;
}

function getStatusBadgeStyle(level) {
  switch (String(level || 'none')) {
    case 'great':
      return { background: '#e8f6ec', border: '1px solid #bfe6cd', color: '#2d7a4a' };
    case 'ok':
      return { background: '#eaf3fb', border: '1px solid #c6e0f5', color: '#1f4f7a' };
    case 'soon':
      return { background: '#fff7e0', border: '1px solid #f3e0a3', color: '#8a6a11' };
    case 'expired':
      return { background: '#fde9e9', border: '1px solid #f3bdbd', color: '#a8272a' };
    case 'warning':
      return { background: '#fff1e5', border: '1px solid #f6cfb0', color: '#9c5a1d' };
    case 'none':
    default:
      return { background: '#f3f4f6', border: '1px solid #d9dce1', color: '#565a63' };
  }
}

function getStatusIcon(level) {
  switch (String(level || 'none')) {
    case 'great':
    case 'ok':
      return '✅';
    case 'soon':
      return '🟡';
    case 'expired':
      return '🔴';
    case 'warning':
      return '🟠';
    default:
      return '⚪';
  }
}

function formatDateRu(isoDate) {
  const s = String(isoDate || '').trim();
  if (!s) return '';
  try {
    const d = new Date(s);
    if (Number.isNaN(+d)) return s;
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch (_) {
    return s;
  }
}

function EmployeeModal({
  mode,
  employee,
  employeeForm,
  setEmployeeForm,
  onAdd,
  onUpdate,
  onClose,
  saving = false,
  columnOptions = [],
  sessionStatus = null,
  refreshingSession = false,
  onRefreshSession = null,
  lastRefreshResult = null,
  menuButtonCheckLoading = false,
  onCheckMenuButton = null,
  lastMenuButtonCheck = null,
}) {
  if (!mode) return null;

  const decoratedColumnOptions = useMemo(() => {
    return columnOptions.map((column) => {
      const previewColor = column.previewColor || '#DCEBFA';
      const textColor = getReadableTextColor(previewColor);
      return {
        ...column,
        previewColor,
        textColor,
        descriptionColor: toRgba(textColor, 0.78),
        borderColor: toRgba(textColor, 0.18),
        shadowColor: toRgba(textColor, 0.12),
      };
    });
  }, [columnOptions]);

  const copyLink = useCallback(async (text) => {
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(String(text || ''));
      } else {
        const ta = document.createElement('textarea');
        ta.value = String(text || '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch (_) { /* ignore */ }
        document.body.removeChild(ta);
      }
    } catch (_) { /* ignore */ }
  }, []);

  const badgeStyle = getStatusBadgeStyle(sessionStatus?.statusLevel);
  const statusIcon = getStatusIcon(sessionStatus?.statusLevel);
  const expiresAt = lastRefreshResult?.expiresAt || sessionStatus?.expiresAt;
  const expiresLabel = formatDateRu(expiresAt) || '';
  const lastSeenLabel = formatDateRu(sessionStatus?.telegramLastSeenAt) || '';
  const authorizedLabel = formatDateRu(sessionStatus?.telegramAuthorizedAt) || '';
  const webAppUrl = lastRefreshResult?.employeeWebAppUrl || '';
  const isSupplyMenu = lastMenuButtonCheck?.botKind === 'supply';
  const menuReady = isSupplyMenu ? lastMenuButtonCheck.urlsMatch : lastMenuButtonCheck?.hasEmployeeToken;
  const refreshButtonVariant = (sessionStatus?.statusLevel === 'expired' || sessionStatus?.statusLevel === 'soon')
    ? 'success'
    : 'primary';
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsResult, setDiagnosticsResult] = useState(null);
  const [botKindsDropdownOpen, setBotKindsDropdownOpen] = useState(false);

  const BOT_KIND_OPTIONS = [
    {
      key: 'primary',
      title: 'Основной бот (этапы / статусы заказов)',
      subtitle: 'Мастерские, производственные этапы, уведомления о статусах заказов.',
    },
    {
      key: 'supply',
      title: 'Бот отдела снабжения (заявки / закупки)',
      subtitle: 'Заявки на расходники, запчасти, детали и другие закупки.',
    },
  ];

  const currentBotKinds = Array.isArray(employeeForm?.telegramBotKinds)
    ? employeeForm.telegramBotKinds.slice()
    : (String(employeeForm?.telegramBotKind || 'primary').trim() === 'supply' ? ['supply'] : ['primary']);
  const botKindsSummary = (() => {
    if (currentBotKinds.length >= BOT_KIND_OPTIONS.length) return 'Выбраны все боты';
    if (currentBotKinds.length === 0) return 'Не выбран ни один бот';
    return currentBotKinds
      .map((k) => (BOT_KIND_OPTIONS.find((o) => o.key === k)?.title || k))
      .join(' + ');
  })();

  const toggleBotKind = (kind) => {
    const current = Array.isArray(employeeForm?.telegramBotKinds) ? [...employeeForm.telegramBotKinds] : [];
    const exists = current.includes(kind);
    let next = exists ? current.filter((k) => k !== kind) : Array.from(new Set([...current, kind]));
    if (!next.length) next = ['primary'];
    const singleKind = next.includes('supply') && !next.includes('primary') ? 'supply' : 'primary';
    setEmployeeForm({ ...employeeForm, telegramBotKinds: next, telegramBotKind: singleKind });
  };

  const runEmployeeTokenDiagnostics = useCallback(async () => {
    try {
      setDiagnosticsLoading(true);
      const sessionToken = lastRefreshResult?.sessionToken || '';
      const effectiveEmployeeId = String(
        employee?._id || employeeForm?._id || '',
      ).trim();
      const res = await apiFetch('/api/telegram/diagnostics/token-flow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionToken,
          initData: '',
          unsafeUser: null,
          employeeId: effectiveEmployeeId,
        }),
      });
      const data = await parseJsonSafely(res);
      setDiagnosticsResult(data || null);
    } catch (_err) {
      setDiagnosticsResult({ ok: false, steps: [], error: String(_err?.message || _err || 'Network error') });
    } finally {
      setDiagnosticsLoading(false);
    }
  }, [employee?._id, employeeForm?._id, lastRefreshResult?.sessionToken]);

  return (
    <Modal open={Boolean(mode)} onClose={onClose} closeDisabled={saving} size="lg">
      <ModalHeader
        title={mode === 'edit' ? 'Редактировать сотрудника' : 'Добавить сотрудника'}
        subtitle="Параметры входа в Telegram-бот, должность и закрепленные производственные колонки."
        onClose={onClose}
        closeDisabled={saving}
      />

      <div className="form-group">
        <label>ФИО</label>
        <input
          value={employeeForm?.fullName || ''}
          onChange={e => setEmployeeForm({ ...employeeForm, fullName: e.target.value })}
          placeholder="Например: Иванов Иван Иванович"
          disabled={saving}
        />
      </div>

      <div className="form-group">
        <label>Должность</label>
        <input
          value={employeeForm?.role || ''}
          onChange={e => setEmployeeForm({ ...employeeForm, role: e.target.value })}
          placeholder="Например: Столяр, Маляр, Технолог"
          disabled={saving}
        />
        <div className="text-small text-subtle" style={{ marginTop: 6 }}>
          Должность вводится вручную. Если сотрудник работает с QR-этапами, указывайте понятное рабочее название без выпадающего списка.
        </div>
      </div>

      <div className="form-group">
        <label>Telegram username</label>
        <input
          value={employeeForm?.telegramUsername || ''}
          onChange={e => setEmployeeForm({ ...employeeForm, telegramUsername: e.target.value })}
          placeholder="@username"
          disabled={saving}
        />
      </div>

      <div className="form-group">
        <label>Привязка к Telegram-ботам</label>
        <div
          className="telegram-bot-kind-dropdown"
          style={{
            position: 'relative',
            width: '100%',
          }}
        >
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setBotKindsDropdownOpen((v) => !v)}
            disabled={saving}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              textAlign: 'left',
              padding: '10px 12px',
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {botKindsSummary}
            </span>
            <span aria-hidden="true" style={{ paddingLeft: 12, flexShrink: 0 }}>
              {botKindsDropdownOpen ? '▲' : '▼'}
            </span>
          </button>
          {botKindsDropdownOpen ? (
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: 'calc(100% + 6px)',
                zIndex: 20,
                background: '#ffffff',
                border: '1px solid #d7e3f1',
                borderRadius: 8,
                boxShadow: '0 6px 14px rgba(23, 56, 87, 0.10)',
                overflow: 'hidden',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {BOT_KIND_OPTIONS.map((opt) => {
                const checked = currentBotKinds.includes(opt.key);
                return (
                  <label
                    key={opt.key}
                    className="telegram-bot-kind-row"
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 12,
                      padding: '12px 14px',
                      cursor: saving ? 'not-allowed' : 'pointer',
                      borderBottom:
                        opt.key !== BOT_KIND_OPTIONS[BOT_KIND_OPTIONS.length - 1].key
                          ? '1px solid #eaf1fa'
                          : 'none',
                      userSelect: 'none',
                      background: checked ? '#f5faff' : '#ffffff',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleBotKind(opt.key)}
                      disabled={saving}
                      style={{
                        marginTop: 2,
                        width: 18,
                        height: 18,
                        flexShrink: 0,
                      }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, color: '#173857' }}>{opt.title}</div>
                      <div
                        className="text-small text-subtle"
                        style={{ marginTop: 4, lineHeight: 1.45 }}
                      >
                        {opt.subtitle}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          ) : null}
        </div>
        <div className="text-small text-subtle" style={{ marginTop: 8 }}>
          Отметьте оба бота — тогда сотрудник сможет авторизоваться в каждом из них под одной карточкой (один PIN подряд в каждом боте) и будет получать уведомления от обоих сразу.
        </div>
      </div>

      <div className="form-group" style={{ marginBottom: 0 }}>
          <label>PIN-код</label>
          <div className="modal-actions-group">
            <input
              value={employeeForm?.pinCode || ''}
              onChange={e => setEmployeeForm({ ...employeeForm, pinCode: e.target.value })}
              placeholder="Код для Telegram-бота"
              disabled={saving}
            />
            <Button
              variant="secondary"
              className="employee-pin-generate-btn"
              disabled={saving}
              onClick={() => setEmployeeForm({ ...employeeForm, pinCode: generatePinCode() })}
            >
              Сгенерировать
            </Button>
          </div>
      </div>

      {mode === 'edit' && (
        <div className="form-group" style={{
          marginTop: 18,
          padding: 14,
          borderRadius: 10,
          background: 'linear-gradient(180deg,#fafbfc,#f5f7fb)',
          border: '1px solid #e3e7ee',
        }}>
          <div style={{
            fontSize: 13,
            fontWeight: 700,
            marginBottom: 10,
            color: '#173857',
          }}>
            🔐 Статус Telegram-авторизации (токен на {Number(sessionStatus?.ttlDays || 1825) || 1825} дней)
          </div>

          {!sessionStatus && (
            <div style={{ fontSize: 13, color: '#565a63' }}>
              Загружаю статус токена...
            </div>
          )}

          {sessionStatus && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 12px',
                borderRadius: 8,
                fontSize: 13,
                fontWeight: 600,
                background: badgeStyle.background,
                border: badgeStyle.border,
                color: badgeStyle.color,
              }}>
                <span>{statusIcon}</span>
                <span>{sessionStatus?.statusLabel || '—'}</span>
              </div>

              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: 8,
                fontSize: 12,
                color: '#4b5059',
              }}>
                {authorizedLabel && (
                  <div>
                    <div style={{ fontWeight: 700, marginBottom: 2 }}>Авторизован:</div>
                    <div>{authorizedLabel}</div>
                  </div>
                )}
                {lastSeenLabel && (
                  <div>
                    <div style={{ fontWeight: 700, marginBottom: 2 }}>Последний вход:</div>
                    <div>{lastSeenLabel}</div>
                  </div>
                )}
                {expiresLabel && (
                  <div>
                    <div style={{ fontWeight: 700, marginBottom: 2 }}>Истекает:</div>
                    <div>{expiresLabel}</div>
                  </div>
                )}
                {sessionStatus?.telegramUsername && (
                  <div>
                    <div style={{ fontWeight: 700, marginBottom: 2 }}>Username:</div>
                    <div>{sessionStatus.telegramUsername}</div>
                  </div>
                )}
                {!sessionStatus?.hasTelegramLink && (
                  <div style={{ gridColumn: '1 / -1' }}>
                    Этот сотрудник ещё не связан с Telegram. Попросите его нажать «Сканер QR» в меню бота и ввести свой PIN-код.
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 2 }}>
                <Button
                  variant={refreshButtonVariant}
                  onClick={() => onRefreshSession && onRefreshSession()}
                  disabled={refreshingSession || saving || !onRefreshSession}
                >
                  {refreshingSession
                    ? 'Продлеваю...'
                    : '🔄 Продлить токен на 5 лет'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={runEmployeeTokenDiagnostics}
                  disabled={diagnosticsLoading || saving}
                >
                  {diagnosticsLoading ? 'Диагностика...' : '🔍 Диагностика токена'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => onCheckMenuButton && onCheckMenuButton()}
                  disabled={menuButtonCheckLoading || saving || !onCheckMenuButton}
                >
                  {menuButtonCheckLoading ? 'Проверка...' : '☰ Проверить Menu Button'}
                </Button>
              </div>

              {diagnosticsResult && (
                <div style={{
                  marginTop: 10,
                  background: '#f5f7fb',
                  border: '1px solid #d9dfeb',
                  borderRadius: 8,
                  padding: 10,
                  fontSize: 12,
                  fontFamily: 'monospace',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  color: '#1f3046',
                  maxHeight: 280,
                  overflowY: 'auto',
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, fontFamily: 'system-ui, sans-serif', fontSize: 13 }}>
                    <span style={{ fontWeight: 700 }}>
                      {diagnosticsResult.ok ? '✅ Авторизация работает' : '❌ Найдена проблема'}
                    </span>
                    <Button variant="secondary" onClick={() => copyLink(JSON.stringify(diagnosticsResult, null, 2))}>
                      📋 Скопировать JSON
                    </Button>
                  </div>
                  {JSON.stringify(diagnosticsResult, null, 2)}
                </div>
              )}

              {lastMenuButtonCheck && (
                <div style={{
                  marginTop: 10,
                  background: menuReady ? '#eefbf2' : '#fff8e5',
                  border: `1px solid ${menuReady ? '#c9ecd5' : '#f3e0a3'}`,
                  borderRadius: 8,
                  padding: 12,
                  fontSize: 12.5,
                  lineHeight: 1.55,
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <div style={{ fontWeight: 700, color: menuReady ? '#2d7a4a' : '#8a6a11' }}>
                    {isSupplyMenu
                      ? (menuReady ? 'Меню «Текущие заявки» настроено' : 'Меню «Текущие заявки» не настроено')
                      : (lastMenuButtonCheck.hasEmployeeToken ? '✅ Menu Button настроен (с токеном)' : lastMenuButtonCheck.type === 'web_app' ? '🟡 Menu Button web_app (но токен отсутствует в URL!)' : lastMenuButtonCheck.type === 'default' ? '🔴 Menu Button по умолчанию (не web_app!)' : lastMenuButtonCheck.hasChatId ? '⚪ Menu Button: нет настроен' : '⚪ Сотрудник не связан с Telegram')}
                    </div>
                    <Button variant="secondary" onClick={() => copyLink(JSON.stringify(lastMenuButtonCheck, null, 2))}>
                      📋 JSON
                    </Button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '6px 14px', fontFamily: 'system-ui, sans-serif' }}>
                    <div>
                      <strong>Тип:</strong> {lastMenuButtonCheck.type || '—'}
                    </div>
                    <div>
                      <strong>Chat ID:</strong> {lastMenuButtonCheck.chatId || '—'}
                    </div>
                    {!isSupplyMenu && <div>
                      <strong>Токен в URL:</strong> {lastMenuButtonCheck.hasEmployeeToken ? '✅ Есть' : '❌ Нет'}
                    </div>}
                  </div>
                  {lastMenuButtonCheck.urlPreview && (
                    <div style={{ marginTop: 6, fontFamily: 'monospace', fontSize: 11, background: '#fff', border: '1px solid #d9dfeb', borderRadius: 6, padding: '6px 8px', wordBreak: 'break-all', color: '#1f3046' }}>
                      <strong>URL:</strong> {lastMenuButtonCheck.urlPreview}
                    </div>
                  )}
                </div>
              )}

              {lastRefreshResult?.ok && webAppUrl && (
                <div style={{
                  marginTop: 6,
                  padding: 12,
                  borderRadius: 8,
                  background: '#eefbf2',
                  border: '1px solid #c9ecd5',
                  fontSize: 13,
                  lineHeight: 1.55,
                }}>
                  <div style={{ fontWeight: 700, color: '#2d7a4a', marginBottom: 6 }}>
                    ✅ Токен продлён! Действует до {formatDateRu(lastRefreshResult.expiresAt)}.
                  </div>
                  <div style={{ marginBottom: 6, color: '#23394f' }}>
                    Сотруднику достаточно открыть бота и нажать кнопку сканера слева от поля ввода.
                  </div>
                  {lastRefreshResult?.sessionToken && (
                    <div style={{
                      display: 'flex',
                      gap: 8,
                      alignItems: 'center',
                      flexWrap: 'wrap',
                    }}>
                      <div style={{
                        flex: '1 1 240px',
                        minWidth: 240,
                        background: '#ffffff',
                        border: '1px solid #d9dfeb',
                        borderRadius: 6,
                        padding: '6px 10px',
                        fontFamily: 'monospace',
                        fontSize: 12,
                        wordBreak: 'break-all',
                        color: '#1f3046',
                      }}>
                        {webAppUrl}
                      </div>
                      <Button
                        variant="secondary"
                        onClick={() => copyLink(webAppUrl)}
                      >
                        📋 Копировать ссылку
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => copyLink(lastRefreshResult.sessionToken)}
                      >
                        📋 Копировать токен
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="form-group">
        <label>Колонки, за которые отвечает сотрудник</label>
        <div className="role-columns-picker">
          {decoratedColumnOptions.map((column) => {
            const equivalentKeys = Array.isArray(column.equivalentKeys) && column.equivalentKeys.length > 0
              ? column.equivalentKeys
              : [column.key];
            const checked = Array.isArray(employeeForm?.allowedColumns)
              && equivalentKeys.some((key) => employeeForm.allowedColumns.includes(key));
            return (
              <label
                key={column.key}
                className={`role-columns-picker-item ${checked ? 'role-columns-picker-item-selected' : ''}`}
                style={{
                  background: column.previewColor,
                  color: column.textColor,
                  borderColor: column.borderColor,
                  boxShadow: checked ? `0 12px 24px ${column.shadowColor}` : `0 6px 16px ${column.shadowColor}`,
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={saving}
                  onChange={(event) => {
                    const currentColumns = Array.isArray(employeeForm?.allowedColumns) ? employeeForm.allowedColumns : [];
                    const nextColumns = new Set(currentColumns);
                    equivalentKeys.forEach((key) => {
                      if (event.target.checked) {
                        nextColumns.add(key);
                      } else {
                        nextColumns.delete(key);
                      }
                    });
                    setEmployeeForm({
                      ...employeeForm,
                      allowedColumns: Array.from(nextColumns),
                    });
                  }}
                />
                <span className="role-columns-picker-body">
                  <span className="role-columns-picker-title" style={{ color: column.textColor }}>{column.label}</span>
                  {column.description ? (
                    <span className="role-columns-picker-description" style={{ color: column.descriptionColor }}>{column.description}</span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      </div>

      <div className="modal-actions">
        <Button variant="success" onClick={mode === 'edit' ? onUpdate : onAdd} disabled={saving}>
          {saving ? (mode === 'edit' ? 'Сохранение...' : 'Добавление...') : (mode === 'edit' ? 'Сохранить сотрудника' : 'Добавить сотрудника')}
        </Button>
        <Button onClick={onClose} disabled={saving}>Отмена</Button>
      </div>
    </Modal>
  );
}

export default EmployeeModal;
