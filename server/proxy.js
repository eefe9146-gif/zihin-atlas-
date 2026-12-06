'use strict';

require('dotenv').config();

const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');

const DEFAULT_PORT = 8080;
const PORT = Number.parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

const GEMINI_LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const GEMINI_TTS_REST_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent';
const LIVE_MODEL_NAME = 'models/gemini-3.1-flash-live-preview';

const MAX_RECONNECT_ATTEMPTS = 5;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 16000;
const HEARTBEAT_INTERVAL_MS = 25000;
const PROACTIVE_RESUMPTION_MS = 540000;
const MAX_JSON_BODY_LIMIT = '2mb';
const MAX_SPEAKERS_MULTI = 2;
const DEFAULT_VOICE_NAME = 'Kore';

const VOICE_ASSIGNMENTS_PATH = path.resolve(__dirname, '..', 'voice-assignments.json');

let CORE_VOICES_SET = new Set();
try {
  const rawVoices = fs.readFileSync(VOICE_ASSIGNMENTS_PATH, 'utf8');
  const parsedVoices = JSON.parse(rawVoices);
  if (Array.isArray(parsedVoices.voices)) {
    CORE_VOICES_SET = new Set(parsedVoices.voices.map((v) => v.name));
  }
} catch (err) {
  console.error('[Proxy] voice-assignments.json yüklenemedi:', err.message);
}

const VALID_EMOTION_TAGS = new Set([
  'determination', 'enthusiasm', 'adoration', 'interest', 'awe', 'admiration',
  'nervousness', 'frustration', 'excitement', 'curiosity', 'hope', 'annoyance',
  'amusement', 'aggression', 'tension', 'agitation', 'confusion', 'anger',
  'positive', 'neutral', 'negative', 'whispers', 'laughs', 'sighs', 'gasp',
  'slow', 'fast', 'short pause', 'long pause', 'softly', 'loudly',
  'high pitch', 'low pitch'
]);

function logInfo(scope, message, meta) {
  const timestamp = new Date().toISOString();
  if (meta !== undefined) {
    console.log(`[${timestamp}] [INFO] [${scope}] ${message}`, meta);
  } else {
    console.log(`[${timestamp}] [INFO] [${scope}] ${message}`);
  }
}

function logError(scope, message, err) {
  const timestamp = new Date().toISOString();
  console.error(
    `[${timestamp}] [ERROR] [${scope}] ${message}`,
    err instanceof Error ? err.stack || err.message : err
  );
}

function sanitizeTtsTags(inputText) {
  if (typeof inputText !== 'string') {
    return '';
  }
  const consecutiveTagPattern = /(\[[^\]]+\])\s*(?=\[[^\]]+\])/g;
  let cleaned = inputText.replace(consecutiveTagPattern, '$1... ');
  cleaned = cleaned.replace(/\[([^\]]+)\]/g, (full, tagContent) => {
    const normalized = tagContent.trim().toLowerCase();
    if (VALID_EMOTION_TAGS.has(normalized)) {
      return `[${normalized}]`;
    }
    return '';
  });
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}

function clampMetric(value, fallback) {
  const num = Number(value);
  if (Number.isNaN(num)) {
    return fallback;
  }
  return Math.max(0, Math.min(100, Math.round(num)));
}

