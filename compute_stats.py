#!/usr/bin/env python3
"""
compute_stats.py — Year-in-Review statistics for GroupLe/MintManga.

Adapted from scripts/compute_stats.py into a function form so the Telegram
bot can call it on user-supplied data:

    from compute_stats import compute_stats
    stats = compute_stats(bookmarks_data, tweets_data, profile_data=None)
    # stats -> dict with the same structure as download/stats.json

Period handling
---------------
The original script hardcoded a fixed 2026 window. Here the period is a
parameter with a sensible default:

    * If today is Jan-Mar (Q1): use the *previous* full calendar year
      (1 Jan – 31 Dec). This is the "wrap-up the year that just ended" case.
    * Otherwise (Apr-Dec): use 1 Jan of the current year through today.

Both START_DATE and END_DATE are datetime objects; the tweet date filter is
half-open:  START_DATE <= tweet_date < END_DATE.

Avatar handling
---------------
bookmarks_data['avatar'] may be either:
    * a data URL  ("data:image/jpeg;base64,....")
    * a plain URL ("https://gr.one-way.work/...")

If it is a plain URL we download it with browser headers (the CDN blocks bare
requests — it returns 403 "NOT FOUND IN THE ADDRESS" without a Referer).
If avatar is a data URL we decode it. The decoded bytes are written to a
temp file and the path is stored in stats['card1_cover']['avatar_path'] /
stats['card7_profile']['avatar_path']. If anything fails, avatar_path stays
None and make_cards falls back to the initials circle.

Gender
------
The site has no gender field, so all persona text is gender-neutral.
"""

import base64
import json
import os
import re
import tempfile
import urllib.request
from collections import Counter
from datetime import datetime, timedelta

# ============================================================
# CONFIG — status colour mapping (kept for reference / future use)
# ============================================================
STATUS_COLORS = {
    'В процессе':     '#FFA502',
    'Смотрю':         '#54A0FF',
    'Готово':         '#5FCF80',
    'В планах':       '#A55EEA',
    'Любимое':        '#FFD050',
    'Отложено':       '#90A1B9',
    'Брошено':        '#FF2323',
    'Пересматриваю':  '#54A0FF',
    'Короткие готовые': '#5FCF80',
    'Интересное':       '#FFA502',
    'Манга и гет':      '#A55EEA',
}

_MONTHS_RU = {
    1: 'января', 2: 'февраля', 3: 'марта', 4: 'апреля',
    5: 'мая', 6: 'июня', 7: 'июля', 8: 'августа',
    9: 'сентября', 10: 'октября', 11: 'ноября', 12: 'декабря',
}
_MONTHS_RU_SHORT = {
    '01': 'янв', '02': 'фев', '03': 'мар', '04': 'апр',
    '05': 'май', '06': 'июн', '07': 'июл', '08': 'авг',
    '09': 'сен', '10': 'окт', '11': 'ноя', '12': 'дек',
}


# ============================================================
# PERIOD
# ============================================================
def default_period(today=None):
    """Return (start_dt, end_dt, label, range_str).

    Q1 (Jan-Mar) -> previous full calendar year.
    Else         -> 1 Jan current year .. today.
    """
    today = today or datetime.now()
    if today.month <= 3:
        year = today.year - 1
        start = datetime(year, 1, 1)
        end = datetime(year + 1, 1, 1)          # half-open
        label = f"Итоги {year}"
        range_str = f"1 января {year} — 31 декабря {year}"
    else:
        year = today.year
        start = datetime(year, 1, 1)
        end = today + timedelta(days=1)         # half-open, include today
        label = f"Итоги {year}"
        end_label_day = end - timedelta(days=1)
        range_str = (f"1 января {year} — "
                     f"{end_label_day.day} {_MONTHS_RU[end_label_day.month]} {year}")
    return start, end, label, range_str


