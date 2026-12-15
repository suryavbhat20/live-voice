# /// script
# requires-python = ">=3.10"
# dependencies = ["sounddevice"]
# ///
"""live-voice player: one process for the whole live session. It fetches each
sentence from the speech server and plays it while it arrives, on a sound
device it keeps open.

(A player started per sentence, as ffplay was, spent about two seconds before
any sound: the program's start, then the sound device's.)

Commands, one JSON object per line on stdin:
  {"fetch": 7, "text": "..."}   start fetching sentence 7; nothing is played yet
  {"play": 7}                   play it from its start, as far as it has arrived, to its end
  {"stop": true}                cut what is playing, and every play asked for so far;
                                a sentence that was cut can be played again
  {"reset": true}               the same, and forget every sentence fetched

Events, one JSON object per line on stdout:
  {"type": "ready"}
  {"type": "start", "id": 7}                 its first sound went to the speakers
  {"type": "end", "id": 7}                   played to its end
  {"type": "end", "id": 7, "cut": true}      stopped before its end
  {"type": "end", "id": 7, "error": "..."}   could not be fetched or played
"""
import argparse
import json
import platform
import queue
import struct
import sys
import threading
import time
import urllib.parse
import urllib.request


def _no_wmi(*keys):
    raise OSError("not supported")


# Python 3.12 on Windows asks WMI for the machine's name at the first
# platform.system() call, which sounddevice makes at import; a slow WMI answer
# kills the process (exit 0xC000070A). This is Python's own no-WMI stand-in.
platform._wmi_query = _no_wmi

import sounddevice as sd  # noqa: E402

# Sound held back before a sentence starts, so a slow first piece does not make it stutter.
PREBUFFER_SECONDS = 0.12
# One write to the device: also how soon a stop is noticed.
WRITE_SECONDS = 0.02
# An idle device is closed after this long, so the next sentence opens the default device of that moment.
IDLE_SECONDS = 30
# What Pocket TTS sends (sample rate, channels, bytes per sample): the device is opened for it before the first sentence.
DEFAULT_FORMAT = (24000, 1, 2)

_out = threading.Lock()


def emit(obj: dict) -> None:
    with _out:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


class Sentence:
    """One sentence's sound, growing while the speech server sends it."""

    def __init__(self, ident: int, text: str) -> None:
        self.id = ident
        self.text = text
        self.pcm = bytearray()
        # (sample rate, channels, bytes per sample), known once the WAV header has arrived.
        self.format: "tuple[int, int, int] | None" = None
        self.is_done = False
        self.is_dropped = False
        self.error: "str | None" = None
        self.grew = threading.Condition()

    def frame_bytes(self, seconds: float) -> int:
        rate, channels, width = self.format or (24000, 1, 2)
        return max(1, int(rate * seconds)) * channels * width


def wav_format(head: bytes) -> "tuple[int, int, int]":
    at = head.find(b"fmt ")
    if not head.startswith(b"RIFF") or at < 0:
        raise ValueError("the speech server did not send a WAV")
    channels, rate = struct.unpack_from("<HI", head, at + 10)
    (bits,) = struct.unpack_from("<H", head, at + 22)
    return rate, channels, bits // 8


def fetch(sentence: Sentence, url: str, voice: str) -> None:
    body = urllib.parse.urlencode({"text": sentence.text, "voice_url": voice}).encode()
    head = b""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body), timeout=60) as reply:
            while not sentence.is_dropped:
                piece = reply.read1(8192)
                if not piece:
                    break
                with sentence.grew:
                    if sentence.format is None:
                        head += piece
                        at = head.find(b"data")
                        if at < 0 or len(head) < at + 8:
                            if len(head) > 65536:
                                raise ValueError("the speech server did not send a WAV")
                            continue
                        sentence.format = wav_format(head)
                        piece = head[at + 8:]
                    sentence.pcm += piece
                    sentence.grew.notify_all()
    except Exception as error:  # the server is down, refused the text, or broke off
        sentence.error = str(error)[:200] or type(error).__name__
    finally:
        with sentence.grew:
            sentence.is_done = True
            sentence.grew.notify_all()


def warm(url: str) -> None:
    """A process's first request is slow (some 0.2 s here, once): it is made now, not with the first sentence."""
    try:
        urllib.request.urlopen(url, timeout=3).close()
    except Exception:  # any answer will do, and so will none
        pass