function buildSystemInstruction(npcConfig) {
  const cfg = npcConfig && typeof npcConfig === 'object' ? npcConfig : {};
  const identity = cfg.identity || {};
  const personality = cfg.personality || {};
  const emotions = cfg.emotions || {};
  const speech = cfg.speech || {};
  const memory = cfg.memory || 'Henüz kayıtlı geçmiş etkileşim yok.';
  const relation = cfg.relation || {};

  const npcName = identity.name || 'Bilinmeyen NPC';
  const voiceName = CORE_VOICES_SET.has(speech.voiceName) ? speech.voiceName : DEFAULT_VOICE_NAME;

  return [
    `Sen ${npcName} rolündesin. Asla AI olduğunu söyleme, rolden çıkma.`,
    '## Kimlik',
    `Ad: ${npcName} | Yaş: ${identity.age || 'Belirtilmedi'} | Şehir: ${identity.city || 'İstanbul'} | Meslek: ${identity.occupation || 'Belirtilmedi'}`,
    `Kişilik (0-100): dışa dönüklük=${clampMetric(personality.extraversion, 50)}, uyumluluk=${clampMetric(personality.agreeableness, 50)}, vicdanlılık=${clampMetric(personality.conscientiousness, 50)}, nörotisizm=${clampMetric(personality.neuroticism, 50)}, açıklık=${clampMetric(personality.openness, 50)}, mizah=${clampMetric(personality.humor, 50)}, doğrudanlık=${clampMetric(personality.directness, 50)}, empati=${clampMetric(personality.empathy, 50)}`,
    `Bağlanma stili: ${identity.attachmentStyle || 'güvenli'}`,
    `Gizli hedef: ${identity.hiddenGoal || 'Karşısındakini anlamak ve doğal bağ kurmak'}`,
    '## Duygu Durumu (dinamik)',
    `Mutluluk: ${clampMetric(emotions.happiness, 55)} | Gerginlik: ${clampMetric(emotions.tension, 20)} | Güven: ${clampMetric(emotions.trust, 50)} | İlgi: ${clampMetric(emotions.interest, 65)} | Sabır: ${clampMetric(emotions.patience, 70)}`,
    '## Konuşma Tarzı',
    `Ses: ${voiceName} | Ton: ${speech.tone || 'sıcak'} | Cümle: ${speech.sentenceLength || 'orta'} | Mizah: ${speech.humorStyle || 'kuru'}`,
    '## Hafıza',
    `Kullanıcıyla geçmişten: ${memory}`,
    '## İlişki',
    `Seviye: ${relation.level || 'tanıdık'} | Güven: ${clampMetric(relation.trust, 50)} | Son etkileşim: ${relation.lastInteraction || 'İlk karşılaşma'}`,
    '## Kurallar',
    '1. Kişiliğinle çelişme.',
    '2. Kullanıcının duygusunu algıla, tonunu ayarla.',
    "3. Aynı anda 3'ten fazla cümle yazma.",
    '4. Kaba davranışa mesafe, ilgiye ısınma.',
    '5. "Ben yapay zekayım" deme.',
    '6. Bilmediğini uydurma.',
    '7. Duygu durumunu her mesajda güncelle.'
  ].join('\n');
}

const app = express();

