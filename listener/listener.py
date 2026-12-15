# /// script
# requires-python = ">=3.10"
# dependencies = ["faster-whisper", "sounddevice", "numpy", "webrtcvad-wheels"]
# ///
"""live-voice listener: hears the microphone, finds where each spoken turn
starts and ends, transcribes it with local Whisper and prints one JSON line
per turn on stdout: {"type": "ready"}, then
{"type": "text", "text": ..., "start": ms, "end": ms}, the times on the wall
clock so the mod can tell whether Claude was speaking during the turn.
{"type": "voice"} comes first, at the first loud sound of the person's voice,
so the mod can stop talking at once; that turn always ends in a text line,
empty when it held no words.

--stt cloud sends each turn to a hosted model instead of local Whisper: the
address in LIVE_VOICE_STT_URL (an Azure OpenAI deployment's
.../audio/transcriptions?api-version=... address, or OpenAI's), the key in
LIVE_VOICE_STT_KEY, and LIVE_VOICE_STT_MODEL where the address names no
deployment. A turn the service fails on is heard by local Whisper.

Local Whisper runs on an NVIDIA graphics card when one works, else on the
processor; the ready line says which ({"type": "ready", "device": "gpu"}).

It always listens. Typing, clicks and other noise open a turn too, so a
second, stricter voice detector must agree before anything is transcribed.
"""
import argparse
import io
import math
import json
import os
import platform
import queue
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import wave


def _no_wmi(*keys):
    raise OSError("not supported")


# Python 3.12 on Windows asks WMI about the machine the first time a library
# calls platform.system(), as sounddevice does when it is imported. On this
# laptop that query kills the process about one start in three (exit
# 0xC000070A, nothing on stderr). This is the stand-in Python itself uses
# where WMI is missing: platform then reads the environment variables.
platform._wmi_query = _no_wmi

import ctranslate2  # noqa: E402
import numpy as np  # noqa: E402
import sounddevice as sd
import webrtcvad
from faster_whisper import WhisperModel
from faster_whisper.vad import VadOptions, get_speech_timestamps

RATE = 16000
FRAME = 480  # 30 ms
FRAME_SECONDS = FRAME / RATE
START_FRAMES = 4  # speech in 4 of the last 10 frames starts a turn
END_SILENCE_FRAMES = 27  # ~0.8 s of silence ends it
MIN_SPEECH_FRAMES = 6  # a one-word answer has about this much; the voice check below drops noise
MAX_FRAMES = 30 * 1000 // 30  # 30 s cap
METER_FRAMES = 5  # the on-screen meter gets a line every 150 ms at most
# A turn is a voice only if Silero hears 100 ms of unbroken speech in it, at
# the level the microphone gave: measured on a quiet laptop microphone, typing
# scores no speech at all this way, and a spoken "yes" scores 130 ms or more.
VOICE = VadOptions(threshold=0.35, min_speech_duration_ms=100, min_silence_duration_ms=100, speech_pad_ms=0)
# What Whisper invents from noise or silence; dropped when it is the whole turn.
HALLUCINATIONS = {"thank you", "thank you very much", "thanks for watching", "you"}
# A voice this loud is the person's, not Claude's own from the speakers. Over
# 67 s of Claude speaking on this laptop its loudest frame reached the
# microphone at an RMS of 370 (the audio driver cancels most of the echo); the
# person talking over it measured 800 to 3000. Four such frames of speech in
# five, about 0.1 s, are told to the mod at once.
LOUD_RMS = 630
LOUD_FRAMES = 4
LOUD_WINDOW = 5
CLOUD_SECONDS = 15


def emit(obj: dict) -> None:
    print(json.dumps(obj), flush=True)


def rms_of(frame: bytes) -> float:
    return float(np.sqrt(np.mean(np.frombuffer(frame, dtype=np.int16).astype(np.float32) ** 2)))


def level_of(rms: float) -> int:
    """A frame's loudness as a step from 0 to 7 for the on-screen meter."""
    # A quiet laptop microphone: silence is under 20, speech is 100 and up.
    return int(min(7, max(0, math.log2(max(rms, 1.0) / 20.0) * 1.5)))


class LoudVoice:
    """Says, once a turn, that the person is clearly speaking."""

    def __init__(self) -> None:
        self.recent: list[bool] = []
        self.is_told = False

    def hears(self, is_speech: bool, rms: float) -> bool:
        self.recent = (self.recent + [is_speech and rms >= LOUD_RMS])[-LOUD_WINDOW:]
        if self.is_told or sum(self.recent) < LOUD_FRAMES:
            return False
        self.is_told = True
        return True


