#!/usr/bin/env python3
"""
scrape_profile.py — public GroupLe/MintManga profile scraper (no auth).

Flow 2 of the bot: the user sends a profile URL (or just a username) and the
bot scrapes the PUBLIC profile page and returns a short text summary.

URL forms accepted:
    https://3.grouple.co/user/<username>
    https://3.grouple.co/user/6145985
    https://2.mintmanga.one/user/<username>
    <username>               (bare username — defaults to 3.grouple.co)

What we extract (all from the public profile HTML, no login needed):
    username, user_id, rank, registered date, bio,
    last_seen, previously_known_as,
    reviews_count, messages_count,
    medals (list of {name, site, date})

The HTML structure (verified against the saved profile page):
    <h1>Пользователь USERNAME</h1>
    <table class="table">
      <tr><td>Звание:</td><td><strong>RANK</strong></td></tr>
      <tr><td>Дата регистрации:</td><td><strong>DD.MM.YY</strong></td></tr>
      <tr><td>Всего отправлено сообщений: </td><td><b><a ...>N. Посмотреть</a></b></td></tr>
      <tr><td>Биография:</td><td><div class="expandable">BIO</div></td></tr>
    </table>
    <h5>Был  HH:MM DD.MM.YY</h5>
    <h5>Ранее был известен как NICK</h5>
    <a ...>Отзывы <span class="badge ...">N</span></a>
    <table class="medal">... <h5><b title="...">NAME</b></h5> ... MintManga ...
                         <div class="small">дана: DD.MM.YY</div></table>
    <img src="..." alt="avatar" class="user-avatar ...">
"""

import re
import urllib.request
from bs4 import BeautifulSoup

DEFAULT_HOST = 'https://3.grouple.co'

HEADERS = {
    'User-Agent': ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                   'AppleWebKit/537.36 (KHTML, like Gecko) '
                   'Chrome/120.0.0.0 Safari/537.36'),
    'Referer': 'https://3.grouple.co/',
    'Accept': ('text/html,application/xhtml+xml,application/xml;q=0.9,'
               'image/avif,image/webp,*/*;q=0.8'),
    'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
}


def normalize_input(text):
    """Turn a user message into a profile URL.

    Accepts:
      * a full URL (grouple.co / mintmanga.one / selfmanga.ru), with either
        a username (https://3.grouple.co/user/<username>) or a numeric
        user id (https://3.grouple.co/user/6145985)
      * a bare username ("<username>")
      * a bare numeric id ("6145985")

    Returns the URL to fetch, or raises ValueError with a user-friendly msg.
    """
    text = (text or '').strip()
    if not text:
        raise ValueError('пустой запрос')
    if text.startswith('http://') or text.startswith('https://'):
        # Validate it looks like a /user/<something> profile URL.
        if '/user/' not in text:
            raise ValueError(
                'это ссылка, но не на профиль. Нужен вид '
                'https://3.grouple.co/user/ник или /user/номер')
        return text
    # bare input: strip leading @
    uname = text.lstrip('@')
    if re.match(r'^\d{1,12}$', uname):
        # numeric user id
        return f'{DEFAULT_HOST}/user/{uname}'
    if not re.match(r'^[\w.-]+$', uname):
        raise ValueError(f'неправильный ник: {uname!r}')
    return f'{DEFAULT_HOST}/user/{uname}'


def _fetch(url):
    """Fetch HTML with browser headers; raise on HTTP error or login redirect.

    GroupLe redirects to /internal/auth/login (HTTP 200) when the profile
    doesn't exist or isn't public. We detect that and raise a clear error.
    """
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=20) as resp:
        # urlopen raises HTTPError on 4xx/5xx automatically
        final_url = resp.geturl()
        html = resp.read().decode('utf-8', errors='replace')
    if '/internal/auth/login' in final_url or 'Вход на GroupLe' in html:
        raise RuntimeError(
            'профиль не найден или требует входа. '
            'Проверь ник/номер — возможно, опечатка или профиль закрыт.')
    return html


def _to_int(s):
    """'1.' -> 1, '14.06.25' -> None, '' -> 0."""
    if s is None:
        return 0
    m = re.search(r'\d+', str(s))
    return int(m.group(0)) if m else 0