# ============================================================
# DATE PARSERS
# ============================================================
def parse_tweet_date(s):
    """tweet date format: '06.12.2026' -> datetime, else None."""
    try:
        return datetime.strptime(s, '%d.%m.%Y')
    except (ValueError, TypeError):
        return None


def parse_medal_date(s):
    """medal date format: '14.10.26' -> datetime(2026,10,14)."""
    try:
        d = datetime.strptime(s, '%d.%m.%y')
        if d.year > 2050:
            d = d.replace(year=d.year - 100)
        return d
    except (ValueError, TypeError):
        return None


def parse_chapters(chap_str):
    """'2-57' -> 57, '1-35.1' -> 35, None -> 0."""
    if not chap_str:
        return 0
    m = re.search(r'(\d+)(?:\.\d+)?$', str(chap_str))
    return int(m.group(1)) if m else 0


# ============================================================
# AVATAR
# ============================================================
def resolve_avatar(avatar_value, tmpdir):
    """Save avatar (data URL or http URL) to tmpdir/avatar.jpg; return path or None.

    For a plain URL we upgrade the preview to full-size: the bookmarks collector
    captures a "_p" (preview, 50×50) URL, but the profile page uses the same
    path without "_p" (full, 270×270). We strip "_p" before the extension.
    """
    if not avatar_value:
        return None
    try:
        if avatar_value.startswith('data:image'):
            header, b64 = avatar_value.split(',', 1)
            img_bytes = base64.b64decode(b64)
        elif avatar_value.startswith('http'):
            full_url = re.sub(r'_p(\.(?:jpg|jpeg|png|gif))$', r'\1',
                              avatar_value, flags=re.I)
            req = urllib.request.Request(full_url, headers={
                'User-Agent': ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                               'AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36'),
                'Referer': 'https://3.grouple.co/',
                'Accept': 'image/*,*/*',
            })
            img_bytes = urllib.request.urlopen(req, timeout=10).read()
        else:
            return None
        if img_bytes:
            path = os.path.join(tmpdir, 'avatar.jpg')
            with open(path, 'wb') as f:
                f.write(img_bytes)
            return path
    except Exception:
        return None
    return None


# ============================================================
# MAIN
# ============================================================
def _resolve_top_for_user(tops_data, profile_data):
    """Найти место пользователя в общих топах комментаторов месяца.

    tops_data — зашитый общий файл tops_data.json без привязки к пользователю:
        {periods: [{month, month_title, top_size,
                    top_list: [{rank, name, uid, comments}]}]}
    profile_data — {user_id, username, ...} из collect_profile.js.

    Возвращает структуру в прежнем формате, который ждёт блок card7:
        {username, user_id, periods: [{month, month_title, top_size,
            rank, comments, in_top}], summary: {...}}.
    Совпадение ищем сначала по user_id (точнее), затем по username.
    """
    periods_out = []
    uid = str((profile_data or {}).get('user_id') or '').strip()
    uname = str((profile_data or {}).get('username') or '').strip().lower()

    def match(entry):
        if uid and str(entry.get('uid') or '').strip() == uid:
            return True
        if uname and str(entry.get('name') or '').strip().lower() == uname:
            return True
        return False

    months_with_rank = []
    for p in (tops_data or {}).get('periods', []):
        top_list = p.get('top_list') or []
        found = next((e for e in top_list if match(e)), None)
        rank = found['rank'] if found else None
        comments = found['comments'] if found else 0
        in_top = rank is not None
        periods_out.append({
            'month': p.get('month'),
            'month_title': p.get('month_title', ''),
            'top_size': p.get('top_size') or len(top_list),
            'rank': rank,
            'comments': comments,
            'in_top': in_top,
        })
        if in_top:
            months_with_rank.append({'month': p.get('month'),
                                     'rank': rank, 'comments': comments})

    ranks = [m['rank'] for m in months_with_rank]
    return {
        'username': (profile_data or {}).get('username', ''),
        'user_id': uid,
        'periods': periods_out,
        'summary': {
            'username': (profile_data or {}).get('username', ''),
            'user_id': uid,
            'months_in_top': len(months_with_rank),
            'total_months': len(periods_out),
            'best_rank': min(ranks) if ranks else None,
            'worst_rank': max(ranks) if ranks else None,
            'months_with_rank': months_with_rank,
        },
    }