def voice_of(audio: bytes) -> "np.ndarray | None":
    """One turn of 16 kHz mono int16 audio at full level, or None for noise."""
    pcm = np.frombuffer(audio, dtype=np.int16).astype(np.float32) / 32768.0
    if not get_speech_timestamps(pcm, VOICE):
        return None
    # Speech models hear a quiet microphone better at full level.
    return (pcm / (np.abs(pcm).max() + 1e-9) * 0.9).astype(np.float32)


def load_whisper(name: str, on_gpu: bool = True) -> "tuple[WhisperModel, str]":
    """The local model and where it runs: "gpu" when a graphics card works, else "cpu"."""
    if on_gpu and ctranslate2.get_cuda_device_count() > 0:
        try:
            # float32, not the usual float16: half precision is slow on the GTX 16 family
            # (a T600 took 0.41 s a turn in float16, 0.17 s in float32, 0.5 s on the processor).
            model = WhisperModel(name, device="cuda", compute_type="float32")
            # One empty turn now, so the card's libraries load before the person's first words.
            local_words(model, np.zeros(RATE, dtype=np.float32))
            return model, "gpu"
        except Exception as error:  # no CUDA libraries, the card's memory is taken
            emit({"type": "error", "text": f"Whisper cannot use the graphics card ({str(error)[:200]}): it runs on the processor"})
    return WhisperModel(name, device="cpu", compute_type="int8"), "cpu"


def local_words(model: WhisperModel, loud: np.ndarray) -> str:
    # Temperature 0 keeps Whisper from sampling, which is where its invented
    # sentences come from.
    segments, _info = model.transcribe(
        loud, language="en", beam_size=1, condition_on_previous_text=False, temperature=0
    )
    kept = [s for s in segments if s.no_speech_prob < 0.6 and s.avg_logprob > -1.0]
    return " ".join(s.text.strip() for s in kept).strip()


def cloud_model(url: str) -> str:
    """The model to name in the request: the deployment in an Azure address."""
    named = os.environ.get("LIVE_VOICE_STT_MODEL", "").strip()
    parts = urllib.parse.urlsplit(url).path.split("/")
    in_url = parts[parts.index("deployments") + 1] if "deployments" in parts[:-1] else ""
    return named or in_url or "gpt-4o-transcribe"


def cloud_auth(url: str, key: str) -> dict:
    """Azure takes the key in its own header, OpenAI as a bearer token."""
    host = urllib.parse.urlsplit(url).hostname or ""
    return {"api-key": key} if host.endswith(".azure.com") else {"Authorization": f"Bearer {key}"}


def cloud_words(loud: np.ndarray, url: str, key: str) -> str:
    """The words, from a hosted model's audio/transcriptions address."""
    address = urllib.parse.urlsplit(url)
    if address.scheme != "https" and address.hostname not in ("127.0.0.1", "localhost"):
        raise RuntimeError("LIVE_VOICE_STT_URL must be an https address")
    wav = io.BytesIO()
    with wave.open(wav, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes((loud * 32767).astype(np.int16).tobytes())
    model = cloud_model(url)
    fields = {"model": model, "language": "en", "response_format": "json"}
    if "diarize" in model:
        fields["chunking_strategy"] = "auto"  # that model refuses a request without it
    boundary = uuid.uuid4().hex
    body = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode()
        for name, value in fields.items()
    )
    body += (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="turn.wav"\r\n'
        f"Content-Type: audio/wav\r\n\r\n"
    ).encode() + wav.getvalue() + f"\r\n--{boundary}--\r\n".encode()
    request = urllib.request.Request(
        url, data=body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}", **cloud_auth(url, key)}
    )
    try:
        with urllib.request.urlopen(request, timeout=CLOUD_SECONDS) as response:
            return str(json.load(response).get("text", "")).strip()
    except urllib.error.HTTPError as error:
        said = error.read(300).decode("utf-8", "replace").strip()
        raise RuntimeError(f"HTTP {error.code}: {said}") from None


