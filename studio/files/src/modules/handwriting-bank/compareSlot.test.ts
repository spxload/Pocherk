import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultHandwritingBank } from './defaultProfile';
import {
  applyAsyncBankLoadForSlot,
  applyReplaceBankForSlot,
  applyUpdateStyleForSlot,
  getBankSlotForCompareMode,
  resolveCompareSlot,
  type BankSlotsState,
} from './compareSlot';
import { shouldPersistBuiltInPrimaryTemplate } from './storage';
import type { GlyphSample, HandwritingBank } from './types';

const TINY_PNG = 'data:image/png;base64,AA==';

function makeGlyph(id: string, text: string): GlyphSample {
  return {
    id,
    text,
    kind: 'char',
    position: 'any',
    alphaPngDataUrl: TINY_PNG,
    width: 40,
    height: 56,
    baselineRatio: 0.78,
    refXHeightPx: 40,
    createdAt: 1,
  };
}

function makeBank(
  id: string,
  name: string,
  inkColorHex: string,
  useTrajectories?: boolean
): HandwritingBank {
  const base = createDefaultHandwritingBank();
  return {
    ...base,
    id,
    name,
    glyphs: [makeGlyph(`${name}-a`, 'а')],
    style: {
      ...base.style,
      inkColorHex,
    },
    ...(useTrajectories !== undefined ? { useTrajectories } : {}),
  };
}

test('cloner and calibration writes always target primary slot even when Conspect compareMode is C with identical bank.id', () => {
  const sharedId = 'shared-bank-id';
  const primaryInitial = makeBank(sharedId, 'Primary A/B', '#202d54', true);
  const codexInitial = makeBank(sharedId, 'Codex C', '#101420', false);

  let state: BankSlotsState = {
    primaryBank: primaryInitial,
    primaryGen: 1,
    codexBank: codexInitial,
    codexStatus: 'ready',
    codexGen: 1,
  };

  // User is in C mode in Conspect, then opens Cloner and imports/resets primary bank
  const importedPrimary = makeBank(sharedId, 'Primary Imported via Cloner', '#243c7a', false);
  const clonerWrite = applyReplaceBankForSlot(state, 'primary', importedPrimary);
  state = clonerWrite.state;

  assert.equal(clonerWrite.persistedSlot, 'primary');
  assert.equal(state.primaryBank.name, 'Primary Imported via Cloner');
  assert.equal(state.primaryBank.useTrajectories, false);
  // Codex C slot MUST remain completely untouched
  assert.equal(state.codexBank?.name, 'Codex C');
  assert.equal(state.codexBank?.style.inkColorHex, '#101420');
  assert.equal(state.codexBank?.useTrajectories, false);

  // User opens Calibration while compareMode is still C and selects a new ink color
  const calibWrite = applyUpdateStyleForSlot(state, 'primary', { inkColorHex: '#334e99' });
  state = calibWrite.state;

  assert.equal(calibWrite.persistedSlot, 'primary');
  assert.equal(state.primaryBank.style.inkColorHex, '#334e99');
  assert.equal(state.primaryBank.useTrajectories, false);
  assert.equal(state.codexBank?.style.inkColorHex, '#101420');

  // Conspect edits while in C explicitly target 'codex' slot without mutating primary
  const conspectTarget = getBankSlotForCompareMode('codex-only');
  assert.equal(conspectTarget, 'codex');
  const codexStyleWrite = applyUpdateStyleForSlot(state, conspectTarget, { inkColorHex: '#0a0a0a' });
  state = codexStyleWrite.state;

  assert.equal(codexStyleWrite.persistedSlot, 'codex');
  assert.equal(state.codexBank?.style.inkColorHex, '#0a0a0a');
  assert.equal(state.codexBank?.useTrajectories, false);
  assert.equal(state.primaryBank.style.inkColorHex, '#334e99');
});

test('calibration ink selection still updates primary bank when C is empty/unavailable and never writes to C', () => {
  const primaryInitial = makeBank('bank-main', 'Primary Only', '#202d54');
  let state: BankSlotsState = {
    primaryBank: primaryInitial,
    primaryGen: 1,
    codexBank: null,
    codexStatus: 'unavailable',
    codexGen: 1,
  };

  // C slot resolution stays blocked
  const resolvedC = resolveCompareSlot({
    compareMode: 'codex-only',
    primaryBank: state.primaryBank,
    codexBank: state.codexBank,
    codexStatus: state.codexStatus,
  });
  assert.equal(resolvedC.activeBank, null);
  assert.equal(resolvedC.canEditOrExport, false);

  // Calibration ink pick still updates primary cleanly
  const calibWrite = applyUpdateStyleForSlot(state, 'primary', { inkColorHex: '#1d4ed8' });
  state = calibWrite.state;
  assert.equal(calibWrite.persistedSlot, 'primary');
  assert.equal(state.primaryBank.style.inkColorHex, '#1d4ed8');
  assert.equal(state.codexBank, null);
  assert.equal(state.codexStatus, 'unavailable');

  // Attempting style update on empty C is a safe no-op
  const emptyCWrite = applyUpdateStyleForSlot(state, 'codex', { inkColorHex: '#000000' });
  assert.equal(emptyCWrite.persistedSlot, null);
  assert.equal(emptyCWrite.state.primaryBank.style.inkColorHex, '#1d4ed8');
});

test('late async template load cannot overwrite manual import in React state or IndexedDB seeding', () => {
  const emptyDefault = createDefaultHandwritingBank();
  let state: BankSlotsState = {
    primaryBank: emptyDefault,
    primaryGen: 0,
    codexBank: null,
    codexStatus: 'loading',
    codexGen: 1,
  };

  const primaryLoadGen = state.primaryGen;
  const codexLoadGen = state.codexGen;

  // User manually imports both slots before async template loads finish
  const manualPrimary = makeBank('manual-p', 'Manual Primary', '#1e40af', false);
  state = applyReplaceBankForSlot(state, 'primary', manualPrimary).state;

  const manualCodex = makeBank('manual-c', 'Manual Codex', '#0f172a', false);
  state = applyReplaceBankForSlot(state, 'codex', manualCodex).state;

  // Late async template loads arrive with stale generations and MUST be ignored
  const staleTemplatePrimary = makeBank('tpl-p', 'Built-in Template', '#202d54');
  const staleTemplateCodex = makeBank('tpl-c', 'Built-in Codex', '#21243c');

  const afterStalePrimary = applyAsyncBankLoadForSlot(
    state,
    'primary',
    primaryLoadGen,
    staleTemplatePrimary
  );
  const afterStaleCodex = applyAsyncBankLoadForSlot(
    afterStalePrimary,
    'codex',
    codexLoadGen,
    staleTemplateCodex
  );

  assert.equal(afterStaleCodex.primaryBank.name, 'Manual Primary');
  assert.equal(afterStaleCodex.primaryBank.useTrajectories, false);
  assert.equal(afterStaleCodex.codexBank?.name, 'Manual Codex');
  assert.equal(afterStaleCodex.codexBank?.useTrajectories, false);

  // IndexedDB template-seeding guard also rejects persisting template after a manual save bumped writeGen
  assert.equal(shouldPersistBuiltInPrimaryTemplate(0, 1), false);
  assert.equal(shouldPersistBuiltInPrimaryTemplate(0, 0, () => false), false);
  assert.equal(shouldPersistBuiltInPrimaryTemplate(0, 0, () => true), true);
});
