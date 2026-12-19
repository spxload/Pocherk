import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const EXCHANGE_SOCKET_PATH = '/tmp/pocherk-exchange-dev.sock';
const EXCHANGE_SCRIPT_SHA256 =
  'a38060177ef7766db7afe042ac830d0fb98f3a8c6c2fc2047ced0e62da42dac7';
const EXCHANGE_ALLOWED_CMDS = new Set([
  'check',
  'preview',
  'task',
  'engine',
  'receive',
  'send',
]);

function startDevExchangeSocket(rootDir: string): void {
  if (process.env.NODE_ENV === 'production') return;

  try {
    if (fs.existsSync(EXCHANGE_SOCKET_PATH)) {
      fs.unlinkSync(EXCHANGE_SOCKET_PATH);
    }
  } catch {
    // ignore stale socket cleanup failure
  }

  const exchangePath = path.resolve(rootDir, 'tools', 'exchange.mjs');

  const scrubSecrets = (text: string): string => {
    let out = text;
    for (const key of ['POCHERK_EXCHANGE_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
      const val = process.env[key]?.trim();
      if (val && val.length >= 8) {
        out = out.split(val).join('[REDACTED]');
      }
    }
    return out;
  };

  const server = net.createServer((socket) => {
    let raw = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.setTimeout(65_000, () => {
      socket.destroy();
    });

    const reply = (payload: { ok: boolean; code: number; stdout: string; stderr: string }) => {
      if (handled) return;
      handled = true;
      try {
        socket.end(JSON.stringify(payload) + '\n');
      } catch {
        socket.destroy();
      }
    };

    socket.on('data', (chunk) => {
      if (handled) return;
      raw += chunk;
      if (raw.length > 4096) {
        reply({ ok: false, code: 1, stdout: '', stderr: 'Request too large.' });
        return;
      }
      const nl = raw.indexOf('\n');
      if (nl === -1) return;

      let req: { cmd?: unknown; approved?: unknown; publish?: unknown };
      try {
        req = JSON.parse(raw.slice(0, nl));
      } catch {
        reply({ ok: false, code: 1, stdout: '', stderr: 'Invalid JSON request.' });
        return;
      }

      const cmd = typeof req.cmd === 'string' ? req.cmd : '';
      if (!EXCHANGE_ALLOWED_CMDS.has(cmd)) {
        reply({ ok: false, code: 1, stdout: '', stderr: 'Disallowed command.' });
        return;
      }

      try {
        const scriptBuf = fs.readFileSync(exchangePath);
        const actualSha = crypto.createHash('sha256').update(scriptBuf).digest('hex');
        if (actualSha !== EXCHANGE_SCRIPT_SHA256) {
          reply({
            ok: false,
            code: 1,
            stdout: '',
            stderr: `SHA-256 mismatch for tools/exchange.mjs (${actualSha}).`,
          });
          return;
        }
      } catch {
        reply({ ok: false, code: 1, stdout: '', stderr: 'tools/exchange.mjs not found.' });
        return;
      }

      const args: string[] = [exchangePath, cmd];
      if (cmd === 'send') {
        const approved = typeof req.approved === 'string' ? req.approved.trim() : '';
        if (!/^[0-9a-f]{64}$/.test(approved)) {
          reply({ ok: false, code: 1, stdout: '', stderr: 'Valid 64-hex snapshot id required.' });
          return;
        }
        args.push(approved);
        if (req.publish === true) {
          args.push('--publish-public');
        }
      }

      execFile(
        process.execPath,
        args,
        {
          cwd: rootDir,
          env: process.env,
          timeout: 60_000,
          maxBuffer: 2 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          const exitCode =
            err && typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code ?? 1)
              : err
                ? 1
                : 0;
          reply({
            ok: exitCode === 0,
            code: exitCode,
            stdout: scrubSecrets(String(stdout ?? '')),
            stderr: scrubSecrets(String(stderr ?? '')),
          });
        }
      );
    });
  });

  server.listen(EXCHANGE_SOCKET_PATH, () => {
    try {
      fs.chmodSync(EXCHANGE_SOCKET_PATH, 0o600);
    } catch {
      // ignore chmod error on restricted fs
    }
  });

  const cleanup = () => {
    try {
      server.close();
      if (fs.existsSync(EXCHANGE_SOCKET_PATH)) {
        fs.unlinkSync(EXCHANGE_SOCKET_PATH);
      }
    } catch {
      // ignore cleanup error
    }
  };
  process.once('exit', cleanup);
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_CHARS = 12_000_000; // ~9 MB raw image cap
const PORT = Number(process.env.PORT || 3000);

const GEMINI_TIMEOUT_MS = 14_000;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
      timeout: GEMINI_TIMEOUT_MS,
      retryOptions: { attempts: 1 },
    },
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('GEMINI_TIMEOUT')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractInteractionText(interaction: unknown): string {
  const obj = interaction as {
    output_text?: string;
    outputs?: Array<{ type?: string; text?: string }>;
  };
  if (typeof obj?.output_text === 'string' && obj.output_text.trim()) {
    return obj.output_text.trim();
  }
  if (Array.isArray(obj?.outputs)) {
    for (let i = obj.outputs.length - 1; i >= 0; i--) {
      const part = obj.outputs[i];
      if (typeof part?.text === 'string' && part.text.trim()) {
        return part.text.trim();
      }
    }
  }
  return '';
}

