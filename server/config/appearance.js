const APPEARANCE_THEMES = new Set(['standard', 'spring', 'summer', 'autumn', 'winter', 'new-year', 'may-9']);

function normalizeAppearance(settings = {}) {
  return {
    appearanceTheme: APPEARANCE_THEMES.has(settings.appearanceTheme) ? settings.appearanceTheme : 'standard',
    appearanceAnimations: settings.appearanceAnimations !== false,
  };
}

module.exports = { APPEARANCE_THEMES, normalizeAppearance };