def parse_profile_html(html, base_url=DEFAULT_HOST):
    """Parse a profile page HTML into a dict. No network access."""
    soup = BeautifulSoup(html, 'html.parser')

    data = {
        'username': None,
        'user_id': None,
        'rank': None,
        'registered': None,
        'bio': None,
        'last_seen': None,
        'previously_known_as': None,
        'reviews_count': 0,
        'messages_count': 0,
        'medals': [],
        'avatar_url': None,
        'profile_url': base_url,
    }

    # ---- username from <h1>Пользователь NAME</h1> ----
    h1 = soup.find('h1')
    if h1:
        m = re.search(r'Пользователь\s+(.+?)\s*$', h1.get_text(strip=True))
        if m:
            data['username'] = m.group(1).strip()

    # ---- user_id from any /user/<id> link ----
    uid_link = soup.find('a', href=re.compile(r'/user/(\d+)(?:[/#?]|$)'))
    if uid_link:
        m = re.search(r'/user/(\d+)', uid_link['href'])
        if m:
            data['user_id'] = m.group(1)

    # ---- info table: rank, registered, messages, bio ----
    info_table = None
    for tbl in soup.find_all('table', class_='table'):
        if tbl.find(string=re.compile(r'Звание')):
            info_table = tbl
            break
    if info_table:
        for tr in info_table.find_all('tr'):
            cells = tr.find_all('td')
            if len(cells) != 2:
                continue
            key = cells[0].get_text(strip=True).rstrip(':').strip().lower()
            val_cell = cells[1]
            val_text = val_cell.get_text(' ', strip=True)
            if key.startswith('звание'):
                strong = val_cell.find('strong')
                data['rank'] = (strong.get_text(strip=True) if strong
                                else val_text)
            elif 'регистрац' in key:
                strong = val_cell.find('strong')
                data['registered'] = (strong.get_text(strip=True) if strong
                                      else val_text)
            elif 'сообщен' in key:
                # "1. Посмотреть" -> 1
                data['messages_count'] = _to_int(val_text)
            elif 'биограф' in key or key == 'о себе':
                exp = val_cell.find('div', class_='expandable')
                data['bio'] = (exp.get_text(' ', strip=True) if exp
                               else val_text) or None
            elif 'тем' in key and 'создан' in key:
                # "Создано новых тем:" — ignored for now
                pass

    # ---- last seen "Был  HH:MM DD.MM.YY" ----
    for h5 in soup.find_all('h5'):
        text = h5.get_text(' ', strip=True)
        m = re.search(r'Был\s+([\d: ]+\d{2}\.\d{2}\.\d{2,4})', text)
        if m:
            data['last_seen'] = m.group(1).strip()
            break

    # ---- previously known as ----
    for h5 in soup.find_all('h5'):
        text = h5.get_text(' ', strip=True)
        m = re.search(r'Ранее был известен как\s+(.+)$', text)
        if m:
            data['previously_known_as'] = m.group(1).strip()
            break

    # ---- reviews count from nav "Отзывы <span class="badge">N</span>" ----
    for a in soup.find_all('a', class_='nav-link'):
        if 'Отзыв' in a.get_text(' ', strip=True):
            badge = a.find('span', class_='badge')
            if badge:
                data['reviews_count'] = _to_int(badge.get_text(strip=True))
            break

    # ---- medals ----
    for tbl in soup.find_all('table', class_='medal'):
        b = tbl.find('b', title=True)
        name = b.get_text(strip=True) if b else None
        date = None
        small = tbl.find('div', class_='small')
        if small:
            dm = re.search(r'дана:\s*([\d.]+)', small.get_text(' ', strip=True))
            if dm:
                date = dm.group(1)
        # site: text node between </a></h5> and <div class="small">
        site = ''
        h5 = tbl.find('h5')
        if h5 and h5.parent and h5.parent.name == 'a':
            a_tag = h5.parent
            # the site label is the text right after </a>
            sibling = a_tag.next_sibling
            while sibling is not None:
                if getattr(sibling, 'name', None) is None:
                    txt = str(sibling).strip()
                    if txt:
                        site = txt
                        break
                sibling = sibling.next_sibling
        if name:
            data['medals'].append({
                'name': name,
                'site': site,
                'date': date or '',
            })

    # ---- avatar ----
    # On the live site the <img alt="avatar"> src is an absolute URL like
    # https://resgr.one-way.work/uploads/pics/15/72/705_p.jpg. Use urljoin so
    # relative paths resolve against the page we actually fetched.
    av = soup.find('img', attrs={'alt': 'avatar'})
    if av and av.get('src'):
        src = av['src'].strip()
        if src.startswith(('http://', 'https://')):
            data['avatar_url'] = src
        elif src.startswith('//'):
            data['avatar_url'] = 'https:' + src
        else:
            try:
                from urllib.parse import urljoin
                data['avatar_url'] = urljoin(base_url, src)
            except Exception:
                data['avatar_url'] = src
        # drop obviously broken local-file artifacts (saved-page leftovers).
        # After urljoin a "./xxx_files/705_p.jpg" becomes
        # "https://host/xxx_files/705_p.jpg" — detect by the _files/ marker
        # and by absence of the real CDN path.
        if data['avatar_url'] and (
                './' in data['avatar_url']
                or '_files/' in data['avatar_url']
                or '/Страница пользователя' in data['avatar_url']):
            data['avatar_url'] = None
        # upgrade preview avatar to full-size: 705_p.jpg -> 705.jpg (270×270)
        if data['avatar_url']:
            import re as _re
            data['avatar_url'] = _re.sub(
                r'_p(\.(?:jpg|jpeg|png|gif))$', r'\1',
                data['avatar_url'], flags=_re.I)

    # ---- avatar fallback: saved-page HTML keeps only the local file path,
    # but the real CDN url (https://.../uploads/pics/NN/NN/NNN_p.jpg) is
    # usually present elsewhere in the markup (e.g. data-inject). Find it. ----
    if not data['avatar_url']:
        m = re.search(
            r'https?://[^\s"\'<>]+/uploads/pics/\d+/\d+/[A-Za-z0-9_]+\.(?:jpg|jpeg|png|gif|webp)',
            html)
        if m:
            url = m.group(0)
            # upgrade preview to full-size
            url = re.sub(r'_p(\.(?:jpg|jpeg|png|gif|webp))$', r'\1', url,
                         flags=re.I)
            data['avatar_url'] = url

    return data


