// Appearance: System, Light or Dark. Each viewer has its own choice (the hub never decides), kept with
// the other dashboard preferences. Loaded in <head>, so the page is never painted in the wrong theme.
const appearance = (() => {
  const systemLight = matchMedia('(prefers-color-scheme: light)');
  const known = v => (['system', 'light', 'dark'].includes(v) ? v : 'dark');   // never chosen: dark, as it always was
  let choice = known(window.deviceMonitorApp?.prefs?.theme ?? localStorage.getItem('theme'));
  function apply() {
    const root = document.documentElement;
    const theme = choice === 'system' ? (systemLight.matches ? 'light' : 'dark') : choice;
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'light' ? '#f5f5f2' : '#0d0d0d');
    dispatchEvent(new Event('themechange'));
  }
  systemLight.addEventListener('change', apply);
  apply();
  return { get choice() { return choice; }, set(v) { choice = known(v); apply(); } };
})();
