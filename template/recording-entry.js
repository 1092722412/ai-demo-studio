(() => {
  'use strict';
  if (window !== parent || location.search.includes('__studio_record')) return;
  const bootstrap = location.hash.startsWith('#__studio_record=');
  const params = new URLSearchParams(bootstrap ? location.hash.slice(1) : '');
  const token = bootstrap ? params.get('__studio_record') : sessionStorage.getItem('studio-recording-browser');
  if (!/^[a-f0-9-]{36}$/.test(token ?? '')) return;
  const entry = bootstrap ? params.get('entry') ?? '' : location.hash;
  location.replace('/?__studio_record=' + token + (entry.startsWith('#') ? entry : ''));
})();
