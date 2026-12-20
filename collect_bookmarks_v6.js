/* === GroupLe/MintManga bookmarks collector v8 ===
   Paste into DevTools Console (F12) on
   https://3.grouple.co/private/bookmarks

   v8 — исправлен критический баг v7 (терял первую страницу и целые
   вкладки с одной страницей):
     • changePage(k) на сайте 0-индексирован: changePage(1) загружает
       страницу 2 (offset 50). Поэтому v7 звал changePage(1..maxPage)
       = страницы 2..maxPage+1 и ПРОПУСКАЛ страницу 1.
     • Теперь: страница 1 парсится СРАЗУ после переключения вкладки
       (она уже загружена), затем changePage(1)..changePage(maxPage-1)
       = страницы 2..maxPage. Цикл не выходит за пределы.
     • Число страниц = ceil(total/50), где total из "всего N" в
       .pagination-block (точный источник).
     • Убраны фантомные retry на несуществующей странице maxPage+1
       (раньше 4×12с × 10 вкладок = 8 минут впустую).

   WHAT IT COLLECTS (per bookmark):
     bookmark_id, title, type, url, current_chapter, rating,
     genres, status_code, status_label, work_status, page

   OUTPUT: bookmarks_ALL.json with {username, avatar, total, items}
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));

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
  ];

  // Реальные названия вкладок (пользователь мог их переименовать)
  const tabLabels = {};
  for (const [code, fallback] of STANDARD_TABS) {
    const navEl = document.querySelector('.bookmark-nav-' + code);
    tabLabels[code] = navEl ? navEl.textContent.trim() : fallback;
  }
  console.log('Discovered tab labels:', tabLabels);

  // ============================================================
  // STEP 1 — AVATAR + USERNAME
  // ============================================================
  let avatar = null;
  let username = 'user';
  try {
    const nameEl = document.querySelector('.user-name, .username, [class*="user-name"]');
    if (nameEl) username = nameEl.textContent.trim();
    const titleMatch = document.title.match(/(.+?)\s*[-–—]/);
    if (titleMatch && titleMatch[1].trim() !== 'GroupLe') username = titleMatch[1].trim();
    const avImg = document.querySelector('img.user-avatar, .avatar img, img[alt^="avatar"]');
    if (avImg && avImg.src) {
      avatar = avImg.src;
      console.log('✓ Avatar URL captured:', avatar);
    }
  } catch(e) { console.warn('Avatar collection failed:', e.message); }

  // ============================================================
  // STEP 2 — BOOKMARKS
  // ============================================================
  const all = [];
  const seenIds = new Set();

  function parseCurrentPage(status_code, status_label, page) {
    const rows = document.querySelectorAll('table tr.bookmark-row');
    let added = 0;
    rows.forEach(r => {
      const bid = (r.id || '').replace('b','');
      if (!bid || seenIds.has(bid)) return;

      const titleLink = r.querySelector('td:nth-of-type(2) a.site-element, td:nth-of-type(2) a[title]');
      const title = titleLink ? (titleLink.getAttribute('title') || titleLink.textContent.trim()) : '';
      const url = titleLink ? titleLink.href : '';
      const typeBadge = r.querySelector('td:nth-of-type(2) .badge');
      const type = typeBadge ? typeBadge.textContent.trim() : '';
      const chapLink = r.querySelector('td a.chapter-link');
      const chap = chapLink ? chapLink.textContent.trim() : null;

      // RATING (5 звёзд → 0.0-5.0)
      const starsFill = r.querySelector('.bookmark-row-stars-fill');
      let rating = null;
      if (starsFill) {
        const m = (starsFill.getAttribute('style')||'').match(/width:\s*(\d+)%/);
        if (m) rating = Math.round(parseInt(m[1]) / 20 * 10) / 10;
      }

      // GENRES (из tooltip data-desc)
      const shot = r.querySelector('a.screenshot');
      const genres = shot ? (shot.getAttribute('data-desc') || '') : '';

      // WORK STATUS
      let work_status = null;
      if (titleLink) {
        const cellText = titleLink.closest('td').textContent;
        if (/Заверш[ёе]н|Выпуск заверш/.test(cellText)) work_status = 'Завершён';
        else if (/онгоинг|выходит/i.test(cellText)) work_status = 'Онгоинг';
      }

      seenIds.add(bid);
      all.push({
        bookmark_id: bid, title, type, url,
        current_chapter: chap, rating, genres,
        status_code, status_label, work_status, page
      });
      added++;
    });
    return added;
  }

  // Точное число страниц из "всего N" в .pagination-block.
  // На сайте текст вида "1234..15 всего 715".
  function getTabTotal() {
    const blocks = document.querySelectorAll('.pagination-block');
    for (const b of blocks) {
      const txt = (b.textContent || '').replace(/\s+/g, ' ').trim();
      const m = txt.match(/всего\s+(\d+)/i);
      if (m) return parseInt(m[1]);
    }
    return null;
  }

  function getMaxPage() {
    const total = getTabTotal();
    if (total && total > 0) return Math.ceil(total / 50);
    // запасной: максимальный номер страницы из .step
    const steps = [...document.querySelectorAll('.step')]
      .map(s => parseInt(s.textContent)).filter(n => !isNaN(n) && n > 0);
    return steps.length ? Math.max(...steps) : 1;
  }

  // Ждать появления строк bookmark-row (DOM догружается после changePage).
  async function waitForRows(timeoutMs) {
    const start = Date.now();
    let lastCount = -1, stableSince = 0;
    while (Date.now() - start < timeoutMs) {
      const n = document.querySelectorAll('table tr.bookmark-row').length;
      if (n > 0) {
        if (n === lastCount) {
          stableSince += 200;
          if (stableSince >= 500) return n;  // стабильно 3 раза
        } else {
          stableSince = 0;
        }
        lastCount = n;
      }
      await sleep(200);
    }
    return document.querySelectorAll('table tr.bookmark-row').length;
  }

  // Загрузить страницу номер `pageNo` (1-индексированная) через
  // changePage(pageNo-1). Один retry на случайную пустую загрузку.
  async function loadPage(pageNo) {
    const idx = pageNo - 1;  // changePage — 0-индексированный
    for (let attempt = 1; attempt <= 2; attempt++) {
      rm_h.mainBookmarksList.changePage(idx);
      const n = await waitForRows(8000);
      if (n > 0) return {ok: true, rows: n};
      if (attempt === 1) await sleep(1000);
    }
    return {ok: false, rows: 0};
  }

  async function switchTab(code, label) {
    // до 4 попыток: переключить вкладку и дождаться строк
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        rm_h.mainBookmarksList.changeStatusTab(code);
        await sleep(1500 + attempt * 600);
        const n = await waitForRows(8000);
        if (n > 0) return {ok: true};
      } catch(e) {
        console.warn(`    changeStatusTab threw: ${e.message}`);
      }
      if (attempt < 4) {
        console.warn(`    [попытка ${attempt}/4] '${label}' не готова, ждём…`);
        await sleep(1500);
      }
    }
    return {ok: false};
  }

  async function collectTab(code, label) {
    const sw = await switchTab(code, label);
    if (!sw.ok) {
      console.warn(`  ✗ не удалось переключиться на '${label}'`);
      return 0;
    }

    const total = getTabTotal();
    const maxPage = getMaxPage();
    console.log(`  '${label}': всего=${total}, страниц=${maxPage}`);

    // КРИТИЧНО: страница 1 УЖЕ загружена после switchTab — парсим её
    // СНАЧАЛА, до любых changePage.
    let tabCount = parseCurrentPage(code, label, 1);
    console.log(`    страница 1: +${tabCount}`);

    // Затем страницы 2..maxPage через changePage(1..maxPage-1)
    for (let pageNo = 2; pageNo <= maxPage; pageNo++) {
      const res = await loadPage(pageNo);
      if (!res.ok) {
        // такого быть не должно (maxPage = ceil(total/50)), но если
        // страница реально пустая — стоп, не ходим дальше
        console.warn(`    страница ${pageNo}: пусто — стоп`);
        break;
      }
      const added = parseCurrentPage(code, label, pageNo);
      tabCount += added;
      if (pageNo % 3 === 0 || pageNo === maxPage) {
        console.log(`    страница ${pageNo}/${maxPage}: +${added} (вкладка ${tabCount})`);
      }
    }

    console.log(`  → '${label}': ${tabCount} закладок`);
    return tabCount;
  }

  // MAIN PASS
  const failedTabs = [];
  let tabIdx = 0;
  for (const [code, fallbackLabel] of STANDARD_TABS) {
    tabIdx++;
    const label = tabLabels[code];
    console.log(`\n[вкладка ${tabIdx}/${STANDARD_TABS.length}] ${label} (${code})`);
    const count = await collectTab(code, label);
    if (count === 0) {
      console.warn(`  ⚠ '${label}' собрано 0 — повторим во втором проходе`);
      failedTabs.push([code, label]);
    }
  }

  // RETRY PASS — для вкладок, где ничего не вышло
  if (failedTabs.length > 0) {
    console.log(`\n=== ПОВТОР: ${failedTabs.length} вкладк(и) ===`);
    for (const [code, label] of failedTabs) {
      console.log(`\n[повтор] ${label} (${code})`);
      await sleep(2000);
      await collectTab(code, label);
    }
  }

  // dedup
  const dedup = all.filter((it, i, arr) =>
    arr.findIndex(x => x.bookmark_id === it.bookmark_id) === i);

  // ============================================================
  // SAVE
  // ============================================================
  const payload = { username, avatar, total: dedup.length, items: dedup };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bookmarks_ALL.json';
  a.click();

  // Summary + сверка с числом на сайте
  const byStatus = {};
  dedup.forEach(it => { byStatus[it.status_label||'?'] = (byStatus[it.status_label||'?']||0) + 1; });
  console.log('\n=== ГОТОВО ===');
  console.log('Всего закладок:', dedup.length);
  console.log('По вкладкам:', byStatus);
  console.log('Аватар:', avatar ? 'захвачен' : 'не найден');
  console.log('Файл bookmarks_ALL.json скачан.');

  // Сверка с "всего N" на вкладке ALL
  try {
    rm_h.mainBookmarksList.changeStatusTab('ALL');
    await sleep(2000);
    const expected = getTabTotal();
    if (expected) {
      console.log(`На сайте всего: ${expected}`);
      if (dedup.length < expected) {
        console.warn(`⚠ СОБРАНО ${dedup.length} ИЗ ${expected}! Не хватает ${expected - dedup.length}.`);
        console.warn('  Перезапусти скрипт — недостающие вкладки соберутся (дубли не появятся).');
      } else if (dedup.length > expected) {
        console.log(`✓ Собрано ${dedup.length} (больше ${expected} — есть работы в нескольких вкладках, это нормально).`);
      } else {
        console.log('✓ Все закладки собраны.');
      }
    }
  } catch(e) {}
})();
