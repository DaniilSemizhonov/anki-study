"""One private Anki collection exposed to the Obsidian review plugin."""

import base64
import fcntl
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import signal
import sys
import tempfile
import threading
import time
from getpass import getpass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from anki.collection import Collection
from anki.cards import Card
from anki.scheduler_pb2 import CardAnswer, SchedulingStates
from anki.sound import SoundOrVideoTag
from anki.sync import SyncOutput
from anki.sync_pb2 import SyncAuth

DATA = Path(os.environ.get("BRIDGE_DATA", "/data"))
TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{32,128}")
RATINGS = (CardAnswer.AGAIN, CardAnswer.HARD, CardAnswer.GOOD, CardAnswer.EASY)
MEDIA_LIMIT = 12 * 1024 * 1024
SYNC_INTERVAL = 45
PENDING_TTL = 7 * 24 * 3600
PENDING_LIMIT = 5000
LOG = logging.getLogger("anki-bridge")


class ApiError(Exception):
    def __init__(self, status, message, code="error"):
        super().__init__(message)
        self.status = status
        self.code = code


def write_private(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def sync_endpoint():
    value = os.environ.get("ANKI_SYNC_URL", "").strip()
    url = urlsplit(value)
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.query or url.fragment):
        raise ValueError("Укажите в ANKI_SYNC_URL HTTPS-адрес сервера синхронизации Anki.")
    return value.rstrip("/") + "/"


