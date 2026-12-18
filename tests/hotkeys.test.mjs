import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  DEFAULT_HOTKEYS,
  normalizeHotkeyCombo,
  findHotkeyConflicts,
  migrateLegacyHotkeyConflicts,
} = require('../src/shared/hotkeys.js');
const { createConfigStore } = require('../src/backend/config.js');

test('DEFAULT_HOTKEYS has zero conflicts across all 11 global actions', () => {
  const res = findHotkeyConflicts(DEFAULT_HOTKEYS);
  assert.equal(res.hasConflicts, false);
  assert.equal(res.conflictCount, 0);
  assert.deepEqual(res.groups, []);
});

test('normalizeHotkeyCombo canonicalizes modifier order & case and findHotkeyConflicts detects duplicates', () => {
  assert.equal(normalizeHotkeyCombo('alt+ctrl+1'), 'Ctrl+Alt+1');
  assert.equal(normalizeHotkeyCombo('shift+f7'), 'Shift+F7');
  assert.equal(normalizeHotkeyCombo('  ctrl + F10 '), 'Ctrl+F10');

  const res = findHotkeyConflicts({
    ...DEFAULT_HOTKEYS,
    capture_target: 'f6',
    capture_focused_add: 'F8',
    stop_active: 'alt+ctrl+2',
  });
  assert.equal(res.hasConflicts, true);
  assert.equal(res.conflictCount, 3);
  assert.ok(res.conflictsByAction.capture_target.some((c) => c.action === 'toggle_uigraph_record'));
  assert.ok(res.conflictsByAction.capture_focused_add.some((c) => c.action === 'toggle_demo_record'));
  assert.ok(res.conflictsByAction.stop_active.some((c) => c.action === 'capture_focused'));
});

test('createConfigStore auto-migrates legacy F6/F7/F8 capture_* conflicts without touching custom bindings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-hk-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      settings: {
        hotkeys: {
          enabled: true,
          toggle_pause: 'F9',
          stop_active: 'F10',
          stop_all: 'Ctrl+F10',
          capture_target: 'F6',
          capture_focused: 'F7',
          capture_focused_add: 'F8',
          toggle_demo_record: 'F8',
        },
      },
    }, null, 2), 'utf8');

    const store = createConfigStore(dir);
    const loaded = store.loadConfig();
    assert.equal(loaded.settings.hotkeys.capture_target, 'Ctrl+Alt+1');
    assert.equal(loaded.settings.hotkeys.capture_focused, 'Ctrl+Alt+2');
    assert.equal(loaded.settings.hotkeys.capture_focused_add, 'Ctrl+Alt+3');
    assert.equal(loaded.settings.hotkeys.toggle_uigraph_record, 'F6');
    assert.equal(loaded.settings.hotkeys.uigraph_capture_screen, 'F7');
    assert.equal(loaded.settings.hotkeys.toggle_demo_record, 'F8');
    assert.equal(findHotkeyConflicts(loaded.settings.hotkeys).hasConflicts, false);

    // Persisted cleanly on disk
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(persisted.settings.hotkeys.capture_target, 'Ctrl+Alt+1');
    assert.equal(persisted.settings.hotkeys.capture_focused, 'Ctrl+Alt+2');
    assert.equal(persisted.settings.hotkeys.capture_focused_add, 'Ctrl+Alt+3');

    // Non-conflicting user customization is preserved untouched
    const custom = migrateLegacyHotkeyConflicts({
      ...DEFAULT_HOTKEYS,
      toggle_uigraph_record: 'Ctrl+F6',
      capture_target: 'F6',
    });
    assert.equal(custom.migrated.length, 0);
    assert.equal(custom.hotkeys.capture_target, 'F6');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
