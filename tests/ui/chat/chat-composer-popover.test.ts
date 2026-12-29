import { describe, expect, it } from 'vitest';
import {
  CONSULTATION_MODEL_PRESETS,
  getModelDisplayLabel,
} from '../../../vscode-extension/src/chat/model-routing.js';

describe('consultation model preset structural invariants', () => {
  it('defines unique non-empty preset and variant IDs including auto with non-empty labels', () => {
    expect(CONSULTATION_MODEL_PRESETS.some((p) => p.id === 'auto')).toBe(true);
    const seenPresetIds = new Set<string>();
    const seenVariantIds = new Set<string>();
    for (const preset of CONSULTATION_MODEL_PRESETS) {
      expect(preset.id.trim().length).toBeGreaterThan(0);
      expect(preset.label.trim().length).toBeGreaterThan(0);
      expect(seenPresetIds.has(preset.id), `duplicate preset id: ${preset.id}`).toBe(false);
      seenPresetIds.add(preset.id);
      for (const variant of preset.variants ?? []) {
        expect(variant.id.trim().length).toBeGreaterThan(0);
        expect(variant.label.trim().length).toBeGreaterThan(0);
        expect(seenVariantIds.has(variant.id), `duplicate variant id: ${variant.id}`).toBe(false);
        seenVariantIds.add(variant.id);
      }
    }
  });

  it('returns non-empty display labels for known presets/variants and falls back to raw ID for unknown models', () => {
    for (const preset of CONSULTATION_MODEL_PRESETS) {
      if (preset.id === 'auto') continue;
      expect(getModelDisplayLabel(preset.id).trim().length).toBeGreaterThan(0);
      for (const variant of preset.variants ?? []) {
        expect(getModelDisplayLabel(variant.id).trim().length).toBeGreaterThan(0);
      }
    }
    expect(getModelDisplayLabel('unknown-custom-model')).toBe('unknown-custom-model');
  });
});
