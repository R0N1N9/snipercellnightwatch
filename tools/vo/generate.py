# Render every radio line with a neural TTS engine, give it a clean tactical-radio treatment
# with ffmpeg, and write audio/vo/<speaker>/<id>.mp3 plus audio/vo/manifest.json (normalised
# text -> file).
#
#   Kokoro (default, Apache-2.0, https://github.com/thewh1teagle/kokoro-onnx, runs offline):
#     pip install kokoro-onnx soundfile; ffmpeg (with rubberband)
#     python tools/vo/generate.py kokoro-v1.0.int8.onnx voices-v1.0.bin
#     (the shipped clips were rendered with the int8 model; use it so new lines match)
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
    'shooter': ('am_fenrir', 'en-us', 1.08),  # Ronin
    'spotter': ('am_michael', 'en-us', 1.1),  # Ra
    'isr': ('am_puck', 'en-us', 1.08),        # Overwatch: American dispatch, steady and quick
}
ELEVEN = {  # speaker -> default ElevenLabs premade voice ID (override with env)
    'shooter': os.environ.get('ELEVEN_VOICE_SHOOTER', '2EiwWnXFnvU5JabPnv8n'),  # "Clyde"
    'spotter': os.environ.get('ELEVEN_VOICE_SPOTTER', 'TxGEqnHWrfWFTfGW9XjX'),  # "Josh"
    'isr': os.environ.get('ELEVEN_VOICE_ISR', 'pNInz6obpgDQGcFmaJgB'),          # "Adam"
}
# The radio, modelled on digital (P25-style) scanner audio rather than hiss: the voice is
# pitched down (formants preserved), levelled, squeezed into the narrow voice band and blended
# with a Codec2 3200 bit/s layer (an open digital-radio vocoder) for the compressed character
# of a trunked radio net. Then a final band-limit, a touch of presence and level. Squelch
# clicks, tails and a light static bed are added in the game.
# (A cleaner, higher-pitched chain was tried in Nov 2026 and reverted: the deep voices sound better.)
CHAIN = 'rb-codec2-cyber-v5'
# Per-speaker pitch, with formants preserved (Rubber Band), so voices get deeper without the
# slowed-tape sound: Ronin ~3.5 semitones down, Overwatch ~2.5, Ra ~2. Pace relaxed a touch.
PITCH = {'shooter': 0.815, 'spotter': 0.89, 'isr': 0.865}
TEMPO = {'shooter': 0.95, 'spotter': 0.93, 'isr': 0.95}
# Mostly the natural voice with a lighter Codec2 digital-radio layer on top.
BLEND = (0.55, 0.45)
# How some words should be said (the subtitle keeps the real spelling).
SAY_AS = [(r'\bcamo', 'cammo'), (r'\bNODs\b', 'nods')]
PRE = 'equalizer=f=180:t=q:w=1:g=2.5,highpass=f=200,lowpass=f=3800,acompressor=threshold=-22dB:ratio=4:attack=5:release=100:makeup=4'
# Muffled and a little cyberpunk: band rolled off at ~2.8 kHz, a soft mid presence, a faint
# chorus shimmer (a synthetic edge on the link), then compression.
POST = ('highpass=f=320,lowpass=f=2800,equalizer=f=1200:t=q:w=1:g=2,'
        'chorus=0.8:0.9:18:0.25:0.3:2.2,'
        'acompressor=threshold=-18dB:ratio=3:makeup=3,volume=1.25')

def radio(src_wav, dst_mp3, who=None):
    p, tempo = PITCH.get(who, 1.0), TEMPO.get(who, 1.0)
    shape = f'rubberband=pitch={p}:tempo={tempo}:formant=preserved:pitchq=quality,' + PRE
    with tempfile.TemporaryDirectory() as d:
        pre, c2 = os.path.join(d, 'pre.wav'), os.path.join(d, 'v.c2')
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', src_wav, '-af', shape, pre], check=True)
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', pre, '-ar', '8000', '-ac', '1', '-c:a', 'libcodec2', '-mode', '3200', c2], check=True)
        mix = (f'[0:a]aresample=22050[a];[1:a]aresample=22050,highpass=f=300,lowpass=f=3000[b];'
               f'[a][b]amix=inputs=2:weights={BLEND[0]} {BLEND[1]}:normalize=0,{POST}')
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', c2, '-i', pre, '-filter_complex', mix, '-ac', '1', '-b:a', '40k', dst_mp3], check=True)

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
    tag = CHAIN if name == 'kokoro' else f'{CHAIN}/{name}'
    redo = force or manifest.get('_chain') != tag
    manifest = {'_chain': tag} if redo else manifest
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
