/* === GroupLe/MintManga tweets collector v6 ===
   Запусти на https://2.mintmanga.one/internal/user/twitts
   (букмарклет или F12 → Console).

   v6 — переделка под новый сайт (2026):
     • Сайт больше не показывает «всего N» — число страниц неизвестно.
       Поэтому идём по offset +500 СТРАНИЦА ЗА СТРАНИЦЕЙ, пока не
       встретим пустую (0 строк таблицы). Максимум 60 страниц = 30 000
       твитов (страховка от вечного цикла).
     • Ник — из App.setPageData('user') (заголовок вкладки больше не
       содержит ник).
     • Голоса (лайки) — из отдельной ячейки «голоса» и из «+N» в конце
       текста комментария (как в v5).

   OUTPUT: tweets_ALL.json {username, total, tweets, votes_stats}
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---------- прогресс-оверлей ----------
  const ov = document.createElement('div');
  ov.style.cssText = 'position:fixed;top:12px;right:12px;z-index:99999;'
    + 'background:#1e2a38;color:#fff;padding:10px 16px;border-radius:10px;'
    + 'font:13px/1.5 system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.35)'
    + ';max-width:340px;white-space:pre-line';
  const setOv = s => { ov.textContent = s; };
  document.body.appendChild(ov);
  setOv('💬 Сбор комментариев…\nОпределяю число страниц');

  // ---------- username + avatar из App.setPageData('user') ----------
  let username = 'user';
  try {
    const m = (document.documentElement.innerHTML || '')
      .match(/App\.setPageData\('user',\s*\{[^}]*username:\s*['"]([^'"]+)['"]/);
    if (m) username = m[1];
  } catch(e) {}
  console.log('username:', username);

  // Число страниц из ссылок пагинации (страница 2..5 + «…N»).
  // Это только ОЦЕНКА сверху; настоящий цикл ниже идёт до пустой страницы.
  let estPages = 1;
  try {
    const offsets = [...document.querySelectorAll('a[href*="offset="]')]
      .map(a => parseInt((a.href.match(/offset=(\d+)/)||[])[1]||0));
    if (offsets.length) estPages = Math.ceil((Math.max(...offsets)+500)/500);
  } catch(e) {}

  // ---------- парсеры ----------
  function parseVotesFromCell(cell) {
    // «+10» → 10, «-5» → 0 (отрицательные не считаем), «» → 0
    const txt = (cell.textContent || '').trim();
    if (!txt) return 0;
    const n = parseInt(txt.replace(/[+\s]/g, ''), 10);
    if (isNaN(n)) return 0;
    return n > 0 ? n : 0;
  }

  // «+N» из КОНЦА текста комментария → {votes, cleanText}
  function extractVotesFromText(text) {
    if (!text) return {votes: 0, cleanText: ''};
    const m = text.match(/\+(\d+)\s*$/);
    if (!m) return {votes: 0, cleanText: text.trim()};
    const votes = parseInt(m[1], 10);
    const cleanText = text.slice(0, m.index).replace(/\s+$/,'').trim();
    return {votes: votes > 0 ? votes : 0, cleanText};
  }

  function parsePageHTML(html, offset) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const rows = doc.querySelectorAll('table tr');
    let added = 0;
    rows.forEach(r => {
      const tds = r.querySelectorAll('td');
      if (tds.length < 4) return;  // заголовок или мусор

      const td0 = tds[0], td1 = tds[1], td2 = tds[2], td3 = tds[3];

      const chapterLink = td0.querySelector('a.chapter-link, a[href*="#comm_"]');
      let work = '';
      if (chapterLink) {
        work = td0.textContent.replace(chapterLink.textContent, '').trim();
      } else {
        work = td0.textContent.trim();
      }

      // vol + chap из текста ссылки «2 - 43»
      let vol = '', chap = '';
      if (chapterLink) {
        const vc = chapterLink.textContent.trim().match(/(\d+)\s*[-–]\s*(\d+)/);
        if (vc) { vol = vc[1]; chap = vc[2]; }
      }

      let comment_id = null;
      if (chapterLink) {
        const cid = (chapterLink.getAttribute('href')||'').match(/#comm_(\d+)/);
        if (cid) comment_id = cid[1];
      }

      const rawComment = td1.textContent.trim();
      const {votes: vFromText, cleanText: comment} =
        extractVotesFromText(rawComment);
      const votes = Math.max(vFromText, parseVotesFromCell(td2));
      const date = td3.textContent.trim();

      if (work && date) {
        all.push({work, vol, chap, comment, date, offset, comment_id, votes});
        added++;
      }
    });
    return added;
  }

  // ---------- цикл до пустой страницы ----------
  const all = [];
  const MAX_PAGES = 60;  // 60×500 = 30 000 твитов максимум
  let page = 0, total = 0, emptyStreak = 0;
  while (page < MAX_PAGES) {
    const offset = page * 500;
    setOv(`💬 Сбор комментариев\nстраница ${page+1} (offset ${offset})\nсобрано: ${total}`);
    let html;
    try {
      const resp = await fetch(`/internal/user/twitts?offset=${offset}`,
        {credentials: 'include'});
      html = await resp.text();
    } catch(e) {
      console.warn('fetch failed at offset', offset, e);
      emptyStreak++;
      if (emptyStreak >= 3) break;
      await sleep(1500);
      continue;
    }
    const added = parsePageHTML(html, offset);
    total += added;
    console.log(`  offset ${offset}: +${added} (всего ${total})`);
    if (added === 0) {
      emptyStreak++;
      if (emptyStreak >= 2) break;  // 2 пустые подряд — конец списка
    } else {
      emptyStreak = 0;
    }
    page++;
    await sleep(700);
  }

  // dedupe
  const seen = new Set(); const dedup = [];
  for (const t of all) {
    const k = t.comment_id || (t.date+'|'+t.work+'|'+t.comment.slice(0,40));
    if (!seen.has(k)) { seen.add(k); dedup.push(t); }
  }

  // ---------- сводка по голосам ----------
  const voted = dedup.filter(t => t.votes > 0);
  const sum_positive = voted.reduce((s,t) => s + t.votes, 0);
  const max_votes = dedup.reduce((mx,t) => Math.max(mx, t.votes), 0);
  const most_popular = dedup.find(t => t.votes === max_votes && max_votes > 0) || null;
  const votes_stats = {
    total_tweets: dedup.length,
    tweets_with_votes: voted.length,
    sum_positive_votes: sum_positive,
    max_votes: max_votes,
    most_popular_tweet: most_popular ? {
      work: most_popular.work,
      comment: most_popular.comment,
      votes: most_popular.votes,
      date: most_popular.date,
      comment_id: most_popular.comment_id
    } : null
  };

  // ---------- SAVE ----------
  const payload = {username, total: dedup.length, tweets: dedup, votes_stats};
  const blob = new Blob([JSON.stringify(payload, null, 2)],
    {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'tweets_ALL.json';
  a.click();

  setOv(`💬 Готово!\n${dedup.length} комментариев\nФайл скачивается…`);
  setTimeout(() => ov.remove(), 6000);

  console.log('\n=== ГОТОВО ===');
  console.log('Всего твитов:', dedup.length);
  console.log('Твитов с голосами:', voted.length);
  console.log('Сумма положительных голосов:', sum_positive);
  console.log('Файл tweets_ALL.json скачан.');
})();
