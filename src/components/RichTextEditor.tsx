import React, { useRef, useEffect } from 'react';
import { Bold, Italic, List, Code } from 'lucide-react';
import { VoiceInputButton, appendSpokenHtml } from './VoiceInputButton';

interface RichTextEditorProps {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  minHeight?: number;
  /** Show a mic button in the toolbar that types what is spoken. */
  voice?: boolean;
}

/**
 * A lightweight WYSIWYG editor. The toolbar buttons actually format the selected text (bold,
 * italic, bullet list, inline code) instead of typing raw "<b>text</b>" tags into a textarea —
 * the previous behaviour, which left users staring at literal HTML. The value it emits is HTML,
 * which the task description renders (and the server sanitises on save).
 */
export function RichTextEditor({ value, onChange, placeholder, minHeight = 112, voice }: RichTextEditorProps) {
  const ref = useRef<HTMLDivElement>(null);

  // Push the external value into the DOM only when it actually differs, so typing (which already
  // updates the DOM) doesn't reset the caret to the start on every keystroke.
  useEffect(() => {
    const el = ref.current;
    if (el && el.innerHTML !== (value || '')) {
      el.innerHTML = value || '';
    }
  }, [value]);

  const emit = () => {
    if (ref.current) onChange(ref.current.innerHTML);
  };

  const exec = (command: string) => {
    ref.current?.focus();
    document.execCommand(command, false);
    emit();
  };

  // Wrap the current selection in <code>; with nothing selected, drop in a sample to edit.
  const wrapCode = () => {
    ref.current?.focus();
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
      const range = sel.getRangeAt(0);
      const code = document.createElement('code');
      code.appendChild(range.extractContents());
      range.insertNode(code);
      sel.removeAllRanges();
    } else {
      document.execCommand('insertHTML', false, '<code>code</code>');
    }
    emit();
  };

  const btn = 'p-1.5 hover:bg-slate-200 rounded text-slate-700 transition-colors';

  return (
    <div className="border border-slate-200 rounded-xl overflow-hidden focus-within:ring-2 focus-within:ring-indigo-500/20 focus-within:border-indigo-500 bg-slate-50">
      {/* Formatting Bar — onMouseDown preventDefault keeps the text selection while clicking */}
      <div className="flex items-center gap-1 p-2 bg-slate-100/80 border-b border-slate-200 text-slate-600">
        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('bold')} className={btn} title="Bold">
          <Bold size={14} />
        </button>
        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('italic')} className={btn} title="Italic">
          <Italic size={14} />
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => exec('insertUnorderedList')}
          className={btn}
          title="Bullet List"
        >
          <List size={14} />
        </button>
        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={wrapCode} className={btn} title="Code">
          <Code size={14} />
        </button>
        {voice && (
          <VoiceInputButton
            className="ml-auto"
            onText={(spoken) => onChange(appendSpokenHtml(ref.current?.innerHTML ?? value ?? '', spoken))}
          />
        )}
      </div>
      <div
        ref={ref}
        contentEditable
        role="textbox"
        aria-multiline="true"
        onInput={emit}
        onBlur={emit}
        data-placeholder={placeholder || ''}
        style={{ minHeight }}
        className="rt-editor prose prose-xs max-w-none w-full p-3 bg-white text-xs text-slate-800 font-medium focus:outline-none overflow-y-auto"
        suppressContentEditableWarning
      />
    </div>
  );
}