def scrape_profile(query):
    """Fetch + parse a public profile. Returns the data dict.

    Raises ValueError on bad input, RuntimeError on network/HTTP failure.
    """
    url = normalize_input(query)
    html = _fetch(url)
    data = parse_profile_html(html, base_url=url)
    data['profile_url'] = url
    if not data['username']:
        # the page loaded but didn't look like a profile
        raise RuntimeError(
            'Не удалось распознать страницу профиля. '
            'Возможно, пользователь не существует или страница изменилась.')
    return data


def format_summary(data):
    """Render the scraped profile as a short Telegram-friendly text block.

    Output is HTML-escaped so it's safe under parse_mode=HTML.
    """
    from html import escape as _esc

    def esc(s):
        return _esc(str(s)) if s is not None else ''

    lines = []
    lines.append(f"👤 @{esc(data.get('username')) or '—'}")
    if data.get('previously_known_as'):
        lines.append(f"   (ранее был известен как {esc(data['previously_known_as'])})")
    if data.get('rank'):
        lines.append(f"🏅 Звание: {esc(data['rank'])}")
    if data.get('registered'):
        lines.append(f"📅 Регистрация: {esc(data['registered'])}")
    if data.get('last_seen'):
        lines.append(f"👀 Был в сети: {esc(data['last_seen'])}")
    lines.append(f"⭐ Отзывов: {data.get('reviews_count', 0)}")
    lines.append(f"💬 Сообщений на форуме: {data.get('messages_count', 0)}")
    medals = data.get('medals', [])
    lines.append(f"🥖 Медалей всего: {len(medals)}")
    if medals:
        def _key(m):
            d = (m.get('date') or '').split('.')
            try:
                return (int(d[2]), int(d[1]), int(d[0]))
            except (IndexError, ValueError):
                return (0, 0, 0)
        recent = sorted(medals, key=_key, reverse=True)[:5]
        for m in recent:
            site = f" [{esc(m['site'])}]" if m.get('site') else ''
            lines.append(f"   • {esc(m['name'])}{site} — {esc(m.get('date') or '?')}")
    if data.get('bio'):
        bio = data['bio']
        if len(bio) > 200:
            bio = bio[:197] + '…'
        lines.append(f"📝 Биография: {esc(bio)}")
    lines.append("")
    lines.append(f"🔗 {esc(data.get('profile_url'))}")
    lines.append("")
    lines.append("ℹ️ Это публичные данные. Для полного годового отчёта "
                 "с 7 карточками отправь файл bookmarks_ALL.json "
                 "(и по желанию tweets_ALL.json).")
    return '\n'.join(lines)


# ============================================================
# CLI
# ============================================================
if __name__ == '__main__':
    import sys
    import json
    if len(sys.argv) < 2:
        # demo: parse a saved local HTML instead of hitting the network
        import glob
        cands = glob.glob('/home/z/my-project/upload/*пользователя*.html')
        if not cands:
            print('укажи URL профиля или положи HTML в upload/'); sys.exit(1)
        html = open(cands[0], encoding='utf-8').read()
        data = parse_profile_html(html)
    else:
        data = scrape_profile(sys.argv[1])
    print(json.dumps(data, ensure_ascii=False, indent=2))
    print('\n--- SUMMARY ---')
    print(format_summary(data))
