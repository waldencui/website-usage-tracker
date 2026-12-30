"""Collect one Firefox dashboard snapshot and update just the daily wiki report."""
import argparse
import fcntl
import json
import os
import re
import secrets
import subprocess
import tempfile
import time
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event

HERE = Path(__file__).resolve().parent
CAPTURE_HOUR = 22
CONFIG = Path.home() / ".config/website-usage-tracker/sites.json"
WIKI = Path.home() / "personal-wiki"
BEGIN = "<!-- website-usage-tracker:start -->"
END = "<!-- website-usage-tracker:end -->"


def collect(day, manual=False):
    page = (HERE / "dashboard.html").read_text().replace("__DAY__", day).encode()
    route = "/website-usage/" + secrets.token_urlsafe(32)
    done = Event()
    result = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log the one-time URL.

        def do_GET(self):
            if self.path != route or self.headers.get("Host") != host:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy",
                             "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                             "connect-src 'self'; img-src data:; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(page)

        def do_POST(self):
            if (self.path != route or self.headers.get("Host") != host
                    or self.headers.get("Origin") != origin
                    or self.headers.get("Content-Type") != "application/json"):
                return self.send_error(403)
            length = self.headers.get("Content-Length", "")
            if not length.isdigit() or not 0 < int(length) <= 16384:
                return self.send_error(400)
            self.connection.settimeout(5)
            result.append(self.rfile.read(int(length)))
            self.send_response(204)
            self.end_headers()
            done.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.timeout = 0.25
        host = f"127.0.0.1:{server.server_port}"
        origin = f"http://{host}"
        url = origin + route
        if manual:
            print(url, flush=True)
        else:
            subprocess.run(["/usr/bin/open", "-g", "-a", "Firefox", url], check=True, timeout=15)
        deadline = time.monotonic() + 90
        while not done.is_set():
            if time.monotonic() >= deadline:
                raise TimeoutError("No dashboard response. Check Firefox, Greasemonkey and the selected day.")
            server.handle_request()
    return json.loads(result[0])


