import React from 'react';
import { useAppearance } from './AppearanceContext';
import './appearance.css';

const SNOWFLAKES = [
  { left: '4%', top: '10%', size: '12px', duration: '23s', delay: '-7s', drift: '15px' },
  { left: '92%', top: '13%', size: '13px', duration: '27s', delay: '-12s', drift: '-20px' },
  { left: '12%', top: '34%', size: '10px', duration: '21s', delay: '-6s', drift: '-13px' },
  { left: '85%', top: '52%', size: '11px', duration: '29s', delay: '-8s', drift: '17px' },
  { left: '7%', top: '73%', size: '9px', duration: '26s', delay: '-11s', drift: '12px' },
  { left: '22%', top: '20%', size: '9px', duration: '28s', delay: '-22s', drift: '19px' },
  { left: '76%', top: '30%', size: '10px', duration: '25s', delay: '-4s', drift: '-17px' },
  { left: '56%', top: '9%', size: '9px', duration: '31s', delay: '-19s', drift: '23px' },
  { left: '94%', top: '68%', size: '12px', duration: '24s', delay: '-17s', drift: '-18px' },
];

function motionValue(animations) {
  return animations ? 'on' : 'off';
}

export function AppearanceDecor({ appearance, preview = false }) {
  const { appearanceTheme: theme, appearanceAnimations } = appearance;
  if (theme === 'standard') return null;

  return (
    <>
      <div
        aria-hidden="true"
        className={`appearance-decor${preview ? ' appearance-decor-preview' : ' appearance-decor-viewport'}`}
        data-season={theme}
      >
        <span className="appearance-corner appearance-corner-first appearance-sprite" />
        <span className="appearance-corner appearance-corner-last appearance-sprite" />
      </div>
      {(theme === 'winter' || theme === 'new-year') && (
        <div
          aria-hidden="true"
          className={`appearance-snow ${preview ? 'appearance-snow-preview' : 'appearance-snow-viewport'}`}
          data-motion={motionValue(theme === 'new-year' && appearanceAnimations)}
        >
          {SNOWFLAKES.map(({ left, top, size, duration, delay, drift }) => (
            <span
              key={left}
              className="appearance-flake"
              style={{ left, top, '--flake-size': size, '--flake-duration': duration, '--flake-delay': delay, '--flake-drift': drift }}
            >
              ❄
            </span>
          ))}
        </div>
      )}
    </>
  );
}

function Ornament({ color, animated, className }) {
  return <span aria-hidden="true" className={`appearance-ornament appearance-ornament-${color} ${className}`} data-motion={motionValue(animated)} />;
}

export function AppearanceHeader({ appearance }) {
  const { appearanceTheme: theme, appearanceAnimations } = appearance;
  if (theme === 'standard') return null;
  if (theme === 'new-year') {
    return (
      <span className="appearance-holiday-header" aria-hidden="true" data-motion={motionValue(appearanceAnimations)}>
        <span className="appearance-garland appearance-garland-left">
          <span className="appearance-sprite appearance-sprig" />
          <Ornament color="ruby" animated={appearanceAnimations} className="appearance-garland-ornament" />
          <Ornament color="gold" animated={appearanceAnimations} className="appearance-garland-ornament" />
          <Ornament color="blue" animated={appearanceAnimations} className="appearance-garland-ornament" />
        </span>
        <span className="appearance-garland appearance-garland-right">
          <span className="appearance-sprite appearance-sprig" />
          <Ornament color="gold" animated={appearanceAnimations} className="appearance-garland-ornament" />
          <Ornament color="ruby" animated={appearanceAnimations} className="appearance-garland-ornament" />
        </span>
      </span>
    );
  }
  return (
    <span className="appearance-header-detail" data-season={theme} aria-hidden="true">
      <span className="appearance-sprite" />
    </span>
  );
}

export function NewYearButtonDecoration({ previewAppearance, color = 'ruby' }) {
  const { appearance } = useAppearance();
  const selectedAppearance = previewAppearance || appearance;
  if (selectedAppearance.appearanceTheme !== 'new-year') return null;
  return <Ornament color={color} animated={selectedAppearance.appearanceAnimations} className="appearance-button-ornament" />;
}

export function NewYearModalDecoration({ animated }) {
  return (
    <span aria-hidden="true" className="appearance-modal-decoration" data-motion={motionValue(animated)}>
      <span className="appearance-sprite appearance-sprig appearance-modal-sprig-first" />
      <span className="appearance-sprite appearance-sprig appearance-modal-sprig-last" />
      <Ornament color="ruby" animated={animated} className="appearance-modal-ornament-first" />
      <Ornament color="gold" animated={animated} className="appearance-modal-ornament-last" />
    </span>
  );
}
