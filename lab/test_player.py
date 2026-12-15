"""Checks the stay-open player against a pretend speech server that streams SILENCE, so nothing is heard.
Usage: test_player.py <python of the player's environment> <player.py>"""
import http.server
import json
import queue
import socketserver
import struct
import subprocess
import sys
import threading
import time
import urllib.parse

RATE = 24000


class FakeTts(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        form = urllib.parse.parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
        # The "text" carries the test's wishes: seconds of sound, speed over real time, wait before the first sound.
        want = dict(part.split("=") for part in form["text"][0].split(";"))
        if "fail" in want:
            self.send_response(500); self.send_header("Content-Length", "0"); self.end_headers()
            return
        secs, speed, delay = float(want.get("secs", 1)), float(want.get("speed", 2)), float(want.get("delay", 0.3))
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()

        def chunk(data):
            self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
            self.wfile.flush()

        try:
            # The header the real server sends: sizes it cannot know yet.
            chunk(b"RIFF" + struct.pack("<I", 0x77359424) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, RATE, RATE * 2, 2, 16) + b"data" + struct.pack("<I", 0x77359400))
            time.sleep(delay)
            piece = 0.08
            for _ in range(round(secs / piece)):
                chunk(bytes(int(RATE * piece) * 2))
                time.sleep(piece / speed)
            chunk(b"")
        except OSError:
            pass

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


server = Server(("127.0.0.1", 0), FakeTts)
threading.Thread(target=server.serve_forever, daemon=True).start()
results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}", flush=True)