function validateImagePayload(
  base64: unknown,
  mimeType: unknown
): { data: string; mimeType: string } | { error: string } {
  if (typeof mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(mimeType)) {
    return { error: 'Поддерживаются только изображения PNG, JPEG или WebP.' };
  }
  if (typeof base64 !== 'string' || base64.length < 64 || base64.length > MAX_BASE64_CHARS) {
    return { error: 'Некорректный размер изображения (максимум ~9 МБ).' };
  }
  // Strip data URL prefix if client accidentally sent it
  const cleaned = base64.includes(',') ? base64.split(',').pop() || '' : base64;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(cleaned.slice(0, 256))) {
    return { error: 'Повреждённые данные изображения.' };
  }
  return { data: cleaned.replace(/\s+/g, ''), mimeType };
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === 'GEMINI_API_KEY_MISSING') {
    return {
      status: 503,
      message:
        'Ключ Gemini API не настроен на сервере (Settings → Secrets). Применена локальная автонарезка по алгоритму.',
    };
  }
  if (msg === 'GEMINI_TIMEOUT' || msg.includes('TimeoutError') || msg.includes('aborted')) {
    return {
      status: 504,
      message:
        'Сервер Gemini Vision не ответил вовремя. Автоматически применена локальная нарезка и калибровка почерка.',
    };
  }
  if (msg.includes('503') || msg.includes('UNAVAILABLE') || msg.includes('high demand')) {
    return {
      status: 503,
      message:
        'Модель Gemini Vision временно перегружена (503). Автоматически применена локальная нарезка почерка.',
    };
  }
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('Rate limit')) {
    return {
      status: 429,
      message:
        'Достигнут дневной лимит бесплатных запросов Gemini API (429). Автоматически применена локальная автонарезка.',
    };
  }
  if (msg.includes('403') || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      message: 'Ошибка доступа к Gemini API. Проверьте ключ в Settings → Secrets.',
    };
  }
  return {
    status: 500,
    message: 'Не удалось выполнить ИИ-анализ изображения. Автоматически применена локальная нарезка.',
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '16mb' }));

  // Health probe
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, aiReady: Boolean(process.env.GEMINI_API_KEY) });
  });

  // 1. Automatic Handwriting Analysis: transcribes lines/words with bounding boxes + measures Style DNA
  app.post('/api/handwriting/analyze', async (req, res) => {
    try {
      const { imageBase64, mimeType, hintText } = req.body ?? {};
      const valid = validateImagePayload(imageBase64, mimeType);
      if ('error' in valid) {
        res.status(400).json({ error: valid.error });
        return;
      }

      const safeHint =
        typeof hintText === 'string' ? hintText.trim().slice(0, 4000) : '';

      const ai = getGeminiClient();

      const prompt = [
        'Проанализируй это фото рукописного текста на русском языке.',
        'Задача 1: Точно распознай строки и отдельные слова, указав для каждой строки и каждого слова координаты bbox [ymin, xmin, ymax, xmax] в масштабе 0..1000 (целые числа). Включай до 14 самых чётких строк и все разборчивые слова на них.',
        'Задача 2: Измерь параметры стиля почерка (Style DNA):',
        '- slantDeg: средний наклон букв в градусах (от -18 до +24, правый наклон положительный)',
        '- xHeightMm: визуальная высота строчной буквы в мм (обычно 2.6..4.5)',
        '- widthScale: ширина букв относительно стандарта (0.75..1.35)',
        '- letterSpacing: плотность между буквами (-0.12..+0.25)',
        '- wordSpacing: пробелы между словами (0.55..1.45)',
        '- lineHeightMultiplier: плотность межстрочного интервала (0.85..1.25)',
        '- inkDensity: насыщенность/нажим чернил (0.55..1.0)',
        '- strokeWeight: толщина стержня/штриха (0.7..1.4)',
        '- baselineWaveMm: естественная неровность строки в мм (0.1..1.2)',
        '- cursiveJoin: степень связности курсива от 0 (печатный) до 1 (слитный курсив)',
        '- inkColorHex: доминирующий HEX-цвет чернил ручки (например #1d3c8e)',
        '- fallbackFontFamily: наиболее похожий базовый шрифт из списка: Caveat, Marck Script, Bad Script, Neucha',
        '- summary: 1-2 коротких предложения по-русски с характеристикой почерка.',
        safeHint
          ? `Подсказка (примерный текст на листе, используй для точного сопоставления слов): """${safeHint}"""`
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const interaction = await withTimeout(
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: [
            {
              type: 'image',
              mime_type: valid.mimeType,
              data: valid.data,
            },
            {
              type: 'text',
              text: prompt,
            },
          ],
          system_instruction:
            'You are an expert Russian handwriting analysis and OCR bounding-box detector. Always return valid JSON matching the exact schema. Coordinates must be integers 0..1000 in [ymin, xmin, ymax, xmax] order.',
          generation_config: {
            thinking_level: 'low',
          },
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                summary: { type: 'string' },
                styleDNA: {
                  type: 'object',
                  properties: {
                    slantDeg: { type: 'number' },
                    xHeightMm: { type: 'number' },
                    widthScale: { type: 'number' },
                    letterSpacing: { type: 'number' },
                    wordSpacing: { type: 'number' },
                    lineHeightMultiplier: { type: 'number' },
                    inkDensity: { type: 'number' },
                    strokeWeight: { type: 'number' },
                    baselineWaveMm: { type: 'number' },
                    cursiveJoin: { type: 'number' },
                    inkColorHex: { type: 'string' },
                    fallbackFontFamily: { type: 'string' },
                  },
                  required: [
                    'slantDeg',
                    'xHeightMm',
                    'widthScale',
                    'letterSpacing',
                    'wordSpacing',
                    'inkDensity',
                    'strokeWeight',
                    'baselineWaveMm',
                    'cursiveJoin',
                    'inkColorHex',
                  ],
                },
                lines: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      text: { type: 'string' },
                      bbox: { type: 'array', items: { type: 'number' } },
                      words: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: {
                            text: { type: 'string' },
                            bbox: { type: 'array', items: { type: 'number' } },
                          },
                          required: ['text', 'bbox'],
                        },
                      },
                    },
                    required: ['text', 'bbox', 'words'],
                  },
                },
              },
              required: ['summary', 'styleDNA', 'lines'],
            },
          },
        }),
        GEMINI_TIMEOUT_MS + 1500
      );

      const rawText = extractInteractionText(interaction);
      if (!rawText) {
        res.status(502).json({ error: 'Пустой ответ от ИИ при анализе почерка.' });
        return;
      }

      const parsed = JSON.parse(rawText);
      res.json(parsed);
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  // 2. Autonomous Visual Self-Verification: compares original photo against synthesized handwriting and suggests exact deltas
  app.post('/api/handwriting/compare', async (req, res) => {
    try {
      const { originalBase64, originalMimeType, renderedBase64, currentStyle, iteration } =
        req.body ?? {};

      const validOrig = validateImagePayload(originalBase64, originalMimeType);
      if ('error' in validOrig) {
        res.status(400).json({ error: `Оригинал: ${validOrig.error}` });
        return;
      }
      const validRendered = validateImagePayload(renderedBase64, 'image/png');
      if ('error' in validRendered) {
        res.status(400).json({ error: `Синтез: ${validRendered.error}` });
        return;
      }

      const ai = getGeminiClient();
      const iterNum = typeof iteration === 'number' ? Math.max(1, Math.min(5, iteration)) : 1;

      const prompt = [
        `Итерация самопроверки #${iterNum}.`,
        'Изображение 1 — ОРИГИНАЛЬНЫЙ рукописный текст пользователя.',
        'Изображение 2 — СГЕНЕРИРОВАННАЯ копия этим же текстом нашим движком.',
        `Текущие параметры движка: ${JSON.stringify(currentStyle ?? {})}`,
        'Сравни их визуально по: 1) наклону букв, 2) высоте и ширине букв, 3) плотности букв и пробелов между словами, 4) толщине и насыщенности пасты, 5) неровности строки.',
        'Верни оценку сходства similarityScore (0..100), короткую конкретную критику по-русски и точные корректирующие сдвиги (adjustments), чтобы на следующей итерации копия стала максимально похожа на оригинал:',
        '- slantDeltaDeg: сдвиг наклона в градусах (-6..+6)',
        '- xHeightMultiplier: множитель размера букв (0.82..1.22, где 1.0 = без изменений)',
        '- widthScaleMultiplier: множитель ширины букв (0.85..1.18, где 1.0 = без изменений)',
        '- letterSpacingDelta: сдвиг межбуквенного интервала (-0.08..+0.08)',
        '- wordSpacingDelta: сдвиг пробелов между словами (-0.25..+0.25)',
        '- inkDensityDelta: сдвиг насыщенности пасты (-0.18..+0.18)',
        '- strokeWeightDelta: сдвиг толщины штриха (-0.25..+0.25)',
        '- baselineWaveDelta: сдвиг «змейки» строки в мм (-0.25..+0.25)',
        '- converged: true, если сходство уже высокое (>= 89) или дальнейшая подкрутка не улучшит вид.',
      ].join('\n');

      const interaction = await withTimeout(
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: [
            { type: 'image', mime_type: validOrig.mimeType, data: validOrig.data },
            { type: 'image', mime_type: 'image/png', data: validRendered.data },
            { type: 'text', text: prompt },
          ],
          system_instruction:
            'You are a strict visual handwriting quality evaluator. Compare Image 1 (ground truth) vs Image 2 (generated clone) objectively and return conservative, well-calibrated numeric parameter adjustments as JSON.',
          generation_config: {
            thinking_level: 'low',
          },
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                similarityScore: { type: 'number' },
                critique: { type: 'string' },
                converged: { type: 'boolean' },
                adjustments: {
                  type: 'object',
                  properties: {
                    slantDeltaDeg: { type: 'number' },
                    xHeightMultiplier: { type: 'number' },
                    widthScaleMultiplier: { type: 'number' },
                    letterSpacingDelta: { type: 'number' },
                    wordSpacingDelta: { type: 'number' },
                    inkDensityDelta: { type: 'number' },
                    strokeWeightDelta: { type: 'number' },
                    baselineWaveDelta: { type: 'number' },
                  },
                  required: [
                    'slantDeltaDeg',
                    'xHeightMultiplier',
                    'widthScaleMultiplier',
                    'letterSpacingDelta',
                    'wordSpacingDelta',
                    'inkDensityDelta',
                    'strokeWeightDelta',
                    'baselineWaveDelta',
                  ],
                },
              },
              required: ['similarityScore', 'critique', 'converged', 'adjustments'],
            },
          },
        }),
        GEMINI_TIMEOUT_MS + 1500
      );

      const rawText = extractInteractionText(interaction);
      if (!rawText) {
        res.status(502).json({ error: 'Пустой ответ при сравнении почерка.' });
        return;
      }

      res.json(JSON.parse(rawText));
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  if (process.env.NODE_ENV !== 'production') {
    startDevExchangeSocket(__dirname);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
