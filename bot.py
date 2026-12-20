#!/usr/bin/env python3
"""
bot.py — Telegram bot "Manga Year-in-Review".

Только полный отчёт (7 карточек). Сбор данных — в три этапа:

  Шаг 1. Пользователь присылает bookmarks_ALL.json → бот проверяет,
          подтверждает, просит второй файл.
  Шаг 2. Пользователь присылает tweets_ALL.json → бот просит третий.
  Шаг 3. Пользователь присылает profile_data.json (с профилем, медалями
          и user_id) → бот строит 7 карточек и отправляет (каждую со
          своим пояснением).

Места в топе комментаторов месяца больше не нужно собирать вручную:
compute_stats берёт зашитый tops_data.json и находит пользователя по
user_id / username из profile_data.

Состояние хранится в памяти (FSM). /start и /cancel сбрасывают его.

Commands:
  /start  — приветствие + начать отчёт
  /help   — как собрать данные (компьютер) + .js файлы
  /cancel — отменить начатый отчёт

All user-visible texts live in texts.py — edit that file to reword them.

Long-polling, stateless on disk. Reads BOT_TOKEN from the environment
(.env is loaded automatically via python-dotenv).
"""

import asyncio
import json
import logging
import os
import tempfile
import traceback

# Load .env BEFORE reading BOT_TOKEN, so local runs pick it up automatically.
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass  # dotenv optional; env var may still be set (Railway, export, ...)

from aiogram import Bot, Dispatcher, F
from aiogram.filters import Command, StateFilter
from aiogram.fsm.context import FSMContext
from aiogram.fsm.state import State, StatesGroup
from aiogram.types import (
    FSInputFile,
    Message,
)
from aiogram.utils.media_group import MediaGroupBuilder
from aiogram.client.default import DefaultBotProperties

import compute_stats
import make_cards
import texts
from scrape_profile import parse_profile_html

# ============================================================
# CONFIG
# ============================================================
BOT_TOKEN = os.getenv('BOT_TOKEN', '').strip()
if not BOT_TOKEN:
    raise RuntimeError(
        'BOT_TOKEN не задан.\n'
        '  Локально: скопируй .env.example в .env и впиши токен от @BotFather.\n'
        '  На Railway: добавь переменную BOT_TOKEN в Settings → Variables.')

HERE = os.path.dirname(os.path.abspath(__file__))
BOOKMARKS_JS = os.path.join(HERE, 'collect_bookmarks_v9.js')
TWEETS_JS = os.path.join(HERE, 'collect_tweets.js')
BOOKMARKLETS_HTML = os.path.join(HERE, 'bookmarklets.html')

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s %(levelname)s %(name)s: %(message)s',
)
log = logging.getLogger('yearbot')

bot = Bot(token=BOT_TOKEN, default=DefaultBotProperties(parse_mode="HTML"))
dp = Dispatcher()


# ============================================================
# FSM STATES — three-step file collection
# New order: profile (HTML, step 1) → bookmarks (step 2) → tweets (step 3)
# ============================================================
class Report(StatesGroup):
    awaiting_profile = State()    # step 1: profile (HTML or JSON)
    awaiting_bookmarks = State()  # step 2: bookmarks_ALL.json
    awaiting_tweets = State()     # step 3: tweets_ALL.json (last step)


# ============================================================
# VALIDATION
# ============================================================
REQUIRED_BOOKMARK_FIELDS = {
    'bookmark_id', 'title', 'type', 'url', 'current_chapter',
    'rating', 'genres', 'status_code', 'status_label', 'work_status', 'page',
}
TWEET_FIELDS = {'work', 'vol', 'chap', 'comment', 'date'}
# profile_data.json — username обязательный, остальное по возможности
PROFILE_REQUIRED_FIELDS = {'username'}


class ValidationError(Exception):
    """Raised when the user's file doesn't look right."""


