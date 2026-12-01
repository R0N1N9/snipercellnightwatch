# Render every radio line with a neural TTS engine, give it a clean tactical-radio treatment
# with ffmpeg, and write audio/vo/<speaker>/<id>.mp3 plus audio/vo/manifest.json (normalised
# text -> file).
#
#   Kokoro (default, Apache-2.0, https://github.com/thewh1teagle/kokoro-onnx, runs offline):
#     pip install kokoro-onnx soundfile; ffmpeg (with rubberband)
#     python tools/vo/generate.py kokoro-v1.0.onnx voices-v1.0.bin
#     (use the full-precision kokoro-v1.0.onnx, not the int8 one: it sounds noticeably cleaner)
#
#   ElevenLabs (best quality, needs an API key):
#     ELEVENLABS_API_KEY=... python tools/vo/generate.py --engine elevenlabs
#     Voices per speaker: ELEVEN_VOICE_SHOOTER / ELEVEN_VOICE_SPOTTER / ELEVEN_VOICE_ISR
#     (voice IDs from your ElevenLabs voice library; defaults below are stock premade voices).
#     ELEVEN_MODEL picks the model (default eleven_multilingual_v2).
#
# Add --force to re-render every line from scratch (otherwise cached clean renders are reused).
import hashlib, json, os, re, subprocess, sys, tempfile, time, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
from lines import OP, ISR

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
OUT = os.path.join(ROOT, 'audio', 'vo')
# Folder -> voice. (In game Ra plays the 'spotter' folder and Ronin the 'shooter' one; see
# VOICE_OF in src/cell/voice.js.)
CAST = {  # speaker -> (kokoro voice, lang, speed)
    'shooter': ('am_fenrir', 'en-us', 1.0),   # Ronin: low, gravelly
    'spotter': ('am_michael', 'en-us', 1.0),  # Ra: warm, steady
    'isr': ('am_puck', 'en-us', 1.0),         # Overwatch: crisp dispatcher
}
ELEVEN = {  # speaker -> default ElevenLabs premade voice ID (override with env)
    'shooter': os.environ.get('ELEVEN_VOICE_SHOOTER', '2EiwWnXFnvU5JabPnv8n'),  # "Clyde"
    'spotter': os.environ.get('ELEVEN_VOICE_SPOTTER', 'TxGEqnHWrfWFTfGW9XjX'),  # "Josh"
    'isr': os.environ.get('ELEVEN_VOICE_ISR', 'pNInz6obpgDQGcFmaJgB'),          # "Adam"
}
# v6: a clean comms chain. The old one (heavy formant-preserving pitch-down, a Codec2 3200 bit/s
# vocoder layer, chorus, a 2.8 kHz ceiling, 40 kbit/s) made the voices warbly and robotic.
# Now: the natural voice, only nudged down in pitch, a headset-mic band (180 Hz - 5.5 kHz) with
# a presence lift, a touch of tube-style saturation, gentle compression and loudness levelling.
# Squelch clicks, tails and a light static bed are still added in the game.
CHAIN = 'clean-comms-v6'
PITCH = {'shooter': 0.93, 'spotter': 0.97, 'isr': 0.96}  # small nudges only (formants kept)
# How some words should be said (the subtitle keeps the real spelling).
SAY_AS = [(r'\bcamo', 'cammo'), (r'\bNODs\b', 'nods'), (r'\bRōnin\b', 'Ronin'), (r'\bISR\b', 'I.S.R.'), (r'\bEMP\b', 'E.M.P.'), (r'\bemp\b', 'E.M.P.'), (r'\bICE\b', 'ice')]
SHAPE = ('highpass=f=180,lowpass=f=5500,'
         'equalizer=f=320:t=q:w=1.2:g=-2,equalizer=f=2600:t=q:w=1.4:g=3.5,equalizer=f=4200:t=q:w=2:g=1.5,'
         'acompressor=threshold=-20dB:ratio=3:attack=6:release=120:makeup=2,'
         'asoftclip=type=tanh:threshold=0.85,'
         'loudnorm=I=-15:TP=-1.0:LRA=7')

def radio(src_wav, dst_mp3, who=None):
    p = PITCH.get(who, 1.0)
    pre = f'rubberband=pitch={p}:formant=preserved:pitchq=quality,' if abs(p - 1) > 1e-3 else ''
    # Trim leading / trailing silence, then shape. A short tail of room so lines don't clip off.
    af = (f'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.03,areverse,'
          f'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.08,areverse,'
          f'{pre}{SHAPE},apad=pad_dur=0.06,aresample=24000')
    subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', src_wav, '-af', af, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', dst_mp3], check=True)

