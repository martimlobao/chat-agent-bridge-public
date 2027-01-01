// Applies the saved theme before first paint, so there is no flash of the other one. It is a
// file rather than an inline script because the CSP allows no inline scripts. See src/theme.ts.
try {
  const theme = localStorage.getItem('theme')
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme
} catch {
  // Storage can be unavailable (blocked, private mode): follow the system theme.
}
