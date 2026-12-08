import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { apiFetch, parseJsonSafely } from '../api';

export const APPEARANCE_THEMES = [
  { value: 'standard', label: 'Стандартное' },
  { value: 'spring', label: 'Весна' },
  { value: 'summer', label: 'Лето' },
  { value: 'autumn', label: 'Осень' },
  { value: 'winter', label: 'Зима' },
  { value: 'new-year', label: 'Новогоднее' },
  { value: 'may-9', label: '9 мая' },
];

const DEFAULT_APPEARANCE = { appearanceTheme: 'standard', appearanceAnimations: true };
const AppearanceContext = createContext({ appearance: DEFAULT_APPEARANCE });

function readAppearance(data) {
  if (!APPEARANCE_THEMES.some(({ value }) => value === data?.appearanceTheme) || typeof data?.appearanceAnimations !== 'boolean') {
    throw new Error('Сервер не вернул настройки оформления.');
  }
  return { appearanceTheme: data.appearanceTheme, appearanceAnimations: data.appearanceAnimations };
}

export function AppearanceProvider({ children }) {
  const [appearance, setAppearance] = useState(DEFAULT_APPEARANCE);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const request = useRef(0);

  const refresh = useCallback(async () => {
    const requestId = ++request.current;
    try {
      const response = await apiFetch('/api/appearance');
      if (!response.ok) throw new Error('Не удалось загрузить оформление.');
      const next = readAppearance(await parseJsonSafely(response));
      if (requestId === request.current) {
        setAppearance(next);
        setLoadError('');
      }
    } catch (error) {
      if (requestId === request.current) setLoadError('Не удалось загрузить оформление.');
    } finally {
      if (requestId === request.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      request.current++;
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [refresh]);

  const apply = useCallback(async (draft) => {
    const response = await apiFetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    });
    const data = await parseJsonSafely(response);
    if (!response.ok) throw new Error(data?.message || 'Не удалось сохранить оформление.');
    const next = readAppearance(data);
    request.current++;
    setAppearance(next);
    setLoading(false);
    setLoadError('');
  }, []);

  return (
    <AppearanceContext.Provider value={{ appearance, loading, loadError, refresh, apply }}>
      {children}
    </AppearanceContext.Provider>
  );
}

export function useAppearance() {
  return useContext(AppearanceContext);
}