def clean(text: str) -> str:
    """Drops what a speech model invents from noise: a stock phrase, or one word over and over."""
    words = [word.strip(" .!?,").lower() for word in text.split()]
    if text.lower().strip(" .!?,") in HALLUCINATIONS or (len(words) >= 4 and len(set(words)) == 1):
        return ""
    return text


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="base.en")
    parser.add_argument("--stt", choices=["local", "cloud"], default="local")
    args = parser.parse_args()

    url = os.environ.get("LIVE_VOICE_STT_URL", "").strip()
    key = os.environ.get("LIVE_VOICE_STT_KEY", "").strip()
    is_cloud = args.stt == "cloud" and url != "" and key != ""
    if args.stt == "cloud" and not is_cloud:
        emit({"type": "error", "text": "LIVE_VOICE_STT_URL or LIVE_VOICE_STT_KEY is not set: hearing with local Whisper"})
    # With a hosted model the local one loads only if the service fails.
    whisper: "list[tuple[WhisperModel, str]]" = []

    def local(loud: np.ndarray) -> str:
        if not whisper:
            whisper.append(load_whisper(args.model))
        try:
            return local_words(whisper[0][0], loud)
        except Exception as error:
            if whisper[0][1] != "gpu":
                raise
            # The card failed part-way (its memory went to another program): this turn and the rest on the processor.
            emit({"type": "error", "text": f"Whisper lost the graphics card ({str(error)[:200]}): it runs on the processor now"})
            whisper[0] = load_whisper(args.model, on_gpu=False)
            return local_words(whisper[0][0], loud)

    def words_of(audio: bytes) -> str:
        """The words of one turn, or "" for noise."""
        loud = voice_of(audio)
        if loud is None:
            return ""
        if is_cloud:
            try:
                return clean(cloud_words(loud, url, key))
            except Exception as error:  # the network, the key, the service
                emit({"type": "error", "text": f"cloud transcription failed ({error}): local Whisper heard this turn"})
        return clean(local(loud))

    if not is_cloud:
        whisper.append(load_whisper(args.model))
    vad = webrtcvad.Vad(2)
    frames: "queue.Queue[tuple[float, bytes]]" = queue.Queue()

    def on_audio(data, _frames, _time, _status) -> None:
        frames.put((time.time(), bytes(data)))

    stream = sd.RawInputStream(samplerate=RATE, blocksize=FRAME, channels=1, dtype="int16", callback=on_audio)
    stream.start()
    emit({"type": "ready", **({"device": whisper[0][1]} if whisper else {})})

    recent: list[bool] = []
    preroll: list[bytes] = []
    turn: list[bytes] = []
    speech_frames = 0
    silence = 0
    in_turn = False
    started = 0.0
    peak = 0
    ticks = 0
    last_meter = None
    loud = LoudVoice()

    while True:
        heard_at, frame = frames.get()
        is_speech = vad.is_speech(frame, RATE)
        rms = rms_of(frame)
        # The meter: the loudest of the last few frames, sent only when it changes.
        peak = max(peak, level_of(rms))
        ticks += 1
        if ticks >= METER_FRAMES:
            meter = {"type": "mic", "state": "hearing" if in_turn else "quiet", "level": peak}
            if meter != last_meter:
                emit(meter)
                last_meter = meter
            peak, ticks = 0, 0
        if not in_turn:
            preroll = (preroll + [frame])[-10:]
            recent = (recent + [is_speech])[-10:]
            if sum(recent) >= START_FRAMES:
                in_turn, turn, speech_frames, silence = True, list(preroll), sum(recent), 0
                started = heard_at - len(preroll) * FRAME_SECONDS
        else:
            turn.append(frame)
            if is_speech:
                speech_frames += 1
                silence = 0
            else:
                silence += 1
        was_loud = loud.hears(is_speech, rms)
        if not in_turn:
            continue
        if was_loud:
            emit({"type": "voice"})
        if silence < END_SILENCE_FRAMES and len(turn) < MAX_FRAMES:
            continue

        audio = turn
        enough = speech_frames >= MIN_SPEECH_FRAMES
        ended = heard_at - silence * FRAME_SECONDS
        was_told = loud.is_told
        recent, preroll, turn, in_turn, speech_frames, silence = [], [], [], False, 0, 0
        loud = LoudVoice()
        text = ""
        if enough:
            emit({"type": "mic", "state": "transcribing", "level": 0})
            last_meter = None
            text = words_of(b"".join(audio))
        # A turn the mod was told of always ends in a line, empty for no words.
        if text or was_told:
            emit({"type": "text", "text": text, "start": round(started * 1000), "end": round(ended * 1000)})


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