class Output:
    """The sound device, kept open between sentences."""

    def __init__(self) -> None:
        self.stream: "sd.RawOutputStream | None" = None
        self.format: "tuple[int, int, int] | None" = None
        self.used = 0.0

    def close(self) -> None:
        stream, self.stream = self.stream, None
        if stream is not None:
            try:
                stream.abort()
                stream.close()
            except sd.PortAudioError:
                pass

    def open(self, wanted: "tuple[int, int, int]") -> "sd.RawOutputStream":
        if self.stream is not None and self.format == wanted and time.monotonic() - self.used < IDLE_SECONDS:
            return self.stream
        self.close()
        rate, channels, width = wanted
        if width != 2:
            raise ValueError(f"{width * 8}-bit sound is not played")
        # PortAudio reads the list of devices once: asked again, it sees headphones plugged in since.
        sd._terminate()
        sd._initialize()
        self.stream = sd.RawOutputStream(samplerate=rate, channels=channels, dtype="int16", latency="low")
        self.stream.start()
        self.format = wanted
        self.used = time.monotonic()
        return self.stream

    def cut(self) -> None:
        """Drops the sound not yet played."""
        if self.stream is not None:
            try:
                self.stream.abort()
                self.stream.start()
            except sd.PortAudioError:
                self.close()


class Player:
    def __init__(self, url: str, voice: str) -> None:
        self.url = url
        self.voice = voice
        self.sentences: "dict[int, Sentence]" = {}
        self.lock = threading.Lock()
        # Plays in the order asked for; a None is a wish to have the sound device open.
        self.plays: "queue.Queue[tuple[int, int | None]]" = queue.Queue()
        # Plays are numbered as they are asked for; a stop cuts every one asked for so far.
        self.asked = 0
        self.cut_upto = 0
        self.output = Output()

    def is_cut(self, number: int) -> bool:
        return self.cut_upto >= number

    def command(self, message: dict) -> None:
        if "fetch" in message:
            sentence = Sentence(int(message["fetch"]), str(message.get("text", "")))
            with self.lock:
                self.sentences[sentence.id] = sentence
            threading.Thread(target=fetch, args=(sentence, self.url, self.voice), daemon=True).start()
            # The sound device opens while the sentence is fetched, not after.
            self.plays.put((0, None))
        elif "play" in message:
            self.asked += 1
            self.plays.put((self.asked, int(message["play"])))
        elif message.get("stop") or message.get("reset"):
            self.cut_upto = self.asked
            if message.get("reset"):
                with self.lock:
                    dropped, self.sentences = list(self.sentences.values()), {}
                for sentence in dropped:
                    sentence.is_dropped = True

    def run(self) -> None:
        while True:
            try:
                number, ident = self.plays.get(timeout=IDLE_SECONDS)
            except queue.Empty:
                self.output.close()
                continue
            if ident is None:
                try:
                    self.output.open(self.output.format or DEFAULT_FORMAT)
                except Exception:  # the play that follows reports it
                    pass
                continue
            with self.lock:
                sentence = self.sentences.get(ident)
            if sentence is None or self.is_cut(number):
                emit({"type": "end", "id": ident, "cut": True})
                continue
            try:
                how = self.play(number, sentence)
            except Exception as error:  # the sound device
                self.output.close()
                how = {"error": str(error)[:200] or type(error).__name__}
            if "cut" not in how:
                # Said, or never to be said; one that was cut stays, to be played again.
                sentence.is_dropped = True
                with self.lock:
                    self.sentences.pop(ident, None)
            emit({"type": "end", "id": ident, **how})

    def play(self, number: int, sentence: Sentence) -> dict:
        with sentence.grew:
            # The header and a little sound first.
            while not sentence.is_done and (
                sentence.format is None or len(sentence.pcm) < sentence.frame_bytes(PREBUFFER_SECONDS)
            ):
                if self.is_cut(number):
                    return {"cut": True}
                sentence.grew.wait(0.02)
        if sentence.format is None or (sentence.error is not None and not sentence.pcm):
            return {"error": sentence.error or "the speech server sent no sound"}
        stream = self.output.open(sentence.format)
        step = sentence.frame_bytes(WRITE_SECONDS)
        whole = sentence.frame_bytes(1 / sentence.format[0])  # one sample of every channel
        at = 0
        while True:
            if self.is_cut(number):
                self.output.cut()
                return {"cut": True}
            with sentence.grew:
                ready = len(sentence.pcm) - at
                if ready < step and not sentence.is_done:
                    sentence.grew.wait(0.02)
                    continue
                piece = bytes(sentence.pcm[at:at + min(step, ready - ready % whole)])
            if not piece:
                break
            stream.write(piece)
            if at == 0:
                emit({"type": "start", "id": sentence.id})
            at += len(piece)
            self.output.used = time.monotonic()
        # The device still holds the last of it.
        until = time.monotonic() + stream.latency
        while time.monotonic() < until:
            if self.is_cut(number):
                self.output.cut()
                return {"cut": True}
            time.sleep(0.01)
        self.output.used = time.monotonic()
        return {}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://localhost:8000/tts")
    parser.add_argument("--voice", default="alba")
    args = parser.parse_args()
    player = Player(args.url, args.voice)
    player.plays.put((0, None))
    threading.Thread(target=player.run, daemon=True).start()
    threading.Thread(target=warm, args=(args.url,), daemon=True).start()
    emit({"type": "ready"})
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if isinstance(message, dict):
            player.command(message)


if __name__ == "__main__":
    main()
