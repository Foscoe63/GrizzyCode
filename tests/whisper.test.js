'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const whisper = require('../src/main/whisper');
const { cleanSettings } = require('../src/main/validate');
const { lockSession } = require('../src/main/shell');

test('only listed Whisper models and languages are accepted', () => {
  const { out, bad } = cleanSettings({ whisperModel: '../../etc', whisperLanguage: 'en', voiceDictation: false });
  assert.deepStrictEqual(bad, ['whisperModel']);
  assert.deepStrictEqual(out, { whisperLanguage: 'en', voiceDictation: false });
});

test('a model counts as installed only once its download finished, and can be removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-'));
  assert.strictEqual(whisper.installed('Xenova/whisper-base', dir), false);
  fs.writeFileSync(path.join(dir, 'Xenova--whisper-base.ready'), '');
  assert.strictEqual(whisper.installed('Xenova/whisper-base', dir), true);
  whisper.remove('Xenova/whisper-base', dir);
  assert.strictEqual(whisper.installed('Xenova/whisper-base', dir), false);
  assert.throws(() => whisper.remove('../..', dir), /Unknown/);
});

test('the microphone is allowed for the app’s own pages only, and never the camera', () => {
  let request;
  lockSession({ setPermissionRequestHandler: (f) => { request = f; }, setPermissionCheckHandler: () => {}, on: () => {} });
  const ask = (url, mediaTypes) => { let ok; request(null, 'media', (v) => { ok = v; }, { requestingUrl: url, mediaTypes }); return ok; };
  assert.strictEqual(ask('file:///app/index.html', ['audio']), true);
  assert.strictEqual(ask('file:///app/index.html', ['audio', 'video']), false);
  assert.strictEqual(ask('https://example.com/', ['audio']), false);
});
