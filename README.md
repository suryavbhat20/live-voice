![Live Voice banner with a studio microphone and orange sound waves](assets/live-voice.png)

# Live Voice for Claude Code

Speak a prompt, hear the reply as it streams, and interrupt playback with your voice.
When Claude is busy, you can ask a quick question without cancelling the task.
Say **stop** to cancel the running turn or **turn off live mode** to end the voice session.

[Setup](#setup) · [Voice controls](#the-row-above-the-prompt) · [Cloud transcription](#hearing-with-a-hosted-model) · [Development](#development)

![Simulated voice session showing a spoken interruption and a revised Python answer that preserves item order](assets/demo.gif)

## Before you start

> **Compatibility** — This plugin uses the process API for persistent audio workers.
> The original setup used Claude Code 2.1.345. On 2.1.326 the test runner rejects
> `process.open` and 35 of 50 tests fail. Use a build that supports this API.

You need a Claude Code build with mod support, Git, [uv](https://docs.astral.sh/uv/),
Python 3.10 or later, curl, a microphone, and speakers or headphones.
See [requirements](#requirements) for compatibility details.

**Privacy.** By default, faster-whisper transcribes audio locally and
[Pocket TTS](https://github.com/kyutai-labs/pocket-tts) reads replies locally.
Claude Code still receives the transcribed prompts. Side questions send a short
summary of the current task to the side model. Enabling cloud transcription
sends speech audio to the provider you configure.

## Setup

1. Clone the plugin and start Pocket TTS. Keep this terminal open.

   ```sh
   git clone https://github.com/suryavbhat20/live-voice.git
   cd live-voice
   uv tool install pocket-tts
   pocket-tts serve
   ```

   The server listens on `http://localhost:8000`. The first run downloads the model.

2. From a second terminal in the cloned folder, launch Claude Code.

   ```sh
   claude --plugin-dir .
   ```

   To load it across sessions, add the full folder path to `CLAUDE_CODE_PLUGIN_DIRS`.
   Voice mode stays off by default.

3. Run `/live on`, then `/live test`. Once you hear the test sentence,
   ask “What can you do?” and pause. Use `/live status` if you hear nothing.

## Commands

```
/live on       start speaking replies and listening (also checks the server is up)
/live test     speak one test sentence
/live stop     cut the current speech, stay on
/live off      stop speaking and listening
/live status   endpoint, player, listener, sentences spoken, steps held, last error
/live long     full answers (also /live on long)
/live short    one or two sentences per answer, the default (also /live on short)
/live side     open the side chat pane; /live side sonnet picks the side voice's model
/live hear     what hears the microphone: /live hear cloud (a hosted model) or /live hear local
```

Just talk: a pause sends what you said. Talking over Claude stops its voice
at your first loud word; typing a new prompt stops it too. Talking while Claude works
does not stop the work; saying "stop" does. Saying "turn off live mode"
turns live mode off, and so does stopping Claude with the stop button or
Esc: `/live on` starts it again.

## What it does while on

- A `turn.step` hook watches the model's streamed text and cuts it into
  plain sentences (markdown stripped, code fences replaced by "code omitted").
- Each sentence goes to `player/player.py`, one small process that stays open
  for as long as live mode is on. It asks Pocket TTS for the sentence and plays
  the sound while it arrives, on a sound device it keeps open, and fetches the
  next sentence while the current one plays. The first sound comes about
  0.3 s after the sentence is ready (a player started per sentence took 3 s
  or more: its own start, the sound device, and the whole sentence made
  before any of it was played).
- A system-prompt section tells the model it is being listened to, so it
  answers in short spoken sentences with no markdown or code.
- Subagents are never spoken. Nothing is spoken while live mode is off.
- `listener/listener.py` hears the microphone. Typing, clicks and other noise
  are dropped before transcription: a turn is sent only when a second voice
  detector (Silero, bundled with faster-whisper) hears real speech in it.
- A row above the prompt shows what the microphone is doing: `Listening` with
  a small level meter, `Hearing you` while a turn is open, `Got it, working
  out your words` while Whisper runs, and `Claude is speaking`. The listener
  prints the level every 150 ms at most, and only when it changes.
- Each heard turn carries its start and end time. Only a turn heard while a
  sentence was playing is compared with that sentence, to drop Claude's own
  voice coming back through the speakers; anything said after Claude stops is
  sent as it is, one-word answers included.

## The row above the prompt

While live mode is on, a row above the prompt says what the microphone is
doing: listening with a small level meter, hearing you, working out your words,
or that Claude is speaking. It has two buttons:

- **Mute / Unmute**: turns the microphone off while Claude keeps speaking, and
  on again. Live mode stays on.
- **Stop**, shown while Claude speaks: cuts its voice, like `/live stop`.

## Talking over Claude's voice

The listener tells the mod the moment it hears a loud voice, before it knows
the words, and the mod stops the sentence being played. What happens next
depends on what the words turn out to be:

- words for Claude after its turn: they start a new turn, as before;
- words while Claude works: the side voice answers first, then the cut
  sentence is said again from its start and the rest follows;
- no words (a cough, a door): the cut sentence is said again, and no more
  instant cuts happen in that reply.

Loud means an RMS of 630 or more on four of five 30 ms frames (`LOUD_RMS` in
`listener/listener.py`). On the laptop this was measured on, Claude's own voice
from the speakers never passed 370 at the microphone in 67 s, because the audio
driver cancels most of it, and a person talking over it measured 800 to 3000.
A quiet voice from across the room stays under the line: Claude then stops
only once the words are known, a second or so after you finish. With louder
speakers or no echo cancelling, raise `LOUD_RMS`.

## Hearing with a hosted model

`/live hear cloud` sends each thing you say to a hosted transcription model
instead of local Whisper, for better accuracy; `/live hear local` goes back.
The choice is remembered. The audio of each spoken turn leaves the machine.
A turn the service fails on is heard by local Whisper, and `/live status`
shows the error.

Set the following environment variables. Keep keys out of source files and shell history.

- `LIVE_VOICE_STT_URL`: the model's `audio/transcriptions` address. For Azure
  OpenAI that is the deployment's Target URI, like
  `https://<resource>.openai.azure.com/openai/deployments/<deployment>/audio/transcriptions?api-version=2025-04-01-preview`;
  for OpenAI, `https://api.openai.com/v1/audio/transcriptions`.
- `LIVE_VOICE_STT_KEY`: its key.
- `LIVE_VOICE_STT_MODEL` (optional): the model to name in the request. Left
  out, it is the deployment in the address, or `gpt-4o-transcribe`.

On Windows, open **Edit environment variables for your account**, add the URL and key as user variables, then restart Claude.


## Talking while Claude works

Speaking during a running turn no longer aborts it. A side voice answers: one
small tool-less request to a small model (`sideModel`, Haiku by default). It
does not read the conversation. It gets a brief of a few lines: the request the
turn began with, the tool calls under way, what Claude has said aloud this
turn, and the words just heard. The first word of its reply says where the
words go:

- `SAY`: it answers aloud itself, and the working turn gets a note of what was
  asked and answered. This is the usual route: small talk, questions about the
  assistant or what it can do, general questions that need no knowledge of the
  project, and what the brief answers.
- `PASS`: only words meant for the work: an instruction, a correction, or a
  question about the project that the brief does not answer. It says one neutral line,
  and the words enter the running turn after the tool calls
  under way (`$.prompt.submit` with `wait: false`). The safety guard then
  applies to that turn.
- `STOP`: the turn is aborted and the words become the next prompt. The bare
  words "stop" or "cancel" do this with no model asked.

Each exchange shows in a `Side chat` pane beside the conversation, apart from
the main chat (`/live side` opens it); where no surface draws panes it is a
notice in the transcript. The model reads neither. `/live side sonnet` picks
another model for the side voice in this session, after one test call to it;
the work itself stays on the session's model.

An aside does not cut what Claude has yet to say aloud: the side voice's answer
is spoken next, and Claude's own waiting sentences follow it. With no answer
from the side voice the words are passed on, never dropped. Speech that was
stopped stays stopped for the rest of that step of the reply.

Saying "turn off live mode" (or "stop listening") turns live mode off with no
model asked; `/live on` starts it again. A side
answer costs a few hundred tokens on the small model, whatever the length of
the conversation; the session's own model answers the passed-on questions when
its turn reaches them. The split follows OpenAI's realtime voice models, where
one voice holds the conversation and delegates work that keeps running while
people talk.

## Voice safety guard

Speech recognition mishears. In a turn that began with a spoken request, a
step that cannot be undone is held for a click on screen, whatever the
permission mode: shell commands that delete files or data, `git push` and git
commands that throw work away, cloud and container deletes, publishes, a
shutdown, and connector tools whose name says delete, trash, send, forward,
reply, publish or merge. Claude says aloud that a step is waiting. Typed
requests are not affected, and the guard never allows what the engine refused.
The checks in [hooks/guard.ts](hooks/guard.ts) match known patterns and can miss commands. Review proposed actions before approving them.

## Options (`/config` or `pluginConfigs` in settings)

| Option | Default | Meaning |
|---|---|---|
| `ttsUrl` | `http://localhost:8000/tts` | Pocket TTS `/tts` endpoint |
| `voice` | `alba` | A built-in Pocket TTS voice name, or an `http(s)://` / `hf://` voice URL |
| `whisperModel` | `base.en` | Local faster-whisper model the microphone listener uses. It runs on an NVIDIA graphics card when one works, else on the processor, and `/live status` says which. Measured on a laptop with a T600 card and 8 cores: `base.en` takes about 0.17 s a turn on the card and 0.5 s on the processor; `small.en`, which hears quiet speech a little better, 0.6 s and 1.4 to 2 s. The first start on the card takes about 3 s longer |
| `transcriber` | `local` | What hears the microphone: `local` Whisper or a hosted model (`cloud`, see above). `/live hear` changes it and wins over this |
| `sideModel` | `haiku` | Model that answers speech while Claude works: an alias or a full model id |
| `startOn` | `false` | Start every session with live mode on |
| `minChars` | `16` | Shorter sentences are joined with the next before speaking |

## Requirements

- `curl` on the PATH (ships with macOS, most Linux, Windows 10+).
- `uv` on the PATH: `/live on` starts `listener/listener.py` (local Whisper +
  voice activity detection) with `uv run --script`, which hears the microphone
  and sends each spoken turn as a prompt.
- `uv` also starts `player/player.py`, which plays the sound (the
  `sounddevice` package; `uv` fetches it the first time).
- A microphone that does not hear the speakers loudly: a laptop whose audio
  driver cancels echo, or headphones. Without either, Claude's own voice is
  told apart only by comparing words, which is weaker.
- Claude Code with mods. Tested on build 2.1.345.

## If Pocket TTS or the microphone exits at once on Windows

On Python 3.12 the first `platform.system()` call asks WMI about the machine.
When WMI answers slowly the process dies with nothing printed (exit
`0xC000070A`, shown as `-1073740022` in a terminal, `10` in `/live status`).
The listener script switches that lookup off for itself. Pocket TTS needs the
two files in `tools/` copied into its own environment, once, and again after
a reinstall of pocket-tts:

```powershell
Copy-Item "$HOME\claude-mods\live-voice\tools\no_wmi_lookup.*" "$env:APPDATA\uv\tools\pocket-tts\Lib\site-packages\"
```

Deleting the two copies undoes it.

## Development

The [hooks](hooks/) handle commands, playback, and the voice interface.
The [listener](listener/listener.py) and [player](player/player.py) run as separate Python processes.
The [lab tests](lab/) include usage instructions in each file. Supply your own audio where required.

Run these checks from the repository root. Plugin API types vary across Claude Code builds.

```sh
claude plugin validate .
claude plugin test .
```
