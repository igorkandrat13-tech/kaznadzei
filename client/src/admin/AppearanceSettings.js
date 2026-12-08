import React, { useState } from 'react';
import { SectionHeader } from '../adminUI';
import { toUserErrorMessage } from '../api';
import { APPEARANCE_THEMES, useAppearance } from '../appearance/AppearanceContext';
import { AppearanceDecor, AppearanceHeader, NewYearButtonDecoration, NewYearModalDecoration } from '../appearance/AppearanceDecor';
import { Button, getButtonClassName } from '../ui';

const SAMPLE_ITEMS = [
  { room: 'Кухня', name: 'Шкаф', status: 'Готово' },
  { room: 'Гостиная', name: 'Стол', status: 'В работе' },
  { room: 'Гостиная', name: 'Полка', status: 'Ожидает' },
];

function AppearancePreview({ appearance, showModal }) {
  const { appearanceTheme: theme } = appearance;
  const themeLabel = APPEARANCE_THEMES.find(({ value }) => value === theme).label;

  return (
    <figure className="appearance-preview" aria-label={`${showModal ? 'Модальное окно' : 'Таблица заказов'}. Оформление «${themeLabel}».`} role="img">
      <AppearanceDecor appearance={appearance} preview />
      <div className="appearance-preview-brand">
        <AppearanceHeader appearance={appearance} />
        <strong>Kaznadzei</strong>
      </div>
      <div className="appearance-preview-content">
        <div className="appearance-preview-toolbar">
          <strong>Заказы</strong>
          <span className={getButtonClassName({ size: 'sm', className: 'orders-header-create-btn appearance-button-anchor' })}>
            Новый заказ
            <NewYearButtonDecoration previewAppearance={appearance} />
          </span>
        </div>
        <table className="appearance-preview-table">
          <thead>
            <tr><th>№ заказа</th><th>Помещение</th><th>Изделие</th><th>Этап</th></tr>
          </thead>
          <tbody>
            {SAMPLE_ITEMS.map(({ room, name, status }, index) => (
              <tr key={name}>
                {index === 0 && <td rowSpan={SAMPLE_ITEMS.length}>99</td>}
                <td>{room}</td><td>{name}</td>
                <td><span className={`appearance-preview-stage appearance-preview-stage-${index}`}>{status}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {showModal && (
        <div className="appearance-preview-overlay">
          <div className="appearance-preview-dialog-frame">
            {theme === 'new-year' && <NewYearModalDecoration animated={appearance.appearanceAnimations} />}
            <div className="appearance-preview-dialog">
              <div className="appearance-preview-dialog-title">Новый заказ <span aria-hidden="true">×</span></div>
              <div className="appearance-preview-fields">
                <div><span>Номер заказа</span><strong>100</strong></div>
                <div><span>Заказчик</span><strong>Тестовый заказчик</strong></div>
              </div>
              <div className="appearance-preview-dialog-actions">
                <span className={getButtonClassName({ size: 'sm' })}>Отмена</span>
                <span className={getButtonClassName({ variant: 'success', size: 'sm' })}>Создать заказ</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </figure>
  );
}

export default function AppearanceSettings() {
  const { appearance, loading, loadError, refresh, apply } = useAppearance();
  const [draft, setDraft] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const selected = draft || appearance;
  const changed = selected.appearanceTheme !== appearance.appearanceTheme || selected.appearanceAnimations !== appearance.appearanceAnimations;

  const change = (field, value) => {
    setDraft({ ...selected, [field]: value });
    setSaved(false);
    setError('');
  };

  const handleApply = async () => {
    if (!changed || saving) return;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      await apply(selected);
      setDraft(null);
      setSaved(true);
    } catch (requestError) {
      setError(toUserErrorMessage(requestError, 'Не удалось сохранить оформление.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card appearance-settings">
      <SectionHeader title="Оформление" description="Настройка применяется для всех пользователей приложения." />
      {(error || loadError) && (
        <div role="alert" className="settings-alert settings-alert-error">
          {error || loadError}
          {loadError && <Button size="sm" onClick={refresh}>Повторить</Button>}
        </div>
      )}
      {saved && <div role="status" className="settings-alert settings-alert-success">Оформление применено.</div>}
      <div className="appearance-settings-grid">
        <div className="appearance-controls">
          <label htmlFor="appearance-theme">Тема</label>
          <div className="appearance-theme-field" data-season={selected.appearanceTheme}>
            <span className="appearance-theme-swatch" aria-hidden="true" />
            <select
              id="appearance-theme"
              value={selected.appearanceTheme}
              onChange={(event) => change('appearanceTheme', event.target.value)}
              disabled={loading || saving}
            >
              {APPEARANCE_THEMES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <label className="appearance-motion-control">
            <input
              type="checkbox"
              checked={selected.appearanceAnimations}
              onChange={(event) => change('appearanceAnimations', event.target.checked)}
              disabled={loading || saving}
            />
            Анимация оформления
          </label>
        </div>
        <div className="appearance-preview-panel">
          <div className="appearance-preview-heading">
            <h3>Предпросмотр</h3>
            <div className="appearance-preview-switch" role="group" aria-label="Что показать в предпросмотре">
              <Button size="sm" variant={showModal ? 'default' : 'primary'} aria-pressed={!showModal} onClick={() => setShowModal(false)}>Заказы</Button>
              <Button size="sm" variant={showModal ? 'primary' : 'default'} aria-pressed={showModal} onClick={() => setShowModal(true)}>Модальное окно</Button>
            </div>
          </div>
          <AppearancePreview appearance={selected} showModal={showModal} />
        </div>
      </div>
      <div className="appearance-settings-actions">
        <Button variant="primary" disabled={!changed || loading || saving || Boolean(loadError)} onClick={handleApply}>
          {saving ? 'Сохранение…' : 'Применить'}
        </Button>
      </div>
    </section>
  );
}