def compute_stats(bookmarks_data, tweets_data=None, profile_data=None,
                  top_data=None, period=None, avatar_dir=None):
    """Compute the full 7-card stats dict.

    Parameters
    ----------
    bookmarks_data : dict
        Parsed contents of bookmarks_ALL.json:
        {username, avatar, total, items: [...], tags?: {...}}
    tweets_data : list[dict] | dict | None
        Either the list of tweets (tweets_ALL.json['tweets']) or the whole
        tweets file dict (with 'votes_stats'). None => no communication cards.
    profile_data : dict | None
        Parsed contents of profile_data.json (medals, registered, rank, bio,
        reviews_count, messages_count). None => profile fields empty, but
        cards still render (medals=0 etc.).
    top_data : dict | None
        Parsed contents of top_data.json — monthly commentator-top results.
        {username, periods: [{month, rank, in_top, top_size, ...}],
         summary: {months_in_top, best_rank, worst_rank, ...}}.
        None => «топ месяца» не показывается.
    period : (start_dt, end_dt, label, range_str) | None
        Custom period. If None, uses default_period().
    avatar_dir : str | None
        Directory to write avatar.jpg into. If None, a temp dir is created
        and used. The path returned in stats points there.

    Returns
    -------
    dict with the same structure as download/stats.json (cards 1-7 + meta).
    """
    if period is None:
        start, end, label, range_str = default_period()
    else:
        start, end, label, range_str = period

    if avatar_dir is None:
        avatar_dir = tempfile.mkdtemp(prefix='avatar_')
    os.makedirs(avatar_dir, exist_ok=True)

    profile_data = profile_data or {}
    top_data = top_data or {}

    # Если внешний top_data не передан (3-шаговый сбор), пытаемся найти
    # место пользователя в зашитом общем файле tops_data.json по user_id /
    # username из профиля. Файл лежит рядом с этим модулем.
    if not top_data:
        _tops_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                  'tops_data.json')
        if os.path.exists(_tops_path):
            try:
                with open(_tops_path, encoding='utf-8') as _tf:
                    _tops_baked = json.load(_tf)
                if _tops_baked.get('periods'):
                    top_data = _resolve_top_for_user(_tops_baked, profile_data)
            except (json.JSONDecodeError, OSError):
                pass
    # Accept either the tweets list or the whole {"tweets":[...]} dict
    if tweets_data is None:
        tweets = []
        votes_stats_raw = {}
    elif isinstance(tweets_data, dict):
        tweets = tweets_data.get('tweets', [])
        votes_stats_raw = tweets_data.get('votes_stats', {}) or {}
    else:
        tweets = tweets_data
        votes_stats_raw = {}

    # ---- bookmarks ----
    bm_raw = bookmarks_data or {}
    bookmarks = list(bm_raw.get('items', []))

    # ---- tweets in period ----
    # Подстраховка: если в твите нет поля votes (старый collect_tweets.js),
    # голоса могли остаться в конце текста комментария как «+N».
    # Извлекаем их и очищаем текст, чтобы «+86» не портил самый длинный
    # комментарий и подсчёт благодарностей.
    _votes_tail_re = re.compile(r'\+(\d+)\s*$')
    tweets_in_period = []
    for t in tweets:
        d = parse_tweet_date(t.get('date'))
        if d and start <= d < end:
            t = dict(t)
            t['_date'] = d
            # нормализуем votes и текст комментария
            comment = t.get('comment') or ''
            if 'votes' not in t or t.get('votes') is None:
                m = _votes_tail_re.search(comment.strip())
                if m:
                    v = int(m.group(1))
                    t['votes'] = v if v > 0 else 0
                    t['comment'] = comment[:m.start()].rstrip()
                else:
                    t['votes'] = 0
            else:
                # votes есть (новый collect_tweets.js) — но текст мог прийти
                # неочищенным из старого файла; приведём к числу.
                try:
                    t['votes'] = int(t.get('votes') or 0)
                except (TypeError, ValueError):
                    t['votes'] = 0
                if t['votes'] < 0:
                    t['votes'] = 0
            tweets_in_period.append(t)

    # ---- avatar ----
    avatar_path = resolve_avatar(bm_raw.get('avatar'), avatar_dir)

    # ---- comments per work (used by cards 4, 6, 7) ----
    comments_per_work = Counter(t['work'] for t in tweets_in_period)

    # ============================================================
    # CARD 1 — COVER
    # ============================================================
    card1 = {
        'period_label': label,
        'period_range': range_str,
        'username': (profile_data.get('username') or bm_raw.get('username')
                     or 'user'),
        'previously_known_as': profile_data.get('previously_known_as'),
        'avatar_path': avatar_path,
        'gender': None,
        'metrics': {
            'bookmarks': len(bookmarks),
            'comments': len(tweets_in_period),
            'thanks': 0,           # filled in card 6 section
            'votes': None,         # filled in card 6 section
            'medals': sum(
                1 for m in profile_data.get('medals', [])
                if parse_medal_date(m.get('date'))
                and start <= parse_medal_date(m.get('date')) < end
            ),
        }
    }

    # ============================================================
    # CARD 2 — LIBRARY
    # ============================================================
    type_counts = Counter(b.get('type', 'Неизвестно') or 'Неизвестно'
                          for b in bookmarks)
    rating_buckets = Counter()
    no_rating_count = 0
    for b in bookmarks:
        r = b.get('rating')
        if r is None or r == 0:
            no_rating_count += 1
        elif r >= 4.5:
            rating_buckets['4.5-5'] += 1
        elif r >= 3.5:
            rating_buckets['3.5-4'] += 1
        elif r >= 2.5:
            rating_buckets['2.5-3'] += 1
        else:
            rating_buckets['1-2'] += 1

    started_tabs = {'В процессе', 'Готово', 'Любимое', 'Пересматриваю', 'Смотрю'}
    wishlist_tabs = {'В планах', 'Отложено'}
    started = sum(1 for b in bookmarks if b.get('status_label') in started_tabs)
    wishlist = sum(1 for b in bookmarks if b.get('status_label') in wishlist_tabs)
    no_status = sum(1 for b in bookmarks if not b.get('status_label'))

    card2 = {
        'total': len(bookmarks),
        'by_type': dict(type_counts.most_common()),
        'by_rating': dict(rating_buckets),
        'waiting_rating': no_rating_count,
        'start_finish': {
            'started': started,
            'wishlist': wishlist,
            'no_status': no_status,
            'note': (f"{no_status} закладок без статуса вкладки "
                     f"(старый формат сбора)") if no_status else '',
        }
    }

    # ============================================================
    # CARD 3 — COLLECTION (форматы + статусы работ + папки закладок)
    # Жанров на странице закладок нового дизайна нет, поэтому карточка
    # «Жанры и авторы» заменена на «Коллекция»: из чего коллекция
    # (типы работ), что по ним читается (онгоинги/завершённые) и как
    # распределяются по папкам закладок.
    # ============================================================
    genre_counter = Counter()   # считается, если genres всё же есть
    author_counter = Counter()  # (старые файлы сбора)
    for b in bookmarks:
        g = (b.get('genres') or '').strip()
        if not g:
            continue
        if ':' in g:
            author_part, genre_part = g.split(':', 1)
            author_part = author_part.strip()
            if author_part:
                author_counter[author_part] += 1
        else:
            genre_part = g
        for tag in re.split(r'[,/]', genre_part):
            tag = tag.strip()
            if tag and len(tag) > 1:
                genre_counter[tag] += 1

    # статусы работ (бейджи в новом списке закладок)
    work_status_counts = Counter(
        b.get('work_status') or 'без статуса' for b in bookmarks)

    # папки закладок (status_label)
    folder_counts = Counter(
        b.get('status_label') or 'без папки' for b in bookmarks)

    tag_counter = Counter()
    tags_present = bm_raw.get('tags') if isinstance(bm_raw, dict) else None
    if tags_present:
        for bid, taglist in tags_present.items():
            for t in taglist:
                tag_counter[t] += 1

    card3 = {
        # старые поля оставлены для старых файлов с жанрами
        'top_genres': genre_counter.most_common(10),
        'top_authors': author_counter.most_common(5),
        'total_unique_genres': len(genre_counter),
        'total_unique_authors': len(author_counter),
        'top_tags': tag_counter.most_common(8),
        'total_unique_tags': len(tag_counter),
        'tags_available': bool(tag_counter),
        # новые поля карточки «Коллекция»
        'genres_available': bool(genre_counter),
        'by_type': dict(type_counts.most_common()),
        'work_status_counts': dict(work_status_counts),
        'folder_counts': dict(folder_counts.most_common()),
        'total': len(bookmarks),
        'rated': sum(1 for b in bookmarks if b.get('rating')),
    }

    # ============================================================
    # CARD 4 — TOP-10 FAVORITES (rating 5 + discussed)
    # ============================================================
    favorites = []
    for b in bookmarks:
        if b.get('rating') == 5:
            ccount = comments_per_work.get(b['title'], 0)
            favorites.append({
                'title': b['title'],
                'type': b.get('type', ''),
                'rating': b['rating'],
                'comments': ccount,
            })
    favorites.sort(key=lambda x: (-x['comments'], x['title']))
    card4 = {'top10': favorites[:10]}

    # ============================================================
    # CARD 5 — CHAPTERS READ
    # Логика (по запросу пользователя):
    #   «Готово»     → позиция закладки (если закладка есть). Нет закладки
    #                  → работа НЕ считается (нечего прибавить).
    #   «В процессе» → позиция закладки (если закладка есть). Нет закладки
    #                  → работа НЕ считается.
    #   Позиция закладки = номер главы, на которой пользователь остановился
    #   (parse_chapters из '2-57' → 57). Общего числа глав работы в данных
    #   нет, поэтому «Готово» считаем по закладке, а не по длине работы.
    # ============================================================
    chapters_total = 0
    chapters_by_status = Counter()
    works_fully_read = 0
    longest_read = []
    done_without_bookmark = 0
    in_progress_without_bookmark = 0
    for b in bookmarks:
        status = b.get('status_label')
        n = parse_chapters(b.get('current_chapter'))
        if status in {'Готово', 'Любимое', 'Пересматриваю'}:
            if n > 0:
                chapters_total += n
                chapters_by_status[status] += n
                works_fully_read += 1
                longest_read.append((b['title'], n, status))
            else:
                # работа в «Готово», но закладки нет — не считаем
                done_without_bookmark += 1
        elif status == 'В процессе':
            if n > 0:
                chapters_total += n
                chapters_by_status[status] += n
            else:
                # работа в «В процессе», но закладки нет — не считаем
                in_progress_without_bookmark += 1

    longest_read.sort(key=lambda x: -x[1])
    card5 = {
        'total_chapters': chapters_total,
        'by_status': dict(chapters_by_status),
        'works_fully_read': works_fully_read,
        'works_in_progress': sum(
            1 for b in bookmarks if b.get('status_label') == 'В процессе'),
        'top3_longest': [{'title': t, 'chapters': n, 'status': s}
                         for t, n, s in longest_read[:3]],
        'top10_longest': [{'title': t, 'chapters': n, 'status': s}
                          for t, n, s in longest_read[:10]],
        # для предупреждения пользователю:
        'done_without_bookmark': done_without_bookmark,
        'in_progress_without_bookmark': in_progress_without_bookmark,
    }

    # ============================================================
    # CARD 6 — COMMUNICATION & THANKS
    # ============================================================
    by_month = Counter()
    for t in tweets_in_period:
        by_month[t['_date'].strftime('%Y-%m')] += 1

    # "Thanks" tweets: match a curated list of gratitude phrases.
    # Lowercased; \b word boundaries kept loose so declensions match
    # (спасибо/спасибо-спасибо/спасибище, благодарю/благодарствую).
    thanks_re = re.compile(
        r'(?:\b(?:спасибо|спасибки|спасибище|благодарю|благодарность|'
        r'благодарствую|благодарочка|низкий\s+поклон|поклон\s+до\s+земли|'
        r'спасибище|сэнкс|thx|thanks|thank\s+you)\b'
        r'|спасибо\s+за\s+(?:перевод|работу|труд|главу|главы|новую\s+главу)'
        r'|благодарю\s+за\s+(?:перевод|работу|труд|главу|главы)'
        r'|от\s+души|премного\s+благодарен)',
        re.I)
    thanks_tweets = [t for t in tweets_in_period
                     if thanks_re.search(t['comment'] or '')]
    card1['metrics']['thanks'] = len(thanks_tweets)

    # ---- votes (likes) on comments ----
    # Каждый твит может иметь поле votes (число положительных голосов).
    # Отрицательные уже отброшены при сборе (→0). Считаем:
    #   sum_votes      — сумма всех положительных голосов за период
    #   voted_tweets   — сколько твитов получили хоть один голос
    #   max_votes      — максимум голосов у одного твита
    #   most_popular   — самый залайканный твит (work, comment, votes, date)
    voted_tweets = [t for t in tweets_in_period
                    if (t.get('votes') or 0) > 0]
    sum_votes = sum((t.get('votes') or 0) for t in voted_tweets)
    max_votes = max((t.get('votes') or 0) for t in tweets_in_period) \
        if tweets_in_period else 0
    most_popular = None
    if voted_tweets:
        top_voted = max(voted_tweets, key=lambda t: t.get('votes') or 0)
        most_popular = {
            'work': top_voted.get('work') or '',
            'comment': (top_voted.get('comment') or '')[:200],
            'votes': top_voted.get('votes') or 0,
            'date': top_voted.get('date') or '',
            'vol': str(top_voted.get('vol') or ''),
            'chap': str(top_voted.get('chap') or ''),
            'comment_id': top_voted.get('comment_id'),
        }
    card1['metrics']['votes'] = sum_votes

    # Longest comment by character count
    longest_comment = None
    for t in tweets_in_period:
        c = t.get('comment') or ''
        if not c:
            continue
        if longest_comment is None or len(c) > longest_comment['chars']:
            longest_comment = {
                'chars': len(c),
                'work': t.get('work') or '',
                'vol': str(t.get('vol') or ''),
                'chap': str(t.get('chap') or ''),
                'date': t.get('date') or '',
            }

    top_works_comments = comments_per_work.most_common(5)
    thanks_per_work = Counter(t['work'] for t in thanks_tweets)
    top_works_thanks = thanks_per_work.most_common(5)

    peak_month = by_month.most_common(1)[0] if by_month else (None, 0)
    peak_label = (f"{_MONTHS_RU_SHORT[peak_month[0][5:7]]} {peak_month[0][:4]}"
                  if peak_month[0] else '-')

    card6 = {
        'total_comments': len(tweets_in_period),
        'unique_works_commented': len(comments_per_work),
        'by_month': [{'month': m, 'count': c}
                     for m, c in sorted(by_month.items())],
        'peak_month': {'label': peak_label, 'count': peak_month[1]},
        'top5_works_comments': [{'title': t, 'count': c}
                                for t, c in top_works_comments],
        'total_thanks': len(thanks_tweets),
        'thanks_percent': round(
            len(thanks_tweets) / max(len(tweets_in_period), 1) * 100, 1),
        'top5_works_thanks': [{'title': t, 'count': c}
                              for t, c in top_works_thanks],
        'longest_comment': longest_comment,
        'votes': {
            'sum': sum_votes,
            'voted_tweets': len(voted_tweets),
            'max_votes': max_votes,
            'most_popular': most_popular,
        },
    }

    # ============================================================
    # CARD 7 — PROFILE & SUMMARY
    # ============================================================
    mention_re = re.compile(
        r'@([^\s,@:;!?()\[\]{}/\\]+(?:\s+[^\s,@:;!?()\[\]{}/\\]+)*)')
    mentions = Counter()
    for t in tweets_in_period:
        for m in mention_re.finditer(t['comment']):
            nick = m.group(1).rstrip('.,')
            if nick and nick.lower() not in {'я', 'по', 'не', 'круть'}:
                mentions[nick] += 1

    medals_in_period = [m for m in profile_data.get('medals', [])
                        if parse_medal_date(m.get('date'))
                        and start <= parse_medal_date(m.get('date')) < end]
    medals_by_year = Counter(m.get('date', '.')[-2:] for m in medals_in_period)

    # ---- monthly commentator top (from top_data.json) ----
    # Фильтруем периоды под выбранный диапазон и готовим сводку.
    top_periods_raw = top_data.get('periods', []) if top_data else []
    top_in_range = []
    for p in top_periods_raw:
        # месяц приходит как «MM-YYYY»
        m = p.get('month', '')
        try:
            pm, py = m.split('-')
            pdate = datetime(int(py), int(pm), 1)
        except (ValueError, AttributeError):
            continue
        # месяц попадает в период, если он между start и end (по первому числу)
        if start.replace(day=1) <= pdate <= end:
            top_in_range.append(p)
    months_in_top = [p for p in top_in_range if p.get('in_top')]
    top_ranks = [p.get('rank') for p in months_in_top
                 if p.get('rank') is not None]

    def month_label_short(m):
        """«10-2025» → «окт 2025»."""
        if not m:
            return ''
        mm, yyyy = (m.split('-') + ['', ''])[:2]
        return f"{_MONTHS_RU_SHORT.get(mm, mm)} {yyyy}".strip()

    best_entry = min(
        (p for p in months_in_top if p.get('rank') is not None),
        key=lambda p: p['rank'], default=None)
    worst_entry = max(
        (p for p in months_in_top if p.get('rank') is not None),
        key=lambda p: p['rank'], default=None)
    top_summary = {
        'has_data': bool(top_periods_raw),
        'months_in_top': len(months_in_top),
        'total_months_checked': len(top_in_range),
        'best_rank': min(top_ranks) if top_ranks else None,
        'best_month': month_label_short(best_entry.get('month'))
            if best_entry else None,
        'worst_rank': max(top_ranks) if top_ranks else None,
        'worst_month': month_label_short(worst_entry.get('month'))
            if worst_entry else None,
        'months_with_rank': [
            {'month': p.get('month'), 'rank': p.get('rank')}
            for p in months_in_top if p.get('rank') is not None
        ],
    }

    def build_persona():
        n_bm = len(bookmarks)
        n_comm = len(tweets_in_period)
        n_thx = len(thanks_tweets)
        n_fav = len(favorites)
        n_votes = sum_votes
        months_active = len(by_month)
        parts = []
        parts.append(f"За {months_active} месяцев — {n_bm} работ в закладках, "
                     f"{n_comm} комментариев и {n_thx} благодарностей.")
        # «Любимый жанр» убрать: в новом дизайне сайта жанров в списке
        # закладок нет, собирать их нечем.
        if n_fav > 0:
            parts.append(f"{n_fav} работ получили высшую оценку.")
        if n_votes > 0:
            parts.append(f"Комментарии собрали {n_votes} лайков.")
        # блок топа и упоминания убраны из persona — они есть ниже отдельными
        # секциями на карточке 7.
        return ' '.join(parts)

    # normalise messages_count (site returns "1." sometimes)
    msgs_raw = profile_data.get('messages_count', 0)
    try:
        messages_count = int(re.search(r'\d+', str(msgs_raw)).group(0))
    except (AttributeError, ValueError):
        messages_count = 0

    card7 = {
        'profile': {
            'username': profile_data.get('username')
                or bm_raw.get('username') or 'user',
            'previously_known_as': profile_data.get('previously_known_as'),
            'registered': profile_data.get('registered'),
            'rank': profile_data.get('rank'),
            'bio': profile_data.get('bio'),
        },
        'gender': None,
        'avatar_path': avatar_path,
        'medals_in_period': len(medals_in_period),
        'medals_by_year': dict(medals_by_year),
        'medal_list': [{'name': m.get('name'), 'date': m.get('date'),
                        'site': m.get('site')}
                       for m in medals_in_period],
        'reviews_count': profile_data.get('reviews_count', 0) or 0,
        'messages_count': messages_count,
        'friends': [{'nick': n, 'count': c}
                    for n, c in mentions.most_common(5)],
        'monthly_top': top_summary,
        'votes': {
            'sum': sum_votes,
            'voted_tweets': len(voted_tweets),
            'max_votes': max_votes,
            'most_popular': most_popular,
        },
        'persona': build_persona(),
    }

    return {
        'period': {
            'start': start.strftime('%d.%m.%Y'),
            'end': end.strftime('%d.%m.%Y'),
            'label': label,
            'range': range_str,
        },
        'card1_cover': card1,
        'card2_library': card2,
        'card3_genres': card3,
        'card4_favorites': card4,
        'card5_chapters': card5,
        'card6_communication': card6,
        'card7_profile': card7,
        'meta': {
            'bookmarks_total': len(bookmarks),
            'bookmarks_with_status': sum(
                1 for b in bookmarks if b.get('status_label')),
            'tweets_in_period': len(tweets_in_period),
            'tweets_total': len(tweets),
        },
    }


