const APPEARANCE_THEMES = new Set(['standard', 'spring', 'summer', 'autumn', 'new-year', 'may-9']);

function resolveAppearanceTheme(theme) {
  return theme === 'winter' ? 'new-year' : theme;
}

function normalizeAppearance(settings = {}) {
  const theme = resolveAppearanceTheme(settings.appearanceTheme);
  return {
    appearanceTheme: APPEARANCE_THEMES.has(theme) ? theme : 'standard',
    appearanceAnimations: settings.appearanceAnimations !== false,
  };
}

module.exports = { APPEARANCE_THEMES, normalizeAppearance, resolveAppearanceTheme };