def _read_json_bytes(data: bytes, filename: str):
    try:
        return json.loads(data.decode('utf-8-sig'))
    except UnicodeDecodeError:
        raise ValidationError(
            f'Не удалось прочитать {filename} как UTF-8. '
            f'Пересохрани файл в кодировке UTF-8.')
    except json.JSONDecodeError as e:
        raise ValidationError(
            f'{filename} — повреждённый JSON: {e.msg} (строка {e.lineno}).')


def validate_bookmarks(obj, filename='bookmarks_ALL.json'):
    if not isinstance(obj, dict):
        raise ValidationError(
            f'{filename}: верхний уровень должен быть объектом '
            f'({{username, avatar, total, items}}).')
    items = obj.get('items')
    if not isinstance(items, list):
        raise ValidationError(
            f'{filename}: нет поля "items" (список закладок).')
    if not items:
        raise ValidationError(
            f'{filename}: файл пустой — собрано 0 закладок.\n\n'
            f'Сайт GroupLe обновил дизайн (конец 2026), и старые '
            f'коллекторы больше не работают. Скачай свежий '
            f'<code>bookmarklets.html</code> из сообщения шага 2 (или '
            f'команда /help) и собери файл заново новым букмарклетом — '
            f'он уже под новый сайт.')

    # Дедуп по url: одна работа = одна запись. Файл, собранный старым
    # скриптом, может содержать дубли из вкладки «Все» — уберём их,
    # чтобы статистика не задваивалась. Если у дубля из «Все» есть
    # статусная копия — берём статусную.
    seen_urls = set()
    deduped = []
    for it in items:
        if not isinstance(it, dict):
            continue
        u = (it.get('url') or '').rstrip('/')
        if not u:
            deduped.append(it)   # без url — оставляем как есть
            continue
        if u in seen_urls:
            continue
        seen_urls.add(u)
        deduped.append(it)
    if len(deduped) < len(items):
        log.warning('%s: удалено %d дублей по url (%d → %d)',
                    filename, len(items) - len(deduped),
                    len(items), len(deduped))
        obj['items'] = deduped
        obj['total'] = len(deduped)

    items = deduped
    bad = 0
    for it in items:
        if not isinstance(it, dict) or not REQUIRED_BOOKMARK_FIELDS.issubset(it.keys()):
            bad += 1
    if bad == len(items):
        raise ValidationError(
            f'{filename}: ни одна закладка не содержит нужных полей '
            f'({", ".join(sorted(REQUIRED_BOOKMARK_FIELDS))}).')
    if bad:
        log.warning('%s: %d/%d items missing fields (continuing)',
                    filename, bad, len(items))
    return obj


def validate_tweets(obj, filename='tweets_ALL.json'):
    """Accept either {"tweets":[...]} or a bare list. Return the list."""
    if isinstance(obj, dict):
        tweets = obj.get('tweets')
    else:
        tweets = obj
    if not isinstance(tweets, list):
        raise ValidationError(
            f'{filename}: ожидался список твитов (или объект с полем "tweets").')
    if not tweets:
        raise ValidationError(
            f'{filename}: файл пустой — собрано 0 комментариев.\n\n'
            f'Возможно, скрипт скачал только первую страницу и остановился. '
            f'Скачай свежий <code>bookmarklets.html</code> из сообщения '
            f'шага 2 (или команда /help) и собери файл заново — новый '
            f'букмарклет сам листает все страницы до конца.')
    bad = 0
    for t in tweets:
        if not isinstance(t, dict) or not TWEET_FIELDS.issubset(t.keys()):
            bad += 1
    if bad == len(tweets):
        raise ValidationError(
            f'{filename}: ни один твит не содержит нужных полей '
            f'({", ".join(sorted(TWEET_FIELDS))}).')
    if bad:
        log.warning('%s: %d/%d tweets missing fields (continuing)',
                    filename, bad, len(tweets))
    return tweets


