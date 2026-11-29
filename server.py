#!/usr/bin/env python3
"""Wi-Fi Transfer - partage de fichiers / textes / liens entre PC et smartphone
sur le réseau local. Aucune dépendance : Python 3.8+ suffit.

- Le PC (accès depuis localhost) est administrateur.
- Tout autre appareil doit faire une demande d'accès, que le PC accepte ou refuse.
"""
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("WT_PORT", "8765"))
BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
DATA_FILE = BASE / "data.json"
CONFIG_FILE = BASE / "config.json"


def downloads_dir():
    """Dossier « Téléchargements » réel de l'utilisateur (même s'il a été déplacé, ex : sur D:)."""
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes

            class GUID(ctypes.Structure):
                _fields_ = [("a", wintypes.DWORD), ("b", wintypes.WORD), ("c", wintypes.WORD), ("d", ctypes.c_ubyte * 8)]

            # FOLDERID_Downloads {374DE290-123F-4565-9164-39C4925E467B}
            fid = GUID(0x374DE290, 0x123F, 0x4565, (ctypes.c_ubyte * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
            out = ctypes.c_wchar_p()
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(fid), 0, None, ctypes.byref(out)) == 0:
                path = out.value
                ctypes.windll.ole32.CoTaskMemFree(out)
                return Path(path)
        except Exception:
            pass
    return Path.home() / "Downloads"


def load_config():
    try:
        return json.loads(CONFIG_FILE.read_text("utf-8"))
    except Exception:
        return {}


def save_config(cfg):
    CONFIG_FILE.write_text(json.dumps(cfg, ensure_ascii=False, indent=1), "utf-8")


# Priorité : variable WT_DIR > dossier choisi dans l'appli > Téléchargements
RECV = Path(os.environ.get("WT_DIR") or load_config().get("folder") or downloads_dir()).resolve()


def set_recv(path):
    global RECV
    p = Path(path).resolve()
    p.mkdir(parents=True, exist_ok=True)
    probe = p / ".wt_test"
    probe.write_bytes(b"")  # vérifie qu'on peut écrire dedans
    probe.unlink()
    RECV = p
    cfg = load_config()
    cfg["folder"] = str(p)
    save_config(cfg)
    print(f"  [*] Dossier de réception : {p}")


def item_path(item):
    return Path(item["path"]) if item.get("path") else RECV / item.get("file", "")


_dialog_lock = threading.Lock()


def pick_folder(initial):
    """Ouvre la boîte de dialogue Windows « choisir un dossier » sur le PC (processus séparé pour Tk)."""
    code = (
        "import sys, tkinter as tk\n"
        "from tkinter import filedialog\n"
        "r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True)\n"
        "p = filedialog.askdirectory(initialdir=sys.argv[1], title='Dossier de réception Wi-Fi Transfer', mustexist=False)\n"
        "sys.stdout.buffer.write((p or '').encode('utf-8'))\n"
    )
    if not _dialog_lock.acquire(blocking=False):
        return None
    try:
        r = subprocess.run([sys.executable, "-c", code, str(initial)], capture_output=True, timeout=600)
        return r.stdout.decode("utf-8").strip() or None
    finally:
        _dialog_lock.release()

MAX_UPLOAD = 8 * 1024 ** 3      # 8 Go par fichier
MAX_TEXT = 200_000              # caractères
MAX_ITEMS = 500                 # éléments gardés dans le fil
MAX_PENDING = 5                 # demandes d'accès simultanées
PENDING_TTL = 600               # une demande expire après 10 min
COOKIE = "wt_token"
PC_ID = "pc"
HOSTNAME = socket.gethostname().lower()
WIN_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}


def now():
    return int(time.time())


# --------------------------------------------------------------------------- état

