# Развертывание

## Что нужно

- сервер с Docker и Docker Compose
- токен бота от @BotFather
- ключ OpenRouter, его можно задать и позже в `/setup`

Входящий порт и домен не нужны: бот сам забирает сообщения у Telegram.

## Первый запуск

```bash
mkdir bot && cd bot
curl -O https://raw.githubusercontent.com/v1adicke/persona-bot/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/v1adicke/persona-bot/main/.env.example
```

Впишите токен в `TELEGRAM_API_KEY` в `.env` и запустите:

```bash
docker compose up -d
docker compose logs -f
```

При старте в логе будет строка о конфиге: из какой папки он взят, какие файлы нашлись, имя и модель. Если конфига нет, бот так и напишет и будет ждать настройки через `/setup`.

Дальше напишите боту `/myid`, впишите число в `ADMIN_IDS` и перезапустите:

```bash
docker compose up -d --force-recreate
```

После этого в личке с ботом откройте `/setup`.

## Конфиг файлами

Создайте рядом с compose папку `config` и положите туда `bot.yaml`, `persona.md` и остальное, что нужно. Примеры есть в `config.example/` в репозитории.

Конфиг читается только при старте, поэтому после правок перезапустите бота:

```bash
docker compose up -d --force-recreate
```

Если в конфиге ошибка, бот не запустится, а в логе будет файл и поле с проблемой.

## Обновление

Тег `:1` в compose означает последнюю версию 1.x:

```bash
docker compose pull && docker compose up -d
```

Чтобы обновляться только вручную, поставьте точный тег, например `:1.0.0`. Мажорная версия меняется, только когда старый конфиг перестает подходить, что изменилось, написано в `CHANGELOG.md`.

## Бэкап

Сохраните `.env`, `config/` и `data/`, больше ничего не нужно. Файлы в `data/` создает контейнер от root, поэтому архив через `sudo`:

```bash
sudo tar czf bot-backup.tgz .env config data
```

Для переезда разверните архив на новом сервере и запустите. Старого бота сначала остановите: два бота с одним токеном отбирают друг у друга сообщения.

## Без Docker

Нужны Bun 1.4 и ffmpeg, без ffmpeg не будут работать голосовые.

```bash
git clone https://github.com/v1adicke/persona-bot.git && cd persona-bot
bun install --production --ignore-scripts
cp .env.example .env
bun run start
```

Чтобы бот работал постоянно, запустите его через systemd или другой менеджер служб.

## Если что-то не так

- Бот не отвечает совсем: проверьте токен и посмотрите `docker compose logs`.
- Пишет «нет доступа»: добавьте свой id в `ADMIN_IDS` или выдайте доступ через `/allow`.
- Пишет «Бот еще не настроен»: откройте `/setup` и задайте ключ, имя и персону.
- Молчит в группе: его надо позвать по имени или ответить на его сообщение, а чтобы он видел весь разговор, отключите Privacy Mode.
- Не рисует или не записывает голосовые: проверьте, что эти функции включены в `/setup`, и что ключ OpenRouter рабочий.