def validate_profile(obj, filename='profile_data.json'):
    """profile_data.json — объект с username, medals, rank и т.д.
    Если файла нет или он пустой — это не фатально, карточки построятся
    без профиля (медали=0 и т.п.). Но если прислали совсем не то — ошибка.
    """
    if not isinstance(obj, dict):
        raise ValidationError(
            f'{filename}: верхний уровень должен быть объектом '
            f'({{username, rank, registered, medals}}).')
    if not PROFILE_REQUIRED_FIELDS.issubset(obj.keys()):
        # нет даже username — скорее всего это вообще не профиль
        if not obj:
            raise ValidationError(f'{filename}: файл пуст.')
        raise ValidationError(
            f'{filename}: нет обязательного поля "username". '
            f'Пришли HTML своей страницы профиля (см. /help) — '
            f'старый формат profile_data.json больше не используется.')
    # medals может отсутствовать — тогда []
    if 'medals' not in obj:
        obj['medals'] = []
    return obj


def parse_profile_from_html(raw_bytes: bytes, filename: str):
    """Parse a saved profile page HTML into a profile dict.
    Uses scrape_profile.parse_profile_html. Raises ValidationError on failure."""
    try:
        html = raw_bytes.decode('utf-8', errors='replace')
    except Exception as e:
        raise ValidationError(f'{filename}: не удалось прочитать как UTF-8 ({e}).')
    data = parse_profile_html(html)
    if not data.get('username'):
        raise ValidationError(
            f'{filename}: не похоже на страницу профиля GroupLe/MintManga '
            f'(не найден ник пользователя). '
            f'Сохрани HTML своей страницы профиля и пришли его.')
    # Если есть ник, но нет ни ранга, ни медалей, ни даты регистрации —
    # скорее всего это «Лента действий», а не «Страница пользователя».
    if (not data.get('rank') and not data.get('medals')
            and not data.get('registered')):
        raise ValidationError(
            f'{filename}: это похоже на «Ленту действий», а не на страницу '
            f'профиля. Открой свою страницу профиля (не ленту), сохрани её '
            f'как HTML и пришли этот файл.')
    if 'medals' not in data:
        data['medals'] = []
    return data


def looks_like_bookmarks(filename: str) -> bool:
    return 'bookmark' in filename.lower()


def looks_like_tweets(filename: str) -> bool:
    return 'tweet' in filename.lower() or 'twitt' in filename.lower()


def looks_like_profile(filename: str) -> bool:
    """Profile can arrive as profile_data.json (old) or a saved .html page.
    Distinguish the profile page from the activity feed: only
    «Страница пользователя» / «profile» / «user» pages qualify, NOT
    «Лента действий» (activity feed, has no rank/medals)."""
    name = filename.lower()
    if name.endswith('.html') or name.endswith('.htm'):
        if 'лента действий' in name or 'activity' in name:
            return False
        return ('страниц' in name or 'пользовател' in name
                or 'profile' in name or 'user' in name)
    return 'profile' in name or name.endswith('profile_data.json')


# ============================================================
# CARD PIPELINE
# ============================================================
async def run_pipeline(bookmarks_obj, tweets_list, profile_obj, top_obj=None):
    """Run compute_stats + generate_cards in a worker thread."""
    loop = asyncio.get_running_loop()

    def _work():
        tmpdir = tempfile.mkdtemp(prefix='yearbot_')
        stats = compute_stats.compute_stats(
            bookmarks_obj, tweets_list, profile_data=profile_obj,
            top_data=top_obj, avatar_dir=tmpdir)
        cards_dir = os.path.join(tmpdir, 'cards')
        paths = make_cards.generate_cards(stats, cards_dir)
        return stats, paths, tmpdir

    return await loop.run_in_executor(None, _work)