class Store:
    def __init__(self):
        self.cond = threading.Condition()   # RLock : ré-entrant
        self.version = 1
        self.devices = {}                   # token -> appareil
        self.items = []
        self.seq = 0
        self._load()

    def _load(self):
        try:
            data = json.loads(DATA_FILE.read_text("utf-8"))
        except FileNotFoundError:
            return
        except Exception as e:  # fichier corrompu : on repart de zéro sans planter
            print(f"  ! data.json illisible, ignoré ({e})")
            return
        for d in data.get("devices", []):
            if d.get("status") == "approved" and d.get("token"):
                self.devices[d["token"]] = d
        self.items = data.get("items", [])
        self.seq = data.get("seq", max((i["id"] for i in self.items), default=0))

    def _save(self):
        data = {
            "devices": [d for d in self.devices.values() if d["status"] == "approved"],
            "items": self.items,
            "seq": self.seq,
        }
        tmp = DATA_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), "utf-8")
        os.replace(tmp, DATA_FILE)

    def changed(self):
        with self.cond:
            self.version += 1
            self._save()
            self.cond.notify_all()

    def device_by_id(self, dev_id):
        return next((d for d in self.devices.values() if d["id"] == dev_id), None)

    def add_item(self, item):
        with self.cond:
            self.seq += 1
            item["id"] = self.seq
            item["ts"] = now()
            self.items.append(item)
            del self.items[:-MAX_ITEMS]
            self.changed()
            return item

    def purge_pending(self):
        limit = now() - PENDING_TTL
        for tok in [t for t, d in self.devices.items() if d["status"] == "pending" and d["created"] < limit]:
            del self.devices[tok]


STORE = Store()


# --------------------------------------------------------------------------- utilitaires

_ip_cache = {"t": 0, "ips": []}


def lan_ips():
    if time.time() - _ip_cache["t"] < 30:
        return _ip_cache["ips"]
    found = []
    try:  # adresse de l'interface qui sort vers le réseau (aucun paquet envoyé)
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        found.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            found.append(info[4][0])
    except OSError:
        pass
    ips = []
    for ip in found:
        a = ipaddress.ip_address(ip)
        if a.is_private and not a.is_loopback and not a.is_link_local and ip not in ips:
            ips.append(ip)
    _ip_cache.update(t=time.time(), ips=ips)
    return ips


def safe_name(name):
    name = name.replace("\\", "/").split("/")[-1]
    name = re.sub(r'[\x00-\x1f<>:"|?*]', "_", name).strip(" .")
    stem, ext = os.path.splitext(name)
    if stem.lower() in WIN_RESERVED:
        stem = "_" + stem
    if len(stem) > 140:
        stem = stem[:140]
    ext = ext[:20]
    if not stem:
        stem = "fichier_" + time.strftime("%Y%m%d_%H%M%S")
    return stem + ext


def reserve_path(name):
    """Crée le fichier de façon exclusive pour éviter les collisions (ex : 'image.jpg' sur iPhone)."""
    stem, ext = os.path.splitext(name)
    for i in range(1, 10_000):
        cand = RECV / (name if i == 1 else f"{stem} ({i}){ext}")
        try:
            with open(cand, "xb"):
                return cand
        except FileExistsError:
            continue
    raise RuntimeError("impossible de trouver un nom libre")


