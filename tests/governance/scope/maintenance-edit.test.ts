import { expect, it } from 'vitest';
import { editMaintenanceText, EditMismatch } from '../../../src/governance/scope/maintenance-edit.js';

const json = { path: 'crucible.config.json', selector: '/subsystems/id=flora/globs', find: '', text: 'assets/world/flora/**' };
const md = { path: 'engine.md', selector: 'AppliesTo', find: '', text: 'assets/world/fauna/**' };

it('targets only the selected array with identical siblings, retaining BOM and CRLF', () => {
  const s = '\uFEFF{"subsystems":[{"id":"flora","globs":[\r\n  "shared"\r\n]},{"id":"other","globs":["shared"]}]}';
  const added = editMaintenanceText(s,json);
  expect(added).toBe(s.replace('"shared"\r\n','"shared",\r\n  "assets/world/flora/**"\r\n'));
  expect(editMaintenanceText(added,{ ...json, find: json.text, text: 'other/**' })).toBe(added.replace(json.text,'other/**'));
  expect(() => editMaintenanceText(added,json)).toThrow(EditMismatch);
  expect(() => editMaintenanceText(s.replace('other','flora'),json)).toThrow(EditMismatch);
  expect(() => editMaintenanceText(s.replace('"globs"', '"globs":[], "globs"'),json)).toThrow();
});

it('edits one command by name and rejects missing or non-array fields', () => {
  const source = '{"verifyCommands":[{"name":"build","whenChanged":[],"command":"run"}]}';
  const selector = '/verifyCommands/name=build/';
  expect(editMaintenanceText(source,{ ...json, selector: selector+'whenChanged' })).toContain('["assets/world/flora/**"]');
  for (const key of ['command','missing','__proto__']) {
    expect(() => editMaintenanceText(source,{ ...json, selector: selector+key })).toThrow();
  }
});

it('selects ownership and heading bodies independently of repeated text and fenced examples', () => {
  const s = '# Engine\r\n- **AppliesTo:** engine/**\r\n~~~\r\n- **AppliesTo:** demo\r\n## B\r\n~~~\r\n## A\r\nsame\r\n## B\r\nsame\r\n';
  const added = editMaintenanceText(s,md);
  expect(added).toBe(s.replace('engine/**','engine/**, assets/world/fauna/**'));
  const scoped = { ...md, selector: 'section:B', find: 'same', text: 'one\ntwo' };
  expect(editMaintenanceText(s,scoped)).toBe(s.replace(/same\r\n$/, 'one\r\ntwo\r\n'));
  expect(() => editMaintenanceText(s+'## B',scoped)).toThrow(EditMismatch);
  expect(() => editMaintenanceText(s,{...scoped,selector:''})).toThrow(EditMismatch);
  expect(() => editMaintenanceText(added,md)).toThrow(EditMismatch);
});
