// The Categories page: checklists of themes, grammar groups and length, plus a
// Words / Sentences toggle. Every change is saved straight away, so there is no "apply" step —
// the next session on the Words or Sentences page picks the selection up.
(() => {
  const SOURCES = [{ kind: 'w', items: VOCAB, noun: 'words', href: 'words.html' },
    { kind: 's', items: SENTENCES, noun: 'sentences', href: 'sentences.html' }];

  const FACETS = [
    { key: 'themes', title: 'Themes', rows: Categories.THEMES, of: (c) => c.theme },
    { key: 'groups', title: 'Grammar', rows: Categories.GROUPS, of: (c) => c.group },
    { key: 'lengths', title: 'Length', rows: Categories.LENGTHS, of: (c) => c.length },
  ];

  const root = document.getElementById('categories');
  let sel = Categories.empty();
  let stored = new Map();

  const isDue = (kind, item, now) => ['te', 'et'].some((d) => {
    const c = stored.get(`${kind}:${item.id}:${d}`);
    return c && c.due <= now;
  });

  // What the current selection actually comes to, per page and overall.
  function chosen(now) {
    const per = SOURCES.map((src) => {
      let n = 0, due = 0;
      for (const item of src.items) {
        if (!Categories.matches(item, src.kind, sel)) continue;
        n++;
        if (isDue(src.kind, item, now)) due++;
      }
      return { ...src, n, due };
    });
    return { per, n: per.reduce((a, s) => a + s.n, 0), due: per.reduce((a, s) => a + s.due, 0) };
  }

  function render() {
    const now = Date.now();
    const counts = Categories.counts(SOURCES, stored, sel.kind, now);
    const active = Categories.isActive(sel);
    const picked = chosen(now);

    root.innerHTML = `
      <section class="cat-summary ${active ? 'on' : ''}" aria-live="polite">
        <div class="cat-summary-head">
          <strong>${active ? `${picked.n} of ${counts.total} items selected` : 'No filter — reviewing everything'}</strong>
          <span class="muted">${picked.due} due now</span>
        </div>
        ${active ? `<p class="cat-chips">${Categories.summary(sel)}</p>` : ''}
        <div class="actions">
          ${picked.per.map((s) => `<a class="cat-go ${s.n ? '' : 'empty'}" href="${s.href}">${s.n ? `Review ${s.noun} (${s.due} due)` : `No ${s.noun} selected`}</a>`).join('')}
          <button type="button" id="cat-clear-all"${active ? '' : ' disabled'}>Clear all filters</button>
        </div>
        ${active && !picked.n ? '<p class="cat-warn">Nothing matches this combination, so both quizzes would be empty. Loosen it or clear the filters.</p>' : ''}
      </section>

      <section class="cat-facet">
        <h2 id="cat-kind-label">Words or sentences</h2>
        <div class="segmented cat-kind" role="group" aria-labelledby="cat-kind-label">
          ${Categories.KINDS.map((k) => `<button type="button" data-kind="${k.key}">${k.label}</button>`).join('')}
        </div>
      </section>

      ${FACETS.map((f) => `
        <section class="cat-facet">
          <div class="cat-facet-head">
            <h2>${f.title}</h2>
            <div class="cat-facet-actions">
              <button type="button" data-all="${f.key}">Select all</button>
              <button type="button" data-none="${f.key}"${sel[f.key].length ? '' : ' disabled'}>Clear</button>
            </div>
          </div>
          <ul class="cat-list">
            ${f.rows.map((row) => {
              const c = f.of(counts)(row.key);
              return `<li>
                <label class="cat-row ${c.n ? '' : 'empty'}">
                  <input type="checkbox" data-facet="${f.key}" value="${row.key}"${sel[f.key].includes(row.key) ? ' checked' : ''}>
                  <span class="cat-name">${row.label}${row.hint ? ` <span class="muted">${row.hint}</span>` : ''}</span>
                  <span class="cat-count">${c.n}</span>
                  <span class="cat-due ${c.due ? 'on' : ''}">${c.due} due</span>
                </label>
              </li>`;
            }).join('')}
          </ul>
        </section>`).join('')}

      <p class="hint">Counts follow the Words / Sentences toggle only, so they stay put as you tick boxes.
        Within a list the ticks mean "any of these"; across the lists they all have to hold at once.</p>`;

    wire();
  }

  // Every change redraws the counts, which throws away the focused control; put focus back on
  // the equivalent one so the list can be worked through from the keyboard.
  function update(change) {
    const was = document.activeElement;
    const mark = was && [...was.attributes].filter((a) => a.name.startsWith('data-') || a.name === 'value')
      .map((a) => `[${a.name}="${a.value}"]`).join('');
    change();
    Categories.save(sel);
    render();
    if (mark) {
      const again = root.querySelector(`${was.tagName.toLowerCase()}${mark}`);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function wire() {
    root.querySelectorAll('.cat-kind [data-kind]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.kind === sel.kind));
      b.addEventListener('click', () => update(() => { sel.kind = b.dataset.kind; }));
    });

    root.querySelectorAll('input[data-facet]').forEach((box) => {
      box.addEventListener('change', () => update(() => {
        const list = sel[box.dataset.facet];
        const i = list.indexOf(box.value);
        if (box.checked && i < 0) list.push(box.value);
        else if (!box.checked && i >= 0) list.splice(i, 1);
      }));
    });

    root.querySelectorAll('[data-all]').forEach((b) => b.addEventListener('click', () => update(() => {
      const facet = FACETS.find((f) => f.key === b.dataset.all);
      const counts = Categories.counts(SOURCES, stored, sel.kind);
      // "Select all" means every category that has something in it under the current toggle.
      sel[facet.key] = facet.rows.filter((r) => facet.of(counts)(r.key).n).map((r) => r.key);
    })));

    root.querySelectorAll('[data-none]').forEach((b) => b.addEventListener('click', () =>
      update(() => { sel[b.dataset.none] = []; })));

    const clearAll = root.querySelector('#cat-clear-all');
    if (clearAll) clearAll.addEventListener('click', () => update(() => { sel = Categories.empty(); }));
  }

  (async () => {
    try {
      await Store.open();
    } catch (e) {
      root.innerHTML = `<p class="fb-note">Couldn't open the progress database (${e.message}). Try reloading the page.</p>`;
      return;
    }
    stored = new Map([...Store.getCards('w:'), ...Store.getCards('s:')]);
    sel = Categories.load();
    render();
    App.restorePosition();
  })();
})();
