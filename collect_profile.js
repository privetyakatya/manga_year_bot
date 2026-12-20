/* === GroupLe/MintManga profile + medals collector ===
   Paste into DevTools Console (F12) on
   https://3.grouple.co/user/ТВОЙ_НИК
   (открой свою страницу профиля)

   Собирает: ник, ранг, дату регистрации, число отзывов и сообщений,
   биографию, аватар и ВСЕ медали (с датами и сайтом).

   OUTPUT: profile_data.json
*/
(async function(){
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const data = {
    username: null,
    user_id: null,
    rank: null,
    registered: null,
    bio: null,
    last_seen: null,
    previously_known_as: null,
    reviews_count: 0,
    messages_count: 0,
    medals: [],
    avatar_url: null,
    profile_url: location.href,
  };

  // ---- username from <h1>Пользователь NAME</h1> ----
  const h1 = document.querySelector('h1');
  if (h1) {
    const m = h1.textContent.match(/Пользователь\s+(.+?)\s*$/);
    if (m) data.username = m[1].trim();
  }

  // ---- user_id from any /user/<id> link ----
  const uidLink = document.querySelector('a[href*="/user/"]');
  if (uidLink) {
    const m = (uidLink.getAttribute('href')||'').match(/\/user\/(\d+)/);
    if (m) data.user_id = m[1];
  }

  // ---- info table: rank, registered, messages, bio ----
  // ищем <table class="table">, содержащую "Звание"
  const tables = document.querySelectorAll('table.table');
  for (const tbl of tables) {
    if (!/Звание/.test(tbl.textContent)) continue;
    for (const tr of tbl.querySelectorAll('tr')) {
      const cells = tr.querySelectorAll('td');
      if (cells.length !== 2) continue;
      const key = cells[0].textContent.trim().replace(/:$/,'').trim().toLowerCase();
      const valCell = cells[1];
      const valText = valCell.textContent.replace(/\s+/g,' ').trim();
      if (key.startsWith('звание')) {
        const strong = valCell.querySelector('strong');
        data.rank = strong ? strong.textContent.trim() : valText;
      } else if (key.includes('регистрац')) {
        const strong = valCell.querySelector('strong');
        data.registered = strong ? strong.textContent.trim() : valText;
      } else if (key.includes('сообщен')) {
        // "1. Посмотреть" -> 1
        const mm = valText.match(/\d+/);
        data.messages_count = mm ? parseInt(mm[0]) : 0;
      } else if (key.includes('биограф') || key === 'о себе') {
        const exp = valCell.querySelector('div.expandable');
        data.bio = (exp ? exp.textContent.replace(/\s+/g,' ').trim() : valText) || null;
      }
    }
    break;
  }

  // ---- last seen "Был  HH:MM DD.MM.YY" ----
  for (const h5 of document.querySelectorAll('h5')) {
    const m = h5.textContent.match(/Был\s+([\d: ]+\d{2}\.\d{2}\.\d{2,4})/);
    if (m) { data.last_seen = m[1].trim(); break; }
  }

  // ---- previously known as ----
  for (const h5 of document.querySelectorAll('h5')) {
    const m = h5.textContent.match(/Ранее был известен как\s+(.+)$/);
    if (m) { data.previously_known_as = m[1].trim(); break; }
  }

  // ---- reviews count from nav "Отзывы <span class="badge">N</span>" ----
  for (const a of document.querySelectorAll('a.nav-link')) {
    if (/Отзыв/.test(a.textContent)) {
      const badge = a.querySelector('span.badge');
      if (badge) {
        const mm = badge.textContent.match(/\d+/);
        data.reviews_count = mm ? parseInt(mm[0]) : 0;
      }
      break;
    }
  }

  // ---- medals: <table class="medal"> ----
  // Внутри: <b title="...">NAME</b>, <div class="small">дана: DD.MM.YY</div>,
  // сайт (MintManga/...) — текст после </a></h5>
  const medalTables = document.querySelectorAll('table.medal');
  for (const tbl of medalTables) {
    const b = tbl.querySelector('b[title]');
    const name = b ? b.textContent.trim() : null;
    let date = null;
    const small = tbl.querySelector('div.small');
    if (small) {
      const dm = small.textContent.match(/дана:\s*([\d.]+)/);
      if (dm) date = dm[1];
    }
    // сайт: текстовый узел после </a> внутри <h5>
    let site = '';
    const h5 = tbl.querySelector('h5');
    if (h5 && h5.parentElement && h5.parentElement.tagName === 'A') {
      let sib = h5.parentElement.nextSibling;
      while (sib) {
        if (sib.nodeType === Node.TEXT_NODE) {
          const t = sib.textContent.trim();
          if (t) { site = t; break; }
        }
        sib = sib.nextSibling;
      }
    }
    if (name) data.medals.push({ name, site: site || '', date: date || '' });
  }

  // ---- avatar: <img alt="avatar"> ----
  const av = document.querySelector('img[alt="avatar"]');
  if (av && av.src) {
    let src = av.src.trim();
    if (src.startsWith('//')) src = 'https:' + src;
    // убираем _p (превью) -> полноразмерный 270×270
    src = src.replace(/_p(\.(?:jpg|jpeg|png|gif))$/i, '$1');
    data.avatar_url = src;
  }

  // ---- SAVE ----
  const blob = new Blob([JSON.stringify(data, null, 2)], {type:'application/json'});
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'profile_data.json';
  a.click();

  console.log('=== PROFILE COLLECTED ===');
  console.log('username:', data.username);
  console.log('rank:', data.rank);
  console.log('registered:', data.registered);
  console.log('reviews:', data.reviews_count, '· messages:', data.messages_count);
  console.log('medals:', data.medals.length);
  data.medals.forEach(m => console.log(`  • ${m.name} [${m.site||'—'}] ${m.date||'—'}`));
  console.log('avatar:', data.avatar_url ? 'captured' : 'not found');
  console.log('File profile_data.json downloaded.');
})();