# ============================================================
# SEND HELPERS
# ============================================================
async def send_cards(message: Message, paths):
    """Send 7 cards, each with its own caption.

    Media groups in Telegram share one caption for the whole group, so we
    send each card as a separate photo with its own caption (from
    texts.CARD_CAPTIONS). This gives a пояснение under every card.
    """
    for i, p in enumerate(paths):
        caption = texts.CARD_CAPTIONS[i] if i < len(texts.CARD_CAPTIONS) else None
        try:
            await message.answer_photo(photo=FSInputFile(p), caption=caption)
        except Exception as e:
            log.error('failed to send card %s: %s', p, e)
            await message.answer(texts.CARD_SEND_FAILED.format(n=i + 1, err=e))


async def send_bookmarklets_file(message: Message):
    """Send bookmarklets.html — the collector page for steps 2 and 3."""
    if os.path.exists(BOOKMARKLETS_HTML):
        try:
            await message.answer_document(
                document=FSInputFile(BOOKMARKLETS_HTML),
                caption=('🔖 Файл-инструкция для шагов 2 и 3. Открой его '
                         'в браузере на компьютере и перетащи синие кнопки '
                         'на панель закладок.\nПодробная инструкция внутри '
                         'файла.\n<code>bookmarklets.html</code>'))
        except Exception as e:
            log.error('could not send bookmarklets.html: %s', e)
    else:
        log.error('bookmarklets.html is missing: %s', BOOKMARKLETS_HTML)


async def send_console_scripts(message: Message):
    """Send the .js collector scripts (the console/F12 fallback way)."""
    files = [
        (BOOKMARKS_JS, 'collect_bookmarks_v9.js',
         '📚 Скрипт для сбора закладок (запускать в консоли F12)'),
        (TWEETS_JS, 'collect_tweets.js',
         '💬 Скрипт для сбора комментариев (запускать в консоли F12)'),
    ]
    for path, name, desc in files:
        if os.path.exists(path):
            try:
                await message.answer_document(
                    document=FSInputFile(path),
                    caption=f'{desc}\n<code>{name}</code>')
            except Exception as e:
                log.error('could not send %s: %s', name, e)
        else:
            log.warning('collector file missing: %s', path)


async def send_collector_scripts(message: Message):
    """Send the bookmarklets page (main way) + .js scripts (fallback)."""
    await send_bookmarklets_file(message)
    await send_console_scripts(message)


async def _download_document(doc) -> bytes:
    file_info = await bot.get_file(doc.file_id)
    data = await bot.download_file(file_info.file_path)
    return data.read()


def _bookmarks_count(obj) -> int:
    try:
        return len(obj.get('items', []))
    except Exception:
        return 0


def _tweets_count(lst) -> int:
    return len(lst) if isinstance(lst, list) else 0


def _profile_summary(obj) -> tuple:
    """Return (medals_count, rank) for the confirmation message."""
    if not isinstance(obj, dict):
        return 0, '—'
    medals = obj.get('medals', []) or []
    rank = obj.get('rank') or '—'
    return len(medals), rank


# ============================================================
# HANDLERS — commands
# ============================================================
@dp.message(Command('start'))
async def cmd_start(message: Message, state: FSMContext):
    await state.clear()
    await state.set_state(Report.awaiting_profile)
    await message.answer(texts.WELCOME)
    await message.answer(texts.ASK_PROFILE)


@dp.message(Command('cancel'))
async def cmd_cancel(message: Message, state: FSMContext):
    await state.clear()
    await message.answer(texts.CANCELLED)


@dp.message(Command('help'))
async def cmd_help(message: Message):
    text = (texts.HELP_INTRO + '\n'
            + texts.HELP_DESKTOP_PROFILE + '\n'
            + texts.HELP_DESKTOP_BOOKMARKS + '\n'
            + texts.HELP_DESKTOP_TWEETS + '\n'
            + texts.HELP_END)
    await message.answer(text, disable_web_page_preview=True)
    await send_collector_scripts(message)


@dp.message(Command('console'))
async def cmd_console(message: Message):
    """Запасной способ сбора — через консоль браузера (F12), отдельной
    командой, чтобы не путать с основным флоу через букмарклеты."""
    await message.answer(texts.CONSOLE_HELP, disable_web_page_preview=True)
    await send_console_scripts(message)


