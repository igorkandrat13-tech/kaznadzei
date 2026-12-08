import React from 'react';
import { useAppearance } from './AppearanceContext';
import './appearance.css';

const SNOWFLAKES = [
  { side: 'left', top: '9%', size: '10px', duration: '21s', delay: '-2s' },
  { side: 'right', top: '14%', size: '13px', duration: '29s', delay: '-16s' },
  { side: 'left', top: '35%', size: '8px', duration: '27s', delay: '-8s' },
  { side: 'right', top: '60%', size: '11px', duration: '23s', delay: '-20s' },
  { side: 'left', top: '75%', size: '9px', duration: '31s', delay: '-12s' },
];

export function AppearanceDecor({ appearance, preview = false }) {
  const { appearanceTheme: theme, appearanceAnimations } = appearance;
  if (theme === 'standard') return null;

  return (
    <div
      aria-hidden="true"
      className={`appearance-decor${preview ? ' appearance-decor-preview' : ' appearance-decor-viewport'}`}
      data-season={theme}
      data-motion={theme === 'new-year' && appearanceAnimations ? 'on' : 'off'}
    >
      <span className="appearance-corner appearance-corner-first appearance-sprite" />
      <span className="appearance-corner appearance-corner-last appearance-sprite" />
      {(theme === 'winter' || theme === 'new-year') && SNOWFLAKES.map(({ side, top, size, duration, delay }) => (
        <span
          key={top}
          className={`appearance-flake appearance-flake-${side}`}
          style={{ top, '--flake-size': size, '--flake-duration': duration, '--flake-delay': delay }}
        >
          ❄
        </span>
      ))}
    </div>
  );
}

export function AppearanceHeader({ theme }) {
  if (theme === 'standard') return null;
  return (
    <span className="appearance-header-detail" data-season={theme} aria-hidden="true">
      <span className="appearance-sprite" />
    </span>
  );
}

export function NewYearButtonDecoration({ theme }) {
  const { appearance } = useAppearance();
  if ((theme || appearance.appearanceTheme) !== 'new-year') return null;
  return <span aria-hidden="true" className="appearance-ornament" />;
}

export function NewYearModalDecoration() {
  return (
    <span aria-hidden="true" className="appearance-modal-decoration">
      <span className="appearance-sprite" />
      <span className="appearance-sprite" />
    </span>
  );
}
