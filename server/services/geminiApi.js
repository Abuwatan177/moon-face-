export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GEMINI_FALLBACK_MODEL = 'gemini-3.8-flash';

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function geminiError(message, status, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function waitBeforeRetry(attempt) {
  return new Promise((resolve) => setTimeout(resolve, Math.min(800, 250 * (attempt + 1))));
}

export function getGeminiApiKey() {
  return process.env.GEMINI_API_KEY?.trim() || '';
}

export function getGeminiModel() {
  return process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
}

export function getGeminiFallbackModel() {
  return process.env.GEMINI_FALLBACK_MODEL?.trim() || DEFAULT_GEMINI_FALLBACK_MODEL;
}

async function requestGeminiModel({ apiKey, model, payload, timeoutMs, retries }) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response;
    try {
      response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const status = timedOut ? 504 : 502;
      if (attempt < retries) {
        await waitBeforeRetry(attempt);
        continue;
      }
      throw geminiError(timedOut ? 'Gemini request timed out.' : 'Gemini connection failed.', status, { retryable: true });
    }

    if (RETRYABLE_STATUSES.has(response.status) && attempt < retries) {
      await waitBeforeRetry(attempt);
      continue;
    }

    const body = await response.json().catch(() => null);
    if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
      const providerMessage = body?.error?.message || 'Invalid response';
      if (/api key.*(?:invalid|not valid)|invalid api key|api_key_invalid/i.test(providerMessage)
        || response.status === 401 || response.status === 403) {
        throw geminiError('مفتاح Gemini غير صالح أو غير مسموح. تحقق من GEMINI_API_KEY على الخادم.', 503, { keyConfiguration: true });
      }
      if (response.status === 404) {
        throw geminiError('نموذج Gemini غير متاح.', 503, { retryable: false });
      }
      const retryable = RETRYABLE_STATUSES.has(response.status);
      const status = response.status >= 500 ? response.status : 502;
      throw geminiError(`Gemini returned HTTP ${response.status}: ${providerMessage}`, status, { retryable });
    }
    return body;
  }
  throw geminiError('Gemini request failed.', 502, { retryable: true });
}

export async function requestGemini({
  apiKey,
  model,
  fallbackModel = DEFAULT_GEMINI_FALLBACK_MODEL,
  payload,
  timeoutMs,
  retries = 2,
}) {
  try {
    return await requestGeminiModel({ apiKey, model, payload, timeoutMs, retries });
  } catch (primaryError) {
    console.error('Primary Gemini model failed:', model, primaryError?.status || 'unknown');
    if (primaryError?.keyConfiguration) {
      throw geminiError('مفتاح Gemini غير صالح أو غير مسموح. تحقق من GEMINI_API_KEY على الخادم.', 503);
    }
    if (fallbackModel && fallbackModel !== model) {
      try {
        return await requestGeminiModel({
          apiKey,
          model: fallbackModel,
          payload,
          timeoutMs: Math.min(timeoutMs, 30_000),
          retries: 0,
        });
      } catch (fallbackError) {
        console.error('Gemini fallback model failed:', fallbackModel, fallbackError?.status || 'unknown');
      }
    }
    throw geminiError('تعذر تجهيز رد المساعد بعد إعادة المحاولة والتبديل إلى النموذج الاحتياطي. لم يُطبّق أي تغيير؛ حاول مرة أخرى لاحقاً.', 503);
  }
}

export async function transcribeGeminiAudio({ apiKey, model, fallbackModel, audioType, audioBuffer }) {
  const result = await requestGemini({
    apiKey,
    model,
    fallbackModel,
    timeoutMs: 20_000,
    payload: {
      contents: [{
        parts: [
          { text: 'فرّغ التسجيل الصوتي التالي إلى نص باللغة العربية. أعد الكلمات المنطوقة فقط دون ترجمة أو شرح أو علامات إضافية.' },
          { inlineData: { mimeType: audioType, data: audioBuffer.toString('base64') } },
        ],
      }],
      generationConfig: { maxOutputTokens: 512, temperature: 0 },
    },
  });
  const text = result?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('').trim();
  if (!text) {
    console.error('Gemini transcription returned no text.');
    throw Object.assign(new Error('تعذر تحويل التسجيل إلى نص. جرّب التسجيل مرة أخرى.'), { status: 502 });
  }
  return text;
}
