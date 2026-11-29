"use strict";

// Runs before the first paint, so there is no flash of the wrong theme.
// extras.js takes over once the saved settings are loaded.
(() => {
  const ACCENTS = {
    violet: "#8b5cf6",
    green: "#22c55e",
    orange: "#ff8a3d",
    pink: "#ec4899",
  };
  const look = (window.api && window.api.initialAppearance) || {};
  if (look.theme) document.documentElement.dataset.theme = look.theme;
  if (ACCENTS[look.accent])
    document.documentElement.style.setProperty("--accent", ACCENTS[look.accent]);
})();
