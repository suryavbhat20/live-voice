"""Offline checks of listener.py: no microphone, no speakers.
Run with the listener's own Python: test_listener.py <folder of listener.py> <lab folder> [tts url]"""
import http.server
import json
import os
import sys
import threading
import urllib.request
import wave

import numpy as np

sys.path.insert(0, sys.argv[1])
import listener  # noqa: E402

LAB = sys.argv[2]
failed = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f"  [{detail}]" if detail else ""))
    if not ok:
        failed.append(name)


def rows(name):
    out = []
    for line in open(os.path.join(LAB, name)).read().split("\n")[1:]:
        cells = line.split(",")
        if len(cells) == 4 and cells[3] != "":
            out.append((float(cells[0]), float(cells[1]), int(cells[2]), int(cells[3])))
    return out


# 1. the loud-voice rule on the two recordings of 12-14
def fires(frames):
    """Fire times, with the gate renewed after 0.8 s of no loud speech, as a turn's end renews it."""
    gate, quiet, out = listener.LoudVoice(), 0, []
    for t, rms, speech, playing in frames:
        if gate.hears(bool(speech), rms):
            out.append((t, playing))
        quiet = 0 if (speech and rms >= listener.LOUD_RMS) else quiet + 1
        if gate.is_told and quiet >= 27:
            gate, quiet = listener.LoudVoice(), 0
    return out


talk, over = rows("mic_levels.csv"), rows("mic_levels_over.csv")
onset = next(t for t, rms, speech, playing in over if t - over[0][0] > 30 and playing and speech and rms >= 800)
alone = [r for r in over if r[0] < onset - 0.3]
seconds = (sum(r[3] for r in talk) + sum(r[3] for r in alone)) * 0.03
false_cuts = sum(1 for t, playing in fires(talk) + fires(alone) if playing)
check("Claude's own voice never trips the loud-voice rule", false_cuts == 0, f"{false_cuts} cuts in {seconds:.0f} s of Claude speaking alone")
first = next((t for t, _ in fires(over) if t >= onset - 0.1), None)
check("the person's voice over Claude's trips it at once", first is not None and first - onset < 0.2, "never" if first is None else f"{(first - onset) * 1000:.0f} ms after their first loud frame")
check("the person's own turns trip it too (harmless: nothing is playing)", any(not playing for _, playing in fires(talk)))

# 2. what a speech model invents from noise
check("a stock phrase is dropped", listener.clean("Thank you.") == "")
check("one word over and over is dropped", listener.clean("Okay. Okay. Okay. Okay. Okay.") == "")
check("a repeated phrase of real words is kept", listener.clean("Hold on. Hold on. Hold on.") == "Hold on. Hold on. Hold on.")
check("an ordinary sentence is kept", listener.clean("Okay, run the tests.") == "Okay, run the tests.")

# 3. the request a hosted model gets
seen = {}