class Bridge:
    def __init__(self):
        self.col = Collection(str(DATA / "collection.anki2"))
        self.lock = threading.Lock()
        # Each fetched card keeps its own ticket until it is answered. Tickets
        # are persisted so a container restart or a long offline session does
        # not invalidate cards the phone is still holding.
        self.pending_path = DATA / "pending.json"
        self.pending = self.load_pending()
        self.receipts = {}
        self.initialized = (DATA / "initialized").exists()
        self.conflict = None
        self.sync_state = "never"
        self.last_sync = None
        self.dirty = True

    def load_pending(self):
        try:
            stored = json.loads(self.pending_path.read_text())
        except (OSError, ValueError):
            return {}
        now = time.time()
        return {
            ticket: entry for ticket, entry in stored.items()
            if isinstance(entry, dict) and isinstance(entry.get("states"), str)
            and now - entry.get("at", 0) < PENDING_TTL
        }

    def save_pending(self):
        try:
            write_private(self.pending_path, json.dumps(self.pending).encode())
        except OSError:
            LOG.warning("Could not persist pending tickets")

    def status(self):
        return {
            "initialized": self.initialized,
            "sync": self.sync_state,
            "lastSync": self.last_sync,
            "dirty": self.dirty,
            "conflict": self.conflict,
            "pending": len(self.pending),
        }

    def resolve(self, data):
        direction = data.get("direction")
        if (not self.conflict or data.get("ticket") != self.conflict["ticket"]
                or direction not in self.conflict["directions"]):
            raise ApiError(409, "Выбор устарел. Повторите синхронизацию.")
        return self.sync(direction)

    def sync(self, direction=None):
        auth_path = DATA / "auth.json"
        if not auth_path.exists():
            raise ApiError(503, "Авторизуйте мост на своём сервере Anki командой login.")
        try:
            record = json.loads(auth_path.read_text())
            endpoint = sync_endpoint()
            if record.get("endpoint") != endpoint:
                raise ApiError(
                    409, "Сессия привязана к другому серверу. Проверьте раздел о смене сервера в README.",
                    "sync_server_changed",
                )
            auth = SyncAuth.FromString(base64.b64decode(record["auth"]))
            auth.endpoint = endpoint
            auth.io_timeout_secs = 40
            outcome = self.col.sync_collection(auth, sync_media=True)
            if outcome.required not in (SyncOutput.NO_CHANGES, SyncOutput.NORMAL_SYNC):
                can_download = outcome.required in (SyncOutput.FULL_SYNC, SyncOutput.FULL_DOWNLOAD)
                empty = self.col.card_count() == 0 and self.col.note_count() == 0
                directions = []
                if can_download:
                    directions.append("download")
                if outcome.required in (SyncOutput.FULL_SYNC, SyncOutput.FULL_UPLOAD) and not empty:
                    directions.append("upload")
                initial_download = not self.initialized and can_download and empty
                if not initial_download and (direction not in directions or not self.conflict
                        or self.conflict["directions"] != directions):
                    self.sync_state = "conflict"
                    self.pending = {}
                    self.save_pending()
                    self.conflict = {"ticket": secrets.token_urlsafe(24), "directions": directions,
                                     "cards": self.col.card_count()}
                    raise ApiError(409, "Выберите, какую копию коллекции использовать.", "full_sync")
                if not initial_download:
                    backup_dir = DATA / "backups"
                    backup_dir.mkdir(exist_ok=True)
                    self.col.create_backup(backup_folder=str(backup_dir), force=True, wait_for_completion=True)
                self.conflict = None
                self.col.close_for_full_sync()
                try:
                    self.col.full_upload_or_download(
                        auth=auth, server_usn=outcome.server_media_usn, upload=direction == "upload"
                    )
                finally:
                    self.col.reopen(after_full_sync=True)
                self.col.sync_media(auth)
                # A full sync replaces the collection, so every open ticket is invalid.
                self.pending = {}
                self.save_pending()
            if not self.initialized:
                write_private(DATA / "initialized", b"1\n")
                self.initialized = True
        except ApiError:
            raise
        except Exception as exc:
            if self.sync_state != "conflict":
                self.sync_state = "failed"
            LOG.warning("Sync failed (%s)", type(exc).__name__)
            raise ApiError(502, "Ошибка связи с сервером Anki. Проверьте подключение и авторизацию сервиса.", "sync_failed") from exc

        self.conflict = None
        self.last_sync = int(time.time())
        self.sync_state = "ok"
        self.dirty = False
        return self.status()

    def require_ready(self):
        if not self.initialized:
            raise ApiError(409, "Сначала синхронизируйте колоды с сервером Anki.", "initial_sync")
        if self.sync_state == "conflict":
            raise ApiError(409, "Для продолжения нужно разрешить конфликт синхронизации.", "full_sync")

    def decks(self):
        self.require_ready()
        root = self.col.sched.deck_due_tree()

        def flatten(node, prefix=""):
            for child in node.children:
                name = f"{prefix} / {child.name}" if prefix else child.name
                if child.deck_id != 1 or child.total_including_children:
                    yield {
                        "id": str(child.deck_id), "name": name, "new": child.new_count,
                        "learn": child.learn_count, "review": child.review_count,
                    }
                yield from flatten(child, name)

        return {"decks": list(flatten(root)), "status": self.status()}

    def next_card(self, deck_id, count=1):
        self.require_ready()
        if not re.fullmatch(r"[1-9][0-9]{0,18}", deck_id) or not any(
            str(deck.id) == deck_id for deck in self.col.decks.all_names_and_ids()
        ):
            raise ApiError(404, "Колода не найдена.")
        if self.col.decks.current()["id"] != int(deck_id):
            self.col.decks.select(int(deck_id))
        self.expire_pending()
        queue = self.col.sched.get_queued_cards(fetch_limit=count)
        if not queue.cards:
            return {"cards": [], "card": None}

        def sounds(tags):
            return [tag.filename for tag in tags if isinstance(tag, SoundOrVideoTag)]

        cards = []
        now = time.time()
        for queued in queue.cards:
            card = Card(self.col, backend_card=queued.card)
            card.start_timer()
            ticket = secrets.token_urlsafe(24)
            front, back = card.question(), card.answer()
            self.pending[ticket] = {
                "card": str(card.id),
                "states": base64.b64encode(queued.states.SerializeToString()).decode(),
                "at": now,
            }
            cards.append({
                "ticket": ticket, "front": front, "back": back,
                "frontAudio": sounds(card.question_av_tags()),
                "backAudio": sounds(card.answer_av_tags()),
                "intervals": list(self.col.sched.describe_next_states(queued.states)),
            })
        self.save_pending()
        return {"cards": cards, "card": cards[0] if cards else None}

    def expire_pending(self):
        now = time.time()
        expired = [ticket for ticket, entry in self.pending.items() if now - entry.get("at", 0) > PENDING_TTL]
        for ticket in expired:
            del self.pending[ticket]
        while len(self.pending) > PENDING_LIMIT:
            oldest = min(self.pending, key=lambda ticket: self.pending[ticket].get("at", 0))
            del self.pending[oldest]

    def answer(self, data):
        self.require_ready()
        ticket, rating = data.get("ticket"), data.get("rating")
        if not isinstance(ticket, str) or type(rating) is not int or not 1 <= rating <= 4:
            raise ApiError(400, "Неверная оценка карточки.")
        if ticket in self.receipts and self.receipts[ticket] == rating:
            return self.status()
        self.expire_pending()
        entry = self.pending.get(ticket)
        if not entry:
            raise ApiError(409, "Карточка устарела. Загрузите следующую.", "stale_card")
        card = Card(self.col, id=int(entry["card"]))
        states = SchedulingStates.FromString(base64.b64decode(entry["states"]))
        elapsed = data.get("elapsed")
        if type(elapsed) is not int or not 0 <= elapsed <= 86_400_000:
            elapsed = max(0, int((time.time() - entry.get("at", time.time())) * 1000))
        card.timer_started = time.time() - elapsed / 1000
        try:
            self.col.sched.answer_card(self.col.sched.build_answer(
                card=card, states=states, rating=RATINGS[rating - 1]
            ))
        except Exception as exc:
            del self.pending[ticket]
            self.save_pending()
            LOG.info("Stale answer (%s)", type(exc).__name__)
            raise ApiError(409, "Карточка устарела. Загрузите следующую.", "stale_card") from exc
        del self.pending[ticket]
        self.save_pending()
        self.receipts[ticket] = rating
        if len(self.receipts) > 256:
            del self.receipts[next(iter(self.receipts))]
        self.dirty = True
        return self.status()

    def media(self, name):
        self.require_ready()
        if not name or Path(name).name != name or name in (".", "..") or "\\" in name:
            raise ApiError(404, "Файл не найден.")
        path = Path(self.col.media.dir()) / name
        mime = mimetypes.guess_type(name)[0] or ""
        if not mime.startswith(("image/", "audio/", "video/")):
            raise ApiError(404, "Формат файла не поддерживается.")
        if path.is_symlink() or not path.is_file():
            raise ApiError(404, "Файл ещё не загружен с сервера Anki.")
        with path.open("rb") as file:
            content = file.read(MEDIA_LIMIT + 1)
        if len(content) > MEDIA_LIMIT:
            raise ApiError(413, "Файл больше 12 МБ.")
        return mime, content


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(15)

    def log_message(self, *_args):
        pass

    def send_content(self, status, mime, content):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def send_json(self, status, data):
        self.send_content(status, "application/json; charset=utf-8",
                          json.dumps(data, ensure_ascii=False).encode())

    def read_body(self):
        length = self.headers.get("Content-Length", "")
        if not length.isascii() or not length.isdecimal() or len(length) > 4 or int(length) > 2048:
            raise ApiError(400, "Неверный размер запроса.")
        try:
            body = json.loads(self.rfile.read(int(length)))
        except (UnicodeError, ValueError) as exc:
            raise ApiError(400, "Неверный JSON.") from exc
        if not isinstance(body, dict):
            raise ApiError(400, "Ожидается объект JSON.")
        return body

    def dispatch(self, method):
        try:
            if method == "GET" and self.path == "/healthz":
                self.send_json(200, {"service": "anki-study", "status": "ok"})
                return
            access = self.headers.get("Authorization", "").encode()
            if not hmac.compare_digest(access, self.server.authorization):
                raise ApiError(401, "Проверьте токен в настройках Obsidian.")
            url = urlsplit(self.path)
            query = parse_qs(url.query, max_num_fields=4)
            bridge = self.server.bridge
            data = self.read_body() if method == "POST" and url.path in ("/v1/answer", "/v1/resolve") else None
            with bridge.lock:
                match method, url.path:
                    case "GET", "/v1/status":
                        result = bridge.status()
                    case "GET", "/v1/decks":
                        result = bridge.decks()
                    case "GET", "/v1/next":
                        count = query.get("count", ["1"])[0]
                        result = bridge.next_card(
                            query.get("deck", [""])[0],
                            10 if count == "10" else 1,
                        )
                    case "POST", "/v1/answer":
                        result = bridge.answer(data)
                    case "POST", "/v1/resolve":
                        result = bridge.resolve(data)
                    case "POST", "/v1/sync":
                        result = bridge.sync()
                    case "GET", "/v1/media":
                        mime, media = bridge.media(query.get("name", [""])[0])
                        result = None
                    case _:
                        raise ApiError(404, "Маршрут не найден.")
            if result is None:
                self.send_content(200, mime, media)
            else:
                self.send_json(200, result)
        except ApiError as exc:
            self.send_json(exc.status, {"error": str(exc), "code": exc.code})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except Exception as exc:
            LOG.error("Request failed (%s)", type(exc).__name__)
            self.send_json(500, {"error": "Ошибка сервиса Anki.", "code": "internal"})

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")