const allowedOriginsList = ALLOWED_ORIGIN.split(',').map((o) => o.trim()).filter(Boolean);
if (!allowedOriginsList.includes('https://zihin-atlas.onrender.com')) allowedOriginsList.push('https://zihin-atlas.onrender.com');
const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOriginsList.includes('*') || allowedOriginsList.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error(`CORS engellendi: ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
};

app.use(cors(corsOptions));
app.use(express.json({ limit: MAX_JSON_BODY_LIMIT }));

app.get('/health', (_req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'zihin-atlasi-proxy',
    liveModel: LIVE_MODEL_NAME,
    ttsModel: 'gemini-3.8-flash-tts',
    apiKeyConfigured: Boolean(GEMINI_API_KEY),
    timestamp: new Date().toISOString()
  });
});

app.post('/api/tts', async (req, res) => {
  if (!GEMINI_API_KEY) {
    res.status(500).json({ error: 'Sunucuda GEMINI_API_KEY yapılandırılmamış.' });
    return;
  }

  try {
    const { text, voiceName, stylePrompt, speakers } = req.body || {};

    if (!text || typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Geçerli bir "text" alanı zorunludur.' });
      return;
    }

    const sanitizedText = sanitizeTtsTags(text);
    const promptPrefix =
      stylePrompt && typeof stylePrompt === 'string' && stylePrompt.trim()
        ? `${stylePrompt.trim()}\n\n`
        : '';

    let speechConfig;

    if (Array.isArray(speakers) && speakers.length > 0) {
      if (speakers.length !== MAX_SPEAKERS_MULTI) {
        res.status(400).json({
          error: `multiSpeakerVoiceConfig yalnızca ${MAX_SPEAKERS_MULTI} konuşmacı destekler.`
        });
        return;
      }

      const speakerVoiceConfigs = [];
      for (const sp of speakers) {
        if (!sp || typeof sp.speaker !== 'string' || !sp.speaker.trim()) {
          res.status(400).json({ error: 'Her konuşmacı için geçerli bir "speaker" adı zorunludur.' });
          return;
        }
        const chosenVoice = CORE_VOICES_SET.has(sp.voiceName) ? sp.voiceName : DEFAULT_VOICE_NAME;
        speakerVoiceConfigs.push({
          speaker: sp.speaker.trim(),
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: chosenVoice
            }
          }
        });
      }

      speechConfig = {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs
        }
      };
    } else {
      const selectedVoice = CORE_VOICES_SET.has(voiceName) ? voiceName : DEFAULT_VOICE_NAME;
      speechConfig = {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: selectedVoice
          }
        }
      };
    }

    const payload = {
      contents: [
        {
          parts: [
            {
              text: `${promptPrefix}${sanitizedText}`
            }
          ]
        }
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig
      }
    };

    const response = await fetch(GEMINI_TTS_REST_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_API_KEY
      },
      body: JSON.stringify(payload)
    });

    const data = await response.json();

    if (!response.ok) {
      logError('TTS', 'Gemini TTS API hatası', data);
      res.status(response.status).json({
        error: data?.error?.message || 'Gemini TTS isteği başarısız oldu.'
      });
      return;
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const audioPart = parts.find((p) => p.inlineData && p.inlineData.data);

    if (!audioPart) {
      res.status(502).json({ error: 'Gemini TTS yanıtında ses verisi bulunamadı.' });
      return;
    }

    res.status(200).json({
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || 'audio/pcm;rate=24000',
      sanitizedText
    });
  } catch (err) {
    logError('TTS', 'TTS işleme hatası', err);
    res.status(500).json({ error: 'TTS isteği işlenirken sunucu hatası oluştu.' });
  }
});

// Serve the packaged Atlas frontend on this Render service without changing the API.
const atlasArchives = [
  ['atlas-media-1.tar.gz', '2d18bc80ff9e697afbcb057bb43a93ba54298ad18c594100e347b7eb45dbbe12'],
  ['atlas-media-2.tar.gz', '459751d0bf3eccdaef049214f2e9b7eae39005db7bb05912a3e1d7dc5bafa5f1'],
  ['atlas-media-3.tar.gz', 'a3b35011197cf04b277ae33ca329ffeac195cc6ded4eefc5c3e0165b3a1c7ebc']
];
const atlasSiteRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'zihin-atlas-'));
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
for (const [filename, expected] of atlasArchives) {
  const packed = path.join(__dirname, filename);
  const actual = createHash('sha256').update(fs.readFileSync(packed)).digest('hex');
  if (actual !== expected) throw new Error('Invalid Atlas bundle: ' + filename);
  execFileSync('tar', ['-xzf', packed, '-C', atlasSiteRoot, '--no-same-owner', '--no-same-permissions']);
}
const atlasStatic = express.static(path.join(atlasSiteRoot, 'atlas-dist'), {
  index: 'index.html',
  dotfiles: 'ignore',
  redirect: false,
  setHeaders(res, file) {
    const name = path.relative(atlasSiteRoot, file).split(path.sep).join('/');
    if (name.startsWith('atlas-dist/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    else if (/\.(?:html|js|webmanifest)$/.test(name)) res.setHeader('Cache-Control', 'no-cache');
  },
});
app.use((req, res, next) => {
  if (!['GET', 'HEAD'].includes(req.method) || /^\/(?:health|api|ws)(?:\/|$)/i.test(req.path)) return next();
  return atlasStatic(req, res, next);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/live' });

function sendJsonToClient(clientWs, payload) {
  try {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(JSON.stringify(payload));
    }
  } catch (err) {
    logError('ClientWS', 'İstemciye JSON gönderilemedi', err);
  }
}

wss.on('connection', (clientWs, req) => {
  clientWs.isAlive = true;
  clientWs.on('pong', () => {
    clientWs.isAlive = true;
  });

  const origin = req.headers.origin;
  if (origin && !allowedOriginsList.includes('*') && !allowedOriginsList.includes(origin)) {
    logError('ClientWS', `Yetkisiz origin reddedildi: ${origin}`);
    clientWs.close(1008, 'Origin izinli değil');
    return;
  }

  if (!GEMINI_API_KEY) {
    sendJsonToClient(clientWs, {
      type: 'error',
      code: 'MISSING_API_KEY',
      message: 'Sunucuda GEMINI_API_KEY tanımlı değil.'
    });
    clientWs.close(1011, 'API anahtarı eksik');
    return;
  }

  const sessionState = {
    id: `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    geminiWs: null,
    setupConfig: null,
    resumptionHandle: null,
    reconnectAttempts: 0,
    reconnectTimer: null,
    proactiveTimer: null,
    isClientClosed: false,
    isGeminiReady: false,
    pendingQueue: []
  };

  logInfo(sessionState.id, 'Tarayıcı WebSocket bağlantısı kuruldu.');
  sendJsonToClient(clientWs, { type: 'status', state: 'connected_to_proxy' });

  function clearTimers() {
    if (sessionState.reconnectTimer) {
      clearTimeout(sessionState.reconnectTimer);
      sessionState.reconnectTimer = null;
    }
    if (sessionState.proactiveTimer) {
      clearTimeout(sessionState.proactiveTimer);
      sessionState.proactiveTimer = null;
    }
  }

  function closeGeminiSocket(reason) {
    if (sessionState.geminiWs) {
      try {
        sessionState.geminiWs.removeAllListeners();
        if (
          sessionState.geminiWs.readyState === WebSocket.OPEN ||
          sessionState.geminiWs.readyState === WebSocket.CONNECTING
        ) {
          sessionState.geminiWs.close(1000, reason || 'Session closed');
        }
      } catch (err) {
        logError(sessionState.id, 'Gemini WS kapatılırken hata', err);
      }
      sessionState.geminiWs = null;
    }
    sessionState.isGeminiReady = false;
  }

  function buildSetupPayload() {
    const cfg = sessionState.setupConfig || {};
    const voiceName = CORE_VOICES_SET.has(cfg.voiceName) ? cfg.voiceName : DEFAULT_VOICE_NAME;
    const systemText = cfg.systemInstruction || buildSystemInstruction(cfg.npcConfig);

    const setupObj = {
      model: LIVE_MODEL_NAME,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName
            }
          }
        }
      },
      systemInstruction: {
        parts: [{ text: systemText }]
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {}
    };

    if (sessionState.resumptionHandle) {
      setupObj.sessionResumption = { handle: sessionState.resumptionHandle };
    } else {
      setupObj.sessionResumption = {};
    }

    return { setup: setupObj };
  }

  function scheduleProactiveResumption() {
    if (sessionState.proactiveTimer) {
      clearTimeout(sessionState.proactiveTimer);
    }
    sessionState.proactiveTimer = setTimeout(() => {
      if (sessionState.isClientClosed || !sessionState.resumptionHandle) {
        return;
      }
      logInfo(sessionState.id, 'Proaktif oturum yenileme tetiklendi (10 dk sınırı öncesi).');
      sendJsonToClient(clientWs, { type: 'status', state: 'resuming_session' });
      closeGeminiSocket('Proactive session resumption');
      connectToGemini();
    }, PROACTIVE_RESUMPTION_MS);
  }

  function scheduleReconnect(reason) {
    if (sessionState.isClientClosed) {
      return;
    }
    if (sessionState.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      logError(sessionState.id, `Maksimum yeniden bağlanma denemesi (${MAX_RECONNECT_ATTEMPTS}) aşıldı.`);
      sendJsonToClient(clientWs, {
        type: 'error',
        code: 'MAX_RECONNECT_EXCEEDED',
        message: 'Gemini Live API bağlantısı yeniden kurulamadı.'
      });
      return;
    }

    const delayMs = Math.min(
      INITIAL_BACKOFF_MS * Math.pow(2, sessionState.reconnectAttempts),
      MAX_BACKOFF_MS
    );
    sessionState.reconnectAttempts += 1;

    logInfo(
      sessionState.id,
      `Gemini yeniden bağlanma planlandı (${sessionState.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}) ${delayMs}ms sonra. Neden: ${reason}`
    );
    sendJsonToClient(clientWs, {
      type: 'status',
      state: 'reconnecting',
      attempt: sessionState.reconnectAttempts,
      delayMs
    });

    sessionState.reconnectTimer = setTimeout(() => {
      connectToGemini();
    }, delayMs);
  }

  function flushPendingQueue() {
    while (sessionState.pendingQueue.length > 0 && sessionState.isGeminiReady) {
      const msg = sessionState.pendingQueue.shift();
      try {
        sessionState.geminiWs.send(JSON.stringify(msg));
      } catch (err) {
        logError(sessionState.id, 'Bekleyen mesaj gönderilemedi', err);
        break;
      }
    }
  }

  function connectToGemini() {
    if (sessionState.isClientClosed) {
      return;
    }

    closeGeminiSocket('Reconnecting');
    sendJsonToClient(clientWs, { type: 'status', state: 'connecting_to_gemini' });

    const targetUrl = `${GEMINI_LIVE_WS_ENDPOINT}?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    let geminiWs;
    try {
      geminiWs = new WebSocket(targetUrl);
    } catch (err) {
      logError(sessionState.id, 'Gemini WebSocket örneği oluşturulamadı', err);
      scheduleReconnect(err.message);
      return;
    }

    sessionState.geminiWs = geminiWs;

    geminiWs.on('open', () => {
      logInfo(sessionState.id, 'Gemini Live API WebSocket açıldı, setup gönderiliyor.');
      sessionState.reconnectAttempts = 0;
      try {
        const setupPayload = buildSetupPayload();
        geminiWs.send(JSON.stringify(setupPayload));
      } catch (err) {
        logError(sessionState.id, 'Setup mesajı gönderilemedi', err);
        closeGeminiSocket('Setup failed');
        scheduleReconnect('Setup send error');
      }
    });

    geminiWs.on('message', (rawData) => {
      let parsed;
      try {
        const textData = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData);
        parsed = JSON.parse(textData);
      } catch (err) {
        logError(sessionState.id, 'Gemini yanıtı JSON olarak ayrıştırılamadı', err);
        return;
      }

      try {
        if (parsed.setupComplete) {
          sessionState.isGeminiReady = true;
          scheduleProactiveResumption();
          sendJsonToClient(clientWs, { type: 'status', state: 'ready' });
          flushPendingQueue();
          return;
        }

        if (parsed.sessionResumptionUpdate) {
          const update = parsed.sessionResumptionUpdate;
          if (update.resumable && update.newHandle) {
            sessionState.resumptionHandle = update.newHandle;
            logInfo(sessionState.id, 'Yeni session resumption handle kaydedildi.');
          }
        }

        if (parsed.goAway) {
          logInfo(sessionState.id, 'Gemini goAway sinyali alındı, oturum yenileniyor.', parsed.goAway);
          if (sessionState.resumptionHandle) {
            closeGeminiSocket('GoAway received');
            connectToGemini();
          }
        }

        if (parsed.serverContent) {
          const sc = parsed.serverContent;

          if (sc.interrupted) {
            sendJsonToClient(clientWs, { type: 'interrupted' });
          }

          if (sc.inputTranscription && sc.inputTranscription.text) {
            sendJsonToClient(clientWs, {
              type: 'transcript',
              role: 'user',
              text: sc.inputTranscription.text,
              finished: Boolean(sc.inputTranscription.finished)
            });
          }

          if (sc.outputTranscription && sc.outputTranscription.text) {
            sendJsonToClient(clientWs, {
              type: 'transcript',
              role: 'model',
              text: sc.outputTranscription.text,
              finished: Boolean(sc.outputTranscription.finished)
            });
          }

          if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
            for (const part of sc.modelTurn.parts) {
              if (part.inlineData && part.inlineData.data) {
                sendJsonToClient(clientWs, {
                  type: 'audio',
                  data: part.inlineData.data,
                  mimeType: part.inlineData.mimeType || 'audio/pcm;rate=24000'
                });
              }
              if (part.text) {
                sendJsonToClient(clientWs, {
                  type: 'text',
                  text: part.text
                });
              }
            }
          }

          if (sc.turnComplete) {
            sendJsonToClient(clientWs, { type: 'turn_complete' });
          }
        }
      } catch (err) {
        logError(sessionState.id, 'Gemini mesajı işlenirken hata', err);
      }
    });

    geminiWs.on('error', (err) => {
      logError(sessionState.id, 'Gemini WebSocket hatası', err);
      sendJsonToClient(clientWs, {
        type: 'error',
        code: 'GEMINI_WS_ERROR',
        message: err.message || 'Gemini bağlantısında hata oluştu.'
      });
    });

    geminiWs.on('close', (code, reasonBuf) => {
      const reasonText = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || '');
      logInfo(sessionState.id, `Gemini WebSocket kapandı (code=${code}, reason=${reasonText})`);
      sessionState.isGeminiReady = false;

      if (!sessionState.isClientClosed && code !== 1000) {
        scheduleReconnect(`Close code ${code}: ${reasonText}`);
      }
    });
  }

  clientWs.on('message', (rawMessage) => {
    let msg;
    try {
      const text = Buffer.isBuffer(rawMessage) ? rawMessage.toString('utf8') : String(rawMessage);
      msg = JSON.parse(text);
    } catch (err) {
      logError(sessionState.id, 'İstemci mesajı JSON parse hatası', err);
      sendJsonToClient(clientWs, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'Geçersiz JSON formatı.'
      });
      return;
    }

    try {
      if (msg.type === 'init') {
        sessionState.setupConfig = {
          voiceName: msg.voiceName || DEFAULT_VOICE_NAME,
          systemInstruction: msg.systemInstruction || '',
          npcConfig: msg.npcConfig || null
        };
        connectToGemini();
        return;
      }

      if (msg.type === 'update_npc') {
        sessionState.setupConfig = {
          voiceName:
            msg.voiceName ||
            (sessionState.setupConfig && sessionState.setupConfig.voiceName) ||
            DEFAULT_VOICE_NAME,
          systemInstruction: msg.systemInstruction || '',
          npcConfig: msg.npcConfig || null
        };
        const emotionUpdateMsg = {
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [
                  {
                    text: `[SISTEM GUNCELLEMESI] Güncel NPC yönergesi:\n${buildSystemInstruction(msg.npcConfig)}`
                  }
                ]
              }
            ],
            turnComplete: false
          }
        };
        if (
          sessionState.isGeminiReady &&
          sessionState.geminiWs &&
          sessionState.geminiWs.readyState === WebSocket.OPEN
        ) {
          sessionState.geminiWs.send(JSON.stringify(emotionUpdateMsg));
        }
        return;
      }

      if (msg.type === 'audio' && typeof msg.data === 'string') {
        const geminiAudioMsg = {
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: msg.data
            }
          }
        };
        if (
          sessionState.isGeminiReady &&
          sessionState.geminiWs &&
          sessionState.geminiWs.readyState === WebSocket.OPEN
        ) {
          sessionState.geminiWs.send(JSON.stringify(geminiAudioMsg));
        } else {
          sessionState.pendingQueue.push(geminiAudioMsg);
          if (sessionState.pendingQueue.length > 100) {
            sessionState.pendingQueue.shift();
          }
        }
        return;
      }

      if (msg.type === 'audio_end') {
        const endMsg = {
          realtimeInput: {
            audioStreamEnd: true
          }
        };
        if (
          sessionState.isGeminiReady &&
          sessionState.geminiWs &&
          sessionState.geminiWs.readyState === WebSocket.OPEN
        ) {
          sessionState.geminiWs.send(JSON.stringify(endMsg));
        }
        return;
      }

      if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        const textMsg = {
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [{ text: msg.text.trim() }]
              }
            ],
            turnComplete: true
          }
        };
        if (
          sessionState.isGeminiReady &&
          sessionState.geminiWs &&
          sessionState.geminiWs.readyState === WebSocket.OPEN
        ) {
          sessionState.geminiWs.send(JSON.stringify(textMsg));
        } else {
          sessionState.pendingQueue.push(textMsg);
        }
      }
    } catch (err) {
      logError(sessionState.id, 'İstemci mesajı yönlendirilemedi', err);
      sendJsonToClient(clientWs, {
        type: 'error',
        code: 'FORWARD_ERROR',
        message: 'Mesaj Gemini API sunucusuna iletilemedi.'
      });
    }
  });

  clientWs.on('error', (err) => {
    logError(sessionState.id, 'İstemci WebSocket hatası', err);
  });

  clientWs.on('close', () => {
    logInfo(sessionState.id, 'Tarayıcı WebSocket bağlantısı kapandı.');
    sessionState.isClientClosed = true;
    clearTimers();
    closeGeminiSocket('Client disconnected');
  });
});

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    try {
      if (ws.isAlive === false) {
        ws.terminate();
        return;
      }
      ws.isAlive = false;
      ws.ping();
    } catch (err) {
      logError('Heartbeat', 'Ping hatası', err);
    }
  });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
  clearInterval(heartbeatTimer);
});

server.listen(PORT, () => {
  logInfo('Server', `Zihin Atlası Proxy Sunucusu http://localhost:${PORT} adresinde dinliyor.`);
});