class Fake(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        seen.update(path=self.path, headers={k.lower(): v for k, v in self.headers.items()}, body=self.rfile.read(int(self.headers["Content-Length"])))
        reply = b'{"error": {"message": "bad key"}}' if "refuse" in self.path else json.dumps({"text": " Turn off live mode. "}).encode()
        self.send_response(401 if "refuse" in self.path else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

    def log_message(self, *args):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_port}"
tone = (np.sin(np.arange(16000) * 0.05) * 0.5).astype(np.float32)
os.environ.pop("LIVE_VOICE_STT_MODEL", None)
text = listener.cloud_words(tone, f"{base}/openai/deployments/gpt-4o-transcribe-diarize/audio/transcriptions?api-version=2025-04-01-preview", "test-key")
body = seen["body"]
check("the words come back trimmed", text == "Turn off live mode.", repr(text))
check("the address keeps its deployment and api-version", seen["path"] == "/openai/deployments/gpt-4o-transcribe-diarize/audio/transcriptions?api-version=2025-04-01-preview")
check("the form names the deployment as the model", b'name="model"\r\n\r\ngpt-4o-transcribe-diarize\r\n' in body)
check("the diarize model gets its chunking field", b'name="chunking_strategy"\r\n\r\nauto\r\n' in body)
check("the form asks for English json", b'name="language"\r\n\r\nen\r\n' in body and b'name="response_format"\r\n\r\njson\r\n' in body)
start = body.index(b"RIFF")
check("the audio is a 16 kHz mono WAV of the whole turn", body[start + 8:start + 12] == b"WAVE" and len(body) - start > 32000, f"{len(body) - start} bytes")
check("a non-Azure address gets a bearer token", seen["headers"].get("authorization") == "Bearer test-key" and "api-key" not in seen["headers"])
listener.cloud_words(tone, f"{base}/v1/audio/transcriptions", "test-key")
check("an address with no deployment names gpt-4o-transcribe, with no chunking field", b'name="model"\r\n\r\ngpt-4o-transcribe\r\n' in seen["body"] and b"chunking_strategy" not in seen["body"])
os.environ["LIVE_VOICE_STT_MODEL"] = "my-model"
check("LIVE_VOICE_STT_MODEL wins", listener.cloud_model(f"{base}/openai/deployments/abc/audio/transcriptions") == "my-model")
os.environ.pop("LIVE_VOICE_STT_MODEL")
check("an Azure address gets the api-key header", listener.cloud_auth("https://x.openai.azure.com/openai/deployments/d/audio/transcriptions", "k") == {"api-key": "k"})
check("so does a cognitiveservices address", listener.cloud_auth("https://x.cognitiveservices.azure.com/openai/deployments/d/audio/transcriptions", "k") == {"api-key": "k"})
check("OpenAI's own address gets a bearer token", listener.cloud_auth("https://api.openai.com/v1/audio/transcriptions", "k") == {"Authorization": "Bearer k"})
try:
    listener.cloud_words(tone, f"{base}/refuse", "test-key")
    check("a refusal raises", False)
except RuntimeError as error:
    check("a refusal raises with the service's words and no key in them", "HTTP 401" in str(error) and "bad key" in str(error) and "test-key" not in str(error), str(error))
try:
    listener.cloud_words(tone, "http://example.com/v1/audio/transcriptions", "k")
    check("a plain http address is refused", False)
except RuntimeError as error:
    check("a plain http address is refused before anything is sent", "https" in str(error))
try:
    listener.cloud_words(tone, "file:///C:/Windows/win.ini", "k")
    check("a file address is refused", False)
except RuntimeError:
    check("a file address is refused", True)

# 4. local Whisper still hears, on a sentence Pocket TTS writes to a file (nothing is played)
if len(sys.argv) > 3:
    wav_path = os.path.join(LAB, "tts_check.wav")
    data = urllib.parse.urlencode({"text": "Please turn off live mode now."}).encode()
    with urllib.request.urlopen(urllib.request.Request(sys.argv[3], data=data), timeout=60) as response:
        open(wav_path, "wb").write(response.read())
    with wave.open(wav_path) as clip:
        rate, pcm = clip.getframerate(), np.frombuffer(clip.readframes(clip.getnframes()), dtype=np.int16)
    step = rate / 16000
    pcm16 = pcm[(np.arange(int(len(pcm) / step)) * step).astype(int)]
    loud = listener.voice_of(pcm16.tobytes())
    check("the voice gate passes a spoken sentence", loud is not None)
    model = listener.WhisperModel("base.en", device="cpu", compute_type="int8")
    heard = listener.clean(listener.local_words(model, loud)) if loud is not None else ""
    check("local Whisper hears it", "turn off" in heard.lower() and "mode" in heard.lower(), heard)
    check("the voice gate drops silence", listener.voice_of(np.zeros(16000, dtype=np.int16).tobytes()) is None)

print(f"\n{len(failed)} failed" if failed else "\nall passed")
sys.exit(1 if failed else 0)
