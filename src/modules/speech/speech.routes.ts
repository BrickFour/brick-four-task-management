/**
 * Voice typing with automatic language detection.
 * The browser records a short clip and sends it here; Gemini works out which language was
 * spoken (English, Hindi, Marathi or any other) and returns the words in that language's own
 * script. The browser's built-in recognition cannot do this: it needs the language up front.
 */

import { Router } from 'express';
import { GoogleGenAI } from '@google/genai';
import { authenticate } from '../../middleware/auth';
import { sendSuccess } from '../../utils/envelope';
import { AppError } from '../../utils/errors';

const router = Router();
router.use(authenticate);

// ~90 s of compressed speech is well under this; also keeps us under Vercel's 4.5 MB body cap.
const MAX_AUDIO_BASE64_CHARS = 4_000_000;
const ALLOWED_MIME = /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav|aac|m4a|x-m4a)(;.*)?$/i;

let client: GoogleGenAI | null = null;
function getClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  if (!client) client = new GoogleGenAI({ apiKey });
  return client;
}

const PROMPT = `Transcribe the speech in this audio clip.

Rules:
- Detect the spoken language yourself. It is usually English, Hindi or Marathi, but may be any language.
- Write the words in the language that was spoken, in that language's own script: Hindi and Marathi in Devanagari, English in Latin letters. Do NOT translate.
- If the speaker mixes languages (e.g. Hindi with English words), keep each word as spoken; English words may stay in Latin letters.
- Add normal punctuation. Do not add anything that was not said, no notes, no quotes.
- If there is no clear speech, return an empty text.

Reply as JSON: {"language": "<language name in English>", "text": "<transcript>"}`;

router.post('/transcribe', async (req, res, next) => {
  try {
    const ai = getClient();
    if (!ai) {
      throw new AppError(
        'Automatic language detection is not set up on the server (GEMINI_API_KEY is missing). Pick a language instead of Auto.',
        503,
        'SPEECH_NOT_CONFIGURED'
      );
    }

    const audio = typeof req.body?.audio_base64 === 'string' ? req.body.audio_base64 : '';
    const mimeType = typeof req.body?.mime_type === 'string' ? req.body.mime_type : '';
    if (!audio) throw AppError.badRequest('No audio received');
    if (audio.length > MAX_AUDIO_BASE64_CHARS) throw AppError.badRequest('The recording is too long. Keep it under a minute.');
    if (!ALLOWED_MIME.test(mimeType)) throw AppError.badRequest('Unsupported audio format');

    const response = await ai.models.generateContent({
      model: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: mimeType.split(';')[0], data: audio } }, { text: PROMPT }],
        },
      ],
      config: { temperature: 0, responseMimeType: 'application/json' },
    });

    let text = '';
    let language = '';
    try {
      const parsed = JSON.parse(response.text || '{}');
      text = typeof parsed.text === 'string' ? parsed.text.trim() : '';
      language = typeof parsed.language === 'string' ? parsed.language.trim() : '';
    } catch {
      text = (response.text || '').trim();
    }
    res.json(sendSuccess({ text, language }));
  } catch (err: any) {
    if (err instanceof AppError) return next(err);
    console.error('[speech] Gemini transcription failed:', err?.message || err);
    next(new AppError('Could not convert your speech to text right now. Please try again.', 502, 'SPEECH_UPSTREAM_ERROR'));
  }
});

export default router;
