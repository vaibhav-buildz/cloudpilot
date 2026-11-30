/* global document, localStorage */
try {
  if (localStorage.getItem("cloudpilot-theme") === "light") {
    document.documentElement.dataset.theme = "light";
  }
} catch {
  // Storage may be unavailable. Keep the default theme.
}
