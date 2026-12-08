// Your own memory aid for a word or sentence: a mnemonic you type and, if you want one, a
// picture. Both are optional, and both stay folded away until you ask for them — a card with
// a note shows one collapsed "Memory aid" line, and a card without one shows a single button.
//
// The same idea as the consonant shape aids in consonants.js, but stored in the progress
// database rather than localStorage, so a mnemonic travels with Export/Import and survives the
// browser clearing site data. Pictures are downscaled before they go in: that database is
// exported as one file, and a full-size phone photo per item would make the export unusable.
const Notes = (() => {
  const MAX_EDGE = 640;   // longest side in pixels after shrinking
  const QUALITY = 0.8;
  const MAX_TEXT = 500;
  const MAX_FILE = 25 * 1024 * 1024; // refuse absurd originals before handing them to a canvas
  // Not a limit, just the point where the export is worth a word. Every picture rides inside
  // the progress database, which is written out whole on each answer.
  const BIG_TOTAL = 8 * 1024 * 1024;
  // Open or closed is remembered across pages and items, like the letter panel's "Show details".
  const OPEN_KEY = 'noteOpen';

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let cache = null;
  let open = false;
  try { open = localStorage.getItem(OPEN_KEY) === 'on'; } catch (e) {}

  function setOpen(v) {
    open = v;
    try { localStorage.setItem(OPEN_KEY, open ? 'on' : 'off'); } catch (e) {}
  }

  // ---------- Storage ----------
  const load = () => (cache || (cache = Store.getNotes()));
  const refresh = () => { cache = null; };

  function get(kind, id) {
    const n = load().get(`${kind}:${id}`);
    return n && (n.text || n.image) ? n : null;
  }

  const has = (kind, id) => get(kind, id) !== null;

  function set(kind, id, { text = '', image = '' }) {
    const key = `${kind}:${id}`;
    const clean = text.trim().slice(0, MAX_TEXT);
    if (!clean && !image) {
      load().delete(key);
      Store.deleteNote(key);
      return;
    }
    load().set(key, { text: clean, image });
    Store.saveNote(key, clean, image);
  }

  const clear = (kind, id) => set(kind, id, {});

  // ---------- Pictures ----------
  // Rough size of a data: URL's payload — base64 carries 3 bytes in every 4 characters.
  function bytesOf(dataUrl) {
    const i = dataUrl.indexOf(',');
    return i < 0 ? 0 : Math.round((dataUrl.length - i - 1) * 3 / 4);
  }
  const kb = (dataUrl) => `${Math.max(1, Math.round(bytesOf(dataUrl) / 1024))} KB`;

  // Shrinks a picked file to fit MAX_EDGE and re-encodes it. WebP where the browser will write
  // it, JPEG otherwise; a photo has no transparency worth keeping, so flattening onto white
  // costs nothing and saves a third of the bytes.
  function shrink(file) {
    if (file.size > MAX_FILE) return Promise.reject(new Error('That picture is enormous — try a smaller one.'));
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        let data = canvas.toDataURL('image/webp', QUALITY);
        if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', QUALITY);
        resolve(data);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("This browser can't read that picture. A JPEG or PNG works."));
      };
      img.src = url;
    });
  }

  // ---------- Display ----------
  function bodyHtml(note, item) {
    return `${note.image ? `<img class="note-img" src="${note.image}" alt="Your picture for ${esc(item.thai)}">` : ''}
      ${note.text ? '<p class="note-text"></p>' : ''}`;
  }

  // Read-only, for the hint bar on a quiz card.
  function show(out, kind, item) {
    const note = get(kind, item.id);
    out.innerHTML = note ? `<div class="note-body note-shown">${bodyHtml(note, item)}</div>` : '';
    if (note && note.text) out.querySelector('.note-text').textContent = note.text;
  }

  // ---------- The note on a card ----------
  // Draws the note for one item into `host` and keeps it there: viewing, editing and deleting
  // all redraw in place. opts.editing opens straight into the box (what the word list wants,
  // where tapping ✎ means "let me write one"); opts.onChange fires after a save or delete so
  // the caller can refresh anything else that shows whether a note exists.
  function mount(host, kind, item, opts = {}) {
    const onChange = opts.onChange || (() => {});
    let editing = !!opts.editing;
    host.classList.add('note');

    const draw = () => {
      host.innerHTML = '';
      if (editing) drawEditor();
      else drawView();
    };

    function drawView() {
      const note = get(kind, item.id);
      const bar = document.createElement('div');
      bar.className = 'note-bar';
      if (!note) {
        bar.append(App.button('✎ Memory aid', () => { editing = true; draw(); }, 'note-add small'));
        host.append(bar);
        return;
      }
      const body = document.createElement('div');
      body.className = 'note-body';
      body.innerHTML = bodyHtml(note, item);
      if (note.text) body.querySelector('.note-text').textContent = note.text;
      body.append(App.button('Edit', () => { editing = true; draw(); }, 'small'));

      const sync = () => {
        body.hidden = !open;
        toggle.setAttribute('aria-expanded', String(open));
        toggle.textContent = open ? '✎ Memory aid ▴' : '✎ Memory aid ▾';
      };
      const toggle = App.button('', () => { setOpen(!open); sync(); }, 'note-toggle');
      sync();
      bar.append(toggle);
      host.append(bar, body);
    }

    function drawEditor() {
      const note = get(kind, item.id) || { text: '', image: '' };
      let image = note.image;
      const wrap = document.createElement('div');
      wrap.className = 'note-editor';
      wrap.innerHTML = `
        <span class="note-label">Memory aid for <span lang="th">${esc(item.thai)}</span></span>
        <textarea class="note-input" rows="3" maxlength="${MAX_TEXT}" aria-label="Memory aid"
          placeholder="Whatever makes it stick — a sound-alike, a picture in your head, where you first heard it"></textarea>
        <div class="note-pic"></div>
        <p class="note-msg" aria-live="polite"></p>
        <div class="note-tools"></div>
        <input type="file" class="note-file" accept="image/*" hidden>`;
      const textarea = wrap.querySelector('.note-input');
      const pic = wrap.querySelector('.note-pic');
      const msg = wrap.querySelector('.note-msg');
      const tools = wrap.querySelector('.note-tools');
      const file = wrap.querySelector('.note-file');
      textarea.value = note.text;

      const drawPic = () => {
        pic.innerHTML = image ? `<img class="note-thumb" src="${image}" alt="">` : '';
        pic.append(App.button(image ? 'Replace picture' : 'Add a picture', () => file.click(), 'small'));
        if (image) pic.append(App.button('Remove picture', () => { image = ''; msg.textContent = ''; drawPic(); }, 'small'));
      };
      drawPic();

      file.addEventListener('change', async () => {
        const f = file.files[0];
        file.value = ''; // so picking the same file twice in a row still fires
        if (!f) return;
        msg.textContent = 'Shrinking the picture…';
        try {
          image = await shrink(f);
          const total = Store.noteStats().bytes + bytesOf(image);
          msg.textContent = `Picture ready — ${kb(image)} once shrunk to fit ${MAX_EDGE}px. It goes in your export`
            + (total > BIG_TOTAL
              ? `, which your pictures have grown to about ${Math.round(total / 1048576)} MB.`
              : '.');
        } catch (e) {
          msg.textContent = e.message;
        }
        drawPic();
      });

      const stop = () => { editing = false; draw(); };
      tools.append(
        App.button('Save', () => {
          set(kind, item.id, { text: textarea.value, image });
          setOpen(true); // you just wrote it, so show it rather than folding it away
          stop();
          onChange();
        }, 'small primary'),
        App.button('Cancel', stop, 'small'));
      if (note.text || note.image) {
        tools.append(App.button('Delete', () => { clear(kind, item.id); stop(); onChange(); }, 'small danger'));
      }
      host.append(wrap);
      textarea.focus({ preventScroll: true });
    }

    draw();
  }

  return { get, has, set, clear, mount, show, refresh };
})();