class Player:
    def __init__(self, url):
        self.began = time.perf_counter()
        self.proc = subprocess.Popen([sys.argv[1], sys.argv[2], "--url", url], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        self.events = queue.Queue()
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.proc.stdout:
            self.events.put((time.perf_counter(), json.loads(line)))

    def send(self, **message):
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()
        return time.perf_counter()

    def wait(self, kind, ident=None, timeout=15):
        until = time.perf_counter() + timeout
        while time.perf_counter() < until:
            try:
                at, event = self.events.get(timeout=0.1)
            except queue.Empty:
                continue
            if event["type"] == kind and (ident is None or event.get("id") == ident):
                return at, event
        return None, None


p = Player(f"http://127.0.0.1:{server.server_port}/tts")
at, _ = p.wait("ready")
check("the player starts", at is not None, f"ready after {at - p.began:.2f} s" if at else "")

# 1. A sentence is played while it arrives.
t = p.send(fetch=1, text="secs=2;speed=2;delay=0.3"); p.send(play=1)
s, _ = p.wait("start", 1); e, ev = p.wait("end", 1)
check("a sentence asked for the moment the player is up still starts within a second", s is not None and s - t < 1.1, f"start after {s - t:.2f} s")
check("played to its end, in the sound's own length", ev == {"type": "end", "id": 1} and 1.85 < e - s < 2.35, f"start to end {e - s:.2f} s for 2.00 s")

# 2. A sentence fetched ahead starts at once.
p.send(fetch=2, text="secs=1;speed=4;delay=0.2"); time.sleep(1.0)
t = p.send(play=2); s, _ = p.wait("start", 2); e, ev = p.wait("end", 2)
check("a sentence fetched ahead starts at once", s is not None and s - t < 0.1, f"start after {(s - t) * 1000:.0f} ms, played {e - s:.2f} s for 1.00 s")

# 3. Two plays asked for in a row follow each other with no gap.
p.send(fetch=3, text="secs=1;speed=4;delay=0.1"); p.send(fetch=4, text="secs=1;speed=4;delay=0.1")
p.send(play=3); p.send(play=4)
e3, _ = p.wait("end", 3); s4, _ = p.wait("start", 4); e4, ev4 = p.wait("end", 4)
check("the next sentence follows without a gap", s4 is not None and s4 - e3 < 0.1 and "cut" not in ev4, f"gap {(s4 - e3) * 1000:.0f} ms")

# 4. Stop cuts the sound at once.
p.send(fetch=5, text="secs=4;speed=2;delay=0.1"); p.send(play=5); s, _ = p.wait("start", 5)
time.sleep(0.5); t = p.send(stop=True); e, ev = p.wait("end", 5)
check("stop cuts the playing sentence at once", ev == {"type": "end", "id": 5, "cut": True} and e - t < 0.15, f"cut after {(e - t) * 1000:.0f} ms")

# 4b. A sentence that was cut can be played again, from its start, with nothing fetched anew.
t = p.send(play=5); s, _ = p.wait("start", 5); e, ev = p.wait("end", 5)
check("a cut sentence is played again from its start, at once", ev == {"type": "end", "id": 5} and s - t < 0.1 and 3.8 < e - s < 4.4, f"start after {(s - t) * 1000:.0f} ms, played {e - s:.2f} s for 4.00 s")

# 5. A stop does not reach a sentence asked for after it.
p.send(stop=True); t = p.send(fetch=6, text="secs=1;speed=4;delay=0.1"); p.send(play=6); e, ev = p.wait("end", 6)
check("a stop leaves the next sentence alone", ev == {"type": "end", "id": 6} and e - t > 1.0, f"ran {e - t:.2f} s")

# 6. A play and a stop sent together: the stop wins.
p.send(fetch=7, text="secs=2;speed=2;delay=0.1"); p.send(play=7); t = p.send(stop=True); e, ev = p.wait("end", 7)
check("a stop right behind a play cuts it", ev is not None and ev.get("cut") is True and e - t < 0.3, f"{ev}")

# 7. Reset forgets what was fetched.
p.send(fetch=8, text="secs=1;speed=4;delay=0.1"); time.sleep(0.3); p.send(reset=True); p.send(play=8); e, ev = p.wait("end", 8)
check("reset forgets the sentences fetched", ev == {"type": "end", "id": 8, "cut": True}, f"{ev}")

# 8. A sentence the server refuses.
p.send(fetch=9, text="fail=1"); p.send(play=9); e, ev = p.wait("end", 9)
check("a sentence the server refuses ends with its error", ev is not None and "500" in ev.get("error", ""), f"{ev}")

# 9. A server slower than playback: still played whole.
p.send(fetch=10, text="secs=1.6;speed=0.8;delay=0.1"); p.send(play=10); s, _ = p.wait("start", 10); e, ev = p.wait("end", 10)
check("a server slower than real time is still played to its end", ev == {"type": "end", "id": 10} and e - s > 1.6, f"start to end {e - s:.2f} s for 1.60 s")

# 10. Still alive and sane after all that.
t = p.send(fetch=11, text="secs=0.5;speed=4;delay=0.1"); p.send(play=11); e, ev = p.wait("end", 11)
check("still plays after all of the above", ev == {"type": "end", "id": 11}, f"{e - t:.2f} s")
p.proc.stdin.close()
check("ends when its input closes", p.proc.wait(timeout=5) == 0, f"stderr {p.proc.stderr.read()[-200:]!r}")

# 10b. After a long quiet stretch the device is opened again while the sentence is fetched.
p2 = Player(f"http://127.0.0.1:{server.server_port}/tts"); p2.wait("ready"); time.sleep(1.5)
t = p2.send(fetch=1, text="secs=0.5;speed=4;delay=0.3"); p2.send(play=1); s, _ = p2.wait("start", 1)
check("first sound right behind the server's first sound (0.3 s here)", s is not None and s - t < 0.55, f"start after {s - t:.2f} s")
p2.proc.stdin.close(); p2.proc.wait(timeout=5)

# 11. No speech server at all.
server.shutdown(); server.server_close()
p = Player(f"http://127.0.0.1:{server.server_port}/tts"); p.wait("ready")
t = p.send(fetch=1, text="secs=1"); p.send(play=1); e, ev = p.wait("end", 1)
check("no speech server: the sentence ends with an error", ev is not None and "error" in ev, f"after {e - t:.2f} s: {str(ev)[:130]}")
p.proc.stdin.close(); p.proc.wait(timeout=5)
print(f"\n{sum(results)} of {len(results)} checks passed")
