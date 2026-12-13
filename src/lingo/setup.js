// The Lingo Duel setup block. The same controls appear on the main menu (host), the join screen
// and the pause menu, so they're written once here and dropped into each .lg-setup placeholder.
// They're plain [data-setting] controls: main.js stores and syncs them like every other setting.
import { LESSON_LANGS, lessonSummary } from './lesson.js';

const LEVEL_OPTS = '<option value="auto">Auto (moves with you)</option><option value="a2">A2 · basics</option><option value="b1">B1 · intermediate</option><option value="b2">B2 · upper int.</option><option value="c1">C1 · advanced</option>';
const LANG_OPTS = Object.entries(LESSON_LANGS).map(([k, [name]]) => `<option value="${k}">${name}</option>`).join('');

function html(where) {
  const lesson =
    `<div class="lg-lesson">` +
    `<label class="field"><span class="lg-lesson-label">Lesson words</span><textarea data-setting="lgLesson" rows="4" spellcheck="false" placeholder="el recibo = receipt&#10;la factura / la cuenta = bill&#10;Hoy [hace] frío = It's cold today"></textarea></label>` +
    `<p class="hint small lg-lesson-sum"></p>` +
    `<div class="row lg-lesson-row"><label class="field"><span>Spoken in</span><select data-setting="lgLessonLang">${LANG_OPTS}</select></label>` +
    `<button type="button" class="ghost lg-misses">Last misses</button></div>` +
    `</div>`;
  return (
    `<label class="field"><span>I'm the</span><select data-setting="lgRole"><option value="learn">Learner</option><option value="tutor">Tutor</option></select></label>` +
    `<p class="hint small lg-role-hint"></p>` +
    `<div class="lg-learn">` +
    `<div class="row lg-pick">` +
    `<label class="field"><span>I'm learning</span><select data-setting="lgLang"><option value="es">Spanish</option><option value="fr">French</option></select></label>` +
    `<label class="field"><span>My level</span><select data-setting="lgLevel">${LEVEL_OPTS}</select></label>` +
    `</div>` +
    `<label class="field"><span>I answer by</span><select data-setting="lgStyle"><option value="mix">A mix of both (typed ones load 2)</option><option value="pick">Picking 1 of 4 (1 round each)</option><option value="type">Typing it (2 rounds each)</option></select></label>` +
    `<label class="field lg-pickby"><span>I pick by</span><select data-setting="lgPick"><option value="shoot">Shooting the answer in the sky (pistol)</option><option value="keys">Keys 1–4 or taps</option></select></label>` +
    `<label class="field"><span>Questions</span><select data-setting="lgMix"><option value="mixed">Built-in words, phrases and sentences</option><option value="sent">Built-in sentences only (fill the gap)</option><option value="lesson">My lesson words (below)</option></select></label>` +
    `<label class="check"><input data-setting="lgVoice" type="checkbox" /> Say each answer aloud</label>` +
    `</div>` +
    (where === 'pause' ? '' : lesson)
  );
}

export function injectLingoSetup() {
  document.querySelectorAll('.lg-setup').forEach((el) => (el.innerHTML = html(el.dataset.where)));
}

// Show what fits the role: a tutor sets the lesson; a learner sees the lesson box only when
// they've chosen to practise their own list.
export function syncLingoSetup(s) {
  const tutor = s.lgRole === 'tutor';
  document.querySelectorAll('.lg-setup').forEach((el) => {
    const q = (c) => el.querySelector(c);
    q('.lg-learn').style.display = tutor ? 'none' : '';
    q('.lg-pickby').style.display = s.lgStyle === 'type' ? 'none' : '';
    q('.lg-role-hint').textContent = tutor
      ? "Your learner practises the lesson words below (or their own level if it's empty). You see each answer live and can accept a close one (Y, or tap ✓). You get a round every 7 s."
      : 'Reload (R) opens a question; every right answer loads a round. If your tutor sets lesson words, you get those.';
    const ls = q('.lg-lesson');
    if (!ls) return;
    ls.style.display = tutor || s.lgMix === 'lesson' ? '' : 'none';
    q('.lg-lesson-label').textContent = tutor ? "Lesson words for my learner" : 'My lesson words';
    q('.lg-lesson-sum').textContent = lessonSummary(s.lgLesson);
  });
}

// "Load last misses": the items missed in the last match, already in lesson format.
export function lastMisses() {
  try { return localStorage.getItem('draxxed.lingo.misses') || ''; } catch { return ''; }
}