def reveal(path):
    if sys.platform == "win32":
        if path.is_dir():
            os.startfile(path)  # noqa
        else:
            subprocess.Popen(["explorer", "/select,", str(path)])
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(path)] if path.is_file() else ["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path if path.is_dir() else path.parent)])


# --------------------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "WifiTransfer/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # console silencieuse ; les événements importants sont affichés à part

    # --- identité ---------------------------------------------------------
    @property
    def ip(self):
        return self.client_address[0]

    def is_admin(self):
        try:
            return ipaddress.ip_address(self.ip).is_loopback
        except ValueError:
            return False

    def host_ok(self):
        """Bloque le DNS rebinding : on n'accepte qu'une IP, localhost ou le nom du PC."""
        host = (self.headers.get("Host") or "").strip().lower()
        h = host[1:].split("]")[0] if host.startswith("[") else host.rsplit(":", 1)[0]
        if h in ("localhost", HOSTNAME, HOSTNAME + ".local", HOSTNAME + ".lan"):
            return True
        try:
            ipaddress.ip_address(h)
            return True
        except ValueError:
            return False

    def token(self):
        c = cookies.SimpleCookie()
        try:
            c.load(self.headers.get("Cookie", ""))
        except cookies.CookieError:
            return None
        m = c.get(COOKIE)
        return m.value if m else None

    def who(self):
        if self.is_admin():
            return "admin", None
        t = self.token()
        d = STORE.devices.get(t) if t else None
        return (d["status"] if d else "new"), d

    def authorized(self):
        role, dev = self.who()
        return role in ("admin", "approved"), dev

    # --- réponses -----------------------------------------------------------
    def common_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")

    def send_json(self, obj, status=200, extra=()):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.common_headers()
        for k, v in extra:
            self.send_header(k, v)
        if status >= 400:  # le corps de la requête n'a peut-être pas été lu
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)

    def err(self, status, msg):
        self.send_json({"error": msg}, status)

    def read_json(self, limit=MAX_TEXT * 4 + 1024):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("requête trop grosse")
        raw = self.rfile.read(n) if n else b""
        data = json.loads(raw or b"{}")
        if not isinstance(data, dict):
            raise ValueError("format invalide")
        return data

    def static(self, name):
        p = STATIC / name
        if not p.is_file():
            return self.err(404, "Introuvable")
        body = p.read_bytes()
        mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
        if mime.startswith("text/") or mime.endswith("javascript"):
            mime += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; "
            "img-src 'self' data: blob:; style-src 'self'; connect-src 'self'; frame-ancestors 'none'",
        )
        self.common_headers()
        self.end_headers()
        self.wfile.write(body)

    # --- routage ------------------------------------------------------------
    def do_GET(self):
        try:
            self._get()
        except (ConnectionError, TimeoutError):
            pass

    def do_POST(self):
        try:
            self._post()
        except (ConnectionError, TimeoutError):
            pass
        except (ValueError, json.JSONDecodeError) as e:
            self.err(400, str(e))

    def _get(self):
        if not self.host_ok():
            return self.err(403, "Hôte refusé")
        url = urllib.parse.urlsplit(self.path)
        q = urllib.parse.parse_qs(url.query)
        path = url.path
        if path in ("/", "/index.html"):
            return self.static("index.html")
        if path in ("/app.js", "/style.css", "/favicon.svg"):
            return self.static(path[1:])
        if path == "/api/state":
            return self.api_state(q)
        if path.startswith("/f/"):
            return self.serve_file(path[3:], q)
        self.err(404, "Introuvable")

    def _post(self):
        if not self.host_ok():
            return self.err(403, "Hôte refusé")
        # En-tête personnalisé => une page web tierce ne peut pas forger la requête (CSRF)
        if self.headers.get("X-WT") != "1":
            return self.err(403, "Requête refusée")
        path = urllib.parse.urlsplit(self.path).path

        if path == "/api/request":
            return self.api_request()

        if path.startswith("/api/admin/"):
            if not self.is_admin():
                return self.err(403, "Réservé au PC")
            return self.api_admin(path[len("/api/admin/"):])

        ok, dev = self.authorized()
        if not ok:
            return self.err(403, "Accès non autorisé")
        if path == "/api/upload":
            return self.api_upload(dev)
        if path == "/api/text":
            return self.api_text(dev)
        if path == "/api/delete":
            return self.api_delete()
        self.err(404, "Introuvable")

    # --- API ----------------------------------------------------------------
    def api_state(self, q):
        try:
            v = int(q.get("v", ["0"])[0])
        except ValueError:
            v = 0
        with STORE.cond:
            # long polling : on attend un changement (max 25 s) => réception instantanée
            STORE.cond.wait_for(lambda: STORE.version != v, timeout=25)
            role, dev = self.who()
            out = {"v": STORE.version, "role": role}
            if dev:
                dev["seen"] = now()
                dev["ip"] = self.ip
                out["me"] = {"id": dev["id"], "name": dev["name"], "code": dev["code"]}
            if role == "admin":
                out["me"] = {"id": PC_ID, "name": "PC"}
                STORE.purge_pending()
                out["admin"] = {
                    "pending": [
                        {k: d[k] for k in ("id", "name", "code", "ip", "ua", "created")}
                        for d in STORE.devices.values() if d["status"] == "pending"
                    ],
                    "devices": [
                        {k: d[k] for k in ("id", "name", "ip", "created", "seen")}
                        for d in STORE.devices.values() if d["status"] == "approved"
                    ],
                    "urls": [f"http://{ip}:{PORT}" for ip in lan_ips()],
                    "folder": str(RECV),
                    "folder_default": RECV == downloads_dir().resolve(),
                    "folder_locked": bool(os.environ.get("WT_DIR")),
                    "now": now(),
                }
            if role in ("admin", "approved"):
                out["items"] = STORE.items
        self.send_json(out)

    def api_request(self):
        if self.is_admin():
            return self.err(400, "Le PC n'a pas besoin de demander l'accès")
        body = self.read_json(4096)
        name = re.sub(r"\s+", " ", str(body.get("name", ""))).strip()[:40] or "Appareil"
        role, dev = self.who()
        with STORE.cond:
            if dev and dev["status"] in ("pending", "approved"):
                return self.send_json({"ok": True})
            STORE.purge_pending()
            if sum(d["status"] == "pending" for d in STORE.devices.values()) >= MAX_PENDING:
                return self.err(429, "Trop de demandes en attente, réessaie dans quelques minutes.")
            if dev:
                STORE.devices.pop(dev["token"], None)
            token = secrets.token_urlsafe(32)
            d = {
                "id": secrets.token_hex(6),
                "token": token,
                "name": name,
                "ua": (self.headers.get("User-Agent") or "")[:200],
                "ip": self.ip,
                "status": "pending",
                "code": f"{secrets.randbelow(10000):04d}",
                "created": now(),
                "seen": now(),
            }
            STORE.devices[token] = d
            STORE.changed()
        print(f"  [?] Demande d'accès : « {name} » ({self.ip}) - code {d['code']}  -> à valider sur la page du PC")
        self.send_json(
            {"ok": True},
            extra=[("Set-Cookie", f"{COOKIE}={token}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict")],
        )

    def api_admin(self, action):
        body = self.read_json(4096)
        with STORE.cond:
            if action in ("approve", "deny", "revoke"):
                d = STORE.device_by_id(str(body.get("id", "")))
                if not d:
                    return self.err(404, "Appareil introuvable")
                if action == "approve" and d["status"] == "pending":
                    d["status"] = "approved"
                    print(f"  [+] Accès accordé : « {d['name']} » ({d['ip']})")
                elif action == "deny" and d["status"] == "pending":
                    d["status"] = "denied"
                    print(f"  [-] Accès refusé : « {d['name']} » ({d['ip']})")
                elif action == "revoke" and d["status"] == "approved":
                    d["status"] = "revoked"
                    print(f"  [-] Accès retiré : « {d['name']} »")
                STORE.changed()
                return self.send_json({"ok": True})
        if action == "open-folder":
            RECV.mkdir(parents=True, exist_ok=True)
            reveal(RECV)
            return self.send_json({"ok": True})
        if action in ("choose-folder", "reset-folder"):
            if action == "reset-folder":
                chosen = str(downloads_dir())
            else:
                chosen = pick_folder(RECV)
                if not chosen:
                    return self.send_json({"ok": False})
            try:
                set_recv(chosen)
            except OSError as e:
                return self.err(400, f"Impossible d'écrire dans ce dossier ({e.strerror or e})")
            STORE.changed()
            return self.send_json({"ok": True})
        if action == "reveal":
            item = next((i for i in STORE.items if i["id"] == body.get("id") and i["type"] == "file"), None)
            p = item_path(item) if item else None
            if not p or not p.is_file():
                return self.err(404, "Fichier introuvable sur le PC")
            reveal(p)
            return self.send_json({"ok": True})
        self.err(404, "Action inconnue")

    def sender(self, dev, batch=None):
        s = {"from_id": dev["id"], "from_name": dev["name"]} if dev else {"from_id": PC_ID, "from_name": "PC"}
        batch = str(batch or "")
        if re.fullmatch(r"[a-z0-9]{1,32}", batch):
            s["batch"] = batch  # éléments envoyés ensemble => un seul message
        return s

    def api_text(self, dev):
        body = self.read_json()
        text = str(body.get("text", "")).strip()
        if not text:
            return self.err(400, "Texte vide")
        if len(text) > MAX_TEXT:
            return self.err(413, "Texte trop long")
        item = STORE.add_item({"type": "text", "text": text, **self.sender(dev, body.get("batch"))})
        self.send_json({"ok": True, "id": item["id"]})

    def api_delete(self):
        body = self.read_json(16384)
        ids = body.get("ids") if isinstance(body.get("ids"), list) else [body.get("id")]
        ids = {i for i in ids if isinstance(i, int)}
        with STORE.cond:
            before = len(STORE.items)
            STORE.items = [i for i in STORE.items if i["id"] not in ids]
            if len(STORE.items) != before:
                STORE.changed()
        self.send_json({"ok": True})

    def api_upload(self, dev):
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.err(411, "Taille manquante")
        if size < 0 or size > MAX_UPLOAD:
            return self.err(413, "Fichier trop gros (max 8 Go)")
        name = safe_name(urllib.parse.unquote(self.headers.get("X-Filename", "")))
        mime = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if not mime or mime == "application/octet-stream":
            mime = mimetypes.guess_type(name)[0] or "application/octet-stream"

        RECV.mkdir(parents=True, exist_ok=True)
        target = reserve_path(name)
        part = target.with_name(target.name + ".part")
        try:
            remaining = size
            with open(part, "wb") as f:
                while remaining:
                    chunk = self.rfile.read(min(1 << 20, remaining))
                    if not chunk:
                        raise ConnectionError("envoi interrompu")
                    f.write(chunk)
                    remaining -= len(chunk)
            os.replace(part, target)
            # garde la date d'origine de la photo (tri par date dans l'explorateur)
            try:
                mtime = int(self.headers.get("X-Last-Modified", "")) / 1000
                if 946684800 < mtime < time.time() + 86400:
                    os.utime(target, (mtime, mtime))
            except (ValueError, OSError):
                pass
        except BaseException:
            for p in (part, target):
                try:
                    p.unlink()
                except OSError:
                    pass
            raise
        who = dev["name"] if dev else "PC"
        print(f"  [>] {target.name} ({size / 1e6:.1f} Mo) reçu de « {who} »")
        item = STORE.add_item({
            "type": "file", "name": target.name, "path": str(target),
            "size": size, "mime": mime, **self.sender(dev, self.headers.get("X-Batch")),
        })
        self.send_json({"ok": True, "id": item["id"]})

    def serve_file(self, sid, q):
        ok, _ = self.authorized()
        if not ok:
            return self.err(403, "Accès non autorisé")
        try:
            iid = int(sid)
        except ValueError:
            return self.err(404, "Introuvable")
        item = next((i for i in STORE.items if i["id"] == iid and i["type"] == "file"), None)
        if not item:
            return self.err(404, "Introuvable")
        p = item_path(item)
        if not p.is_file():
            return self.err(410, "Ce fichier n'existe plus sur le PC (déplacé ou supprimé)")
        mime = item.get("mime") or "application/octet-stream"
        # affichage direct uniquement pour images / vidéos / sons (jamais SVG/HTML => pas de script exécuté)
        inline = bool(q.get("inline")) and (
            (mime.startswith("image/") and mime != "image/svg+xml")
            or mime.startswith("video/") or mime.startswith("audio/")
        )
        name = item["name"]
        ascii_name = re.sub(r'[^\x20-\x7e]|["\\]', "_", name)
        disp = f"{'inline' if inline else 'attachment'}; filename=\"{ascii_name}\"; filename*=UTF-8''{urllib.parse.quote(name)}"

        # Requêtes partielles (Range) : indispensables pour lire/avancer dans une vidéo, surtout sur iPhone
        size = p.stat().st_size
        start, end, status = 0, size - 1, 200
        m = re.fullmatch(r"bytes=(\d*)-(\d*)", (self.headers.get("Range") or "").strip())
        if m and size and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = min(int(m.group(2)), size - 1) if m.group(2) else size - 1
            else:  # « bytes=-500 » : les 500 derniers octets
                start = max(0, size - int(m.group(2)))
            if start > end or start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status = 206
        length = end - start + 1 if size else 0

        self.send_response(status)
        self.send_header("Content-Type", mime if inline else "application/octet-stream")
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Disposition", disp)
        self.send_header("Cache-Control", "private, max-age=86400")
        self.common_headers()
        self.end_headers()
        with open(p, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining:
                chunk = f.read(min(1 << 20, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)


# --------------------------------------------------------------------------- main

def main():
    RECV.mkdir(parents=True, exist_ok=True)
    try:
        srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    except OSError as e:
        print(f"Impossible d'ouvrir le port {PORT} ({e}). Déjà lancé ? Sinon : set WT_PORT=8766")
        sys.exit(1)
    srv.daemon_threads = True

    print("\n  Wi-Fi Transfer est lancé\n")
    print(f"  Sur ce PC      : http://localhost:{PORT}")
    for ip in lan_ips():
        print(f"  Sur le tél.    : http://{ip}:{PORT}")
    print(f"  Fichiers reçus : {RECV}")
    print("\n  Ctrl+C pour arrêter.\n")

    if "--no-browser" not in sys.argv:
        threading.Timer(0.8, lambda: webbrowser.open(f"http://localhost:{PORT}")).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n  Arrêt.")


if __name__ == "__main__":
    main()
