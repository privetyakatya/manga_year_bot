/* === GroupLe/MintManga tweets collector v5 ===
   Paste into DevTools Console (F12) on
   https://2.mintmanga.one/internal/user/twitts
   (or use the bookmarklet — see README).
   Fetches every 500-tweet page, downloads tweets_ALL.json when done.

   v5 — ник пользователя берётся из страницы (раньше был зашит).

   OUTPUT: tweets_ALL.json with
     {username, total, tweets: [...], votes_stats: {...}}
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const all = [];

  // ---- username from the page (title or nav), never hardcoded ----
  let username = 'user';
  try {
    const m = document.title.match(/(.+?)\s*[-–—]/);
    if (m && m[1].trim() !== 'GroupLe' && m[1].trim() !== 'MintManga') {
      username = m[1].trim();
    }
    const navUser = document.querySelector('.user-name, .username, [class*="user-name"] a, .nav-user-name');
    if (navUser) {
      const t = navUser.textContent.trim();
      if (t) username = t;
    }
  } catch(e) {}
  console.log('username:', username);

  // Total tweet count from "Всего N"
  let total = 0;
  const bodyText = document.body.innerText;
  let m = bodyText.match(/всего\s+(\d+)/i);
  if (m) total = parseInt(m[1]);
  if (!total) {
    const offsets = [...document.querySelectorAll('a[href*="offset="]')]
      .map(a => parseInt((a.href.match(/offset=(\d+)/)||[])[1]||0));
    const maxOffset = Math.max(0, ...offsets);
    total = maxOffset + 500;
  }
  console.log('Estimated total tweets:', total);
  const pages = Math.ceil(total / 500);
  console.log('Pages to fetch:', pages);

  function parseVotesFromCell(cell) {
    // «+10» → 10, «-5» → 0 (отрицательные не учитываем), «» → 0
    const txt = (cell.textContent || '').trim();
    if (!txt) return 0;
    const n = parseInt(txt.replace(/[+\s]/g, ''), 10);
    if (isNaN(n)) return 0;
    return n > 0 ? n : 0;  // отрицательные → 0
  }

  // Извлекает «+N» из КОНЦА текста комментария и возвращает {votes, cleanText}.
  // «одобрение получено)) +86» → {votes: 86, cleanText: 'одобрение получено))'}
  // «спасибо за перевод»        → {votes: 0,  cleanText: 'спасибо за перевод'}
  function extractVotesFromText(text) {
    if (!text) return {votes: 0, cleanText: ''};
    // +N в самом конце (возможны пробелы/неразрывные пробелы после)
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

      // td[0]: Манга + ссылка на главу (с comment_id в href)
      // td[1]: текст комментария (в конце может быть «+N» — голоса)
      // td[2]: голоса (отдельная ячейка; на новых страницах пустая)
      // td[3]: дата
      const td0 = tds[0], td1 = tds[1], td2 = tds[2], td3 = tds[3];

      const chapterLink = td0.querySelector('a.chapter-link, a[href*="#comm_"]');
      // название работы — текст td0 без текста ссылки
      let work = '';
      if (chapterLink) {
        work = td0.textContent.replace(chapterLink.textContent, '').trim();
      } else {
        work = td0.textContent.trim();
      }

      // vol + chap из текста ссылки «2 - 43»
      let vol = '', chap = '';
      if (chapterLink) {
        const linkText = chapterLink.textContent.trim();
        const vc = linkText.match(/(\d+)\s*[-–]\s*(\d+)/);
        if (vc) { vol = vc[1]; chap = vc[2]; }
      }

      // comment_id из href: ...#comm_30837687&page=33
      let comment_id = null;
      if (chapterLink) {
        const cid = (chapterLink.getAttribute('href') || '').match(/#comm_(\d+)/);
        if (cid) comment_id = cid[1];
      }

      // текст комментария + голоса из «+N» в конце
      const rawComment = td1.textContent.trim();
      const {votes: votesFromText, cleanText: comment} =
        extractVotesFromText(rawComment);
      // резервно — голоса из 3-й ячейки (старые страницы)
      const votesFromCell = parseVotesFromCell(td2);
      const votes = Math.max(votesFromText, votesFromCell);

      const date = td3.textContent.trim();

      if (work && date) {
        all.push({
          work, vol, chap, comment, date, offset,
          comment_id, votes
        });
        added++;
      }
    });
    return added;
  }

  for (let p = 0; p < pages; p++) {
    const offset = p * 500;
    console.log(`Fetching page ${p+1}/${pages} (offset=${offset})...`);
    let html;
    try {
      const resp = await fetch(`/internal/user/twitts?offset=${offset}`, {credentials: 'include'});
      html = await resp.text();
    } catch(e) { console.warn('fetch failed at offset', offset, e); continue; }
    const added = parsePageHTML(html, offset);
    console.log(`  offset ${offset}: ${added} tweets (total ${all.length})`);
    await sleep(800);
  }

  // dedupe (по comment_id если есть, иначе по date|work|comment)
  const seen = new Set(); const dedup = [];
  for (const t of all) {
    const k = t.comment_id || (t.date + '|' + t.work + '|' + t.comment.slice(0, 40));
    if (!seen.has(k)) { seen.add(k); dedup.push(t); }
  }

  // Сводка по голосам
  const voted = dedup.filter(t => t.votes > 0);
  const sum_positive = voted.reduce((s, t) => s + t.votes, 0);
  const max_votes = dedup.reduce((mx, t) => Math.max(mx, t.votes), 0);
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

  const payload = {
    username,
    total: dedup.length,
    tweets: dedup,
    votes_stats
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'tweets_ALL.json';
  a.click();

  console.log('\n=== ГОТОВО ===');
  console.log('Всего твитов:', dedup.length);
  console.log('Твитов с голосами:', voted.length);
  console.log('Сумма положительных голосов:', sum_positive);
  console.log('Макс. голосов у одного твита:', max_votes);
  if (most_popular) {
    console.log('Самый популярный твит:', most_popular.work, '—', most_popular.comment.slice(0, 60));
  }
  console.log('Файл tweets_ALL.json скачан.');
})();

