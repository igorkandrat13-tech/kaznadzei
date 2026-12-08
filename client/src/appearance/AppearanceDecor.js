import React from 'react';
import { useAppearance } from './AppearanceContext';
import './appearance.css';

const PARTICLES = [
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

const GARLAND_ORNAMENTS = {
  left: ['ruby', 'gold', 'blue'],
  right: ['gold', 'ruby'],
};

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
      <div
        aria-hidden="true"
        className={`appearance-particles ${preview ? 'appearance-particles-preview' : 'appearance-particles-viewport'}`}
        data-season={theme}
        data-motion={motionValue(appearanceAnimations)}
      >
        {(theme === 'may-9' ? PARTICLES.slice(0, 4) : PARTICLES).map(({ left, top, size, duration, delay, drift }) => (
          <span
            key={left}
            className="appearance-particle"
            style={{ left, top, '--particle-size': size, '--particle-duration': duration, '--particle-delay': delay, '--particle-drift': drift }}
          >
            <span className={`appearance-particle-mark${theme === 'autumn' ? ' appearance-sprite' : ''}`}>
              {theme === 'new-year' && '❄'}
            </span>
          </span>
        ))}
      </div>
    </>
  );
}

function Ornament({ color, animated, className }) {
  return <span aria-hidden="true" className={`appearance-ornament appearance-ornament-${color} ${className}`} data-motion={motionValue(animated)} />;
}

export function AppearanceHeader({ appearance }) {
  const { appearanceTheme: theme, appearanceAnimations } = appearance;
  if (theme === 'standard') return null;
  return (
    <span className="appearance-header-decoration" aria-hidden="true" data-season={theme} data-motion={motionValue(appearanceAnimations)}>
      {Object.entries(GARLAND_ORNAMENTS).map(([side, colors]) => (
        <span key={side} className={`appearance-garland appearance-garland-${side}`}>
          <span className="appearance-sprite appearance-sway" />
          {theme === 'new-year' && colors.map(color => (
            <Ornament key={color} color={color} animated={appearanceAnimations} className="appearance-garland-ornament" />
          ))}
        </span>
      ))}
    </span>
  );
}

export function AppearanceButtonDecoration({ previewAppearance, color = 'ruby' }) {
  const { appearance } = useAppearance();
  const { appearanceTheme: theme, appearanceAnimations } = previewAppearance || appearance;
  if (theme === 'standard') return null;
  if (theme === 'new-year') {
    return <Ornament color={color} animated={appearanceAnimations} className="appearance-button-ornament" />;
  }
  return (
    <span aria-hidden="true" className="appearance-button-motif appearance-sprite appearance-sway" data-season={theme} data-motion={motionValue(appearanceAnimations)} />
  );
}

export function AppearanceModalDecoration({ appearance }) {
  const { appearanceTheme: theme, appearanceAnimations } = appearance;
  if (theme === 'standard') return null;
  return (
    <span aria-hidden="true" className="appearance-modal-decoration" data-season={theme} data-motion={motionValue(appearanceAnimations)}>
      <span className="appearance-sprite appearance-sway appearance-modal-motif-first" />
      <span className="appearance-sprite appearance-sway appearance-modal-motif-last" />
      {theme === 'new-year' && (
        <>
          <Ornament color="ruby" animated={appearanceAnimations} className="appearance-modal-ornament-first" />
          <Ornament color="gold" animated={appearanceAnimations} className="appearance-modal-ornament-last" />
        </>
      )}
    </span>
  );
}
