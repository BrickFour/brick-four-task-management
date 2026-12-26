import React, { useEffect, useRef, useState } from 'react';
import { Mic, ChevronDown } from 'lucide-react';
import { apiClient } from '../api/client';

/**
 * Dictation for a single field: tap the mic, speak, and the words are added to the field.
 * Tap "Stop" (or stay silent) to finish. Uses the browser's speech recognition (Chrome / Edge).
 *
 * "Auto" (the default) records the clip and lets the server work out the language (English,
 * Hindi, Marathi or any other) and write it in that language's script. A fixed language can still
 * be picked from the dropdown; that uses the browser's own recognition. The choice is remembered
 * for every voice button in the app.
 */

const AUTO = 'auto';
const MAX_RECORD_MS = 60_000;

const LANGS = [
  { code: AUTO, short: 'Auto', label: 'Auto-detect language' },
  { code: 'en-IN', short: 'EN', label: 'English' },
  { code: 'hi-IN', short: 'हिंदी', label: 'हिंदी (Hindi)' },
  { code: 'mr-IN', short: 'मराठी', label: 'मराठी (Marathi)' },
];
// New key so everyone starts on Auto, whatever they picked before.
const STORAGE_KEY = 'voice_input_lang_v2';
const LANG_EVENT = 'voice-input-lang-change';

function getCtor(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition || null;
}

function canRecord(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as any).MediaRecorder !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

function readLang(): string {
  const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
  const fallback = canRecord() ? AUTO : 'en-IN';
  if (!LANGS.some((l) => l.code === saved)) return fallback;
  if (saved === AUTO && !canRecord()) return 'en-IN';
  if (saved !== AUTO && !getCtor()) return fallback;
  return saved as string;
}

function pickMime(): string {
  const MR = (window as any).MediaRecorder;
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) {
    if (MR.isTypeSupported?.(t)) return t;
  }
  return '';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Adds dictated text to plain text, with a space in between. */
