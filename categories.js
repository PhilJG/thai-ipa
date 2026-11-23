// Which categories a review session draws from. The Categories page writes a selection here;
// the Words and Sentences pages read it and build their queue from the matching items only.
//
// A selection has four facets: themes, grammar groups, length and kind (words / sentences / all).
// Within a facet the ticks are "any of"; across facets they are "and". An empty facet means
// "no constraint", so an empty selection is the normal, unfiltered quiz.
//
// The selection lives in the progress database (like the direction and new-per-session settings),
// so it travels with an export and is shared by both quiz pages.
const Categories = (() => {
  const KEY = 'cats:selection';

  const THEMES = CAT_THEMES.map(([key, label]) => ({ key, label }));
  const GROUPS = CAT_GROUPS.map(([key, label]) => ({ key, label }));
  const LENGTHS = [
    { key: 'short', label: 'Short', hint: '1–3 words' },
    { key: 'medium', label: 'Medium', hint: '4–6 words' },
    { key: 'long', label: 'Long', hint: '7 or more words' },
  ];
  const KINDS = [
    { key: 'all', label: 'All' },
    { key: 'w', label: 'Words' },
    { key: 's', label: 'Sentences' },
  ];

  const themeLabel = new Map(CAT_THEMES);
  const groupLabel = new Map(CAT_GROUPS);
  const lengthLabel = new Map(LENGTHS.map((l) => [l.key, l.label]));

  // id -> { group, themes }, parsed once from the "<group> <theme>…" strings.
  const tags = new Map();
  for (const [id, spec] of Object.entries(ITEM_CATS)) {
    const [group, ...themes] = spec.split(' ');
    tags.set(id, { group, themes });
  }

  const NONE = { group: null, themes: [] };

  // Length is counted in romanized words, so a Thai sentence (written without spaces)
  // and its word-by-word reading are measured the same way.
  function lengthOf(item) {
    const n = String(item.rom || '').trim().split(/\s+/).filter(Boolean).length;
    return n <= 3 ? 'short' : n <= 6 ? 'medium' : 'long';
  }

  function of(item) {
    const t = tags.get(item.id) || NONE;
    return { group: t.group, themes: t.themes, length: lengthOf(item) };
  }

  // ---------- Selection ----------
  const empty = () => ({ themes: [], groups: [], lengths: [], kind: 'all' });

  const keysOf = (list) => new Set(list.map((e) => e.key));
  const VALID = { themes: keysOf(THEMES), groups: keysOf(GROUPS), lengths: keysOf(LENGTHS), kinds: keysOf(KINDS) };

  // Unknown keys (an older selection, a renamed theme) are dropped rather than
  // silently filtering everything out.
  function clean(raw) {
    const sel = empty();
    if (!raw || typeof raw !== 'object') return sel;
    for (const facet of ['themes', 'groups', 'lengths']) {
      if (Array.isArray(raw[facet])) sel[facet] = raw[facet].filter((k) => VALID[facet].has(k));
    }
    if (VALID.kinds.has(raw.kind)) sel.kind = raw.kind;
    return sel;
  }

  const load = () => clean(Store.getMeta(KEY, null));
  const save = (sel) => Store.setMeta(KEY, clean(sel));

  const isActive = (sel) =>
    sel.themes.length > 0 || sel.groups.length > 0 || sel.lengths.length > 0 || sel.kind !== 'all';

  // `kind` is the card prefix: 'w' for words, 's' for sentences.
  function matches(item, kind, sel) {
    if (sel.kind !== 'all' && sel.kind !== kind) return false;
    const c = of(item);
    if (sel.groups.length && !sel.groups.includes(c.group)) return false;
    if (sel.lengths.length && !sel.lengths.includes(c.length)) return false;
    if (sel.themes.length && !sel.themes.some((t) => c.themes.includes(t))) return false;
    return true;
  }

  const filter = (items, kind, sel) => (isActive(sel) ? items.filter((i) => matches(i, kind, sel)) : items);

  // A short "Food & Drink · Verbs · Short" line for the quiz pages' banner.
  function summary(sel) {
    const parts = [];
    if (sel.kind !== 'all') parts.push(KINDS.find((k) => k.key === sel.kind).label);
    parts.push(...sel.themes.map((k) => themeLabel.get(k)));
    parts.push(...sel.groups.map((k) => groupLabel.get(k)));
    parts.push(...sel.lengths.map((k) => lengthLabel.get(k)));
    return parts.join(' · ');
  }

  // ---------- Counts for the checklist ----------
  // An item counts as due when either direction of it is due, which is what the learner
  // sees in a session. Row counts ignore the other facets' ticks — only the Words /
  // Sentences toggle narrows them — so the numbers don't shuffle as boxes are ticked.
  function tally(sets, kind, items, stored, now) {
    for (const item of items) {
      const c = of(item);
      const due = ['te', 'et'].some((d) => {
        const card = stored.get(`${kind}:${item.id}:${d}`);
        return card && card.due <= now;
      });
      const bump = (map, key) => {
        if (key == null) return;
        const row = map.get(key) || { n: 0, due: 0 };
        row.n++;
        if (due) row.due++;
        map.set(key, row);
      };
      for (const t of c.themes) bump(sets.themes, t);
      bump(sets.groups, c.group);
      bump(sets.lengths, c.length);
    }
  }

  // `sources` is [{ kind, items }]; `stored` holds the cards for every kind in it.
  function counts(sources, stored, kind = 'all', now = Date.now()) {
    const sets = { themes: new Map(), groups: new Map(), lengths: new Map() };
    let total = 0;
    for (const src of sources) {
      if (kind !== 'all' && kind !== src.kind) continue;
      tally(sets, src.kind, src.items, stored, now);
      total += src.items.length;
    }
    const read = (map) => (key) => map.get(key) || { n: 0, due: 0 };
    return { total, theme: read(sets.themes), group: read(sets.groups), length: read(sets.lengths) };
  }

  return { THEMES, GROUPS, LENGTHS, KINDS, of, lengthOf, empty, clean, load, save, isActive, matches, filter, summary, counts };
})();
