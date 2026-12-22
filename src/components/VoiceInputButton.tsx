import React, { useEffect, useRef, useState } from 'react';
import { Mic, ChevronDown } from 'lucide-react';

/**
 * Dictation for a single field: tap the mic, speak, and the words are added to the field.
 * Tap "Stop" (or stay silent) to finish. Uses the browser's speech recognition (Chrome / Edge).
 *
 * The speech language (English / Hindi / Marathi) is picked from the small dropdown next to the
 * mic and remembered for every voice button in the app.
 */

const LANGS = [
  { code: 'en-IN', short: 'EN', label: 'English' },
  { code: 'hi-IN', short: 'हिंदी', label: 'हिंदी (Hindi)' },
  { code: 'mr-IN', short: 'मराठी', label: 'मराठी (Marathi)' },
];
const STORAGE_KEY = 'voice_input_lang';
const LANG_EVENT = 'voice-input-lang-change';

function getCtor(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition || null;
}

function readLang(): string {
  const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
  return LANGS.some((l) => l.code === saved) ? (saved as string) : 'en-IN';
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
  const [supported] = useState(() => !!getCtor());
  const [lang, setLang] = useState(readLang);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recRef = useRef<any>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  // Keep every voice button on the page in the same language.
  useEffect(() => {
    const sync = () => setLang(readLang());
    window.addEventListener(LANG_EVENT, sync);
    return () => window.removeEventListener(LANG_EVENT, sync);
  }, []);

  // Stop listening when the field disappears (modal closed, page changed).
  useEffect(() => () => recRef.current?.abort?.(), []);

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
      setListening(false);
    }
  };

  const stop = () => recRef.current?.stop?.();

  const start = () => {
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
          {LANGS.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
      </label>

      {/* Mic / Stop */}
      <button
        type="button"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()} // keep the caret/selection in the field
        onClick={() => (listening ? stop() : start())}
        className={`flex items-center gap-1.5 h-full px-2.5 rounded-r-lg text-[11px] font-bold transition-colors disabled:opacity-40 ${
          listening ? 'bg-rose-600 text-white hover:bg-rose-700' : 'text-indigo-600 hover:bg-indigo-50'
        }`}
        title={listening ? 'Listening… click to stop' : `Speak to type (${current.label})`}
        aria-label={listening ? 'Stop voice typing' : 'Start voice typing'}
      >
        {listening ? (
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