# ============================================================
# CLI — produce stats.json from upload files (mirrors original script)
# ============================================================
if __name__ == '__main__':
    import json
    UPLOAD = '/home/z/my-project/upload'
    DOWNLOAD = '/home/z/my-project/download'
    bm = json.load(open(f'{UPLOAD}/bookmarks_ALL.json', encoding='utf-8'))
    tw_file = json.load(open(f'{UPLOAD}/tweets_ALL.json', encoding='utf-8'))
    tw = tw_file.get('tweets', tw_file)  # передаём список твитов
    try:
        prof = json.load(open(f'{DOWNLOAD}/profile_data.json', encoding='utf-8'))
    except FileNotFoundError:
        prof = None
    try:
        topd = json.load(open(f'{DOWNLOAD}/top_data.json', encoding='utf-8'))
    except FileNotFoundError:
        topd = None
    stats = compute_stats(bm, tw, prof, top_data=topd, avatar_dir=DOWNLOAD)
    out = f'{DOWNLOAD}/stats.json'
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)
    print(f"Saved {out}")
    print(f"  period: {stats['period']['label']} ({stats['period']['range']})")
    print(f"  bookmarks={stats['meta']['bookmarks_total']} "
          f"tweets_in_period={stats['meta']['tweets_in_period']}")
    v = stats['card6_communication']['votes']
    print(f"  votes: sum={v['sum']}, voted={v['voted_tweets']}, "
          f"max={v['max_votes']}")
    mt = stats['card7_profile']['monthly_top']
    print(f"  monthly_top: has_data={mt['has_data']}, "
          f"months_in_top={mt['months_in_top']}/{mt['total_months_checked']}, "
          f"best={mt['best_rank']}")
