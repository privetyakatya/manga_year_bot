# Dockerfile for the "Manga Year-in-Review" Telegram bot.
# Python 3.12 + the Liberation/DejaVu fonts that make_cards.py loads.
FROM python:3.12-slim

# Fonts (required by make_cards.py) and minimal build tooling.
# fonts-liberation  -> LiberationSans-{Regular,Bold,Italic}, LiberationMono-Bold
# fonts-dejavu-core -> DejaVuSans.ttf
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fonts-liberation \
        fonts-dejavu-core \
        libfreetype6 \
        libpng16-16 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Python deps first (better layer caching).
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy the bot code, texts, and the collector scripts that /help sends out.
# NOTE: card_explanations.txt is a reference doc for the user, not used by
# the bot at runtime, so it's intentionally NOT copied into the image.
COPY bot.py compute_stats.py make_cards.py scrape_profile.py texts.py ./
COPY bookmarklets.html collect_bookmarks_v6.js collect_tweets.js collect_profile.js collect_bookmarks_v6_bookmarklet.txt collect_tweets_bookmarklet.txt ./

# BOT_TOKEN must be provided via the Railway dashboard / env.
ENV PYTHONUNBUFFERED=1 \
    MPLCONFIGDIR=/tmp/matplotlib

# Long-polling bot — no port to expose.
CMD ["python", "bot.py"]
