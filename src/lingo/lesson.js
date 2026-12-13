// Lingo Duel lesson lists: words and sentences a tutor (or the learner) pastes in, in any language.
//
// One item per line:
//   el recibo = receipt              a word or phrase, then its meaning
//   el recibo / el tique = receipt   alternatives: any of them is right when typed
//   Hoy [hace] frío = It's cold today   a sentence: the [bracketed] word becomes the gap
//   Hoy [hace] frío                  (the meaning is optional for sentences)
// The separator can be =, a tab (a spreadsheet or flashcard export), or a spaced dash ( - ).
// Blank lines and lines starting with # are ignored.

export const LESSON_LANGS = {
  es: ['Spanish', 'es-ES'], fr: ['French', 'fr-FR'], de: ['German', 'de-DE'], it: ['Italian', 'it-IT'],
  pt: ['Portuguese', 'pt-BR'], nl: ['Dutch', 'nl-NL'], tl: ['Filipino', 'fil-PH'], ja: ['Japanese', 'ja-JP'],
  zh: ['Chinese', 'zh-CN'], ko: ['Korean', 'ko-KR'], ru: ['Russian', 'ru-RU'], ar: ['Arabic', 'ar-SA'],
  hi: ['Hindi', 'hi-IN'], en: ['English', 'en-US'],
};

export const LESSON_MAX = 8000; // characters (it travels to the other player in one message)

const SEPS = ['\t', ' = ', '=', ' - ', ' – ', ' — '];

function split(line) {
  for (const s of SEPS) {
    const i = line.indexOf(s);
    if (i > 0) return [line.slice(0, i).trim(), line.slice(i + s.length).trim()];
  }
  return [line.trim(), ''];
}

// -> { items, bad }: items in the same shape as the built-in banks (kind 'v' word, kind 'c' gap),
// bad is the 1-based numbers of the lines that couldn't be read.
export function parseLesson(text) {
  const items = [], bad = [], seen = new Set();
  String(text || '').slice(0, LESSON_MAX).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const [left, right] = split(line);
    const gap = /\[([^\]]+)\]/.exec(left);
    let it;
    if (gap && gap[1].trim()) {
      const s = left.replace(gap[0], '___').replace(/\[|\]/g, '');
      it = { kind: 'c', lv: 'lesson', s, a: gap[1].trim(), o: [], en: right, note: '', key: 'L:' + s };
    } else if (left && right) {
      it = { kind: 'v', pos: 'l', lv: 'lesson', t: left, en: right, key: 'L:' + left };
    } else { bad.push(i + 1); return; }
    if (seen.has(it.key)) return;
    seen.add(it.key);
    items.push(it);
  });
  return { items, bad };
}

// One item back in lesson format (for "copy the misses as a lesson").
export function lessonLine(it) {
  if (it.kind === 'c') return it.s.replace('___', `[${it.a}]`) + (it.en ? ` = ${it.en}` : '');
  return `${it.t} = ${it.en}`;
}

// A short summary for the setup panel.
export function lessonSummary(text) {
  if (!String(text || '').trim()) return 'Paste one word or sentence per line: "el recibo = receipt", or "Hoy [hace] frío = It\'s cold today" for a gap.';
  const { items, bad } = parseLesson(text);
  const w = items.filter((i) => i.kind === 'v').length, s = items.length - w;
  const parts = [];
  if (w) parts.push(`${w} word${w > 1 ? 's' : ''}`);
  if (s) parts.push(`${s} sentence${s > 1 ? 's' : ''}`);
  let out = parts.length ? `✓ ${parts.join(' + ')} ready` : 'Nothing usable yet';
  if (items.length && items.length < 4) out += ' · with fewer than 4, every answer is typed';
  if (bad.length) out += ` · couldn't read line${bad.length > 1 ? 's' : ''} ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? '…' : ''} (needs "word = meaning" or a [gap])`;
  return out;
}
