/* Load before the first stylesheet. Native buttons also work on views mounted later. */
(() => {
  const root = document.documentElement;
  const key = 'dit-lab-theme';
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const valid = value => value === 'light' || value === 'dark';
  let choice;
  try { choice = localStorage.getItem(key); } catch {}
  function updateButtons() {
    const dark = root.dataset.theme === 'dark';
    const en = root.lang.startsWith('en');
    for (const button of document.querySelectorAll('[data-dit-theme-toggle]')) {
      button.setAttribute('aria-label', en ? 'Dark mode' : 'ダークモード');
      button.setAttribute('aria-pressed', String(dark));
      button.title = en ? (dark ? 'Use light mode' : 'Use dark mode') :
        (dark ? 'ライトモードに切り替える' : 'ダークモードに切り替える');
    }
  }
  function apply() {
    const theme = valid(choice) ? choice : media.matches ? 'dark' : 'light';
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    updateButtons();
    window.dispatchEvent(new CustomEvent('dit-theme-change', {detail: {theme}}));
  }
  apply();
  document.addEventListener('DOMContentLoaded', updateButtons);
  document.addEventListener('click', event => {
    if (!event.target.closest?.('[data-dit-theme-toggle]')) return;
    choice = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(key, choice); } catch {}
    apply();
  });
  media.addEventListener('change', () => { if (!valid(choice)) apply(); });
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) { choice = event.newValue; apply(); }
  });
  new MutationObserver(changes => {
    if (changes.some(change => change.type === 'attributes' || [...change.addedNodes].some(node =>
      node.nodeType === 1 && (node.matches('[data-dit-theme-toggle]') || node.querySelector('[data-dit-theme-toggle]'))))) updateButtons();
  }).observe(root, { childList:true, subtree:true, attributes:true, attributeFilter:['lang'] });
})();