# ============================================================
# STEP 1 — awaiting profile (HTML page or profile_data.json)
# ============================================================
@dp.message(StateFilter(Report.awaiting_profile), F.document)
async def step1_profile(message: Message, state: FSMContext):
    doc = message.document
    fname = doc.file_name or ''
    if not looks_like_profile(fname.lower()):
        await message.answer(
            texts.WRONG_FILE_AWAITING_PROFILE.format(name=fname))
        return

    try:
        raw = await _download_document(doc)
    except Exception as e:
        await message.answer(
            texts.FILE_DOWNLOAD_FAILED.format(name=fname, err=e))
        return

    # HTML profile page or JSON profile_data.json
    is_html = fname.lower().endswith(('.html', '.htm'))
    try:
        if is_html:
            profile_obj = parse_profile_from_html(raw, fname)
        else:
            obj = _read_json_bytes(raw, fname)
            profile_obj = validate_profile(obj, fname)
    except ValidationError as e:
        await message.answer(f'❌ {e}')
        return

    medals, rank = _profile_summary(profile_obj)
    uname = profile_obj.get('username') or '—'
    await message.answer(
        texts.PROFILE_RECEIVED.format(medals=medals, rank=rank, username=uname))

    await state.update_data(profile_obj=profile_obj, profile_name=fname)
    await state.set_state(Report.awaiting_bookmarks)
    # bookmarklets.html нужен для сбора закладок (шаг 2) — прикладываем сразу
    await send_bookmarklets_file(message)


# ============================================================
# STEP 2 — awaiting bookmarks_ALL.json
# ============================================================
@dp.message(StateFilter(Report.awaiting_bookmarks), F.document)
async def step2_bookmarks(message: Message, state: FSMContext):
    doc = message.document
    fname = doc.file_name or ''
    if not looks_like_bookmarks(fname.lower()):
        await message.answer(
            texts.WRONG_FILE_AWAITING_BOOKMARKS.format(name=fname))
        return

    try:
        raw = await _download_document(doc)
    except Exception as e:
        await message.answer(
            texts.FILE_DOWNLOAD_FAILED.format(name=fname, err=e))
        return

    try:
        obj = _read_json_bytes(raw, fname)
        bookmarks_obj = validate_bookmarks(obj, fname)
    except ValidationError as e:
        await message.answer(f'❌ {e}')
        return

    await state.update_data(bookmarks_obj=bookmarks_obj,
                            bookmarks_name=fname)
    await state.set_state(Report.awaiting_tweets)

    await message.answer(
        texts.BOOKMARKS_RECEIVED.format(count=_bookmarks_count(bookmarks_obj)))


# ============================================================
# STEP 3 — awaiting tweets_ALL.json (LAST step → build cards)
# ============================================================
@dp.message(StateFilter(Report.awaiting_tweets), F.document)
async def step3_tweets(message: Message, state: FSMContext):
    doc = message.document
    fname = doc.file_name or ''
    if not looks_like_tweets(fname.lower()):
        await message.answer(
            texts.WRONG_FILE_AWAITING_TWEETS.format(name=fname))
        return

    try:
        raw = await _download_document(doc)
    except Exception as e:
        await message.answer(
            texts.FILE_DOWNLOAD_FAILED.format(name=fname, err=e))
        return

    try:
        obj = _read_json_bytes(raw, fname)
        tweets_list = validate_tweets(obj, fname)
    except ValidationError as e:
        await message.answer(f'❌ {e}')
        return

    await state.update_data(tweets_list=tweets_list, tweets_name=fname)
    data = await state.get_data()
    await state.clear()

    await message.answer(
        texts.TWEETS_RECEIVED.format(count=_tweets_count(tweets_list)))

    # Все три файла получены — строим карточки. Места в топе месяца
    # compute_stats найдёт сам по user_id из профиля (tops_data.json).
    await _build_and_send(
        message,
        data.get('bookmarks_obj'),
        tweets_list,
        data.get('profile_obj'))


