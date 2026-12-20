/* === GroupLe/MintManga monthly commentator top sniffer v2 ===
   Paste into DevTools Console (F12) on https://3.grouple.co/
   (или https://2.mintmanga.one/) — будучи залогиненным.

   Страница топа комментаторов требует авторизации. Этот скрипт
   открывает топ каждого месяца периода и находит ВАШЕ место.

   КАК ЭТО РАБОТАЕТ (проверено на реальной структуре сайта):
     • Ваш ID берётся из window.current_user_id (никогда не ошибётся).
     • Топ — список элементов <a class="top-person" href=".../user/UID">.
     • ВАШЕ МЕСТО = порядковый номер элемента в списке (1-й = 1 место).
     • Имя комментатора — из <strong> или .top-person__name.
     • Число комментариев — блок с иконкой fa-comment.
     • Заголовок страницы «<h1>Комментаторы месяца - декабря 2025</h1>».
     • Если в топе только 7 человек (ранние месяцы) и вас нет —
       помечается «не в топе».

   КАК ПОЛЬЗОВАТЬСЯ:
     1. Залогиньтесь на 3.grouple.co (или 2.mintmanga.one).
     2. Откройте F12 → Console на любой странице сайта.
     3. Период определяется автоматически (как у бота):
          Q1 (янв–мар) → прошлый календарный год целиком;
          иначе → с декабря прошлого года по текущий месяц.
        При желании задайте PERIOD_START / PERIOD_END вручную ниже.
     4. Вставьте этот скрипт, нажмите Enter. Ждите ~30–60 сек.
     5. Скачается top_data.json — пришлите его боту 4-м шагом.
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ===== ПЕРИОД (авто, как у бота) =====
  const now = new Date();
  let PERIOD_START, PERIOD_END;
  if (now.getMonth() + 1 <= 3) {
    // Q1: прошлый календарный год целиком
    PERIOD_START = {y: now.getFullYear() - 1, m: 1};
    PERIOD_END   = {y: now.getFullYear() - 1, m: 12};
  } else {
    // иначе: с декабря прошлого года по текущий месяц
    PERIOD_START = {y: now.getFullYear() - 1, m: 12};
    PERIOD_END   = {y: now.getFullYear(), m: now.getMonth() + 1};
  }
  // Раскомментируйте и впишите, чтобы задать период вручную:
  // PERIOD_START = {y: 2025, m: 12};
  // PERIOD_END   = {y: 2026, m: 11};
  // ===================================

  // Ваш ID и ник — из текущей сессии
  const MY_UID = String(window.current_user_id || '');
  const MY_NAME = window.current_user_name || '';
  if (!MY_UID) {
    console.error('Не удалось определить ваш ID. Вы залогинены? Скрипт остановлен.');
    return;
  }
  console.log(`Сниффер топа комментаторов. Вы: ${MY_NAME} (id=${MY_UID})`);
  console.log(`Период: ${PERIOD_START.m}.${PERIOD_START.y} … ${PERIOD_END.m}.${PERIOD_END.y}`);

  // Перечислить месяцы периода
  const months = [];
  let y = PERIOD_START.y, m = PERIOD_START.m;
  while (y < PERIOD_END.y || (y === PERIOD_END.y && m <= PERIOD_END.m)) {
    months.push({y, m});
    m++; if (m > 12) { m = 1; y++; }
  }
  console.log(`Всего месяцев к проверке: ${months.length}`);

  function fmt(d) {
    return String(d.m).padStart(2,'0') + '-' + d.y;
  }

  // Парсинг одной страницы топа
  function parseTopPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');

    // Заголовок: «Комментаторы месяца - декабря 2025»
    const h1 = doc.querySelector('h1');
    const title = h1 ? h1.textContent.replace(/\s+/g,' ').trim() : '';

    // Все элементы топа
    const persons = doc.querySelectorAll('a.top-person');
    const rows = [];
    let myRank = null, myComm = null, inTop = false;

    persons.forEach((el, idx) => {
      const rank = idx + 1;  // место = порядковый номер
      const href = el.getAttribute('href') || '';
      const uid = (href.match(/\/user\/(\d+)/) || [,''])[1];

      // имя: .top-person__name или <strong>
      let name = '';
      const nameEl = el.querySelector('.top-person__name');
      const strong = el.querySelector('strong');
      if (nameEl) name = nameEl.textContent.trim();
      else if (strong) name = strong.textContent.trim();
      else name = el.textContent.replace(/\s+/g,' ').trim().slice(0, 40);

      // число комментариев: блок с fa-comment
      let comm = null;
      const commIcon = el.querySelector('.fa-comment');
      if (commIcon) {
        const sib = commIcon.nextElementSibling;
        if (sib) comm = parseInt(sib.textContent.replace(/\D/g,''), 10) || null;
      }
      if (comm == null) {
        const tippy = el.querySelector('[data-tippy-content]');
        if (tippy) {
          const mt = (tippy.getAttribute('data-tippy-content')||'').match(/(\d[\d\u00a0 ]*)/);
          if (mt) comm = parseInt(mt[1].replace(/\D/g,''), 10) || null;
        }
      }

      rows.push({rank, uid, name, comm});

      // это я?
      if (uid === MY_UID) {
        myRank = rank; myComm = comm; inTop = true;
      }
    });

    return {title, top_size: rows.length, rows, myRank, myComm, inTop};
  }

  const periods = [];
  let i = 0;
  for (const mo of months) {
    i++;
    const dateParam = '01-' + fmt(mo);  // 01-MM-YYYY
    const url = `/periodicTop/index?type=COMMENTATOR_TOP&date=${dateParam}`;
    console.log(`[${i}/${months.length}] ${fmt(mo)} → ${url}`);

    let html, ok = false, err = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const resp = await fetch(url, {credentials: 'include'});
        if (resp.ok) {
          html = await resp.text();
          ok = true; break;
        } else {
          err = `HTTP ${resp.status}`;
        }
      } catch(e) { err = e.message; }
      await sleep(800);
    }

    if (!ok) {
      console.warn(`  ✗ не получено (${err})`);
      periods.push({month: fmt(mo), rank: null, in_top: false,
                    top_size: 0, error: err});
      await sleep(400);
      continue;
    }

    const parsed = parseTopPage(html);
    const status = parsed.inTop
      ? `★ место ${parsed.myRank} (${parsed.myComm} комм.)`
      : `не в топе (топ-${parsed.top_size})`;
    console.log(`  ${parsed.title} → ${status}`);

    periods.push({
      month: fmt(mo),
      month_title: parsed.title,
      rank: parsed.myRank,
      comments: parsed.myComm,
      in_top: parsed.inTop,
      top_size: parsed.top_size,
      // топ-10 для контекста (место + имя + комм.)
      top_list: parsed.rows.slice(0, 10).map(r => ({
        rank: r.rank, name: r.name, comments: r.comm, uid: r.uid
      }))
    });
    await sleep(500);
  }

  // Сводка
  const inTopPeriods = periods.filter(p => p.in_top);
  const ranks = inTopPeriods.map(p => p.rank).filter(r => r != null);
  const summary = {
    username: MY_NAME,
    user_id: MY_UID,
    months_in_top: inTopPeriods.length,
    total_months: periods.length,
    best_rank: ranks.length ? Math.min(...ranks) : null,
    worst_rank: ranks.length ? Math.max(...ranks) : null,
    months_with_rank: inTopPeriods.map(p => ({
      month: p.month, rank: p.rank, comments: p.comments
    }))
  };

  const payload = {username: MY_NAME, user_id: MY_UID, periods, summary};
  const blob = new Blob([JSON.stringify(payload, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'top_data.json';
  a.click();

  console.log('\n=== ГОТОВО ===');
  console.log(`В топе ${summary.months_in_top} из ${summary.total_months} месяцев.`);
  if (ranks.length) {
    console.log(`Лучшее место: ${summary.best_rank}`);
    console.log(`Худшее место: ${summary.worst_rank}`);
    console.log('По месяцам:');
    summary.months_with_rank.forEach(m =>
      console.log(`  ${m.month} — место ${m.rank} (${m.comments} комм.)`));
  } else {
    console.log('В топ не попадали.');
  }
  console.log('Файл top_data.json скачан.');
})();
