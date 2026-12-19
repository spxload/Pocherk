import { clampStyleDNA } from './defaultProfile';
import type { HandwritingBank, HandwritingStyleDNA } from './types';
import type { VariantSlot } from './variants';

export type CompareEngineMode = 'real-only' | 'merged' | 'codex-only';
export type CodexSlotStatus = 'idle' | 'loading' | 'ready' | 'unavailable';
export type BankSlot = VariantSlot; // 'primary' | 'codex'

export interface CompareSlotResolution {
  activeBank: HandwritingBank | null;
  enableCodexEngine: boolean;
  variantSlot: VariantSlot;
  canEditOrExport: boolean;
  codexStatus: CodexSlotStatus;
}

export interface BankSlotsState {
  primaryBank: HandwritingBank;
  primaryGen: number;
  codexBank: HandwritingBank | null;
  codexStatus: CodexSlotStatus;
  codexGen: number;
}

export interface BankWriteOutcome {
  state: BankSlotsState;
  persistedSlot: BankSlot | null;
  persistedBank: HandwritingBank | null;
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
 * Maps an active compare mode in ConspectWorkspace to its explicit BankSlot.
 * Tabs that always display the primary bank (Cloner, Calibration) MUST pass 'primary' directly
 * rather than reading compareMode.
 */
export function getBankSlotForCompareMode(compareMode: CompareEngineMode): BankSlot {
  return compareMode === 'codex-only' ? 'codex' : 'primary';
}

/**
 * Guards asynchronous bank loading against overwriting a newer manual JSON import or edit.
 */
export function shouldApplySlotAsyncLoad(requestGen: number, currentGen: number): boolean {
  return requestGen === currentGen;
}

export function shouldApplyCodexAsyncLoad(requestGen: number, currentGen: number): boolean {
  return shouldApplySlotAsyncLoad(requestGen, currentGen);
}

/**
 * Explicitly replaces a bank in a pre-locked targetSlot ('primary' | 'codex').
 * Never consults hidden compareMode state and bumps the target slot's generation counter
 * so in-flight template loads for that slot cannot overwrite the manual change.
 */
export function applyReplaceBankForSlot(
  state: BankSlotsState,
  targetSlot: BankSlot,
  nextBank: HandwritingBank
): BankWriteOutcome {
  const normalized: HandwritingBank = {
    ...nextBank,
    style: clampStyleDNA(nextBank.style),
    ...(nextBank.useTrajectories === false ? { useTrajectories: false } : {}),
  };

  if (targetSlot === 'codex') {
    return {
      state: {
        ...state,
        codexBank: normalized,
        codexStatus: 'ready',
        codexGen: state.codexGen + 1,
      },
      persistedSlot: 'codex',
      persistedBank: normalized,
    };
  }

  return {
    state: {
      ...state,
      primaryBank: normalized,
      primaryGen: state.primaryGen + 1,
    },
    persistedSlot: 'primary',
    persistedBank: normalized,
  };
}

/**
 * Explicitly updates style DNA in a pre-locked targetSlot ('primary' | 'codex'),
 * preserving useTrajectories=false and leaving the other slot completely untouched.
 */
export function applyUpdateStyleForSlot(
  state: BankSlotsState,
  targetSlot: BankSlot,
  patch: Partial<HandwritingStyleDNA>,
  now = Date.now()
): BankWriteOutcome {
  if (targetSlot === 'codex') {
    if (!state.codexBank) {
      return { state, persistedSlot: null, persistedBank: null };
    }
    const updated: HandwritingBank = {
      ...state.codexBank,
      updatedAt: now,
      style: clampStyleDNA({ ...state.codexBank.style, ...patch }),
      ...(state.codexBank.useTrajectories === false ? { useTrajectories: false } : {}),
    };
    return {
      state: {
        ...state,
        codexBank: updated,
        codexGen: state.codexGen + 1,
      },
      persistedSlot: 'codex',
      persistedBank: updated,
    };
  }

  const updated: HandwritingBank = {
    ...state.primaryBank,
    updatedAt: now,
    style: clampStyleDNA({ ...state.primaryBank.style, ...patch }),
    ...(state.primaryBank.useTrajectories === false ? { useTrajectories: false } : {}),
  };
  return {
    state: {
      ...state,
      primaryBank: updated,
      primaryGen: state.primaryGen + 1,
    },
    persistedSlot: 'primary',
    persistedBank: updated,
  };
}

/**
 * Applies a completed asynchronous load for a target slot ONLY if its generation still matches.
 */
export function applyAsyncBankLoadForSlot(
  state: BankSlotsState,
  targetSlot: BankSlot,
  requestGen: number,
  loadedBank: HandwritingBank | null
): BankSlotsState {
  if (targetSlot === 'codex') {
    if (!shouldApplySlotAsyncLoad(requestGen, state.codexGen)) return state;
    if (loadedBank && loadedBank.glyphs.length > 0) {
      return {
        ...state,
        codexBank: loadedBank,
        codexStatus: 'ready',
      };
    }
    return {
      ...state,
      codexBank: null,
      codexStatus: 'unavailable',
    };
  }

  if (!shouldApplySlotAsyncLoad(requestGen, state.primaryGen)) return state;
  if (!loadedBank) return state;
  return {
    ...state,
    primaryBank: state.primaryBank.glyphs.length > 0 ? state.primaryBank : loadedBank,
  };
}