export function appendSpoken(prev: string, spoken: string): string {
  const add = spoken.trim();
  if (!add) return prev;
  const base = prev.replace(/\s+$/, '');
  if (!base) return add.charAt(0).toUpperCase() + add.slice(1);
  return `${base} ${add}`;
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Adds dictated text to rich-text HTML (continuing the last paragraph, or as a new one). */
export function appendSpokenHtml(prevHtml: string, spoken: string): string {
  const add = spoken.trim();
  if (!add) return prevHtml;
  const text = escapeHtml(add.charAt(0).toUpperCase() + add.slice(1));
  const base = (prevHtml || '').replace(/(?:<br\s*\/?>|\s|&nbsp;)+$/i, '');
  if (!base || /^<p>\s*<\/p>$/i.test(base)) return `<p>${text}</p>`;
  if (/<\/p>$/i.test(base)) return base.replace(/<\/p>$/i, ` ${escapeHtml(add)}</p>`);
  if (/<\/(?:div|ul|ol|li|h\d|blockquote|pre)>$/i.test(base)) return `${base}<p>${text}</p>`;
  return `${base} ${escapeHtml(add)}`;
}

interface VoiceInputButtonProps {
  /** Called with each finished phrase; the caller appends it to its field. */
  onText: (text: string) => void;
  /** Positioning classes from the caller (e.g. "absolute right-2 top-1/2 -translate-y-1/2"). */
  className?: string;
  disabled?: boolean;
}

export function VoiceInputButton({ onText, className = '', disabled }: VoiceInputButtonProps) {
  const [supported] = useState(() => !!getCtor() || canRecord());
  const [lang, setLang] = useState(readLang);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<any>(null);
  // Auto mode: the active MediaRecorder, its mic stream and the 60 s safety timer.
  const mediaRef = useRef<{ recorder: any; stream: MediaStream; timer: number; cancelled: boolean } | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  // Keep every voice button on the page in the same language.
  useEffect(() => {
    const sync = () => setLang(readLang());
    window.addEventListener(LANG_EVENT, sync);
    return () => window.removeEventListener(LANG_EVENT, sync);
  }, []);

  const releaseMedia = (cancel: boolean) => {
    const m = mediaRef.current;
    if (!m) return;
    m.cancelled = m.cancelled || cancel;
    window.clearTimeout(m.timer);
    if (m.recorder.state !== 'inactive') m.recorder.stop();
    m.stream.getTracks().forEach((t) => t.stop());
  };

  // Stop listening when the field disappears (modal closed, page changed).
  useEffect(
    () => () => {
      recRef.current?.abort?.();
      releaseMedia(true);
    },
    []
  );

  // Hide the error hint after a few seconds.
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(() => setError(null), 5000);
    return () => clearTimeout(t);
  }, [error]);

  if (!supported) return null;

  const changeLang = (next: string) => {
    localStorage.setItem(STORAGE_KEY, next);
    setLang(next);
    window.dispatchEvent(new Event(LANG_EVENT));
    if (listening) {
      recRef.current?.abort?.();
      releaseMedia(true);
      setListening(false);
    }
  };

  const stop = () => {
    if (mediaRef.current) releaseMedia(false);
    else recRef.current?.stop?.();
  };

  // Auto mode: record, then let the server detect the language and transcribe.
  const startAuto = async () => {
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e: any) {
      setError(
        e?.name === 'NotAllowedError' || e?.name === 'SecurityError'
          ? 'Microphone is blocked. Allow it in your browser settings.'
          : 'Could not start the microphone.'
      );
      return;
    }
    const mime = pickMime();
    const MR = (window as any).MediaRecorder;
    const recorder = mime ? new MR(stream, { mimeType: mime }) : new MR(stream);
    const chunks: Blob[] = [];
    const entry = { recorder, stream, timer: 0, cancelled: false };
    recorder.ondataavailable = (e: any) => e.data && e.data.size > 0 && chunks.push(e.data);
    recorder.onstop = async () => {
      if (mediaRef.current === entry) mediaRef.current = null;
      stream.getTracks().forEach((t) => t.stop());
      setListening(false);
      if (entry.cancelled) return;
      const type = (recorder.mimeType || mime || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type });
      if (blob.size < 1500) {
        setError('Didn’t hear anything. Tap the mic and speak.');
        return;
      }
      setTranscribing(true);
      try {
        const audio_base64 = await blobToBase64(blob);
        const res: any = await apiClient.post('/speech/transcribe', { audio_base64, mime_type: type });
        const text = String(res?.data?.text || '').trim();
        if (text) onTextRef.current(text);
        else setError('Didn’t catch that. Please try again.');
      } catch (err: any) {
        setError(err?.response?.data?.error?.message || 'Could not convert speech to text. Please try again.');
      } finally {
        setTranscribing(false);
      }
    };
    entry.timer = window.setTimeout(() => releaseMedia(false), MAX_RECORD_MS);
    mediaRef.current = entry;
    recorder.start();
    setListening(true);
  };

  const start = () => {
    if (lang === AUTO) {
      startAuto();
      return;
    }
    const Ctor = getCtor();
    if (!Ctor) return;
    setError(null);
    const rec = new Ctor();
    rec.lang = lang;
    // Chrome on Android repeats phrases in continuous mode — take one utterance there.
    rec.continuous = !/android/i.test(navigator.userAgent);
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal && r[0]?.transcript?.trim()) onTextRef.current(r[0].transcript.trim());
      }
    };
    rec.onerror = (e: any) => {
      if (e.error === 'aborted') return;
      setError(
        e.error === 'not-allowed' || e.error === 'service-not-allowed'
          ? 'Microphone is blocked. Allow it in your browser settings.'
          : e.error === 'no-speech'
            ? 'Didn’t hear anything. Tap the mic and speak.'
            : e.error === 'network'
              ? 'Voice typing needs an internet connection.'
              : `Voice typing error: ${e.error}`
      );
    };
    rec.onend = () => {
      if (recRef.current === rec) recRef.current = null;
      setListening(false);
    };
    try {
      rec.start();
      recRef.current = rec;
      setListening(true);
    } catch {
      setError('Could not start the microphone.');
    }
  };

  const current = LANGS.find((l) => l.code === lang) || LANGS[0];
  // The caller usually positions this absolutely inside its field; otherwise it needs its own
  // positioning context for the error hint. (Never both — "relative" would override "absolute".)
  const position = /\b(absolute|fixed)\b/.test(className) ? '' : 'relative';

  return (
    <div className={`${position} z-10 inline-flex items-center h-8 rounded-lg border shadow-sm overflow-visible ${
      listening ? 'border-rose-300 bg-rose-50' : 'border-slate-200 bg-white'
    } ${className}`}>
      {/* Speech language */}
      <label className="relative flex items-center h-full pl-2 pr-1 border-r border-slate-200 cursor-pointer hover:bg-slate-50 rounded-l-lg">
        <span className="text-[11px] font-bold text-slate-700 leading-none">{current.short}</span>
        <ChevronDown size={12} className="ml-0.5 text-slate-400" />
        <select
          value={lang}
          onChange={(e) => changeLang(e.target.value)}
          className="absolute inset-0 opacity-0 cursor-pointer"
          title="Speech language"
          aria-label="Speech language"
        >
          {LANGS.filter((l) => (l.code === AUTO ? canRecord() : !!getCtor())).map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </label>

      {/* Mic / Stop */}
      <button
        type="button"
        disabled={disabled || transcribing}
        onMouseDown={(e) => e.preventDefault()} // keep the caret/selection in the field
        onClick={() => (listening ? stop() : start())}
        className={`flex items-center gap-1.5 h-full px-2.5 rounded-r-lg text-[11px] font-bold transition-colors disabled:opacity-40 ${
          listening ? 'bg-rose-600 text-white hover:bg-rose-700' : 'text-indigo-600 hover:bg-indigo-50'
        }`}
        title={listening ? 'Listening… click to stop' : `Speak to type (${current.label})`}
        aria-label={listening ? 'Stop voice typing' : 'Start voice typing'}
      >
        {transcribing ? (
          <>
            <span className="w-3 h-3 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
            <span>Typing…</span>
          </>
        ) : listening ? (
          <>
            <span className="relative flex w-2 h-2">
              <span className="absolute inline-flex w-full h-full rounded-full bg-white opacity-75 animate-ping" />
              <span className="relative inline-flex w-2 h-2 rounded-full bg-white" />
            </span>
            <span>Stop</span>
          </>
        ) : (
          <Mic size={15} strokeWidth={2.25} />
        )}
      </button>

      {error && (
        <div
          role="alert"
          onClick={() => setError(null)}
          className="absolute right-0 top-full mt-1.5 z-30 w-60 text-[11px] font-medium text-rose-700 bg-white border border-rose-200 rounded-lg px-2.5 py-1.5 shadow-lg cursor-pointer"
        >
          {error}
        </div>
      )}
    </div>
  );
}
