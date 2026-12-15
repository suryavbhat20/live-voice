"""Runs listener.py's whole loop on a sound file instead of the microphone, one scenario per process.
Usage: test_listener_loop.py <folder of listener.py> <wav> <scenario> [fake server port]"""
import http.server
import json
import os
import sys
import threading
import time
import wave

import numpy as np

sys.path.insert(0, sys.argv[1])
import listener  # noqa: E402

scenario = sys.argv[3]
with wave.open(sys.argv[2]) as clip:
    rate, pcm = clip.getframerate(), np.frombuffer(clip.readframes(clip.getnframes()), dtype=np.int16).astype(np.float32)
pcm = np.interp(np.arange(0, len(pcm), rate / 16000), np.arange(len(pcm)), pcm)
speech_rms = float(np.sqrt(np.mean(pcm[np.abs(pcm) > 200] ** 2)))
target = 150.0 if scenario == "quiet" else 1500.0      # the person from across the room / close to the laptop
pcm = pcm * (target / speech_rms)
audio = np.concatenate([np.zeros(8000), pcm, np.zeros(16000 * 3)]).clip(-32000, 32000).astype(np.int16)

seen = {"posts": 0}


class Fake(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        seen["posts"] += 1
        self.rfile.read(int(self.headers["Content-Length"]))
        bad = scenario == "cloud-refused"
        reply = b'{"error": {"message": "bad key"}}' if bad else b'{"text": "words from the hosted model"}'
        self.send_response(401 if bad else 200)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


for name in ("LIVE_VOICE_STT_URL", "LIVE_VOICE_STT_KEY", "LIVE_VOICE_STT_MODEL"):
    os.environ.pop(name, None)
if scenario in ("cloud", "cloud-refused"):
    server = http.server.HTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    os.environ["LIVE_VOICE_STT_URL"] = f"http://127.0.0.1:{server.server_port}/openai/deployments/gpt-4o-transcribe/audio/transcriptions?api-version=1"
    os.environ["LIVE_VOICE_STT_KEY"] = "test-key"
if scenario == "gpu-lost":
    # The card works at load (the warm-up turn), then fails on the person's first words.
    real_words, calls = listener.local_words, []

    def flaky(model, loud):
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("CUDA failed with error out of memory")
        return real_words(model, loud)

    listener.local_words = flaky
if scenario == "no-words":
    listener.voice_of = lambda audio: None       # the voice gate finds no voice in the turn

lines = []
listener.emit = lambda obj: lines.append(obj)


class FileStream:
    """Stands in for the microphone: feeds the file's frames, four times faster than real time."""

    def __init__(self, samplerate, blocksize, channels, dtype, callback):
        self.callback = callback

    def start(self):
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        for at in range(0, len(audio) - 480, 480):
            self.callback(audio[at:at + 480].tobytes(), 480, None, None)
            time.sleep(0.0075)


listener.sd.RawInputStream = FileStream
sys.argv = ["listener.py", "--model", "base.en", "--stt", "cloud" if scenario.startswith("cloud") or scenario == "cloud-unset" else "local"]
threading.Thread(target=listener.main, daemon=True).start()
deadline = time.time() + 60
while time.time() < deadline and not any(line.get("type") == "text" for line in lines):
    time.sleep(0.05)
time.sleep(0.3)
kinds = [line["type"] for line in lines if line["type"] != "mic"]
text = next((line["text"] for line in lines if line["type"] == "text"), None)
errors = [line["text"] for line in lines if line["type"] == "error"]
ready = next((line for line in lines if line["type"] == "ready"), {})
print(json.dumps({"scenario": scenario, "device": ready.get("device"), "kinds": kinds, "text": text, "errors": errors, "posts": seen["posts"],
                  "hearing_shown": any(l["type"] == "mic" and l.get("state") == "hearing" for l in lines)}), flush=True)
os._exit(0)
