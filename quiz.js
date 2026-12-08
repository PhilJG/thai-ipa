// Shared quiz with spaced repetition. Used by the Words and Sentences pages.
//
// A card is answered either by picking from four options or by typing it out. Typing proves
// more, but it's slow on a phone, so the default mixes them: four cards to choose from for
// every one to type.
//
// Quiz.create({
//   kind,             // card id prefix: 'w' or 's'
//   items,            // [{ id, thai, rom, en: [...] , ... }]
//   noun,             // 'word' / 'sentence' (for labels)
//   defaultNew,       // new cards per session
//   prompt(item, dir), answer(item), check(input, item, dir),
//   hints(item, dir, ctx) -> [{ label, free?, typedOnly?, run(out) }],
//                     // typedOnly hints (word bank, first letter) are hidden on a
//                     // multiple-choice card, where they'd just cross options off
//   reviewHref(item)  // link to the word list for a new card (answer is never pre-shown)
// })
const Quiz = (() => {
  const DIR_LABEL = { te: 'Thai → English', et: 'English → Thai' };
  const DIR_SETTINGS = { both: ['te', 'et'], te: ['te'], et: ['et'] };
  // A cap on how many due cards one session serves, so a big backlog doesn't become a
  // hundred-card slog and the same few items every day. 0 means "no cap".
  const DEFAULT_DUE_LIMIT = 20;
  // An unfinished session is picked up again if you come back to the page within this time.
  const SESSION_TTL = 12 * 60 * 60 * 1000;
  // In the default "mix" mode, one card in five is typed out and the rest are multiple
  // choice. Options per multiple-choice card: the answer and three distractors.
  const TYPE_EVERY = 5;
  const CHOICES = 4;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function create(cfg) {
    const { kind, items } = cfg;
    const byId = new Map(items.map((i) => [i.id, i]));
    const cardEl = document.getElementById('quiz-card');
    const statsEl = document.getElementById('quiz-stats');
    const listEl = document.getElementById('quiz-list');

    let dirSetting = Store.getMeta(`${kind}:dirs`, 'both');
    let newLimit = Store.getMeta(`${kind}:newLimit`, cfg.defaultNew);
    let dueLimit = Store.getMeta(`${kind}:dueLimit`, DEFAULT_DUE_LIMIT);
    // 'mix' (one card in five typed), 'choose' (never type) or 'type' (always type).
    let answerMode = Store.getMeta(`${kind}:answerMode`, 'mix');
    let stored = Store.getCards(`${kind}:`);
    let session = null;
    let current = null;

    // The categories ticked on the Categories page. Sessions draw from these items only;
    // `byId` and the item list below stay complete, so a card from an earlier session and
    // a #review= link still resolve.
    const selection = Categories.load();
    const inScope = Categories.filter(items, kind, selection);
    const filtered = Categories.isActive(selection);

    const cardId = (item, dir) => `${kind}:${item.id}:${dir}`;
    const parseId = (id) => {
      const [, itemId, dir] = id.split(':');
      return { item: byId.get(itemId), dir };
    };
    const siblingOf = (id) => id.replace(/:(te|et)$/, (_, d) => (d === 'te' ? ':et' : ':te'));
    const allIds = () => inScope.flatMap((i) => DIR_SETTINGS[dirSetting].map((d) => cardId(i, d)));
    const playItem = (item) => App.playFile(item.id, item.thai, null);

    // ---------- Toolbar ----------
    function setupToolbar() {
      const dirButtons = document.querySelectorAll('.dir-picker [data-dir]');
      const syncDirs = () => dirButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.dir === dirSetting)));
      dirButtons.forEach((b) => b.addEventListener('click', () => {
        dirSetting = b.dataset.dir;
        Store.setMeta(`${kind}:dirs`, dirSetting);
        syncDirs();
        startSession();
      }));
      syncDirs();

      const newSelect = document.getElementById('new-limit');
      newSelect.value = String(newLimit);
      newSelect.addEventListener('change', () => {
        newLimit = Number(newSelect.value);
        Store.setMeta(`${kind}:newLimit`, newLimit);
        startSession();
      });

      const dueSelect = document.getElementById('due-limit');
      dueSelect.value = String(dueLimit);
      dueSelect.addEventListener('change', () => {
        dueLimit = Number(dueSelect.value);
        Store.setMeta(`${kind}:dueLimit`, dueLimit);
        startSession();
      });

      const modeSelect = document.getElementById('answer-mode');
      modeSelect.value = answerMode;
      modeSelect.addEventListener('change', () => {
        answerMode = modeSelect.value;
        Store.setMeta(`${kind}:answerMode`, answerMode);
        startSession();
      });
    }

    // ---------- Multiple choice ----------
    const choiceText = (item, dir) => (dir === 'te' ? item.en[0] : item.thai);

    // Every item's answers in normalized form, worked out once. Comparing them per card would
    // mean thousands of regex passes on a phone for every question.
    const normed = new Map(items.map((i) => [i.id, {
      en: new Set(i.en.map(Check.normEn).filter(Boolean)),            // accepted English, any of them
      thai: new Set([i.thai, ...(i.thAlt || [])].map(Check.normThai).filter(Boolean)),
      // what this item looks like as an option, per direction
      shown: { te: Check.normEn(i.en[0]), et: Check.normThai(i.thai) },
    }]));

    const overlaps = (a, b) => {
      for (const k of a) if (b.has(k)) return true;
      return false;
    };

    // Picks the options for one card: the answer plus three distractors, shuffled.
    //
    // Distractors are drawn from the whole item list rather than the chosen categories, so a
    // narrow selection can't leave a card with nothing to choose between. They prefer the same
    // grammar group, then a shared theme, then a similar length: choosing between four
    // unrelated words tests nothing, since the other three are obviously not it.
    //
    // Returns null when fewer than two usable distractors exist (a tiny item list), and the
    // card is typed instead.
    function pickChoices(item, dir) {
      const me = normed.get(item.id);
      const mine = Categories.of(item);
      const taken = new Set([me.shown[dir]]);
      const pool = [];
      for (const cand of items) {
        if (cand.id === item.id) continue;
        const n = normed.get(cand.id);
        // Two items that share an English meaning are too close to stand in for each other.
        // "eat" is both กิน and กินข้าว, and "where" both ไหน and ที่ไหน — asked for "eat",
        // either Thai answer is right, so offering one as the wrong answer to the other
        // would mark a correct choice wrong. 47 of the words share a meaning this way.
        if (overlaps(n.en, me.en)) continue;
        if (overlaps(n.thai, me.thai)) continue; // the same question, spelt the same way
        const key = n.shown[dir];
        if (!key || taken.has(key)) continue; // nothing to show, or a repeat of another option
        taken.add(key);
        const c = Categories.of(cand);
        let score = 0;
        if (c.group && c.group === mine.group) score += 4;
        if (c.themes.some((t) => mine.themes.includes(t))) score += 2;
        if (c.length === mine.length) score += 1;
        pool.push({ id: cand.id, score });
      }
      // Shuffle first and then sort by score: the sort is stable, so the best-matching
      // candidates come out in a different order each time rather than always the same three.
      const wrong = shuffle(pool).sort((a, b) => b.score - a.score).slice(0, CHOICES - 1);
      if (wrong.length < 2) return null;
      return shuffle([item.id, ...wrong.map((w) => w.id)]);
    }

    // How the nth card of this session is answered. In 'mix' mode the fifth card is the typed
    // one, so a session never opens with typing.
    function shapeFor(item, dir, index) {
      if (answerMode === 'type') return { mode: 'type', choices: null };
      if (answerMode === 'mix' && index % TYPE_EVERY === TYPE_EVERY - 1) return { mode: 'type', choices: null };
      const choices = pickChoices(item, dir);
      return choices ? { mode: 'choose', choices } : { mode: 'type', choices: null };
    }

    // ---------- Category filter banner ----------
    function renderFilter() {
      const bar = document.getElementById('quiz-filter');
      if (!filtered) {
        bar.hidden = true;
        return;
      }
      bar.hidden = false;
      bar.innerHTML = inScope.length
        ? `<span class="filter-what">${esc(Categories.summary(selection))}</span>
           <span class="muted">${inScope.length} of ${items.length} ${cfg.noun}s</span>
           <a href="categories.html">Change →</a>`
        : `<span class="filter-what">No ${cfg.noun}s are in your chosen categories.</span>
           <a href="categories.html">Change →</a>`;
    }

    // ---------- Stats ----------
    function renderStats() {
      const ids = allIds();
      const now = Date.now();
      const { due, later } = SRS.dueCounts(ids, stored, now);
      let learned = 0, unseen = 0;
      for (const id of ids) {
        const c = stored.get(id);
        if (!c) unseen++;
        else if (c.state === 'review') learned++;
      }
      statsEl.innerHTML = `
        <div class="stat"><span class="stat-num">${due}</span><span class="stat-label">due now</span></div>
        <div class="stat"><span class="stat-num">${later}</span><span class="stat-label">later today</span></div>
        <div class="stat"><span class="stat-num">${unseen}</span><span class="stat-label">not started</span></div>
        <div class="stat"><span class="stat-num">${learned}<small>/${ids.length}</small></span><span class="stat-label">learned</span></div>`;
    }

    // ---------- Session ----------
    // Three modes. The normal one schedules as usual. "practice" replays everything started
    // without touching the schedule at all. "ahead" is the opt-in look at learned cards that
    // aren't due yet: getting one right leaves its box and due date alone, getting it wrong
    // sends it back to box 1, same as any other lapse.
    function startSession({ practice = false, ahead = false } = {}) {
      const ids = allIds();
      let queue;
      if (practice) queue = shuffle(ids.filter((id) => stored.has(id)));
      else if (ahead) queue = SRS.buildAhead(ids, stored, siblingOf, newLimit + (dueLimit || 20));
      else queue = SRS.buildSession(ids, stored, { newLimit, dueLimit: dueLimit || Infinity }, siblingOf).queue;
      // `shown` counts the cards presented, which is what paces the typed ones in 'mix' mode.
      session = { queue, practice, ahead, answered: 0, firstTry: 0, shown: 0, seen: new Set(), requeues: {} };
      renderStats();
      renderList();
      next();
    }

    function next() {
      if (!session.queue.length) return renderDone();
      load(session.queue.shift());
    }

    // `saved` carries a restored card's hints, draft, options and (if already checked) its result.
    function load(id, saved = {}) {
      const { item, dir } = parseId(id);
      const card = stored.get(id) || SRS.newCard(id);
      // A restored card keeps the form it was shown in, options and all — a card that turned
      // into a different question on reload would be a free second go at it.
      const keep = saved.mode === 'type'
        || (saved.mode === 'choose' && Array.isArray(saved.choices)
          && saved.choices.includes(item.id) && saved.choices.every((cid) => byId.has(cid)));
      const shape = keep ? { mode: saved.mode, choices: saved.choices || null }
        : shapeFor(item, dir, session.shown++);
      current = {
        id, item, dir, card, isNew: card.state === 'new' && !session.practice,
        hintsUsed: false, usedHints: [], shownHint: null, draft: '', chosen: null,
        answer: null, result: null, ...saved, ...shape,
      };
      renderQuestion();
      saveSession();
    }

    // ---------- Remembered session ----------
    function saveSession() {
      const c = current;
      App.remember('session', {
        ts: Date.now(), dirs: dirSetting, cats: JSON.stringify(selection),
        practice: session.practice, ahead: session.ahead, queue: session.queue,
        answered: session.answered, firstTry: session.firstTry, shown: session.shown,
        seen: [...session.seen], requeues: session.requeues,
        current: { id: c.id, hintsUsed: c.hintsUsed, usedHints: c.usedHints, shownHint: c.shownHint,
          draft: c.draft, mode: c.mode, choices: c.choices, chosen: c.chosen,
          answer: c.answer, result: c.result },
      });
    }

    function restoreSession() {
      const s = App.recall('session', null);
      if (!s || !s.current || s.dirs !== dirSetting || Date.now() - s.ts > SESSION_TTL) return false;
      // Changing the categories starts a fresh session rather than finishing one built
      // from the old selection.
      if (s.cats !== JSON.stringify(selection)) return false;
      const valid = (id) => { const p = parseId(id); return p.item && DIR_LABEL[p.dir]; };
      if (![s.current.id, ...s.queue].every(valid)) return false;
      session = { queue: s.queue, practice: s.practice, ahead: s.ahead, answered: s.answered, firstTry: s.firstTry,
        shown: s.shown || 0, seen: new Set(s.seen), requeues: s.requeues || {} };
      renderStats();
      renderList();
      load(s.current.id, s.current);
      return true;
    }

    function renderQuestion() {
      const { item, dir, isNew, card } = current;
      const badge = isNew ? '<span class="badge badge-new">New</span>'
        : session.ahead ? `<span class="badge badge-ahead">Ahead · ${SRS.describeDue(card.due)}</span>`
        : session.practice ? '<span class="badge">Practice</span>'
        : card.state === 'learning' ? '<span class="badge badge-learning">Learning</span>'
        : '<span class="badge badge-review">Review</span>';
      const typed = current.mode === 'type';
      const thaiAnswer = dir === 'et';
      const answerHtml = typed ? `
        <form class="qc-form" autocomplete="off">
          <input class="qc-input" type="text" ${thaiAnswer ? 'lang="th"' : 'lang="en"'}
            placeholder="${thaiAnswer ? 'พิมพ์ภาษาไทย · type in Thai' : 'Type the English'}"
            autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go"
            aria-label="Your answer">
          <button type="submit" class="primary">Check</button>
        </form>`
        : `<div class="qc-choices" role="group" aria-label="Choose the answer">
            ${current.choices.map((cid, i) => `
              <button type="button" class="choice-btn" data-i="${i}">
                <span class="choice-key" aria-hidden="true">${i + 1}</span>
                <span class="choice-text"${thaiAnswer ? ' lang="th"' : ''}>${esc(choiceText(byId.get(cid), dir))}</span>
              </button>`).join('')}
          </div>`;
      cardEl.innerHTML = `
        <div class="qc-top">${badge}<span class="qc-dir">${DIR_LABEL[dir]}</span>
          <span class="qc-left">${session.queue.length + 1} left</span></div>
        <div class="qc-prompt">${cfg.prompt(item, dir)}</div>
        ${isNew ? `<div class="qc-new">First time seeing this ${cfg.noun}? Have a go, use a hint, or
          <a class="review-link" href="${cfg.reviewHref(item)}">${cfg.reviewLabel} →</a></div>` : ''}
        ${answerHtml}
        <div class="qc-hints"></div>
        <div class="qc-hint-out" aria-live="polite"></div>
        <div class="qc-feedback" aria-live="polite" hidden></div>`;

      const form = cardEl.querySelector('.qc-form');
      const input = cardEl.querySelector('.qc-input');
      const hintOut = cardEl.querySelector('.qc-hint-out');
      const hintBar = cardEl.querySelector('.qc-hints');

      cardEl.querySelectorAll('[data-play]').forEach((b) => b.addEventListener('click', () => playItem(item)));

      // There's no answer box on a multiple-choice card, and no hint that writes into one.
      const setDraft = (text) => {
        if (!input) return;
        input.value = text;
        input.focus();
        input.dispatchEvent(new Event('input'));
      };
      const ctx = {
        input,
        play: () => playItem(item),
        insert(text) { setDraft(input.value + text); },
        clear() { setDraft(''); },
      };
      // Hints that write into the answer box, or spell its first letter, only make sense when
      // the answer is typed; on a multiple-choice card they would just rule options out.
      const hints = cfg.hints(item, dir, ctx).filter((h) => typed || !h.typedOnly);
      // Your own mnemonic, if you wrote one — a note you can't consult when stuck is a
      // notebook you can't open. It costs a hint like the others. Added last on purpose: that
      // way writing or deleting a note mid-session can't shift the other hints' indices, which
      // is what `shownHint` below is.
      if (Notes.has(kind, item.id)) {
        hints.push({ label: '✎ Memory aid', run: (out) => Notes.show(out, kind, item) });
      }
      hints.forEach((h, i) => {
        const b = App.button(h.label, () => {
          if (current.result) return;
          if (!h.free) current.hintsUsed = true;
          if (!current.usedHints.includes(i)) current.usedHints.push(i);
          b.classList.add('used');
          const before = hintOut.innerHTML;
          h.run(hintOut);
          if (hintOut.innerHTML !== before) current.shownHint = i;
          saveSession();
        }, 'hint-btn');
        if (current.usedHints.includes(i)) b.classList.add('used');
        hintBar.append(b);
      });
      // The index can miss if the saved session was stored before this card's hint list was
      // filtered (a session left open across a visit where the answer mode changed).
      if (current.shownHint != null && hints[current.shownHint]) hints[current.shownHint].run(hintOut);

      if (typed) {
        input.value = current.draft;
        input.addEventListener('input', () => {
          current.draft = input.value;
          saveSession();
        });
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          if (current.result) commit();
          else submit(input.value);
        });
        if (current.result) {
          input.value = current.answer;
          showResult(false);
        }
        input.focus({ preventScroll: true });
      } else {
        cardEl.querySelectorAll('.choice-btn').forEach((b) =>
          b.addEventListener('click', () => pick(Number(b.dataset.i))));
        // Nothing is focused, so the number keys below reach the document.
        if (current.result) showResult(false);
      }
    }

    // Multiple choice by keyboard: 1-4 pick an option, Enter moves on once answered. Skipped
    // while a control has focus, so a focused button's own Enter/click isn't doubled up.
    document.addEventListener('keydown', (e) => {
      if (!current || current.mode !== 'choose' || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target.closest && e.target.closest('button, a, input, select, textarea')) return;
      if (e.key === 'Enter') {
        if (!current.result) return;
        e.preventDefault();
        commit();
        return;
      }
      const n = Number(e.key);
      if (!current.result && n >= 1 && n <= current.choices.length) {
        e.preventDefault();
        pick(n - 1);
      }
    });

    function pick(i) {
      if (current.result) return;
      const chosen = current.choices[i];
      if (!chosen) return;
      const ok = chosen === current.item.id;
      current.chosen = chosen;
      current.answer = choiceText(byId.get(chosen), current.dir);
      current.result = { ok, how: ok ? 'exact' : 'wrong' };
      saveSession();
      showResult(true);
    }

    function submit(answer) {
      if (!answer.trim()) return;
      current.result = cfg.check(answer, current.item, current.dir);
      current.answer = answer;
      saveSession();
      showResult(true);
    }

    // `fresh` is false when redrawing a result restored from a previous visit.
    function showResult(fresh) {
      const res = current.result;
      const answer = current.answer;
      const typed = current.mode === 'type';
      if (typed) {
        cardEl.querySelector('.qc-input').readOnly = true;
        cardEl.querySelector('.qc-form .primary').textContent = 'Next';
      } else {
        // Lock the options, mark the right one and, if it wasn't the one picked, that too.
        cardEl.querySelectorAll('.choice-btn').forEach((b) => {
          const cid = current.choices[Number(b.dataset.i)];
          b.disabled = true;
          if (cid === current.item.id) b.classList.add('choice-right');
          else if (cid === current.chosen) b.classList.add('choice-wrong');
        });
      }
      cardEl.querySelectorAll('.hint-btn').forEach((b) => { b.disabled = true; });

      const fb = cardEl.querySelector('.qc-feedback');
      fb.hidden = false;
      fb.className = `qc-feedback ${res.ok ? 'ok' : 'bad'}`;
      const note = {
        exact: '', typo: 'Small typo — counted as correct.',
        keywords: 'Close enough — compare with the model answer.',
        romanized: 'Right sounds! Try typing it in Thai script next time.',
        wrong: '', empty: '',
      }[res.how];
      fb.innerHTML = `
        <div class="fb-head">${res.ok ? '✓ Correct' : '✗ Not quite'}${note ? `<span class="fb-note">${note}</span>` : ''}</div>
        ${res.ok || !typed ? '' // on a multiple-choice card the marked options already show what was picked
          : `<div class="fb-yours">You wrote: <span ${current.dir === 'et' ? 'lang="th"' : ''}>${esc(answer)}</span></div>`}
        <div class="fb-answer">${cfg.answer(current.item)}</div>
        <div class="fb-note"></div>
        <div class="actions"></div>`;
      fb.querySelectorAll('[data-play]').forEach((b) => b.addEventListener('click', () => playItem(current.item)));
      // Just after answering is when a mnemonic is worth writing — and worth rereading.
      Notes.mount(fb.querySelector('.fb-note'), kind, current.item, { onChange: renderList });
      const actions = fb.querySelector('.actions');
      actions.append(App.button('Next →', () => commit(), 'primary'));
      if (!res.ok) actions.append(App.button('I was right', () => commit(true)));
      if (!fresh) return;
      fb.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      // Chime first, then the word, unless the learner has already moved on.
      const shown = current;
      App.sfx(res.ok ? 'right' : 'wrong').then(() => { if (current === shown) playItem(shown.item); });
    }

    function gradeFor(res, override) {
      if (override) return current.hintsUsed ? 'hard' : 'good';
      if (!res.ok) return 'again';
      if (current.hintsUsed || res.how === 'romanized') return 'hard';
      return 'good';
    }

    function commit(override = false) {
      const g = gradeFor(current.result, override);
      const first = !session.seen.has(current.id);
      if (first) {
        session.seen.add(current.id);
        session.answered++;
        if (g !== 'again') session.firstTry++;
      }
      // Only the first answer of a session moves a card between boxes; a card answered wrong
      // stays in box 1 however the repeats go, and just comes back until it's right.
      let requeue = g === 'again' ? 3 : null;
      if (!session.practice) {
        if (first) {
          const out = session.ahead ? SRS.gradeAhead(current.card, g) : SRS.grade(current.card, g);
          requeue = out.requeue;
          stored.set(current.id, out.card);
          Store.saveCard(out.card);
        }
        Store.logReview(current.id, g, current.answer);
      }
      const times = session.requeues[current.id] || 0;
      if (requeue != null && times < SRS.MAX_REQUEUES) {
        session.requeues[current.id] = times + 1;
        session.queue.splice(Math.min(requeue, session.queue.length), 0, current.id);
      }
      renderStats();
      next();
    }

    function renderDone() {
      current = null;
      App.remember('session', undefined); // a finished session isn't resumed; the next visit starts fresh
      const ids = allIds();
      if (!ids.length) {
        cardEl.innerHTML = `
          <div class="qc-done">
            <div class="done-title">Nothing selected</div>
            <p class="muted">None of the ${cfg.noun}s are in your chosen categories, so there's nothing to review here.</p>
            <div class="actions"><a class="cat-go" href="categories.html">Change categories →</a></div>
          </div>`;
        renderList();
        return;
      }
      const nd = SRS.nextDue(ids, stored);
      const unseen = ids.filter((id) => !stored.has(id)).length;
      const started = ids.filter((id) => stored.has(id)).length;
      const ahead = SRS.buildAhead(ids, stored, siblingOf).length;
      cardEl.innerHTML = `
        <div class="qc-done">
          <div class="done-title">${session.answered ? 'Session complete 🎉' : 'All caught up'}</div>
          ${session.answered ? `<p>${session.firstTry} of ${session.answered} ${cfg.noun}s right first time</p>` : ''}
          <p class="muted">${nd ? `Next review ${SRS.describeDue(nd)}.` : unseen ? `No reviews due yet.` : ''}
            ${unseen ? `${unseen} ${cfg.noun}${unseen === 1 ? '' : 's'} not started.` : ''}</p>
          <div class="actions"></div>
        </div>`;
      const actions = cardEl.querySelector('.actions');
      if (unseen) actions.append(App.button(`Learn ${Math.min(newLimit, unseen)} new ${cfg.noun}s`, () => startSession(), 'primary'));
      // Offered once the due and new cards have run out: a right answer here doesn't move the
      // card on, so it adds reps without eating into tomorrow's reviews.
      if (ahead) actions.append(App.button(`Practice ahead (${ahead} not due yet)`, () => startSession({ ahead: true })));
      if (started) actions.append(App.button('Practise all (schedule unchanged)', () => startSession({ practice: true })));
      renderList();
    }

    // ---------- Item list ----------
    function statusFor(id) {
      const c = stored.get(id);
      if (!c) return '<span class="st st-new">new</span>';
      if (c.state === 'learning') return '<span class="st st-learning">learning</span>';
      const strength = c.interval >= 21 ? 'strong' : c.interval >= 4 ? 'ok' : 'weak';
      return `<span class="st st-${strength}" title="interval ${Math.round(c.interval)} days">${SRS.describeDue(c.due)}</span>`;
    }

    listEl.open = App.recall('listOpen', false);
    listEl.addEventListener('toggle', () => App.remember('listOpen', listEl.open));

    function renderList() {
      listEl.querySelector('summary .count').textContent = items.length;
      const tbody = listEl.querySelector('tbody');
      // The list always shows everything — it doubles as the dictionary — but rows outside
      // the chosen categories are dimmed, so it's clear what this session can draw from.
      const scoped = new Set(inScope.map((i) => i.id));
      tbody.innerHTML = items.map((i) => `
        <tr data-id="${i.id}"${filtered && !scoped.has(i.id) ? ' class="out-of-scope"' : ''}>
          <td><button type="button" class="list-play" data-id="${i.id}" aria-label="Play ${esc(i.thai)}"><span lang="th">${i.thai}</span></button></td>
          <td class="muted">${i.rom}</td>
          <td>${esc(i.en[0])}<button type="button" class="row-note${Notes.has(kind, i.id) ? ' has-note' : ''}"
            data-id="${i.id}" aria-label="Memory aid for ${esc(i.thai)}">✎</button></td>
          <td>${statusFor(cardId(i, 'te'))}</td>
          <td>${statusFor(cardId(i, 'et'))}</td>
        </tr>`).join('');
      tbody.querySelectorAll('.list-play').forEach((b) =>
        b.addEventListener('click', () => playItem(byId.get(b.dataset.id))));
      tbody.querySelectorAll('.row-note').forEach((b) =>
        b.addEventListener('click', () => toggleNoteRow(b.closest('tr'), byId.get(b.dataset.id), b)));
      highlightReview();
    }

    // The note editor opens as a full-width row under the word rather than a seventh column,
    // so the table stays as wide as it already is on a phone. One at a time.
    function toggleNoteRow(tr, item, btn) {
      const openRow = listEl.querySelector('tr.note-row');
      const wasMine = openRow && openRow.previousElementSibling === tr;
      if (openRow) openRow.remove();
      if (wasMine) return;
      const row = document.createElement('tr');
      row.className = 'note-row';
      const cell = document.createElement('td');
      cell.colSpan = 5;
      row.append(cell);
      tr.after(row);
      // Tapping ✎ in the list means "let me write one", so skip the collapsed view.
      Notes.mount(cell, kind, item, {
        editing: true,
        onChange: () => btn.classList.toggle('has-note', Notes.has(kind, item.id)),
      });
      cell.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // "#review=v-kin,v-chop" opens the list with those rows highlighted.
    function highlightReview() {
      const m = location.hash.match(/^#review=(.+)$/);
      const ids = m ? decodeURIComponent(m[1]).split(',') : [];
      const rows = [...listEl.querySelectorAll('tbody tr')];
      rows.forEach((r) => r.classList.toggle('review-hl', ids.includes(r.dataset.id)));
      const first = rows.find((r) => r.classList.contains('review-hl'));
      if (first) {
        listEl.open = true;
        first.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
    window.addEventListener('hashchange', highlightReview);

    // ---------- Backup ----------
    const BACKUP_NUDGE_DAYS = 7;

    // iOS Safari wipes a site's storage after ~7 days without a visit, unless it's on the Home Screen.
    const iosInBrowser = /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone;

    function backupStatus() {
      if (!Store.hasProgress()) return '';
      const last = Store.lastExport();
      const days = last ? Math.floor((Date.now() - last) / 86400000) : null;
      const parts = [];
      if (days === null) parts.push('⚠ Not backed up yet. Export a copy to be safe.');
      else if (days >= BACKUP_NUDGE_DAYS) parts.push(`⚠ Last backup was ${days} days ago. Export a fresh copy.`);
      else parts.push(`Last backup: ${days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`}.`);
      const notes = Store.noteStats();
      if (notes.count) {
        const kb = Math.max(1, Math.round(notes.bytes / 1024));
        parts.push(`Your ${notes.count} memory aid${notes.count === 1 ? '' : 's'} ride along in that export (${kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`}).`);
      }
      if (iosInBrowser) parts.push('Tip: Share → Add to Home Screen stops Safari clearing your progress.');
      else if (!Store.guarded) parts.push('Installing the app (Add to Home Screen) helps the browser keep your progress.');
      return parts.join(' ');
    }

    function setupBackup() {
      const msg = document.getElementById('backup-msg');
      const say = (t) => { msg.textContent = t; };
      if (!Store.persistent) say('⚠ This browser is blocking storage, so progress will be lost when you close the page. Use Export to keep it.');
      else say(backupStatus());

      document.getElementById('export-btn').addEventListener('click', () => {
        Store.markExported(); // before exporting, so the file carries its own backup date
        const blob = new Blob([Store.exportBytes()], { type: 'application/x-sqlite3' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `thai-ipa-progress-${new Date().toISOString().slice(0, 10)}.sqlite`;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        say('Exported. Import this file on another device to continue there.');
      });

      const fileInput = document.getElementById('import-file');
      document.getElementById('import-btn').addEventListener('click', () => fileInput.click());
      fileInput.addEventListener('change', async () => {
        const f = fileInput.files[0];
        if (!f) return;
        try {
          const { notesKept } = await Store.importBytes(await f.arrayBuffer());
          stored = Store.getCards(`${kind}:`);
          Notes.refresh();
          const kept = notesKept ? ` Kept ${notesKept} memory aid${notesKept === 1 ? '' : 's'} this device had and the file didn't.` : '';
          say(`Progress imported.${kept} ${backupStatus()}`);
          startSession();
        } catch (e) {
          say(e.message);
        }
        fileInput.value = '';
      });

      const resetBtn = document.getElementById('reset-btn');
      let armed = false;
      resetBtn.addEventListener('click', () => {
        if (!armed) {
          armed = true;
          resetBtn.textContent = `Tap again to erase ${cfg.noun} progress`;
          resetBtn.classList.add('danger');
          setTimeout(() => { armed = false; resetBtn.textContent = 'Reset progress'; resetBtn.classList.remove('danger'); }, 4000);
          return;
        }
        Store.reset(`${kind}:`);
        stored = new Map();
        armed = false;
        resetBtn.textContent = 'Reset progress';
        resetBtn.classList.remove('danger');
        say(`${cfg.noun[0].toUpperCase() + cfg.noun.slice(1)} progress reset.`);
        startSession();
      });
    }

    setupToolbar();
    renderFilter();
    setupBackup();
    if (!restoreSession()) startSession();
    App.restorePosition();
  }

  // Shared bits for page configs.
  const playBtn = '<button type="button" class="play-btn" data-play aria-label="Play audio">🔊</button>';

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // Boots storage then the quiz, with a visible error if SQLite can't load.
  async function boot(cfg) {
    const cardEl = document.getElementById('quiz-card');
    try {
      await Store.open();
    } catch (e) {
      cardEl.innerHTML = `<p class="fb-note">Couldn't start the progress database (${esc(e.message)}). Try reloading the page.</p>`;
      return;
    }
    create(cfg);
  }

  return { boot, playBtn, shuffle, esc };
})();
