import { useCallback, useEffect, useRef, useState } from 'react';
import { transcribeArabicAudio } from '../lib/adminAssistantApi';

type SpeechResultEvent = { results: ArrayLike<ArrayLike<{ transcript: string }>> };
type SpeechErrorEvent = { error?: string };
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

const MAX_TRANSCRIPTION_BYTES = 10 * 1024 * 1024;

function microphoneError(cause: unknown) {
  const name = cause instanceof DOMException ? cause.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'لم يُسمح باستخدام الميكروفون. فعّل إذنه للموقع وحاول مجدداً.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'لم يتم العثور على ميكروفون في هذا الجهاز.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'الميكروفون مشغول بتطبيق آخر. أغلقه وحاول مجدداً.';
  }
  return 'تعذر بدء التسجيل. تحقق من إذن الميكروفون وحاول مجدداً.';
}

function localizedError(cause: unknown, fallback: string) {
  const message = cause instanceof Error ? cause.message : '';
  return /[\u0600-\u06ff]/u.test(message) ? message : fallback;
}

export function useArabicSpeechRecognition(onTranscript: (text: string) => void) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState('');
  const recordingRef = useRef(false);
  const transcribingRef = useRef(false);
  const sessionRef = useRef(0);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const transcriptReceivedRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const failedSessionRef = useRef<number | null>(null);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const setRecordingState = useCallback((value: boolean) => {
    recordingRef.current = value;
    setRecording(value);
  }, []);

  const setTranscribingState = useCallback((value: boolean) => {
    transcribingRef.current = value;
    setTranscribing(value);
  }, []);

  const startRecorder = useCallback(async (sessionId: number) => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setRecordingState(false);
      setError('ميزة التسجيل الصوتي غير مدعومة في هذا المتصفح. جرّب Chrome أو Safari حديثاً.');
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (cause) {
      if (sessionId === sessionRef.current) {
        setRecordingState(false);
        setError(microphoneError(cause));
      }
      return;
    }

    if (sessionId !== sessionRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    try {
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = typeof MediaRecorder.isTypeSupported === 'function'
        ? ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((type) => MediaRecorder.isTypeSupported(type))
        : undefined;
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        failedSessionRef.current = sessionId;
        setError('حدث خطأ أثناء تسجيل الصوت. حاول التسجيل مرة أخرى.');
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch {
          stream.getTracks().forEach((track) => track.stop());
          if (streamRef.current === stream) streamRef.current = null;
          if (recorderRef.current === recorder) recorderRef.current = null;
          if (sessionId === sessionRef.current) setRecordingState(false);
        }
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        if (streamRef.current === stream) streamRef.current = null;
        if (recorderRef.current === recorder) recorderRef.current = null;
        const chunks = chunksRef.current;
        chunksRef.current = [];
        if (sessionId !== sessionRef.current) return;
        setRecordingState(false);
        if (failedSessionRef.current === sessionId) {
          failedSessionRef.current = null;
          return;
        }

        const recordingBlob = new Blob(chunks, {
          type: recorder.mimeType || chunks[0]?.type || 'audio/webm',
        });
        if (!recordingBlob.size) {
          setError('لم يتم التقاط صوت. اضغط على الميكروفون وسجّل عبارة قصيرة.');
          return;
        }
        if (recordingBlob.size > MAX_TRANSCRIPTION_BYTES) {
          setError('التسجيل طويل أو حجمه كبير. سجّل مقطعاً أقصر ثم أعد المحاولة.');
          return;
        }

        setTranscribingState(true);
        try {
          const transcript = await transcribeArabicAudio(recordingBlob);
          if (sessionId === sessionRef.current) {
            if (transcript.trim()) onTranscriptRef.current(transcript.trim());
            else setError('لم ألتقط كلمات واضحة. حاول التسجيل مرة أخرى.');
          }
        } catch (cause) {
          if (sessionId === sessionRef.current) {
            setError(localizedError(cause, 'تعذر تحويل التسجيل إلى نص. تحقق من الاتصال وحاول مجدداً.'));
          }
        } finally {
          setTranscribingState(false);
        }
      };
      recorder.start();
      setRecordingState(true);
    } catch (cause) {
      stream.getTracks().forEach((track) => track.stop());
      if (streamRef.current === stream) streamRef.current = null;
      recorderRef.current = null;
      if (sessionId === sessionRef.current) {
        setRecordingState(false);
        setError(microphoneError(cause));
      }
    }
  }, [setRecordingState, setTranscribingState]);

  const stop = useCallback(() => {
    const recognition = recognitionRef.current;
    if (recognition) {
      stopRequestedRef.current = true;
      try {
        recognition.stop();
      } catch {
        setError('تعذر إيقاف التعرف على الصوت. حاول مجدداً.');
      }
      setRecordingState(false);
      return;
    }

    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        recorderRef.current = null;
        setRecordingState(false);
        setError('تعذر إنهاء التسجيل. حاول مجدداً.');
      }
      return;
    }

    if (recordingRef.current) {
      sessionRef.current += 1;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      setRecordingState(false);
    }
  }, [setRecordingState]);

  const cancel = useCallback(() => {
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        if (recognition.abort) recognition.abort();
        else recognition.stop();
      } catch {
        // The recognition session may already have ended.
      }
    }

    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // The recorder may already have stopped.
      }
    }
    sessionRef.current += 1;
    chunksRef.current = [];
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setRecordingState(false);
  }, [setRecordingState]);

  const start = useCallback(async () => {
    if (recordingRef.current) {
      stop();
      return;
    }
    if (transcribingRef.current || recognitionRef.current || recorderRef.current) return;

    const sessionId = ++sessionRef.current;
    transcriptReceivedRef.current = false;
    stopRequestedRef.current = false;
    failedSessionRef.current = null;
    setError('');
    setRecordingState(true);

    const speechWindow = window as SpeechWindow;
    const Recognition = speechWindow.SpeechRecognition || speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      await startRecorder(sessionId);
      return;
    }

    const startRecognition = (language: 'ar-PS' | 'ar-SA') => {
      if (sessionId !== sessionRef.current) return;
      let recognition: SpeechRecognitionLike;
      try {
        recognition = new Recognition();
      } catch {
        if (language === 'ar-PS') startRecognition('ar-SA');
        else void startRecorder(sessionId);
        return;
      }

      recognition.lang = language;
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        const transcript = Array.from(event.results).map((result) => result[0]?.transcript || '').join(' ').trim();
        if (transcript) {
          transcriptReceivedRef.current = true;
          onTranscriptRef.current(transcript);
        }
      };
      recognition.onerror = (event) => {
        if (sessionId !== sessionRef.current) return;
        if (event.error === 'language-not-supported' && language === 'ar-PS') {
          recognitionRef.current = null;
          recognition.onresult = null;
          recognition.onerror = null;
          recognition.onend = null;
          try {
            if (recognition.abort) recognition.abort();
            else recognition.stop();
          } catch {
            // The failed session may already be closed.
          }
          startRecognition('ar-SA');
          return;
        }
        if (event.error === 'no-speech' && language === 'ar-PS' && !stopRequestedRef.current) {
          recognitionRef.current = null;
          recognition.onresult = null;
          recognition.onerror = null;
          recognition.onend = null;
          try {
            if (recognition.abort) recognition.abort();
            else recognition.stop();
          } catch {
            // The recognition session may already have ended.
          }
          startRecognition('ar-SA');
          return;
        }
        if (event.error === 'no-speech' || event.error === 'aborted') {
          recognitionRef.current = null;
          try {
            if (recognition.abort) recognition.abort();
            else recognition.stop();
          } catch {
            // The recognition session may already have ended.
          }
          setRecordingState(false);
          if (event.error === 'no-speech') setError('لم ألتقط كلاماً. حاول التحدث بوضوح ثم سجّل مرة أخرى.');
          return;
        }

        recognitionRef.current = null;
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        try {
          if (recognition.abort) recognition.abort();
          else recognition.stop();
        } catch {
          // Continue with the recorder fallback.
        }
        void startRecorder(sessionId);
      };
      recognition.onend = () => {
        if (sessionId !== sessionRef.current || recognitionRef.current !== recognition) return;
        recognitionRef.current = null;
        if (!transcriptReceivedRef.current && language === 'ar-PS' && !stopRequestedRef.current) {
          startRecognition('ar-SA');
          return;
        }
        setRecordingState(false);
        if (!transcriptReceivedRef.current) setError('لم ألتقط كلمات واضحة. حاول التسجيل مرة أخرى.');
      };
      recognitionRef.current = recognition;
      try {
        recognition.start();
      } catch {
        recognitionRef.current = null;
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        if (language === 'ar-PS') startRecognition('ar-SA');
        else void startRecorder(sessionId);
      }
    };

    startRecognition('ar-PS');
  }, [setRecordingState, startRecorder, stop]);

  useEffect(() => () => {
    sessionRef.current += 1;
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        if (recognition.abort) recognition.abort();
        else recognition.stop();
      } catch {
        // The recognition session may already have ended.
      }
    }
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // The recorder may already have stopped.
      }
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  return {
    recording,
    transcribing,
    error,
    start,
    stop,
    cancel,
    clearError: () => setError(''),
  };
}
