/* === GroupLe/MintManga bookmarks collector v9 ===
   Запусти на https://3.grouple.co/private/bookmarks
   (букмарклет или F12 → Console).

   v9 — ПОЛНАЯ переделка под новый дизайн сайта (2026):
     Сайт редизайнили: старые селекторы (table tr.bookmark-row,
     .pagination-block, rm_h.mainBookmarksList) исчезли. Теперь:
       • список закладок — блоки .user-library-bookmark (50/страница)
       • вкладки-папки — .bookmark-folder-item[data-bookmark-status]
         (клик мышью, как делает пользователь)
       • страницы — кнопки .page-item (Vue, без href)
       • ник и аватар — App.setPageData('user', {...})
     Рейтинг на сайте теперь шкала 1–10 (было 0–5) — нормализуем
     к старой шкале /2, чтобы бот считал как раньше.

   WHAT IT COLLECTS (per bookmark):
     bookmark_id, title, type, url, current_chapter, rating (0–5),
     work_status, status_code, status_label, page

   OUTPUT: bookmarks_ALL.json {username, avatar, total, items}
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const $$ = sel => document.querySelectorAll(sel);

  // ---------- прогресс-оверлей (чтобы было видно, что скрипт жив) ----------
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;top:12px;right:12px;z-index:99999;'
    + 'background:#1e2a38;color:#fff;padding:10px 16px;border-radius:10px;'
    + 'font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35)'
    + ';max-width:340px;white-space:pre-line';
  const setOv = s => { ov.textContent = s; };
  document.body.appendChild(ov);

  // ---------- вкладки-папки ----------
  // Порядок как в старом v8. 'NONE' = «Все».
  const STANDARD_TABS = [
    ['WATCHING',          'В процессе'],
    ['USER_DEFINED',      'Пользовательская 1'],
    ['USER_DEFINED_TWO',  'Пользовательская 2'],
    ['USER_DEFINED_THREE','Пользовательская 3'],
    ['REVIEWING',         'Пересматриваю'],
    ['PLANED',            'В планах'],
    ['ON_HOLD',           'Отложено'],
    ['COMPLETED',         'Готово'],
    ['FAVORITE',          'Любимое'],
    ['DROPPED',           'Брошено'],
    ['NONE',              'Все'],
  ];

  // Реальные названия папок (пользователь мог переименовать) — из DOM.
  const tabLabels = {};
  for (const [code, fallback] of STANDARD_TABS) {
    const el = document.querySelector(
      `.bookmark-folder-item[data-bookmark-status="${code}"] span`);
    tabLabels[code] = el ? el.textContent.trim() : fallback;
  }
  console.log('Названия папок:', tabLabels);

  // ---------- STEP 1 — username + avatar из App.setPageData('user') ----------
  let username = 'user', avatar = null;
  try {
    const m = (document.documentElement.innerHTML || '')
      .match(/App\.setPageData\('user',\s*\{[^}]*username:\s*['"]([^'"]+)['"]/);
    if (m) username = m[1];
    const av = (document.documentElement.innerHTML || '')
      .match(/App\.setPageData\('user',\s*\{[^}]*avatar:\s*['"]([^'"]+)['"]/);
    if (av) avatar = av[1];
  } catch(e) {}
  console.log('username:', username, '| avatar:', avatar);

  // ---------- парсинг текущей страницы списка ----------
  const all = [];
  const seenIds = new Set();

  function parseCurrentPage(status_code, status_label, page) {
    // Только реальный DOM (не template). У блока может не быть id —
    // берём url как идентификатор.
    let added = 0;
    $$('div.user-library-bookmark').forEach(r => {
      // пропускаем элемент, если он внутри <template>
      if (r.closest('template')) return;

      const nameA = r.querySelector('.user-library-wide-item__name a');
      if (!nameA) return;
      const title = nameA.textContent.trim();
      const url = nameA.href || nameA.getAttribute('href') || '';

      // идентификатор: слаг работы + код папки (уникален в пределах сбора)
      const bookmark_id = (url.split('/').pop() || title) + '|' + status_code;
      if (seenIds.has(bookmark_id)) return;

      // тип (badge «Манга», «Манхва», …)
      const catB = r.querySelector('span.badge[data-element-type="category"]');
      const type = catB ? catB.textContent.trim() : '';

      // позиция закладки «3-22.5» → current_chapter
      const posEl = r.querySelector('.user-library-item-bookmark__position');
      const chap = posEl ? posEl.textContent.trim() : null;

      // рейтинг: кнопка «★ 10» (шкала 1–10) → 0–5 с половинками
      let rating = null;
      const rateBtn = r.querySelector('.user-library-bookmark__rate button span');
      if (rateBtn) {
        const n = parseFloat(rateBtn.textContent.trim());
        if (!isNaN(n)) rating = Math.round(n / 2 * 10) / 10;  // 10→5, 7→3.5
      }

      // статусы работы из бейджей
      let work_status = null;
      const badges = [...r.querySelectorAll('span.badge[data-element-type]')]
        .map(b => b.textContent.trim());
      if (badges.includes('Выпуск завершён')) work_status = 'Завершён';
      else if (badges.includes('Обновлено')) work_status = 'Онгоинг';

      seenIds.add(bookmark_id);
      all.push({
        bookmark_id, title, type, url,
        current_chapter: chap, rating, genres: '',
        status_code, status_label, work_status, page
      });
      added++;
    });
    return added;
  }

  // счёт строк на странице (для ожидания загрузки)
  function rowCount() {
    let n = 0;
    $$('div.user-library-bookmark').forEach(r => {
      if (!r.closest('template') && r.querySelector('.user-library-wide-item__name a')) n++;
    });
    return n;
  }

  // дождаться, пока число строк стабилизируется (Vue перерисовывает список)
  async function waitForRows(timeoutMs) {
    const start = Date.now();
    let last = -1, stable = 0;
    while (Date.now() - start < timeoutMs) {
      const n = rowCount();
      if (n > 0) {
        if (n === last) {
          stable += 250;
          if (stable >= 750) return n;
        } else stable = 0;
        last = n;
      }
      await sleep(250);
    }
    return rowCount();
  }

  // активная папка — какая сейчас выбрана
  function activeFolderCode() {
    const el = document.querySelector(
      '.bookmark-folder-item.bookmark-folder-item--active');
    return el ? el.getAttribute('data-bookmark-status') : null;
  }

  // клик по папке и ожидание перерисовки
  async function switchFolder(code) {
    for (let attempt = 1; attempt <= 4; attempt++) {
      const el = document.querySelector(
        `.bookmark-folder-item[data-bookmark-status="${code}"]`);
      if (!el) return {ok: false, why: 'нет папки ' + code};
      el.click();
      await sleep(1200 + attempt * 400);
      const n = await waitForRows(8000);
      if (n > 0 && activeFolderCode() === code) return {ok: true};
    }
    return {ok: false};
  }

  // клик по номеру страницы N (1-инд.) в пагинации внизу списка
  async function goToPage(pageNo) {
    // .page-item без 'disabled'/'active' и с числом внутри
    const links = [...$$('div.pagination .page-item')]
      .filter(p => !p.classList.contains('disabled'));
    const target = links.find(p => {
      const t = p.textContent.trim();
      return t === String(pageNo);
    });
    if (!target) return {ok: false};
    const pl = target.querySelector('.page-link');
    if (pl) pl.click(); else target.click();
    await sleep(900);
    const n = await waitForRows(8000);
    return n > 0 ? {ok: true, rows: n} : {ok: false, rows: 0};
  }

  // сколько всего страниц в текущей папке (последняя цифра пагинации)
  function maxPageFromPagination() {
    const nums = [...$$('div.pagination .page-item .page-link')]
      .map(p => parseInt(p.textContent.trim()))
      .filter(n => !isNaN(n));
    return nums.length ? Math.max(...nums) : 1;
  }

  async function collectFolder(code, label) {
    const sw = await switchFolder(code);
    if (!sw.ok) {
      console.warn(`✗ папка '${label}' не открылась`);
      return 0;
    }
    const maxPage = maxPageFromPagination();
    console.log(`  '${label}': страниц=${maxPage}`);
    setOv(`📚 Сбор закладок\n📁 ${label}\nстраница 1/${maxPage}\nсобрано: ${all.length}`);

    let cnt = parseCurrentPage(code, label, 1);
    for (let pageNo = 2; pageNo <= maxPage; pageNo++) {
      const res = await goToPage(pageNo);
      if (!res.ok) { console.warn(`    стр. ${pageNo}: пусто — стоп`); break; }
      cnt += parseCurrentPage(code, label, pageNo);
      setOv(`📚 Сбор закладок\n📁 ${label}\nстраница ${pageNo}/${maxPage}\nсобрано: ${all.length}`);
    }
    console.log(`  → '${label}': +${cnt}`);
    return cnt;
  }

  // MAIN
  for (const [code, label] of STANDARD_TABS) {
    console.log(`\n[папка ${code}] ${tabLabels[code]}`);
    setOv(`📚 Сбор закладок\n📁 ${tabLabels[code]}\nсобрано: ${all.length}`);
    await collectFolder(code, tabLabels[code]);
  }

  // dedup
  const dedup = all.filter((it, i, arr) =>
    arr.findIndex(x => x.bookmark_id === it.bookmark_id) === i);

  // ---------- SAVE ----------
  const payload = {username, avatar, total: dedup.length, items: dedup};
  const blob = new Blob([JSON.stringify(payload, null, 2)],
    {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bookmarks_ALL.json';
  a.click();

  setOv(`📚 Готово!\n${dedup.length} закладок\nФайл скачивается…`);
  setTimeout(() => ov.remove(), 6000);

  const byStatus = {};
  dedup.forEach(it => { byStatus[it.status_label||'?'] =
    (byStatus[it.status_label||'?']||0) + 1; });
  console.log('\n=== ГОТОВО ===');
  console.log('Всего закладок:', dedup.length);
  console.log('По вкладкам:', byStatus);
  console.log('Файл bookmarks_ALL.json скачан.');
})();
