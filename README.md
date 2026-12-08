# spotify-functions

Голосовое управление музыкой через **Spotify Web API** для голосового стека
capsule (см. `specs/spotify-functions/` в glue-репо capsule-stack). Колонки VK
Капсула — родные Spotify Connect-клиенты (их Spotify-трафик идёт мимо нашего
перехвата), этот сервис — только «пульт»: поиск, запуск, пауза, next/previous
и стейт «что играет» для LLM-процессора.

- **music_play / music_pause / music_resume / music_next / music_previous** —
  function-сервер (`PROCESSOR_FUNCTION_SERVER_URLS`, все `hasResponse: true` —
  тул-луп);
- **music_now** — state-сервер (`PROCESSOR_STATE_SERVER_URLS`): глобальный
  стейт активного плеера аккаунта (TTL-кэш 5 с).

## Две колонки

Спека поддерживает две капсулы: сервис знает, от какой колонки пришла фраза
(патч marusya-server прокидывает our `device_id` в `metadata.internal`), и
запускает музыку **там, где сказали**. Голосовые имена («кухня», «спальня»)
пока НЕ включены (D7): device-аргумента нет, transfer между колонками
происходит только неявно (один активный плеер на аккаунт Spotify). Поле
`names` в конфиге оставлено на будущее.

## Запуск

```sh
npm install        # локально, в каталоге сервиса
npm run typecheck && npm test
npm start          # PORT=8080, CONFIG_PATH=config.yaml
```

Секреты — только в `.env` **на хосте** (в git не попадают):

| Переменная | Что |
|---|---|
| `PORT` | порт (8080) |
| `CONFIG_PATH` | путь к config.yaml |
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | app из Spotify Developer Dashboard |
| `SPOTIFY_REFRESH_TOKEN` | разовый вход через `specs/spotify-functions/tools/spotify-auth.py` |
| `LOG_LEVEL` | tslog-уровень |

**Без трёх секретов или без speakers** сервис стартует в деградации:
каталог без `music_*`, `/state` → `{}` (R2) — остальной стек не меняется.

## config.yaml

```yaml
speakers:
  - deviceId: "<our-device-id из GET :31105/devices>"   # капсула 1
    match: "VK Capsula"            # фолбэк по подстроке имени в Spotify
    spotifyDeviceId: "<калиброванный точный id>"  # приоритетнее match (R9)
    # names: [кухня]               # опционально, D7 — пока не заполняется
spotify:
  stateTtlSec: 5                   # TTL кэша music_now (R4)
  market: RU                       # явный рынок search — from_token мёртв (403)
```

`spotifyDeviceId` строгий: задан, но девайса нет в `GET /v1/me/player/devices`
→ колонка считается выключенной, match-фолбэка нет (музыка не уйдёт на другую
колонку — приёмка B5.2).

## Контракт processor

Тот же, что у web-functions/home-functions: `GET/PUT/HEAD /functions` —
каталог; `POST /functions` — вызов (всегда 200 `{response}`); `GET/PUT /state`
— снапшот `{music_now: {description, value}}`; `GET /health`. deviceId
достаётся tolerant-хелпером из обеих форм metadata (асимметрия
`callFunction`/`getFunctions`).

## Специфика Spotify Web API (проверено живым аккаунтом 08.12.2026)

- `market=from_token` не работает (403, профиль-скоупы убраны из API в 2025) —
  явный `market` из конфига;
- `next`/`previous` — POST, `play`/`pause` — PUT;
- 429 → один retry по `Retry-After` (≤5 с), 401 → рефреш и один повтор;
- playback PUT/POST — только Premium (403 `PREMIUM_REQUIRED`);
- капсула появляется в списке девайсов через 1–2 минуты после включения;
- один активный плеер на аккаунт: controls целены в активный девайс из
  `GET /v1/me/player` («пауза» на одной капсуле останавливает другую, если
  играет она), `music_play` всегда переносит воспроизведение на колонку,
  где сказали.