# ============================================================
# Build & send the cards
# ============================================================
async def _build_and_send(message: Message, bookmarks_obj, tweets_list,
                          profile_obj, top_obj=None):
    """Run the pipeline and reply with cards (or an error)."""
    progress = await message.answer(texts.PROGRESS)
    try:
        stats, paths, tmpdir = await run_pipeline(
            bookmarks_obj, tweets_list, profile_obj, top_obj=top_obj)
    except ValidationError as e:
        await progress.edit_text(f'❌ {e}')
        return
    except Exception as e:
        log.error('pipeline failed: %s\n%s', e, traceback.format_exc())
        await progress.edit_text(texts.PIPELINE_ERROR.format(err=e))
        return

    period = stats.get('period', {})
    meta = stats.get('meta', {})
    c1 = stats.get('card1_cover', {})
    medals_count = c1.get('metrics', {}).get('medals', 0)
    votes_count = c1.get('metrics', {}).get('votes', 0) or 0
    tw_in_period = meta.get('tweets_in_period', 0)
    summary = texts.DONE.format(
        bm=meta.get('bookmarks_total', 0),
        tw=tw_in_period,
        medals=medals_count,
        label=period.get('label', 'Итоги года'),
        range=period.get('range', ''),
        votes=votes_count)
    try:
        await progress.edit_text(summary)
    except Exception:
        pass

    await send_cards(message, paths)
    try:
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)
    except Exception:
        pass

    # Предупреждение о работах без закладки (card5 — главы).
    # Если в «Готово» или «В процессе» есть работы без закладки, они не
    # посчитались — сообщим пользователю, чтобы он знал.
    c5 = stats.get('card5_chapters', {})
    d_nb = c5.get('done_without_bookmark', 0)
    p_nb = c5.get('in_progress_without_bookmark', 0)
    if d_nb or p_nb:
        try:
            await message.answer(
                texts.CARD5_NOTE.format(done=d_nb, in_progress=p_nb))
        except Exception:
            pass


# ============================================================
# Fallback — documents sent outside the flow
# ============================================================
@dp.message(F.document)
async def document_outside_flow(message: Message, state: FSMContext):
    """A document arrived but the user is not in a step.
    Be friendly: route by filename so any file lands in the right place."""
    fname = (message.document.file_name or '').lower()
    if looks_like_profile(fname):
        await state.clear()
        await state.set_state(Report.awaiting_profile)
        await step1_profile(message, state)
    elif looks_like_bookmarks(fname):
        await message.answer(
            'Сначала пришли страницу профиля (HTML) — шаг 1 из 3. См. /start.')
    elif looks_like_tweets(fname):
        await message.answer(
            'Сначала пришли профиль и <code>bookmarks_ALL.json</code> '
            '(шаги 1 и 2). См. /start.')
    else:
        await message.answer(texts.DID_NOT_UNDERSTAND)


# ============================================================
# Fallback — any text that's not a command
# ============================================================
@dp.message(F.text)
async def text_fallback(message: Message, state: FSMContext):
    current = await state.get_state()
    if current == Report.awaiting_profile.state:
        await message.answer(texts.ASK_PROFILE)
    elif current == Report.awaiting_bookmarks.state:
        await message.answer(texts.WRONG_FILE_AWAITING_BOOKMARKS.format(name=''))
    elif current == Report.awaiting_tweets.state:
        await message.answer(texts.WRONG_FILE_AWAITING_TWEETS.format(name=''))
    else:
        await message.answer(texts.DID_NOT_UNDERSTAND)


# ============================================================
# MAIN
# ============================================================
async def main():
    log.info('starting bot (long-polling)')
    await bot.delete_webhook(drop_pending_updates=True)
    await dp.start_polling(bot)


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except (KeyboardInterrupt, SystemExit):
        log.info('bot stopped')
