import type { HandwritingBank } from './types';
import { createDefaultHandwritingBank, clampStyleDNA } from './defaultProfile';

const DB_NAME = 'rukopis_handwriting_db_v1';
const STORE_NAME = 'banks';
const ACTIVE_BANK_KEY = 'active_bank';
const CODEX_BANK_KEY = 'codex_bank';

export function isLegacySyntheticBank(bank: HandwritingBank | null | undefined): boolean {
  return Boolean(
    bank &&
      bank.glyphs.length > 0 &&
      bank.glyphs.every((g) => g.sourcePageName === 'calibrated-personal-18pages')
  );
}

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

async function readStoredBankByKey(key: string): Promise<HandwritingBank | null> {
  const db = await openDb();
  return new Promise<HandwritingBank | null>((resolve) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(key);
    req.onsuccess = () => {
      const result = req.result as HandwritingBank | undefined;
      if (result && result.style && Array.isArray(result.glyphs)) {
        resolve({
          ...result,
          style: clampStyleDNA(result.style),
          ...(result.useTrajectories === false ? { useTrajectories: false } : {}),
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
}

async function writeStoredBankByKey(key: string, bank: HandwritingBank): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const sanitized: HandwritingBank = {
        ...bank,
        updatedAt: Date.now(),
        style: clampStyleDNA(bank.style),
        ...(bank.useTrajectories === false ? { useTrajectories: false } : {}),
      };
      const req = store.put(sanitized, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Non-fatal in private/restricted storage contexts
  }
}

const BUILTIN_TEMPLATE_URL = '/handwriting/user-default-bank.json';
const CODEX_TEMPLATE_URL = '/handwriting/codex-bank.json';
let cachedBuiltInTemplate: HandwritingBank | null = null;
let cachedCodexTemplate: HandwritingBank | null = null;

/**
 * Loads the exact handwriting bank from the Codex branch (spxload/Pocherk codex/docx-personal-handwriting)
 * as the initial fallback for the 'Чисто Codex' slot.
 */
export async function loadCodexPersonalBankTemplate(): Promise<HandwritingBank | null> {
  if (cachedCodexTemplate) {
    return {
      ...cachedCodexTemplate,
      style: { ...cachedCodexTemplate.style },
      glyphs: [...cachedCodexTemplate.glyphs],
    };
  }
  try {
    if (typeof fetch !== 'function') {
      return null;
    }
    const resp = await fetch(CODEX_TEMPLATE_URL, { cache: 'no-cache' });
    if (!resp.ok) {
      return null;
    }
    const raw = await resp.text();
    const parsed = parseBankBackup(raw);
    if (parsed.glyphs.length > 0) {
      const normalized: HandwritingBank = {
        ...parsed,
        id: 'bank-codex-v4',
        name: `${parsed.name} (Чисто Codex)`,
      };
      cachedCodexTemplate = normalized;
      return {
        ...normalized,
        style: { ...normalized.style },
        glyphs: [...normalized.glyphs],
      };
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

/**
 * Loads the user's imported Codex JSON bank from IndexedDB if present (skipping legacy synthetic placeholder),
 * otherwise loads the built-in Diana-v4 Codex bank.
 */
let primaryStorageWriteGen = 0;
let codexStorageWriteGen = 0;

export function shouldPersistBuiltInPrimaryTemplate(
  startWriteGen: number,
  currentWriteGen: number,
  isStillCurrent?: () => boolean
): boolean {
  return startWriteGen === currentWriteGen && (!isStillCurrent || isStillCurrent());
}

export async function loadCodexHandwritingBank(): Promise<HandwritingBank | null> {
  try {
    const stored = await readStoredBankByKey(CODEX_BANK_KEY);
    if (stored && stored.glyphs.length > 0 && !isLegacySyntheticBank(stored)) {
      return stored;
    }
  } catch {
    // Fall through to built-in Codex v4 bank
  }
  return loadCodexPersonalBankTemplate();
}

export async function saveCodexHandwritingBank(bank: HandwritingBank): Promise<void> {
  codexStorageWriteGen += 1;
  await writeStoredBankByKey(CODEX_BANK_KEY, bank);
}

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

export async function loadHandwritingBank(
  isStillCurrent?: () => boolean
): Promise<HandwritingBank> {
  const startWriteGen = primaryStorageWriteGen;
  try {
    const stored = await readStoredBankByKey(ACTIVE_BANK_KEY);

    // Upgrade empty or legacy synthetic default banks automatically to the built-in real-photo personal handwriting template
    const isLegacySyntheticDefault =
      stored &&
      stored.id === 'bank-personal-default' &&
      isLegacySyntheticBank(stored);

    if (stored && stored.glyphs.length > 0 && !isLegacySyntheticDefault) {
      return stored;
    }
    const builtIn = await loadBuiltInPersonalBankTemplate();
    if (
      builtIn.glyphs.length > 0 &&
      shouldPersistBuiltInPrimaryTemplate(startWriteGen, primaryStorageWriteGen, isStillCurrent)
    ) {
      // Only seed IndexedDB if no manual import/edit occurred while loading the template
      await writeStoredBankByKey(ACTIVE_BANK_KEY, builtIn);
      return builtIn;
    }
    return stored ?? builtIn;
  } catch {
    return loadBuiltInPersonalBankTemplate();
  }
}

export async function saveHandwritingBank(bank: HandwritingBank): Promise<void> {
  primaryStorageWriteGen += 1;
  await writeStoredBankByKey(ACTIVE_BANK_KEY, bank);
}

export function getStorageWriteGenerations(): { primary: number; codex: number } {
  return { primary: primaryStorageWriteGen, codex: codexStorageWriteGen };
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
    ...(candidate.useTrajectories === false ? { useTrajectories: false } : {}),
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
