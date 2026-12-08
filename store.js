// Progress storage: a real SQLite database (sql.js / WebAssembly) kept in the browser.
// The database file is persisted to IndexedDB after every change, so progress survives
// closing the tab. Export/import moves the .sqlite file between devices.
const Store = (() => {
  const IDB_NAME = 'thai-ipa';
  const IDB_STORE = 'files';
  const DB_KEY = 'progress.sqlite';

  let db = null;
  let persistent = true;
  let guarded = false; // navigator.storage.persist() granted
  let saveTimer = null;

  // ---------- IndexedDB (holds the raw .sqlite bytes) ----------
  function idb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    const conn = await idb();
    return new Promise((resolve, reject) => {
      const req = conn.transaction(IDB_STORE).objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPut(key, value) {
    const conn = await idb();
    return new Promise((resolve, reject) => {
      const tx = conn.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------- Schema ----------
  const SCHEMA = `
    CREATE TABLE IF NOT EXISTS cards (
      id       TEXT PRIMARY KEY,   -- "<kind>:<item id>:<direction>", e.g. "w:v-kin:te"
      state    TEXT NOT NULL,      -- learning | review
      ease     REAL NOT NULL,
      interval REAL NOT NULL,      -- days
      due      INTEGER NOT NULL,   -- ms since epoch
      reps     INTEGER NOT NULL,
      lapses   INTEGER NOT NULL,
      last     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      ts      INTEGER NOT NULL,
      grade   TEXT NOT NULL,       -- again | hard | good
      answer  TEXT
    );
    CREATE TABLE IF NOT EXISTS notes (
      key   TEXT PRIMARY KEY,   -- "<kind>:<item id>", e.g. "w:v-kin" (both directions share one)
      text  TEXT NOT NULL,      -- your mnemonic, '' when the note is only a picture
      image TEXT NOT NULL,      -- downscaled data: URL, '' when the note is only text
      ts    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `;

  function hasSchema(candidate) {
    const r = candidate.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='cards'");
    return r.length > 0;
  }

  let SQL = null;

  async function open() {
    SQL = await initSqlJs({ locateFile: (f) => `lib/${f}` });
    let bytes = null;
    try {
      bytes = await idbGet(DB_KEY);
    } catch (e) {
      persistent = false; // private mode / storage blocked: still works, just not saved
    }
    db = bytes ? new SQL.Database(new Uint8Array(bytes)) : new SQL.Database();
    db.exec(SCHEMA);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flush();
    });
    // Ask the browser not to evict our storage when space runs low. Chrome/Android decide
    // quietly (installed or often-visited sites get it); Safari mostly ignores it.
    try {
      if (navigator.storage && navigator.storage.persist) {
        guarded = (await navigator.storage.persisted()) || (await navigator.storage.persist());
      }
    } catch (e) {}
    return { persistent };
  }

  // Backups: when progress was last exported, and whether there's anything worth backing up.
  const lastExport = () => getMeta('lastExport', null);
  const markExported = () => setMeta('lastExport', Date.now());
  const hasProgress = () => all('SELECT 1 FROM cards LIMIT 1').length > 0;

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 250);
  }

  async function flush() {
    clearTimeout(saveTimer);
    if (!persistent || !db) return;
    try {
      await idbPut(DB_KEY, db.export());
    } catch (e) {
      persistent = false;
    }
  }

  // ---------- Queries ----------
  function all(sql, params = []) {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  function run(sql, params = []) {
    db.run(sql, params);
    scheduleSave();
  }

  function getCards(prefix) {
    const map = new Map();
    for (const row of all('SELECT * FROM cards WHERE id LIKE ?', [`${prefix}%`])) map.set(row.id, row);
    return map;
  }

  function saveCard(c) {
    run(`INSERT INTO cards (id, state, ease, interval, due, reps, lapses, last)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET state=excluded.state, ease=excluded.ease,
           interval=excluded.interval, due=excluded.due, reps=excluded.reps,
           lapses=excluded.lapses, last=excluded.last`,
    [c.id, c.state, c.ease, c.interval, c.due, c.reps, c.lapses, c.last]);
  }

  function logReview(cardId, grade, answer) {
    run('INSERT INTO reviews (card_id, ts, grade, answer) VALUES (?, ?, ?, ?)',
      [cardId, Date.now(), grade, answer]);
  }

  // Every logged answer, oldest first (for the Progress page).
  const reviews = () => all('SELECT card_id, ts, grade FROM reviews ORDER BY ts');

  // ---------- Your own notes (mnemonics and pictures) ----------
  // These live in the same database as progress so they travel with Export/Import: a mnemonic
  // you thought up is much harder to replace than a due date. For the same reason "Reset
  // progress" leaves them alone — it clears cards and reviews, not what you wrote.
  function getNotes() {
    const map = new Map();
    for (const row of all('SELECT key, text, image FROM notes')) {
      map.set(row.key, { text: row.text, image: row.image });
    }
    return map;
  }

  function saveNote(key, text, image) {
    run(`INSERT INTO notes (key, text, image, ts) VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET text=excluded.text, image=excluded.image, ts=excluded.ts`,
    [key, text, image, Date.now()]);
  }

  const deleteNote = (key) => run('DELETE FROM notes WHERE key = ?', [key]);

  // How much of an export is notes, for the backup message. Pictures dominate the total.
  function noteStats() {
    const r = all('SELECT COUNT(*) AS n, SUM(LENGTH(text) + LENGTH(image)) AS bytes FROM notes');
    return { count: r[0].n || 0, bytes: r[0].bytes || 0 };
  }

  function getMeta(key, fallback) {
    const r = all('SELECT value FROM meta WHERE key = ?', [key]);
    return r.length ? JSON.parse(r[0].value) : fallback;
  }

  function setMeta(key, value) {
    run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      [key, JSON.stringify(value)]);
  }

  // Removes progress for one kind of card (e.g. "w:" words) or everything.
  function reset(prefix = '') {
    run('DELETE FROM cards WHERE id LIKE ?', [`${prefix}%`]);
    run('DELETE FROM reviews WHERE card_id LIKE ?', [`${prefix}%`]);
  }

  function exportBytes() { return db.export(); }

  async function importBytes(bytes) {
    const candidate = new SQL.Database(new Uint8Array(bytes));
    if (!hasSchema(candidate)) {
      candidate.close();
      throw new Error('That file is not a Thai IPA progress file.');
    }
    // Progress is replaced wholesale, but notes are merged: the incoming file wins wherever it
    // has one, and anything this device wrote that the file doesn't know about is kept instead
    // of thrown away. Importing last month's export shouldn't cost you this month's mnemonics.
    const mine = getNotes();
    db.close();
    db = candidate;
    db.exec(SCHEMA);
    const theirs = new Set(all('SELECT key FROM notes').map((r) => r.key));
    let notesKept = 0;
    for (const [key, n] of mine) {
      if (theirs.has(key)) continue;
      saveNote(key, n.text, n.image);
      notesKept++;
    }
    await flush();
    return { notesKept };
  }

  return { open, flush, getCards, saveCard, logReview, reviews, getMeta, setMeta, reset, exportBytes, importBytes,
    lastExport, markExported, hasProgress, getNotes, saveNote, deleteNote, noteStats,
    get persistent() { return persistent; }, get guarded() { return guarded; } };
})();
