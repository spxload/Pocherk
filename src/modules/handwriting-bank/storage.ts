import type { HandwritingBank } from './types';
import { createDefaultHandwritingBank, clampStyleDNA } from './defaultProfile';

const DB_NAME = 'rukopis_handwriting_db_v1';
const STORE_NAME = 'banks';
const ACTIVE_BANK_KEY = 'active_bank';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

const BUILTIN_TEMPLATE_URL = '/handwriting/user-default-bank.json';
let cachedBuiltInTemplate: HandwritingBank | null = null;

/**
 * Loads the built-in personal handwriting bank template extracted from the user's real notebook photos.
 * Falls back gracefully to an empty default bank if fetch is unavailable (e.g. offline/tests).
 */
export async function loadBuiltInPersonalBankTemplate(): Promise<HandwritingBank> {
  if (cachedBuiltInTemplate) {
    return {
      ...cachedBuiltInTemplate,
      style: { ...cachedBuiltInTemplate.style },
      glyphs: [...cachedBuiltInTemplate.glyphs],
    };
  }
  try {
    if (typeof fetch !== 'function') {
      return createDefaultHandwritingBank();
    }
    const resp = await fetch(BUILTIN_TEMPLATE_URL, { cache: 'no-cache' });
    if (!resp.ok) {
      return createDefaultHandwritingBank();
    }
    const raw = await resp.text();
    const parsed = parseBankBackup(raw);
    if (parsed.glyphs.length > 0) {
      cachedBuiltInTemplate = parsed;
      return {
        ...parsed,
        style: { ...parsed.style },
        glyphs: [...parsed.glyphs],
      };
    }
  } catch {
    // Non-fatal fallback
  }
  return createDefaultHandwritingBank();
}

export async function loadHandwritingBank(): Promise<HandwritingBank> {
  try {
    const db = await openDb();
    const stored = await new Promise<HandwritingBank | null>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(ACTIVE_BANK_KEY);
      req.onsuccess = () => {
        const result = req.result as HandwritingBank | undefined;
        if (result && result.style && Array.isArray(result.glyphs)) {
          resolve({
            ...result,
            style: clampStyleDNA(result.style),
            verificationHistory: Array.isArray(result.verificationHistory)
              ? result.verificationHistory
              : [],
            sourceSampleNames: Array.isArray(result.sourceSampleNames)
              ? result.sourceSampleNames
              : [],
          });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    });

    // Upgrade empty legacy placeholder banks automatically to the built-in personal handwriting template
    if (stored && stored.glyphs.length > 0) {
      return stored;
    }
    const builtIn = await loadBuiltInPersonalBankTemplate();
    if (builtIn.glyphs.length > 0) {
      void saveHandwritingBank(builtIn);
      return builtIn;
    }
    return stored ?? builtIn;
  } catch {
    return loadBuiltInPersonalBankTemplate();
  }
}

export async function saveHandwritingBank(bank: HandwritingBank): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const sanitized: HandwritingBank = {
        ...bank,
        updatedAt: Date.now(),
        style: clampStyleDNA(bank.style),
      };
      const req = store.put(sanitized, ACTIVE_BANK_KEY);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Non-fatal in private/restricted storage contexts
  }
}

export function serializeBankBackup(bank: HandwritingBank): string {
  return JSON.stringify(
    {
      format: 'rukopis-handwriting-bank-v1',
      exportedAt: new Date().toISOString(),
      bank,
    },
    null,
    2
  );
}

export function parseBankBackup(rawJson: string): HandwritingBank {
  const parsed = JSON.parse(rawJson) as { format?: string; bank?: HandwritingBank };
  const candidate = parsed?.bank ?? (parsed as unknown as HandwritingBank);
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    !candidate.style ||
    !Array.isArray(candidate.glyphs)
  ) {
    throw new Error('Файл не похож на резервную копию банка почерка.');
  }
  return {
    id: typeof candidate.id === 'string' ? candidate.id : `bank-${Date.now()}`,
    name: typeof candidate.name === 'string' ? candidate.name : 'Импортированный почерк',
    updatedAt: Date.now(),
    style: clampStyleDNA(candidate.style),
    ...(candidate.useTrajectories === false ? {useTrajectories:false} : {}),
    glyphs: candidate.glyphs.filter(
      (g) => g && typeof g.text === 'string' && typeof g.alphaPngDataUrl === 'string'
    ),
    sourceSampleNames: Array.isArray(candidate.sourceSampleNames)
      ? candidate.sourceSampleNames
      : [],
    lastSimilarityScore:
      typeof candidate.lastSimilarityScore === 'number'
        ? candidate.lastSimilarityScore
        : undefined,
    verificationHistory: Array.isArray(candidate.verificationHistory)
      ? candidate.verificationHistory
      : [],
  };
}