def login():
    if not sys.stdin.isatty():
        sys.exit("Выполните login в интерактивной консоли.")
    try:
        endpoint = sync_endpoint()
    except ValueError as exc:
        sys.exit(str(exc))
    username = input("Логин на сервере Anki: ").strip()
    if not username:
        sys.exit("Введите логин на сервере Anki.")
    path = DATA / "auth.json"
    if path.exists():
        record = json.loads(path.read_text())
        if record.get("endpoint") != endpoint or record["account"].casefold() != username.casefold():
            sys.exit("Для другого сервера или аккаунта используйте отдельный том.")
    password = getpass("Пароль сервера Anki: ")
    with tempfile.TemporaryDirectory() as directory:
        col = Collection(str(Path(directory) / "login.anki2"))
        try:
            auth = col.sync_login(username, password, endpoint=endpoint)
        except Exception as exc:
            sys.exit(f"Вход не удался ({type(exc).__name__}).")
        finally:
            col.close()
    write_private(path, json.dumps({
        "account": username, "endpoint": endpoint,
        "auth": base64.b64encode(auth.SerializeToString()).decode(),
    }).encode())
    print("Вход выполнен. Теперь запустите синхронизацию в Obsidian.")


def auto_sync(bridge, stop):
    while not stop.wait(SYNC_INTERVAL):
        with bridge.lock:
            if bridge.initialized and bridge.dirty and bridge.sync_state != "conflict":
                try:
                    bridge.sync()
                except ApiError:
                    pass  # Keep the pending synchronization for the next attempt.