def say_as(text):
    for pat, say in SAY_AS: text = re.sub(pat, say, text)
    return text

class KokoroEngine:
    def __init__(self, model, voices):
        from kokoro_onnx import Kokoro
        self.k = Kokoro(model, voices)
    def render(self, who, text, wav):
        import numpy as np, soundfile as sf
        voice, lang, speed = CAST[who]
        # Long lines go sentence by sentence (the model caps its input), joined with short gaps.
        parts = re.split(r'(?<=[.!?])\s+', text) if len(text) > 180 else [text]
        audio, sr = [], 24000
        for p in parts:
            a, sr = self.k.create(say_as(p), voice=voice, speed=speed, lang=lang)
            audio += [a, np.zeros(int(sr * 0.12), dtype=a.dtype)]
        sf.write(wav, np.concatenate(audio), sr)

class ElevenEngine:
    def __init__(self):
        self.key = os.environ.get('ELEVENLABS_API_KEY')
        if not self.key: sys.exit('Set ELEVENLABS_API_KEY to use --engine elevenlabs')
        self.model = os.environ.get('ELEVEN_MODEL', 'eleven_multilingual_v2')
    def render(self, who, text, wav):
        body = json.dumps({'text': say_as(text), 'model_id': self.model,
                           # Steady but alive: radio delivery, not a narrator's read.
                           'voice_settings': {'stability': 0.45, 'similarity_boost': 0.8, 'style': 0.25, 'use_speaker_boost': True}}).encode()
        url = f'https://api.elevenlabs.io/v1/text-to-speech/{ELEVEN[who]}?output_format=mp3_44100_128'
        for tries in range(5):
            try:
                req = urllib.request.Request(url, body, {'xi-api-key': self.key, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg'})
                data = urllib.request.urlopen(req, timeout=60).read()
                break
            except Exception as e:
                if tries == 4: raise
                print('  retry', e, flush=True); time.sleep(2 + tries * 3)
        with tempfile.NamedTemporaryFile(suffix='.mp3', delete=False) as f: f.write(data); tmp = f.name
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', tmp, wav], check=True)
        os.unlink(tmp)

def norm(t):
    t = t.lower().replace('’', "'").replace('…', '...')
    t = re.sub(r"[^a-z0-9 ]+", ' ', t)
    return re.sub(r'\s+', ' ', t).strip()

def main(argv):
    force = '--force' in argv
    argv = [a for a in argv if a != '--force']
    if '--engine' in argv:
        i = argv.index('--engine'); name = argv[i + 1]; del argv[i:i + 2]
    else: name = 'kokoro'
    eng = ElevenEngine() if name == 'elevenlabs' else KokoroEngine(argv[0], argv[1])
    rest = argv[0:] if name == 'elevenlabs' else argv[2:]
    cache = rest[0] if rest else os.path.join(os.path.dirname(__file__), '.cache', name)  # clean renders (not committed)
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(OUT, 'manifest.json')
    manifest = json.load(open(path)) if os.path.exists(path) else {}
    # A different radio chain or engine re-processes every clip.
    redo = force or manifest.get('_chain') != f'{CHAIN}/{name}'
    manifest = {'_chain': f'{CHAIN}/{name}'} if redo else manifest
    jobs = [(w, t) for t in OP for w in ('shooter', 'spotter')] + [('isr', t) for t in ISR]
    for i, (who, text) in enumerate(jobs):
        key = norm(text)
        fid = hashlib.sha1(key.encode()).hexdigest()[:10]
        rel = f'{who}/{fid}.mp3'
        dst = os.path.join(OUT, rel)
        manifest.setdefault(who, {})[key] = rel
        if os.path.exists(dst) and not redo: continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        clean = os.path.join(cache, f'{who}_{fid}.wav')
        if force or not os.path.exists(clean): eng.render(who, text, clean)
        radio(clean, dst, who)
        if i % 20 == 0:
            print(f'{i + 1}/{len(jobs)} {who}: {text[:60]}', flush=True)
            json.dump(manifest, open(path, 'w'), indent=0, sort_keys=True)
    json.dump(manifest, open(path, 'w'), indent=0, sort_keys=True)
    print('done', len(jobs), 'lines')

if __name__ == '__main__':
    main(sys.argv[1:])
