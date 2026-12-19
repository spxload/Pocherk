import type { HandwritingBank } from './types';
import type { VariantSlot } from './variants';

export type CompareEngineMode = 'real-only' | 'merged' | 'codex-only';
export type CodexSlotStatus = 'idle' | 'loading' | 'ready' | 'unavailable';

export interface CompareSlotResolution {
  activeBank: HandwritingBank | null;
  enableCodexEngine: boolean;
  variantSlot: VariantSlot;
  canEditOrExport: boolean;
  codexStatus: CodexSlotStatus;
}

/**
 * Resolves the active handwriting bank and engine flags for A/B/C comparison modes.
 * Critically, mode C ('codex-only') NEVER falls back to the primary bank while loading or unavailable.
 */
export function resolveCompareSlot(params: {
  compareMode: CompareEngineMode;
  primaryBank: HandwritingBank;
  codexBank: HandwritingBank | null;
  codexStatus: CodexSlotStatus;
}): CompareSlotResolution {
  const { compareMode, primaryBank, codexBank, codexStatus } = params;

  if (compareMode === 'codex-only') {
    const readyBank = codexStatus === 'ready' && codexBank ? codexBank : null;
    return {
      activeBank: readyBank,
      enableCodexEngine: true,
      variantSlot: 'codex',
      canEditOrExport: readyBank !== null,
      codexStatus: readyBank ? 'ready' : codexStatus === 'idle' ? 'loading' : codexStatus,
    };
  }

  return {
    activeBank: primaryBank,
    enableCodexEngine: compareMode === 'merged',
    variantSlot: 'primary',
    canEditOrExport: true,
    codexStatus,
  };
}

/**
 * Guards asynchronous Codex bank loading against overwriting a newer manual JSON import.
 */
export function shouldApplyCodexAsyncLoad(requestGen: number, currentGen: number): boolean {
  return requestGen === currentGen;
}