def serve():
    token = os.environ.get("BRIDGE_TOKEN", "")
    if not TOKEN_PATTERN.fullmatch(token):
        sys.exit("BRIDGE_TOKEN должен содержать 32–128 символов A–Z, a–z, 0–9, _ или -.")
    with (DATA / "bridge.lock").open("a") as lockfile:
        try:
            fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("Коллекция уже открыта другим экземпляром сервиса.")
        bridge = Bridge()
        stop = threading.Event()
        worker = threading.Thread(target=auto_sync, args=(bridge, stop), daemon=True)
        try:
            with ThreadingHTTPServer(("0.0.0.0", 8769), Handler) as server:
                server.authorization = f"Bearer {token}".encode()
                server.bridge = bridge
                worker.start()
                signal.signal(signal.SIGTERM, lambda *_: threading.Thread(
                    target=server.shutdown, daemon=True
                ).start())
                LOG.info("Anki bridge listening on port 8769")
                server.serve_forever()
        finally:
            stop.set()
            if worker.is_alive():
                worker.join()
            bridge.col.close()


if __name__ == "__main__":
    os.umask(0o077)
    DATA.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(level=logging.INFO)
    if sys.argv[1:] == ["login"]:
        login()
    elif not sys.argv[1:]:
        serve()
    else:
        sys.exit("Usage: python bridge.py [login]")
