'use strict';
(() => {
  const native = window.webkit?.messageHandlers?.dictation;
  const getSpeechRecognitionCtor = () => window.SpeechRecognition || window.webkitSpeechRecognition || null;

  const SPOKEN_NUMBER_WORDS = new Set([
    'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
    'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
    'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy',
    'eighty', 'ninety', 'hundred', 'thousand', 'million', 'billion', 'dollar', 'dollars',
    'percent', 'first', 'second', 'third', 'am', 'pm', 'clock'
  ]);

  const wordSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'word' })
    : null;

  function normalizeWords(text) {
    const raw = String(text || '').toLowerCase();
    if (!raw.trim()) return [];
    if (wordSegmenter && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(raw)) {
      const out = [];
      for (const seg of wordSegmenter.segment(raw)) {
        if (seg.isWordLike) out.push(seg.segment);
      }
      if (out.length) return out;
    }
    return raw
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  }

  function isLikelyNumberOrTimeReformat(prevWords, nextWords, incoming) {
    if (!/\d/.test(String(incoming || ''))) return false;
    if (!prevWords.length || nextWords.length > 3) return false;
    let hits = 0;
    for (const w of prevWords) {
      if (SPOKEN_NUMBER_WORDS.has(w)) hits += 1;
    }
    const ratio = hits / prevWords.length;
    const nextDigitWords = nextWords.filter(w => /\d/.test(w)).length;
    return hits >= 1 && ratio >= 0.6 && nextDigitWords >= 1 && nextWords.length <= prevWords.length;
  }

  function joinSegments(left, right) {
    const a = String(left || '').trim();
    const b = String(right || '').trim();
    if (!a) return b;
    if (!b) return a;
    const al = a.toLowerCase();
    const bl = b.toLowerCase();
    const isWordChar = (ch) => Boolean(ch && /[\p{L}\p{N}]/u.test(ch) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch));
    if (al === bl) return a;
    if (al.endsWith(bl)) {
      const beforeChar = al.length > bl.length ? al[al.length - bl.length - 1] : '';
      if (!beforeChar || !isWordChar(beforeChar) || !isWordChar(bl[0])) return a;
    }
    if (bl.startsWith(al)) {
      const afterChar = bl.length > al.length ? bl[al.length] : '';
      if (!afterChar || !isWordChar(afterChar) || !isWordChar(al[al.length - 1])) return b;
    }
    const cjkBoundary = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(a)
      && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(b);
    const joiner = (/^[,.;:!?。、！？)]/.test(b) || cjkBoundary) ? '' : ' ';
    return a + joiner + b;
  }

  function didResetUtterance(previous, incoming) {
    const prev = String(previous || '').trim();
    const next = String(incoming || '').trim();
    if (!prev || !next) return false;
    const prevWords = normalizeWords(prev);
    const nextWords = normalizeWords(next);
    if (!prevWords.length || !nextWords.length) return false;

    // Guard against in-place ASR number/currency/time reformats ("one hundred dollars" -> "$100").
    if (isLikelyNumberOrTimeReformat(prevWords, nextWords, next)) return false;

    const checkCount = Math.min(2, prevWords.length, nextWords.length);
    let prefixMatches = 0;
    for (let i = 0; i < checkCount; i++) {
      if (
        prevWords[i] === nextWords[i] ||
        prevWords[i].startsWith(nextWords[i]) ||
        nextWords[i].startsWith(prevWords[i])
      ) {
        prefixMatches += 1;
      }
    }
    if (prefixMatches === checkCount && nextWords.length >= Math.max(1, prevWords.length - 2)) {
      return false;
    }
    const prevSet = new Set(prevWords);
    let shared = 0;
    for (const w of nextWords) {
      if (prevSet.has(w)) shared += 1;
    }
    const overlapRatio = shared / Math.max(1, Math.min(prevWords.length, nextWords.length));
    if (prevWords.length >= 3 && nextWords.length >= 2 && prefixMatches === 0 && overlapRatio < 0.25) {
      return true;
    }
    // Formatted numeric/currency utterance (e.g. "$100") followed by an unrelated non-numeric word/phrase after a pause.
    if (/\d/.test(prev) && !/\d/.test(next) && nextWords.length >= 1 && prefixMatches === 0 && shared === 0) {
      return true;
    }
    if (prev.length >= 6 && next.length < Math.floor(prev.length * 0.7) && prefixMatches === 0) {
      return true;
    }
    if (prevWords.length >= 3 && nextWords.length <= Math.max(2, Math.floor(prevWords.length / 2)) && prefixMatches === 0) {
      return true;
    }
    return false;
  }

  function createSessionState({ before = '', after = '' } = {}) {
    return {
      before: String(before),
      after: String(after),
      needsLeadingSpace: before.length > 0 && !/[\s(\[{'"`/-]$/.test(before),
      needsTrailingSpace: after.length > 0 && !/^[\s.,!?;:)\]}'"`]/.test(after),
      committed: '',
      live: '',
    };
  }

  function commitLive(state) {
    const trimmed = String(state.live || '').trim();
    if (trimmed) {
      state.committed = joinSegments(state.committed, trimmed);
    }
    state.live = '';
    return state;
  }

  function applyUpdate(state, incoming, { isFinal = false, lockPrevious = false } = {}) {
    const text = String(incoming || '').trim();
    if (lockPrevious) {
      commitLive(state);
    }
    if (!text) {
      if (state.live) commitLive(state);
      return state;
    }
    if (state.live && didResetUtterance(state.live, text)) {
      commitLive(state);
    }
    const startsWithBoundary = (full, prefix) => {
      if (!prefix || !full) return false;
      const fl = full.toLowerCase();
      const pl = prefix.toLowerCase();
      if (!fl.startsWith(pl)) return false;
      if (fl.length === pl.length) return true;
      const prevCh = pl[pl.length - 1];
      const nextCh = fl[pl.length];
      const isNonCjkWord = (ch) => Boolean(ch && /[\p{L}\p{N}]/u.test(ch) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch));
      return !isNonCjkWord(prevCh) || !isNonCjkWord(nextCh);
    };
    if (isFinal) {
      if (startsWithBoundary(text, state.committed)) {
        state.committed = text;
      } else {
        state.committed = joinSegments(state.committed, text);
      }
      state.live = '';
    } else {
      if (startsWithBoundary(text, state.committed)) {
        state.live = text.slice(state.committed.length).trim();
      } else {
        state.live = text;
      }
    }
    return state;
  }

  function fullTranscript(state) {
    return joinSegments(state.committed, state.live);
  }

  function composeValue(state) {
    const spoken = fullTranscript(state);
    if (!spoken) {
      return { value: state.before + state.after, caret: state.before.length, spoken: '' };
    }
    const lead = state.needsLeadingSpace ? ' ' : '';
    const trail = state.needsTrailingSpace ? ' ' : '';
    const head = state.before + lead + spoken;
    return {
      value: head + trail + state.after,
      caret: head.length,
      spoken,
    };
  }

  window.G0DDictationCore = Object.freeze({
    normalizeWords,
    joinSegments,
    didResetUtterance,
    createSessionState,
    commitLive,
    applyUpdate,
    fullTranscript,
    composeValue,
  });

  if (typeof document === 'undefined') return;

  const buttons = document.querySelectorAll('[data-dictate]');
  let active = null;

  const getScopeId = () => {
    if (typeof window.G0DApp?.getSelectedId === 'function') return window.G0DApp.getSelectedId();
    return typeof selectedId !== 'undefined' ? selectedId : null;
  };

  const makeSessionId = () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  function formatElapsed(ms) {
    const secs = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function countWords(text) {
    return normalizeWords(text).length;
  }

  function mountBar(session) {
    if (typeof document.createElement !== 'function') return null;
    const host = session.input.closest?.('form') || session.input.parentElement;
    if (!host || typeof host.querySelector !== 'function') return null;
    let bar = host.querySelector('.dictation-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'dictation-bar';
      // Only .dictation-status-text is aria-live so the 1s timer never spams VoiceOver!
      bar.innerHTML =
        '<span class="dictation-dot" aria-hidden="true"></span>' +
        '<span class="dictation-meter" data-level="1" aria-hidden="true">' +
          '<span class="dictation-bar-col"></span>' +
          '<span class="dictation-bar-col"></span>' +
          '<span class="dictation-bar-col"></span>' +
          '<span class="dictation-bar-col"></span>' +
          '<span class="dictation-bar-col"></span>' +
        '</span>' +
        '<span class="dictation-status-text" role="status" aria-live="polite">Listening · pause anytime</span>' +
        '<span class="dictation-meta" aria-hidden="true">0:00</span>' +
        '<div class="dictation-bar-actions">' +
          '<button type="button" class="button button-quiet dictation-discard-btn" data-dictate-discard>Discard</button>' +
          '<button type="button" class="button button-secondary dictation-done-btn" data-dictate-done>Done</button>' +
        '</div>';
      const entry = host.querySelector('.composer-entry') || session.input;
      if (entry && entry.parentElement === host) {
        host.insertBefore(bar, entry);
      } else {
        host.prepend(bar);
      }
    }
    bar.hidden = false;
    bar.classList?.remove('hidden');
    const doneBtn = bar.querySelector('[data-dictate-done]');
    const discardBtn = bar.querySelector('[data-dictate-discard]');
    if (doneBtn) doneBtn.onclick = () => stop({ discard: false });
    if (discardBtn) discardBtn.onclick = () => stop({ discard: true });
    return bar;
  }

  function updateBar(session, statusText) {
    const bar = session?.bar;
    if (!bar) return;
    const label = bar.querySelector('.dictation-status-text');
    const meta = bar.querySelector('.dictation-meta');
    const words = countWords(fullTranscript(session.textState));
    if (label && statusText && label.textContent !== statusText) {
      label.textContent = statusText;
    }
    if (meta) {
      const elapsed = formatElapsed(Date.now() - session.startedAt);
      meta.textContent = words > 0 ? `${elapsed} · ${words} ${words === 1 ? 'word' : 'words'}` : elapsed;
    }
  }

  function setMeterLevel(session, level01) {
    const meter = session?.bar?.querySelector('.dictation-meter');
    if (!meter) return;
    const clamped = Math.max(0, Math.min(1, Number(level01) || 0));
    const bucket = clamped < 0.08 ? 0 : clamped < 0.22 ? 1 : clamped < 0.42 ? 2 : clamped < 0.65 ? 3 : clamped < 0.85 ? 4 : 5;
    meter.dataset.level = String(bucket);
  }

  function isSessionScopeValid(session) {
    if (!session || !session.input.isConnected || session.input.disabled || session.input.readOnly) return false;
    // Tree dialog dictation is scoped to the open worktree dialog rather than background chat selectedId
    if (session.input.id === 'composer-input' && session.scope !== getScopeId()) return false;
    return true;
  }

  function writeTranscript(session) {
    if (!isSessionScopeValid(session)) return;
    const { value, caret } = composeValue(session.textState);
    if (session.input.value !== value) {
      session.writing = true;
      session.input.value = value;
      try {
        session.input.setSelectionRange?.(caret, caret);
      } catch {}
      session.input.dispatchEvent(new Event('input', { bubbles: true }));
      session.writing = false;
    }
    updateBar(session);
  }

  function cleanupSession(session) {
    if (session.stopTimer) { typeof clearTimeout === 'function' && clearTimeout(session.stopTimer); session.stopTimer = null; }
    if (session.restartTimer) { typeof clearTimeout === 'function' && clearTimeout(session.restartTimer); session.restartTimer = null; }
    if (session.clockTimer) { typeof clearInterval === 'function' && clearInterval(session.clockTimer); session.clockTimer = null; }
    if (session.pulseTimer) { typeof clearTimeout === 'function' && clearTimeout(session.pulseTimer); session.pulseTimer = null; }
    if (session.bar) {
      session.bar.remove?.();
      session.bar = null;
    }
    if (active !== session) return;
    const formToSubmit = (!session.discarded && session.submitOnFinish && isSessionScopeValid(session))
      ? session.submitOnFinish
      : null;
    session.submitOnFinish = null;
    session.button.setAttribute('aria-pressed', 'false');
    session.button.classList?.remove('is-recording');
    session.button.title = 'Dictate message (⌘⇧M)';
    active = null;
    if (typeof renderComposer === 'function') renderComposer();
    if (formToSubmit && session.input?.value?.trim()) {
      setTimeout(() => {
        if (typeof formToSubmit.requestSubmit === 'function') formToSubmit.requestSubmit();
        else formToSubmit.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }, 0);
    }
  }

  function stop({ discard = false, immediate = false, preserveDomValue = false } = {}) {
    if (!active) return;
    const session = active;
    // Second Esc press during native flush finishes immediately without waiting 1200ms
    if (session.stopping && !discard && !immediate) {
      immediate = true;
    }
    session.stopping = true;

    if (session.restartTimer) { typeof clearTimeout === 'function' && clearTimeout(session.restartTimer); session.restartTimer = null; }
    if (session.stopTimer) { typeof clearTimeout === 'function' && clearTimeout(session.stopTimer); session.stopTimer = null; }

    if (discard && isSessionScopeValid(session)) {
      session.discarded = true;
      session.submitOnFinish = null;
      session.writing = true;
      session.input.value = session.originalValue;
      try {
        session.input.setSelectionRange?.(session.originalStart, session.originalEnd);
      } catch {}
      session.input.dispatchEvent(new Event('input', { bubbles: true }));
      session.writing = false;
    } else if (!preserveDomValue && !discard && isSessionScopeValid(session)) {
      commitLive(session.textState);
      writeTranscript(session);
    }

    try {
      if (native) {
        native.postMessage({ id: session.id, action: discard || immediate || preserveDomValue ? 'cancel' : 'stop' });
        if (!discard && !immediate && !preserveDomValue) {
          updateBar(session, session.submitOnFinish ? 'Sending…' : 'Finishing…');
          if (typeof setTimeout === 'function') {
            const waitMs = session.useWhisper ? 45000 : 1200;
            session.stopTimer = setTimeout(() => cleanupSession(session), waitMs);
          } else {
            cleanupSession(session);
          }
          return;
        }
      } else if (session.recognition) {
        const rec = session.recognition;
        session.recognition = null;
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        if (discard || immediate || preserveDomValue) rec.abort?.();
        else rec.stop?.();
      }
    } catch {}
    cleanupSession(session);
  }

  function handleNativeUpdate(session, text, isFinal, error) {
    if (active !== session) return;
    if (!isSessionScopeValid(session)) {
      // Scope changed (e.g. switched conversation) or input disabled -> stop WITHOUT touching DOM!
      stop({ discard: false, immediate: true, preserveDomValue: true });
      return;
    }
    if (typeof text === 'string' && text.trim()) {
      applyUpdate(session.textState, text, { isFinal: Boolean(isFinal) });
      writeTranscript(session);
      updateBar(session, session.stopping ? 'Finishing…' : 'Listening · pause anytime');
    } else if (isFinal) {
      commitLive(session.textState);
      writeTranscript(session);
    }
    if (error && (!session.stopping || session.useWhisper || session.mode === 'native-whisper') && typeof toast === 'function') {
      toast(error);
    }
    if (isFinal) {
      cleanupSession(session);
    }
  }

  function startWebRecognition(session) {
    if (active !== session || session.stopping) return;
    if (!isSessionScopeValid(session)) {
      stop({ discard: false, immediate: true, preserveDomValue: true });
      return;
    }
    const RecognitionCtor = getSpeechRecognitionCtor();
    if (!RecognitionCtor) return;
    const speech = new RecognitionCtor();
    session.recognition = speech;
    session.resultCommittedUpTo = 0;
    speech.continuous = true;
    speech.interimResults = true;
    speech.maxAlternatives = 1;
    speech.lang = navigator.language || 'en-US';

    speech.onspeechstart = () => {
      if (active !== session || !isSessionScopeValid(session)) return;
      setMeterLevel(session, 0.72);
      updateBar(session, 'Listening · speaking');
    };
    speech.onspeechend = () => {
      if (active !== session || !isSessionScopeValid(session)) return;
      setMeterLevel(session, 0.12);
      updateBar(session, 'Listening · paused (still recording)');
    };

    speech.onresult = (event) => {
      if (active !== session) return;
      if (!isSessionScopeValid(session)) {
        stop({ discard: false, immediate: true, preserveDomValue: true });
        return;
      }
      session.consecutiveErrors = 0;
      let interimChunk = '';
      for (let i = event.resultIndex || 0; i < event.results.length; i++) {
        const res = event.results[i];
        const transcript = String(res?.[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (res.isFinal) {
          if (i >= session.resultCommittedUpTo) {
            applyUpdate(session.textState, transcript, { isFinal: true });
            session.resultCommittedUpTo = i + 1;
          }
        } else {
          interimChunk = joinSegments(interimChunk, transcript);
        }
      }
      if (interimChunk) {
        applyUpdate(session.textState, interimChunk, { isFinal: false });
      }
      writeTranscript(session);
      setMeterLevel(session, interimChunk ? 0.68 : 0.35);
      if (session.pulseTimer && typeof clearTimeout === 'function') clearTimeout(session.pulseTimer);
      if (typeof setTimeout === 'function') {
        session.pulseTimer = setTimeout(() => {
          if (active === session) setMeterLevel(session, 0.14);
        }, 350);
      }
    };

    speech.onerror = (event) => {
      if (active !== session) return;
      const errCode = String(event?.error || '');
      if (errCode === 'no-speech' || errCode === 'aborted') {
        if (isSessionScopeValid(session)) {
          commitLive(session.textState);
          writeTranscript(session);
          setMeterLevel(session, 0.06);
          updateBar(session, 'Listening · pause anytime');
        }
        return;
      }
      if (errCode === 'not-allowed' || errCode === 'service-not-allowed' || errCode === 'audio-capture') {
        if (typeof toast === 'function') {
          toast('Allow microphone access in your browser or System Settings to dictate.');
        }
        stop({ discard: false, immediate: true, preserveDomValue: true });
        return;
      }
      session.consecutiveErrors = (session.consecutiveErrors || 0) + 1;
      if (session.consecutiveErrors >= 4) {
        if (typeof toast === 'function') toast('Dictation paused: ' + errCode);
        stop({ discard: false, immediate: true, preserveDomValue: true });
      }
    };

    speech.onend = () => {
      if (active !== session) return;
      if (!isSessionScopeValid(session)) {
        stop({ discard: false, immediate: true, preserveDomValue: true });
        return;
      }
      commitLive(session.textState);
      writeTranscript(session);
      if (session.stopping) {
        cleanupSession(session);
        return;
      }
      setMeterLevel(session, 0.08);
      updateBar(session, 'Listening · pause anytime');
      if (typeof setTimeout === 'function') {
        session.restartTimer = setTimeout(() => {
          if (active === session && !session.stopping) {
            try {
              startWebRecognition(session);
            } catch {
              cleanupSession(session);
            }
          }
        }, 150);
      }
    };

    speech.start();
  }

  for (const button of buttons) {
    button.innerHTML =
      '<svg aria-hidden="true" viewBox="0 0 20 20"><rect x="7.5" y="2.8" width="5" height="9.4" rx="2.5"/><path d="M4.8 9.8a5.2 5.2 0 0 0 10.4 0M10 15v2.5M7.5 17.5h5"/></svg>';
    button.setAttribute('aria-pressed', 'false');
    const input = document.getElementById(button.dataset.dictate);
    if (!input) continue;

    input.addEventListener('input', () => {
      // P0-4 FIX: If user manually edits (Backspace / typing) while dictating,
      // stop the mic WITHOUT overwriting their edit!
      if (active?.input === input && !active.writing) {
        stop({ discard: false, immediate: true, preserveDomValue: true });
      }
    });

    button.onclick = () => {
      if (active?.button === button) {
        stop({ discard: false });
        return;
      }
      if (input.disabled || input.readOnly) return;
      if (active) stop({ discard: false, immediate: true, preserveDomValue: true });
      input.focus();

      if (!native && !getSpeechRecognitionCtor()) {
        if (typeof toast === 'function') {
          toast('Use system dictation in this field, or open the Mac app for microphone input.');
        }
        return;
      }

      const selStart = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
      const selEnd = Number.isInteger(input.selectionEnd) ? input.selectionEnd : input.value.length;
      const session = {
        id: makeSessionId(),
        input,
        button,
        originalValue: input.value,
        originalStart: selStart,
        originalEnd: selEnd,
        textState: createSessionState({
          before: input.value.slice(0, selStart),
          after: input.value.slice(selEnd),
        }),
        scope: getScopeId(),
        startedAt: Date.now(),
        stopping: false,
        writing: false,
        consecutiveErrors: 0,
        bar: null,
        clockTimer: null,
        restartTimer: null,
        stopTimer: null,
        pulseTimer: null,
        recognition: null,
      };
      active = session;
      button.setAttribute('aria-pressed', 'true');
      button.classList?.add('is-recording');
      button.title = 'Click again to stop dictation (keeps text · Esc)';
      session.bar = mountBar(session);
      if (typeof renderComposer === 'function') renderComposer();
      updateBar(session, 'Listening · pause anytime');
      if (typeof setInterval === 'function') {
        session.clockTimer = setInterval(() => {
          if (active === session) updateBar(session);
        }, 1000);
      }

      try {
        if (native) {
          const useWhisper = Boolean(whisperInfo?.available);
          session.useWhisper = useWhisper;
          session.mode = useWhisper ? 'native-whisper' : 'native-speech';
          if (useWhisper) {
            session.whisperSeq = 0;
            session.whisperPartialInFlight = false;
            session.whisperFinalizing = false;
            updateBar(session, 'Listening · Whisper');
            native.postMessage({ id: session.id, action: 'start', captureWavOnly: true });
          } else {
            const onDeviceOnly = Boolean(window.G0DApp?.getState?.()?.privacy?.settings?.localOnly);
            if (whisperInfo?.installable && !whisperInfo?.installing && !onDeviceOnly && !whisperSetupAttempted) {
              triggerWhisperAutoSetup();
              if (typeof toast === 'function') {
                toast('Setting up local uncensored Whisper in the background — using system speech for this turn.');
              }
            } else {
              loadWhisperStatus();
            }
            native.postMessage({ id: session.id, action: 'start', ...(onDeviceOnly ? { onDeviceOnly: true } : {}) });
          }
        } else {
          startWebRecognition(session);
        }
      } catch (error) {
        if (typeof toast === 'function') toast(error?.message || 'Could not start dictation.');
        cleanupSession(session);
      }
    };
  }

  let whisperInfo = null;
  let whisperSetupAttempted = false;
  const loadWhisperStatus = () => {
    if (typeof fetch !== 'function') return Promise.resolve(null);
    return fetch('/api/voice/status')
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (data && typeof data === 'object') whisperInfo = data; return whisperInfo; })
      .catch(() => null);
  };
  const triggerWhisperAutoSetup = () => {
    if (whisperSetupAttempted || typeof fetch !== 'function') return Promise.resolve(null);
    if (window.G0DApp?.getState?.()?.privacy?.settings?.localOnly) return Promise.resolve(null);
    whisperSetupAttempted = true;
    if (whisperInfo && typeof whisperInfo === 'object') {
      whisperInfo = { ...whisperInfo, installing: true };
    }
    return fetch('/api/voice/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
      body: '{}',
    })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data?.status && typeof data.status === 'object') {
          whisperInfo = data.status;
          if (whisperInfo.available && typeof toast === 'function') {
            toast('Local uncensored Whisper is ready for voice dictation.');
          }
        } else {
          return loadWhisperStatus();
        }
        return whisperInfo;
      })
      .catch(() => loadWhisperStatus());
  };
  loadWhisperStatus();

  async function transcribeWhisperWav(session, wavBase64, isFinal = true) {
    if (!isFinal) {
      if (!wavBase64 || session.stopping || session.whisperFinalizing || session.whisperPartialInFlight) return;
      session.whisperPartialInFlight = true;
      const seq = (session.whisperSeq || 0) + 1;
      session.whisperSeq = seq;
      try {
        const res = await fetch('/api/voice/transcribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
          body: JSON.stringify({ wavBase64 }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok && active?.id === session.id && !session.stopping && !session.whisperFinalizing && seq === session.whisperSeq) {
          const text = String(data.text || '').trim();
          if (text) {
            session.textState.committed = '';
            session.textState.live = text;
            writeTranscript(session);
            updateBar(session, 'Listening · Whisper');
          }
        }
      } catch {
        // Ignore transient partial errors; final pass will transcribe the full buffer.
      } finally {
        session.whisperPartialInFlight = false;
      }
      return;
    }

    session.whisperFinalizing = true;
    session.whisperSeq = (session.whisperSeq || 0) + 1;
    if (session.stopTimer) { clearTimeout(session.stopTimer); session.stopTimer = null; }
    if (!wavBase64) {
      cleanupSession(session);
      return;
    }
    updateBar(session, 'Transcribing (Whisper)…');
    try {
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-g0d-request': '1' },
        body: JSON.stringify({ wavBase64 }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        if (res.status === 503 || data?.code === 'WHISPER_START_FAILED' || data?.code === 'WHISPER_UNAVAILABLE') {
          whisperInfo = { ...(whisperInfo || {}), available: false };
        }
        throw new Error(data?.error || `Whisper HTTP ${res.status}`);
      }
      if (active?.id === session.id) {
        // Reset partial live buffer so the full-audio final pass commits cleanly without duplication.
        session.textState.committed = '';
        session.textState.live = '';
        handleNativeUpdate(session, data.text || '', true, '');
      }
    } catch (err) {
      if (active?.id === session.id) {
        const fallbackNote = whisperInfo?.available === false ? ' Switched to system speech for next dictation.' : '';
        handleNativeUpdate(session, '', true, (err?.message || 'Local Whisper transcription failed.') + fallbackNote);
      }
    }
  }

  window.addEventListener('godcode-dictation', (e) => {
    const d = e.detail;
    if (d && active?.id === d.id) {
      if (d.wavBase64 !== undefined && active.useWhisper) {
        if (d.error) {
          handleNativeUpdate(active, '', true, d.error);
        } else {
          transcribeWhisperWav(active, d.wavBase64, Boolean(d.final));
        }
        return;
      }
      handleNativeUpdate(active, d.text, d.final, d.error);
    }
  });

  window.addEventListener('godcode-dictation-level', (e) => {
    const d = e.detail;
    if (d && active?.id === d.id && !active.stopping) {
      setMeterLevel(active, d.level);
    }
  });

  // Escape finishes dictation cleanly (keeps text); Cmd/Ctrl+Shift+M toggles voice dictation.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && active) {
      event.preventDefault();
      event.stopImmediatePropagation();
      stop({ discard: false });
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && String(event.key || '').toLowerCase() === 'm') {
      if (active) {
        event.preventDefault();
        stop({ discard: false });
        return;
      }
      if (document.querySelector?.('dialog[open]')) return;
      const targetBtn = document.querySelector?.('[data-dictate="composer-input"]');
      if (targetBtn && !targetBtn.disabled) {
        event.preventDefault();
        targetBtn.onclick?.();
      }
    }
  }, true);

  window.G0DDictation = Object.freeze({
    isActive: () => Boolean(active),
    flushAndStop: () => { if (active) stop({ discard: false, immediate: true }); },
  });

  // P0-5 FIX: Commit & stop dictation cleanly BEFORE switching conversations in the sidebar!
  document.addEventListener('pointerdown', (event) => {
    if (!active || active.input?.id !== 'composer-input') return;
    if (event.target?.closest?.('[data-select-task], #new-thread, #sidebar-brand')) {
      stop({ discard: false, immediate: true });
    }
  }, true);

  document.addEventListener('submit', (event) => {
    if (!active) return;
    const form = event.target;
    const belongsToForm = Boolean(form && active.input?.closest?.('form') === form);
    if (belongsToForm && native && !active.stopping) {
      event.preventDefault();
      event.stopImmediatePropagation();
      active.submitOnFinish = form;
      stop({ discard: false, immediate: false });
      return;
    }
    if (belongsToForm && native && active.stopping) {
      event.preventDefault();
      event.stopImmediatePropagation();
      active.submitOnFinish = form;
      return;
    }
    stop({ discard: false, immediate: true });
  }, true);

  document.getElementById('tree-dialog')?.addEventListener('close', () => {
    if (active) stop({ discard: false, immediate: true, preserveDomValue: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && active && !native) {
      stop({ discard: false, immediate: true });
    }
  });
  for (const id of ['tree-new', 'tree-list', 'tree-folder']) {
    const control = document.getElementById(id);
    control?.addEventListener(id === 'tree-new' ? 'click' : 'change', () => {
      if (active) stop({ discard: false, immediate: true, preserveDomValue: true });
    });
  }
  window.addEventListener('pagehide', () => {
    if (active) stop({ discard: false, immediate: true, preserveDomValue: true });
  });
})();
