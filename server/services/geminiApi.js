export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function geminiError(message, status) {
  return Object.assign(new Error(message), { status });
}

export function getGeminiApiKey() {
  return process.env.GEMINI_API_KEY?.trim() || '';
}

export function getGeminiModel() {
  return process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
}

export async function requestGemini({ apiKey, model, payload, timeoutMs }) {
  let response;
  try {
    response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(payload),
    });
  } catch (error) {
    console.error('Gemini API request failed:', error?.name || 'Unknown error');
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw geminiError('انتهت مهلة استجابة Gemini. حاول مرة أخرى.', 504);
    }
    throw geminiError('تعذر الاتصال بخدمة Gemini. تحقق من اتصال الخادم ثم حاول مرة أخرى.', 502);
  }

  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    const providerMessage = body?.error?.message || 'Invalid response';
    console.error('Gemini API request failed:', response.status, providerMessage);
    if (/api key.*(?:invalid|not valid)|invalid api key|api_key_invalid/i.test(providerMessage)) {
      throw geminiError('مفتاح Gemini غير صالح. تحقق من GEMINI_API_KEY على الخادم.', 503);
    }
    if (response.status === 401 || response.status === 403) {
      throw geminiError('رفض Gemini مفتاح الوصول. تحقق من قيمة GEMINI_API_KEY وصلاحياته على الخادم.', 503);
    }
    if (response.status === 404) {
      throw geminiError('نموذج Gemini غير متاح. تحقق من اسم GEMINI_MODEL على الخادم.', 503);
    }
    if (response.status === 429) {
      throw geminiError('وصلت خدمة Gemini إلى حد الطلبات أو الحصة. انتظر قليلاً ثم حاول مرة أخرى.', 503);
    }
    if (!response.ok && response.status < 500) {
      throw geminiError('رفض Gemini الطلب. تحقق من GEMINI_MODEL وإعدادات الطلب على الخادم.', 502);
    }
    throw geminiError('تعذر الحصول على رد من خدمة Gemini. حاول مرة أخرى.', 502);
  }
  return body;
}

export async function transcribeGeminiAudio({ apiKey, model, audioType, audioBuffer }) {
  const result = await requestGemini({
    apiKey,
    model,
    timeoutMs: 8000,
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
