export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';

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
    throw Object.assign(new Error('تعذر الاتصال بخدمة Gemini. حاول مرة أخرى.'), { status: 502 });
  }

  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== 'object' || Array.isArray(body)) {
    console.error('Gemini API request failed:', response.status, body?.error?.message || 'Invalid response');
    throw Object.assign(new Error('تعذر الحصول على رد من خدمة Gemini. حاول مرة أخرى.'), { status: 502 });
  }
  return body;
}

export async function transcribeGeminiAudio({ apiKey, model, audioType, audioBuffer }) {
  const result = await requestGemini({
    apiKey,
    model,
    timeoutMs: 45_000,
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
