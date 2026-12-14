// Fills the live status line and facts from GET /status. Reads public facts only.
(function () {
  const signals = document.querySelectorAll('[data-status]');
  const facts = document.querySelectorAll('[data-fact]');

  function uptime(s) {
    if (typeof s !== 'number') return '';
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (s < 60) return "under a minute";
    return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
  }

  function render(st) {
    const up = st && st.ok === true;
    signals.forEach((el) => {
      el.dataset.state = up ? 'up' : 'down';
      const text = el.querySelector('[data-text]');
      if (!text) return;
      text.replaceChildren();
      const b = document.createElement('strong');
      b.textContent = up ? 'Running' : 'Not answering';
      text.append(b);
      text.append(
        up
          ? ` version ${st.version || '?'}, commit ${String(st.commit || 'unknown').slice(0, 7)}, up ${uptime(st.uptime_s)}`
          : ' The harness did not answer /status. Try again in a minute.',
      );
    });
    facts.forEach((el) => {
      const k = el.dataset.fact;
      let v = st ? st[k] : undefined;
      if (k === 'commit' && v) v = String(v).slice(0, 12);
      if (k === 'uptime_s') v = uptime(v);
      if (Array.isArray(v)) v = v.length ? v.join(', ') : 'none';
      el.textContent = v === undefined || v === null || v === '' ? 'unknown' : String(v);
    });
  }

  // On narrow screens the track scrolls sideways: follow the train to the points once.
  const rail = document.querySelector('.rail');
  if (rail && rail.scrollWidth > rail.clientWidth + 8 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    setTimeout(() => rail.scrollTo({ left: rail.scrollWidth, behavior: 'smooth' }), 2200);
  }

  fetch('/status', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then(render)
    .catch(() => render(null));
})();