def duration(ms):
    if type(ms) is not int or ms < 0:
        raise ValueError("Invalid duration")
    minutes, seconds = divmod((ms + 500) // 1000, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours}h {minutes}m {seconds}s"
    if minutes:
        return f"{minutes}m {seconds}s"
    return f"{seconds}s"


def report(snapshot, day, labels, captured):
    if (not isinstance(labels, list) or not labels or len(set(labels)) != len(labels)
            or any(not re.fullmatch(r"[\w .()-]{1,80}", label) for label in labels)):
        raise ValueError("Check tracked site labels in sites.json")
    if snapshot.get("version") != 2 or snapshot["day"] != day:
        raise ValueError("Dashboard date mismatch")
    rows = {}
    for row in snapshot["sites"]:
        label = row["site"]
        if label not in labels or label in rows:
            raise ValueError("Dashboard labels changed. Check sites.json")
        count = row["sessions"]
        if type(count) is not int or count < 1:
            raise ValueError("Invalid session count")
        rows[label] = (count, duration(row["activeMs"]))
    total = sum(count for count, _ in rows.values())
    if snapshot["sessions"] != total:
        raise ValueError("Dashboard session totals disagree")
    if set(snapshot["labels"]) != set(labels):
        raise ValueError("Tracked labels in Firefox and sites.json differ")
    # Different sites may overlap. Use the tracker's union, never sum rendered rows.
    combined = duration(snapshot["activeMs"])
    times = [row["activeMs"] for row in snapshot["sites"]]
    if not max(times, default=0) <= snapshot["activeMs"] <= sum(times):
        raise ValueError("Impossible combined duration")
    lines = ["## Website usage", "", f"Firefox · {day} · captured {captured}", "",
             "| Site | Sessions | Active time |", "| --- | ---: | ---: |"]
    for label in labels:
        count, active = rows.get(label, (0, "0s"))
        lines.append(f"| {label} | {count} | {active} |")
    lines.append(f'| **Total** | **{total}** | **{combined}** |')
    if snapshot.get("hasLegacy"):
        lines.extend(["", "Includes older usage recorded before overlap detection was available."])
    return "\n".join(lines)


def daily_path(wiki, day):
    path = wiki / "daily" / day[:4] / day[5:7] / f"{day}.md"
    if not path.resolve().is_relative_to(wiki.resolve()) or path.is_symlink():
        raise ValueError("Unexpected wiki path")
    return path


def recorded(path, day):
    """Reuse the nightly snapshot when the chat and local timer run separately."""
    if not path.exists():
        return None
    text = path.read_text()
    if text.count(BEGIN) != 1 or text.count(END) != 1:
        return None
    block, end, _ = text.partition(BEGIN)[2].partition(END)
    block = block.strip()
    prefix = f"## Website usage\n\nFirefox · {day} · captured "
    if end and block.startswith(prefix):
        stamp = block[len(prefix):]
        if re.match(r"\d{4}-\d{2}-\d{2} ", stamp):
            return block
        if re.match(r"\d{2}:", stamp) and CAPTURE_HOUR <= int(stamp[:2]) < 24:
            return block
    return None


def save(wiki, day, summary):
    path = daily_path(wiki, day)
    original = path.read_bytes() if path.exists() else None
    if original is None:
        text = (wiki / "templates/daily.md").read_text().replace("YYYY-MM-DD", day)
        offset = datetime.now().astimezone().isoformat()[-6:]
        text = text.replace('timezone: ""', f'timezone: UTC{offset}')
    else:
        text = original.decode()
    block = f"{BEGIN}\n{summary}\n{END}"
    if BEGIN not in text and END not in text:
        text += ("\n" if text.endswith("\n") else "\n\n") + block + "\n"
    elif text.count(BEGIN) == text.count(END) == 1 and text.index(BEGIN) < text.index(END):
        text = text.partition(BEGIN)[0] + block + text.partition(END)[2]
    else:
        raise ValueError("Check the website usage markers in the daily log")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(text.encode())
    tmp = Path(out.name)
    try:
        if (path.read_bytes() if path.exists() else None) != original:
            raise RuntimeError("Daily log changed during collection. Retry.")
        if original is not None:
            tmp.chmod(path.stat().st_mode & 0o777)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)
    return path


def run(args, labels):
    now = datetime.now().astimezone()
    day = (now - timedelta(hours=CAPTURE_HOUR) if args.scheduled else now).date().isoformat()
    if args.scheduled:
        path = daily_path(WIKI, day)
        existing = recorded(path, day)
        if existing:
            print(path)
            print(existing)
            return
    data = collect(day, args.manual)
    captured = datetime.now().astimezone()
    stamp = captured.strftime("%H:%M %Z" if captured.date().isoformat() == day else "%Y-%m-%d %H:%M %Z")
    summary = report(data, day, labels, stamp)
    if not args.preview:
        print(save(WIKI, day, summary))
    print(summary)


def wait_for_capture_time():
    # The desktop scheduler can start a few minutes before its nominal time.
    # Wait before taking the lock so the Mac's timer can collect on time.
    now = datetime.now().astimezone()
    cutoff = now.replace(hour=CAPTURE_HOUR, minute=0, second=0, microsecond=0)
    delay = (cutoff - now).total_seconds()
    if 0 < delay <= 600:
        time.sleep(delay)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manual", action="store_true", help="print the one-time URL instead of opening Firefox")
    parser.add_argument("--preview", action="store_true", help="leave the wiki unchanged")
    parser.add_argument("--scheduled", action="store_true", help=f"use the most recent {CAPTURE_HOUR}:00 local date")
    args = parser.parse_args()
    if args.scheduled:
        wait_for_capture_time()
    with CONFIG.open() as config:
        fcntl.flock(config, fcntl.LOCK_EX)
        run(args, json.load(config))


if __name__ == "__main__":
    main()
