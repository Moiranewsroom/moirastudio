/* Moira script grammar: what the [bracketed] tags in a story's script mean, how many words are
   read, and how long the story runs. One copy for the desk, the prompters and Director
   (docs/grammar-module-design.md; the contract note, §4.2).

   A plain script with no DOM and no Supabase, like desk-shared.js: a page loads it with a
   script tag (src="moira-grammar.js") and reads window.MoiraGrammar. In Node, require() or
   import() it (module.exports is the same object). Tests inline it into pages, so it must never
   contain a closing script tag, even in a comment.

   The grammar:
     [CLIP:m:ss Title | SOT/OFF | LW: last words | FILE: name.mp4]   a clip; every part optional
     [STRAP: Name | Job]                                            a lower third
     [CAM n]                                                        cut to camera n (1–2 digits)
     [anything else]                                                a direction: for people, never read
   A tag closes on its own line. Text in a bracket that never closes, or spans a line break,
   is words to read like any other (Andy, 2026-12-16); scriptTiming() counts such brackets so the
   desk can warn. */
(function (root) {
    'use strict';

    // Bump when an existing tag changes meaning. A new tag that older readers safely treat as a
    // direction doesn't need a bump.
    const GRAMMAR_VERSION = 1;

    const TAG_RE = /\[([^\]\n]+)\]/g;
    const CLIP_FORMATS = new Set(['WRAP', 'CLIP', 'OOV', 'ULAY', 'OOV/CLIP', 'ULAY/CLIP', 'PKG', 'VT']);
    const OFF_FORMATS = new Set(['OOV', 'ULAY']);   // clips default to OFF here, SOT elsewhere
    const DEFAULT_WPM = 120;

    // Placeholders from the desk's insert buttons, ignored if left untouched.
    const PLACEHOLDERS = new Set(['clip title', 'last words', 'name', 'job title', 'direction']);
    const realValue = (v) => (PLACEHOLDERS.has(v.trim().toLowerCase()) ? '' : v.trim());

    const formatOf = (format) => String(format ?? '').trim().toUpperCase();
    const countWords = (text) => String(text ?? '').split(/\s+/).filter(Boolean).length;
    const wpmOf = (wpm) => (Number(wpm) >= 60 && Number(wpm) <= 400 ? Number(wpm) : DEFAULT_WPM);

    // CLIP, then optionally ":m:ss" (seconds one or two digits), then an optional stray colon:
    // [CLIP:0:12 Floods], [CLIP:0:5 Floods] (0:05) and [CLIP: Floods] all have the title Floods.
    const CLIP_RE = /^CLIP\b(?:\s*:\s*(\d+):(\d{1,2})(?!\d))?\s*:?\s*([\s\S]*)$/i;

    /* One tag's inner text → what it means. */
    function parseTag(inner) {
        const t = String(inner ?? '').trim();
        let m = t.match(CLIP_RE);
        if (m) {
            let title = '', sound = null, lastWords = null, file = null;
            for (const part of m[3].split('|').map((x) => x.trim()).filter(Boolean)) {
                if (/^(SOT|OFF)$/i.test(part)) sound = part.toUpperCase();   // the last one wins
                else if (/^FILE\b/i.test(part)) file = part.replace(/^FILE\b\s*:?\s*/i, '').trim() || null;
                else if (/^LW\b/i.test(part)) lastWords = realValue(part.replace(/^LW\b\s*:?\s*/i, '')) || null;
                else if (!title) title = realValue(part);
            }
            const timed = m[1] !== undefined;
            const seconds = timed ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
            const duration = timed ? `${parseInt(m[1], 10)}:${m[2].padStart(2, '0')}` : '';
            return { kind: 'clip', title, duration, seconds, sound, lastWords, file };
        }
        m = t.match(/^STRAP\b\s*:?\s*([\s\S]*)$/i);
        if (m) {
            const [name = '', ...rest] = m[1].split('|').map((x) => realValue(x));
            return { kind: 'strap', name, role: rest.filter(Boolean).join(' | ') };
        }
        // Strict: [Camera two please] stays a direction.
        m = t.match(/^CAM\s*(\d{1,2})$/i);
        if (m) return { kind: 'cam', camera: m[1], text: t };
        return { kind: 'direction', text: realValue(t) };
    }

    /* Brackets that open but never close on their line: their text is read, and the desk warns. */
    function unclosedBrackets(script) {
        return (String(script ?? '').replace(TAG_RE, '').match(/\[/g) || []).length;
    }

    /* The script in order: { kind: 'read', text } between tags, and each tag as parseTag gives
       it, with its source text as `raw`. */
    function elements(script) {
        const text = String(script ?? '');
        const out = [];
        let last = 0;
        for (const m of text.matchAll(TAG_RE)) {
            if (m.index > last) out.push({ kind: 'read', text: text.slice(last, m.index) });
            out.push({ ...parseTag(m[1]), raw: m[0] });
            last = m.index + m[0].length;
        }
        if (last < text.length) out.push({ kind: 'read', text: text.slice(last) });
        return out;
    }

    /* Words read aloud, read time, and clip time. A SOT clip adds its length to the read.
       An OFF clip (the default in OOV and ULAY) plays under the words after it, up to the next
       clip or [CAM n], so it adds only what its pictures run past that read. An OFF clip then a
       SOT clip of the same file is one clip (OOV/SOT cut as one). Director's storyDur times
       stories by the same rule. */
    function scriptTiming(script, format = '', wpm = DEFAULT_WPM) {
        const fmt = formatOf(format);
        const perMin = wpmOf(wpm);
        const secsOf = (w) => Math.round(w * 60 / perMin);
        let words = 0, clips = 0, clipSeconds = 0, addSeconds = 0, offReadSeconds = 0;
        let off = null;                       // the OFF clip being read over: { seconds, words, file }
        const closeOff = () => {
            if (!off) return;
            const r = secsOf(off.words);
            offReadSeconds += r;
            addSeconds += Math.max(0, off.seconds - r);
            off = null;
        };
        for (const el of elements(script)) {
            if (el.kind === 'read') {
                const n = countWords(el.text);
                words += n;
                if (off) off.words += n;
            } else if (el.kind === 'clip') {
                clips++; clipSeconds += el.seconds;
                const sound = el.sound || (OFF_FORMATS.has(fmt) ? 'OFF' : 'SOT');
                if (sound === 'SOT' && off && off.file && el.file === off.file) {
                    // one file: the sound comes up where the OFF part ends (or the read, if untimed)
                    off.seconds = (off.seconds || secsOf(off.words)) + el.seconds;
                    closeOff();
                } else {
                    closeOff();
                    if (sound === 'OFF') off = { seconds: el.seconds, words: 0, file: el.file };
                    else addSeconds += el.seconds;
                }
            } else if (el.kind === 'cam') closeOff();
        }
        closeOff();
        const readSeconds = secsOf(words);
        const formatClip = !clips && CLIP_FORMATS.has(fmt);
        return {
            words, readSeconds, clips, clipSeconds, offReadSeconds, formatClip,
            estSeconds: readSeconds + addSeconds, unclosed: unclosedBrackets(script),
        };
    }

    const api = Object.freeze({
        GRAMMAR_VERSION, TAG_RE, CLIP_FORMATS, OFF_FORMATS, DEFAULT_WPM,
        parseTag, elements, scriptTiming, unclosedBrackets, countWords, formatOf,
    });
    root.MoiraGrammar = api;
    if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
