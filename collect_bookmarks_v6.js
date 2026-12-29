/* === GroupLe / MintManga — сборщик закладок v9.2 ===
   Запусти на странице «Моя библиотека» (закладки):
   https://3.grouple.co/private/bookmarks
   (букмарклет или F12 → Console).

   Работает с ОБОИМИ дизайнами сайта:
     • НОВЫЙ (2026, «Моя библиотека», Vue):
         папки  — .bookmark-folder-item[data-bookmark-status]
         список — .user-library-bookmark-wide-item (обычно 50/страница)
         страницы — .pagination .page-item (клик, как делает пользователь)
         ник/аватар — App.setPageData('user', {...})
     • СТАРЫЙ (таблица):
         table tr.bookmark-row + rm_h.mainBookmarksList

   ВАЖНО: папка «Все» (код NONE / ALL) НЕ собирается — в ней лежат те же
   закладки, что и в остальных папках, поэтому её сбор удваивал бы итог.
   В конце скрипт открывает «Все» только чтобы сверить общее число.

   WHAT IT COLLECTS (per bookmark):
     bookmark_id, title, type, url, site_id, current_chapter,
     rating (0–5), genres, status_code, status_label, work_status, page

   OUTPUT: bookmarks_ALL.json {username, avatar, total, site_total, items}
*/
(async function () {
  'use strict';

  var sleep = function (ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  };
  var $$ = function (sel) {
    return Array.prototype.slice.call(document.querySelectorAll(sel));
  };
  var $ = function (sel) { return document.querySelector(sel); };

  // ---------- прогресс-оверлей ----------
  var ov = document.createElement('div');
  ov.id = '__bm_collector_overlay';
  ov.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;'
    + 'background:#1e2a38;color:#fff;padding:10px 16px;border-radius:10px;'
    + 'font:13px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;'
    + 'box-shadow:0 4px 14px rgba(0,0,0,.35);max-width:360px;'
    + 'white-space:pre-line;text-align:left;pointer-events:none';
  var setOv = function (s) { ov.textContent = s; };
  document.body.appendChild(ov);
  var finishOv = function (s, ms) {
    setOv(s);
    setTimeout(function () {
      if (ov.parentNode) ov.parentNode.removeChild(ov);
    }, ms || 10000);
  };

  // ---------- ник и аватар ----------
  var username = 'user';
  var avatar = null;
  try {
    var pageHtml = document.documentElement.innerHTML || '';
    var mU = pageHtml.match(
      /App\.setPageData\('user',\s*\{[^}]*username:\s*['"]([^'"]+)['"]/);
    if (mU) username = mU[1];
    var mA = pageHtml.match(
      /App\.setPageData\('user',\s*\{[^}]*avatar:\s*['"]([^'"]+)['"]/);
    if (mA) avatar = mA[1];
  } catch (e) {}

  if (username === 'user') {
    var nameEl = document.querySelector('.user-name, .username, [class*="user-name"]');
    if (nameEl && nameEl.textContent.trim()) username = nameEl.textContent.trim();
    var tm = document.title.match(/^(.+?)\s*[-–—]/);
    if (tm && tm[1].trim() && tm[1].trim() !== 'GroupLe') username = tm[1].trim();
  }
  if (!avatar) {
    var avImg = document.querySelector('img.user-avatar, .avatar img, img[alt="avatar"]');
    if (avImg && avImg.src) avatar = avImg.src;
  }
  console.log('username:', username, '| avatar:', avatar);

  // ---------- определяем дизайн ----------
  var NEW_UI = !!document.querySelector('.bookmark-folder-item[data-bookmark-status]');
  var OLD_UI = !NEW_UI && !!document.querySelector(
    'table tr.bookmark-row, .bookmark-nav-WATCHING');

  // страница могла ещё не дорисоваться — подождём до 15 секунд
  if (!NEW_UI && !OLD_UI) {
    var tWait = Date.now();
    while (Date.now() - tWait < 15000) {
      if (document.querySelector('.bookmark-folder-item[data-bookmark-status]')) {
        NEW_UI = true;
        break;
      }
      if (document.querySelector('table tr.bookmark-row, .bookmark-nav-WATCHING')) {
        OLD_UI = true;
        break;
      }
      await sleep(500);
    }
  }
  if (!NEW_UI && !OLD_UI) {
    finishOv('❌ Не нашёл список закладок.\n\n'
      + 'Открой страницу «Моя библиотека» (закладки) на сайте '
      + 'и запусти скрипт ещё раз.', 20000);
    console.error('Bookmark collector: список закладок не найден. '
      + 'Проверь, что открыта страница закладок и вход выполнен.');
    return;
  }

  var all = [];
  var seen = {};

  function pushItem(o) {
    var key = String(o.bookmark_id || o.url || o.title) + '|' + o.status_code;
    if (seen[key]) return false;
    seen[key] = true;
    all.push(o);
    return true;
  }

  // ============================================================
  // НОВЫЙ ДИЗАЙН
  // ============================================================
  var ITEM_SEL = '.user-library-bookmark-wide-item,'
    + ' .user-library-bookmark-item, .user-library-bookmark-compact-item';

  function itemEls() {
    var els = $$(ITEM_SEL);
    if (!els.length) {
      var c = document.querySelector('.user-library-items-container');
      if (c) {
        els = Array.prototype.slice.call(c.children).filter(function (el) {
          return el.querySelector('[class*="__name"] a');
        });
      }
    }
    return els;
  }

  function firstItemKey() {
    var els = itemEls();
    if (!els.length) return null;
    var r = els[0];
    var cb = r.querySelector('input[type="checkbox"]');
    if (cb && cb.value) return String(cb.value);
    var a = r.querySelector('[class*="__name"] a, .inline-tile__title a');
    return a ? (a.getAttribute('href') || a.textContent.trim()) : null;
  }

  function rowCount() {
    // считаем только «настоящие» строки (у скелета-заглушки нет ссылки
    // на название), чтобы не принять недогруженный список за готовый
    var els = itemEls();
    var n = 0;
    for (var i = 0; i < els.length; i++) {
      if (els[i].querySelector('[class*="__name"] a, .inline-tile__title a')) n++;
    }
    return n;
  }

  function folderTotal() {
    var el = document.querySelector(
      '.user-library-bookmark-header__count small,'
      + ' [class*="bookmark-header__count"] small');
    if (!el) return null;
    var n = parseInt(String(el.textContent).replace(/\D/g, ''), 10);
    return isNaN(n) ? null : n;
  }

  function activeFolderCode() {
    var el = document.querySelector(
      '.bookmark-folder-item.bookmark-folder-item--active,'
      + ' .bookmark-folder-item.is-active,'
      + ' .bookmark-folder-item[class*="active"]:not([class*="inactive"])');
    return el ? el.getAttribute('data-bookmark-status') : null;
  }

  function activePage() {
    var el = document.querySelector(
      '.pagination .page-item.active .page-link,'
      + ' .pagination .page-item.is-active .page-link,'
      + ' .pagination .page-link.active, .pagination .page-link.is-active');
    if (!el) return null;
    var n = parseInt(el.textContent.trim(), 10);
    return isNaN(n) ? null : n;
  }

  async function waitForRowsStable(timeoutMs) {
    var t0 = Date.now();
    var last = -1;
    var stable = 0;
    while (Date.now() - t0 < timeoutMs) {
      var n = rowCount();
      if (n === last) {
        stable += 150;
        if (stable >= 450) return n;
      } else {
        stable = 0;
        last = n;
      }
      await sleep(150);
    }
    return rowCount();
  }

  async function waitForContentChange(prevKey, timeoutMs) {
    var t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (firstItemKey() !== prevKey) {
        await waitForRowsStable(2000);
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  async function goToPage(pageNo) {
    var prevKey = firstItemKey();
    var items = $$('.pagination .page-item');
    var target = null;
    for (var i = 0; i < items.length; i++) {
      if (!items[i].classList.contains('disabled')
          && items[i].textContent.trim() === String(pageNo)) {
        target = items[i];
        break;
      }
    }
    if (!target) return false;
    var pl = target.querySelector('.page-link') || target;
    pl.click();
    var t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      if (activePage() === pageNo && firstItemKey() !== prevKey) {
        await waitForRowsStable(1500);
        return true;
      }
      await sleep(150);
    }
    return activePage() === pageNo;
  }

  async function goNext() {
    var items = $$('.pagination .page-item');
    var next = null;
    for (var i = 0; i < items.length; i++) {
      if (items[i].querySelector(
        '.fa-angle-right, .fa-chevron-right, [class*="angle-right"],'
        + ' [class*="chevron-right"]')) {
        next = items[i];
        break;
      }
    }
    // запасной вариант: последняя кнопка пагинации со стрелкой <i class="fa-...">
    if (!next && items.length) {
      var last = items[items.length - 1];
      if (last && !last.classList.contains('disabled')
          && last.querySelector('i[class*="fa-"]')) {
        next = last;
      }
    }
    if (!next || next.classList.contains('disabled')) return false;
    var prevKey = firstItemKey();
    var prevPage = activePage();
    var pl = next.querySelector('.page-link') || next;
    pl.click();
    var t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      var pg = activePage();
      if (pg !== null && pg !== prevPage && firstItemKey() !== prevKey) {
        await waitForRowsStable(1500);
        return true;
      }
      await sleep(150);
    }
    return false;
  }

  async function switchFolder(code) {
    var el = document.querySelector(
      '.bookmark-folder-item[data-bookmark-status="' + code + '"]');
    if (!el) return { ok: false, why: 'нет папки ' + code };

    var isAlready = activeFolderCode() === code;
    if (!isAlready) {
      var prevKey = firstItemKey();
      el.click();
      var t0 = Date.now();
      while (Date.now() - t0 < 8000) {
        if (activeFolderCode() === code) break;
        await sleep(150);
      }
      if (activeFolderCode() !== code) {
        return { ok: false, why: 'папка не активировалась' };
      }
      var changed = await waitForContentChange(prevKey, 10000);
      if (!changed && rowCount() > 0) {
        return { ok: false, why: 'список не обновился' };
      }
    }
    await waitForRowsStable(2000);

    // если открыта не первая страница — вернуть на первую
    var pg = activePage();
    if (pg !== null && pg !== 1) {
      var before = firstItemKey();
      await goToPage(1);
      await waitForContentChange(before, 8000);
      await waitForRowsStable(1500);
    }
    return { ok: true, total: folderTotal() };
  }

  function parseNewPage(status_code, status_label, page) {
    var added = 0;
    var els = itemEls();
    for (var i = 0; i < els.length; i++) {
      var r = els[i];
      if (r.closest && r.closest('template')) continue;

      var nameA = r.querySelector('[class*="__name"] a, .inline-tile__title a');
      if (!nameA) continue;

      var title = nameA.textContent.trim();
      var url = nameA.href || nameA.getAttribute('href') || '';

      // id закладки — value чекбокса; если его нет — слаг работы
      var cb = r.querySelector('input[type="checkbox"]');
      var bid = cb && cb.value ? String(cb.value).trim() : '';
      if (!bid) {
        var parts = url.split('?')[0].split('/');
        bid = parts.filter(Boolean).pop() || title;
      }

      var siteEl = r.querySelector('.ui-site-icon[data-site-id]');
      var site_id = siteEl ? siteEl.getAttribute('data-site-id') : null;

      var catEl = r.querySelector('span.badge[data-element-type="category"]');
      var type = catEl ? catEl.textContent.trim() : '';

      var chapA = r.querySelector(
        '[class*="__content-item"] a, [class*="bookmark__position"]');
      var chap = chapA
        ? (chapA.getAttribute('title') || chapA.textContent.trim())
        : null;

      // рейтинг: на новом сайте шкала 1–10, на старом 0–5
      var rating_raw = null;
      var rateEl = r.querySelector('[class*="__rating"] [data-rating-dialog] span');
      if (!rateEl) rateEl = r.querySelector('.badge-rating span');
      if (rateEl) {
        var rn = parseFloat(String(rateEl.textContent).replace(',', '.'));
        if (!isNaN(rn)) rating_raw = rn;
      }

      var work_status = null;
      var etEls = r.querySelectorAll('[data-element-type]');
      var ets = [];
      for (var j = 0; j < etEls.length; j++) {
        ets.push(etEls[j].getAttribute('data-element-type'));
      }
      if (ets.indexOf('completed') !== -1) work_status = 'Завершён';
      else if (ets.indexOf('updated') !== -1) work_status = 'Онгоинг';

      if (pushItem({
        bookmark_id: bid,
        title: title,
        type: type,
        url: url,
        site_id: site_id,
        current_chapter: chap,
        rating_raw: rating_raw,
        genres: '',
        status_code: status_code,
        status_label: status_label,
        work_status: work_status,
        page: page
      })) {
        added++;
      }
    }
    return added;
  }

  // ============================================================
  // СТАРЫЙ ДИЗАЙН (таблица)
  // ============================================================
  var STANDARD_TABS = [
    ['WATCHING', 'В процессе'],
    ['USER_DEFINED', 'Пользовательская 1'],
    ['USER_DEFINED_TWO', 'Пользовательская 2'],
    ['USER_DEFINED_THREE', 'Пользовательская 3'],
    ['REVIEWING', 'Пересматриваю'],
    ['PLANED', 'В планах'],
    ['ON_HOLD', 'Отложено'],
    ['COMPLETED', 'Готово'],
    ['FAVORITE', 'Любимое'],
    ['DROPPED', 'Брошено']
  ];

  function getOldTabTotal() {
    var blocks = document.querySelectorAll('.pagination-block');
    for (var i = 0; i < blocks.length; i++) {
      var txt = (blocks[i].textContent || '').replace(/\s+/g, ' ').trim();
      var m = txt.match(/всего[^0-9]{0,5}(\d+)/i);
      if (m) return parseInt(m[1], 10);
    }
    return null;
  }

  function oldMaxPage() {
    var total = getOldTabTotal();
    if (total && total > 0) return Math.ceil(total / 50);
    var steps = Array.prototype.slice.call(document.querySelectorAll('.step'))
      .map(function (s) { return parseInt(s.textContent, 10); })
      .filter(function (n) { return !isNaN(n) && n > 0; });
    return steps.length ? Math.max.apply(null, steps) : 1;
  }

  async function waitForOldRows(timeoutMs) {
    var t0 = Date.now();
    var last = -1;
    var stable = 0;
    while (Date.now() - t0 < timeoutMs) {
      var n = document.querySelectorAll('table tr.bookmark-row').length;
      if (n > 0) {
        if (n === last) {
          stable += 200;
          if (stable >= 500) return n;
        } else {
          stable = 0;
          last = n;
        }
      }
      await sleep(200);
    }
    return document.querySelectorAll('table tr.bookmark-row').length;
  }

  async function loadOldPage(pageNo) {
    var idx = pageNo - 1;
    for (var attempt = 1; attempt <= 2; attempt++) {
      try {
        rm_h.mainBookmarksList.changePage(idx);
      } catch (e) {
        console.warn('changePage: ' + e.message);
      }
      var n = await waitForOldRows(8000);
      if (n > 0) return { ok: true, rows: n };
      if (attempt === 1) await sleep(1000);
    }
    return { ok: false, rows: 0 };
  }

  async function switchOldTab(code) {
    for (var attempt = 1; attempt <= 4; attempt++) {
      try {
        rm_h.mainBookmarksList.changeStatusTab(code);
      } catch (e) {
        console.warn('changeStatusTab: ' + e.message);
      }
      await sleep(1200 + attempt * 500);
      var n = await waitForOldRows(6000);
      if (n > 0) return { ok: true };
      if (getOldTabTotal() === 0) return { ok: true };
    }
    return { ok: false };
  }

  function parseOldPage(status_code, status_label, page) {
    var added = 0;
    var rows = document.querySelectorAll('table tr.bookmark-row');
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var bid = (r.id || '').replace(/^b/, '');
      var titleLink = r.querySelector(
        'td:nth-of-type(2) a.site-element, td:nth-of-type(2) a[title]');
      var title = titleLink
        ? (titleLink.getAttribute('title') || titleLink.textContent.trim())
        : '';
      var url = titleLink
        ? (titleLink.href || titleLink.getAttribute('href') || '')
        : '';

      var typeBadge = r.querySelector('td:nth-of-type(2) .badge');
      var type = typeBadge ? typeBadge.textContent.trim() : '';

      var chapLink = r.querySelector('td a.chapter-link');
      var chap = chapLink ? chapLink.textContent.trim() : null;

      var rating_raw = null;
      var starsFill = r.querySelector('.bookmark-row-stars-fill');
      if (starsFill) {
        var m = (starsFill.getAttribute('style') || '')
          .match(/width:\s*(\d+)%/);
        if (m) rating_raw = Math.round(parseInt(m[1], 10) / 20 * 10) / 10;
      }

      var shot = r.querySelector('a.screenshot');
      var genres = shot ? (shot.getAttribute('data-desc') || '') : '';

      var work_status = null;
      if (titleLink) {
        var cellText = titleLink.closest('td').textContent;
        if (/Заверш[ёе]н|Выпуск заверш/.test(cellText)) work_status = 'Завершён';
        else if (/онгоинг|выходит/i.test(cellText)) work_status = 'Онгоинг';
      }

      if (pushItem({
        bookmark_id: bid || (url.split('?')[0].split('/').filter(Boolean).pop() || title),
        title: title,
        type: type,
        url: url,
        site_id: null,
        current_chapter: chap,
        rating_raw: rating_raw,
        genres: genres,
        status_code: status_code,
        status_label: status_label,
        work_status: work_status,
        page: page
      })) {
        added++;
      }
    }
    return added;
  }

  // ============================================================
  // СБОР
  // ============================================================
  var folderTotals = {};
  var siteTotal = null;

  if (NEW_UI) {
    var folders = $$('.bookmark-folder-item[data-bookmark-status]')
      .map(function (el) {
        var sp = el.querySelector('span');
        return {
          code: el.getAttribute('data-bookmark-status'),
          label: sp ? sp.textContent.trim() : (el.textContent || '').trim()
        };
      })
      .filter(function (f) {
        return f.code && f.code !== 'NONE' && f.code !== 'ALL';
      });
    console.log('Папки:', folders);

    for (var fi = 0; fi < folders.length; fi++) {
      var f = folders[fi];
      setOv('📚 Сбор закладок\n📁 ' + f.label + '\nоткрываю папку…\nсобрано: ' + all.length);

      var sw = await switchFolder(f.code);
      if (!sw.ok) {
        console.warn('✗ папка «' + f.label + '» не открылась: ' + (sw.why || ''));
        continue;
      }

      var total = folderTotal();
      folderTotals[f.code] = total;
      if (total === 0 && rowCount() === 0) {
        console.log('  «' + f.label + '»: пусто');
        continue;
      }

      var pageNo = 1;
      var cnt = parseNewPage(f.code, f.label, pageNo);
      setOv('📚 Сбор закладок\n📁 ' + f.label + '\nстраница ' + pageNo
        + '\nсобрано: ' + all.length);

      while (await goNext()) {
        pageNo++;
        cnt += parseNewPage(f.code, f.label, pageNo);
        setOv('📚 Сбор закладок\n📁 ' + f.label + '\nстраница ' + pageNo
          + '\nсобрано: ' + all.length);
      }
      console.log('  → «' + f.label + '»: +' + cnt + ' (в папке ' + total + ')');
    }

    // сверка: папка «Все» — только число, без сбора
    var allTab = document.querySelector(
      '.bookmark-folder-item[data-bookmark-status="NONE"],'
      + ' .bookmark-folder-item[data-bookmark-status="ALL"]');
    if (allTab) {
      setOv('📚 Сбор закладок\n📁 Все (сверка)\nсобрано: ' + all.length);
      var prevKey = firstItemKey();
      allTab.click();
      var tAll = Date.now();
      while (Date.now() - tAll < 8000) {
        var ac = activeFolderCode();
        if (ac === 'NONE' || ac === 'ALL') break;
        await sleep(150);
      }
      await waitForContentChange(prevKey, 10000);
      await waitForRowsStable(1500);
      siteTotal = folderTotal();
      console.log('Всего на сайте («Все»):', siteTotal);
    }
  } else {
    // ---- старый дизайн ----
    var tabLabels = {};
    for (var si = 0; si < STANDARD_TABS.length; si++) {
      var pair = STANDARD_TABS[si];
      var navEl = document.querySelector('.bookmark-nav-' + pair[0]);
      tabLabels[pair[0]] = navEl ? navEl.textContent.trim() : pair[1];
    }
    console.log('Названия папок:', tabLabels);

    for (var ti = 0; ti < STANDARD_TABS.length; ti++) {
      var code = STANDARD_TABS[ti][0];
      var label = tabLabels[code] || STANDARD_TABS[ti][1];
      setOv('📚 Сбор закладок\n📁 ' + label + '\nсобрано: ' + all.length);

      var swOld = await switchOldTab(code);
      if (!swOld.ok) {
        console.warn('✗ вкладка «' + label + '» не открылась');
        continue;
      }

      var totalOld = getOldTabTotal();
      if (totalOld === 0
          && document.querySelectorAll('table tr.bookmark-row').length === 0) {
        console.log('  «' + label + '»: пусто');
        continue;
      }

      var maxPage = oldMaxPage();
      var cntOld = parseOldPage(code, label, 1);
      for (var p = 2; p <= maxPage; p++) {
        var res = await loadOldPage(p);
        if (!res.ok) {
          console.warn('  страница ' + p + ': пусто — стоп');
          break;
        }
        cntOld += parseOldPage(code, label, p);
        setOv('📚 Сбор закладок\n📁 ' + label + '\nстраница ' + p + '/' + maxPage
          + '\nсобрано: ' + all.length);
      }
      console.log('  → «' + label + '»: +' + cntOld);
    }

    try {
      rm_h.mainBookmarksList.changeStatusTab('ALL');
      await sleep(2000);
      siteTotal = getOldTabTotal();
      console.log('Всего на сайте («Все»):', siteTotal);
    } catch (e) {}
  }

  // ============================================================
  // ИТОГ
  // ============================================================
  var dedup = [];
  var seen2 = {};
  for (var di = 0; di < all.length; di++) {
    var k = String(all[di].bookmark_id || all[di].url || all[di].title)
      + '|' + all[di].status_code;
    if (!seen2[k]) {
      seen2[k] = true;
      dedup.push(all[di]);
    }
  }

  // рейтинг: новый сайт — шкала 1–10, приводим к 0–5
  for (var ri = 0; ri < dedup.length; ri++) {
    var it = dedup[ri];
    if (it.rating_raw === null || it.rating_raw === undefined) {
      it.rating = null;
    } else if (NEW_UI) {
      it.rating = Math.round(it.rating_raw / 2 * 10) / 10;
    } else {
      it.rating = it.rating_raw;
    }
    delete it.rating_raw;
  }

  var byStatus = {};
  var bySite = {};
  for (var bi = 0; bi < dedup.length; bi++) {
    var b = dedup[bi];
    var sl = b.status_label || '?';
    byStatus[sl] = (byStatus[sl] || 0) + 1;
    var sid = b.site_id || 'null';
    bySite[sid] = (bySite[sid] || 0) + 1;
  }

  if (!dedup.length) {
    finishOv('❌ Не удалось собрать закладки.\n\n'
      + 'Проверь, что открыта страница закладок и вход выполнен, '
      + 'и запусти скрипт ещё раз.', 20000);
    console.error('Bookmark collector: собрано 0 закладок.');
    return;
  }

  var siteNames = {
    1: 'ReadManga', 2: 'MintManga', 3: 'SelfManga', 4: 'FindAnime',
    5: 'DoramaTV', 6: 'LibreBook', 7: 'SelfLib', 9: 'Mose',
    10: 'Mult', 12: 'Usagi', 21: 'SeiManga'
  };
  var multi = Object.keys(bySite)
    .filter(function (k) { return k !== 'null' && bySite[k] > 0; })
    .map(function (k) {
      return (siteNames[k] || ('сайт ' + k)) + ': ' + bySite[k];
    });
  if (multi.length > 1) {
    console.warn('⚠️ ВНИМАНИЕ: закладки с нескольких сайтов ('
      + multi.join(', ') + '). Итоги года обычно считаются по ОДНОМУ сайту '
      + '(MintManga). Поставь на странице закладок фильтр по сайту и собери заново.');
  }

  var payload = {
    username: username,
    avatar: avatar,
    total: dedup.length,
    site_total: siteTotal,
    items: dedup
  };
  var blob = new Blob([JSON.stringify(payload, null, 2)],
    { type: 'application/json' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'bookmarks_ALL.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(function () {
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 1000);

  var finalMsg = '📚 Готово!\n' + dedup.length + ' закладок\nФайл скачивается…';
  if (siteTotal !== null && siteTotal !== dedup.length) {
    finalMsg += '\n⚠️ На сайте ' + siteTotal + ' — см. консоль';
  }
  finishOv(finalMsg, 12000);

  console.log('\n=== ГОТОВО ===');
  console.log('Всего закладок:', dedup.length);
  console.log('По папкам:', byStatus);
  console.log('По сайтам:', bySite);
  if (siteTotal !== null && siteTotal !== dedup.length) {
    var diff = siteTotal - dedup.length;
    console.warn('⚠️ На сайте всего ' + siteTotal + ' закладок, собрано '
      + dedup.length + '. Разница: '
      + (diff > 0 ? diff + ' (не хватает)' : (-diff) + ' (собрано больше)')
      + ' — запусти скрипт ещё раз (дубли не появятся).');
  } else if (siteTotal !== null) {
    console.log('✓ Сверка: на сайте ' + siteTotal + ' = собрано ' + dedup.length);
  }
  console.log('Файл bookmarks_ALL.json скачан.');
})();
