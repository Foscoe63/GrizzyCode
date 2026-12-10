'use strict';
// On-device Whisper dictation: which models exist, downloading them, and transcribing.
// Audio stays on this computer; only the model is downloaded, once, from Hugging Face.
const fs = require('fs');
const path = require('path');

const MODELS = {
  'Xenova/whisper-tiny': 'Tiny (fastest, least accurate)',
  'Xenova/whisper-base': 'Base (recommended to start)',
  'Xenova/whisper-small': 'Small (more accurate)',
  'onnx-community/whisper-large-v3-turbo': 'Large v3 Turbo (best, large download)',
};
const LANGUAGES = ['', 'en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ja', 'ko', 'zh', 'hi'];
const MAX_SAMPLES = 16000 * 60 * 10; // ten minutes at 16 kHz

const cacheDir = () => path.join(require('electron').app.getPath('userData'), 'whisper');
const marker = (dir, model) => path.join(dir, model.replace('/', '--') + '.ready');
const check = (model) => { if (!Object.hasOwn(MODELS, model)) throw new Error('Unknown Whisper model.'); };

const installed = (model, dir = cacheDir()) => { check(model); return fs.existsSync(marker(dir, model)); };

let worker = null;
const waiting = new Map();
let nextId = 0;

function stopWorker(reason) {
  const w = worker; worker = null;
  for (const [, job] of waiting) job.reject(new Error(reason));
  waiting.clear();
  w?.kill();
}

function run(message, onProgress) {
  if (!worker) {
    const { utilityProcess } = require('electron');
    const w = utilityProcess.fork(path.join(__dirname, 'whisper-worker.js'), [], { serviceName: 'Whisper' });
    w.on('message', (m) => {
      const job = waiting.get(m.id);
      if (!job) return;
      if (m.progress !== undefined) return job.onProgress?.(m.progress);
      waiting.delete(m.id);
      if (m.error) job.reject(new Error(m.error)); else job.resolve(m);
    });
    w.on('exit', () => { if (worker === w) stopWorker('Whisper stopped unexpectedly.'); });
    worker = w;
  }
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, onProgress });
    worker.postMessage({ ...message, id, cacheDir: cacheDir() });
  });
}

async function download(model, onProgress) {
  check(model);
  fs.mkdirSync(cacheDir(), { recursive: true });
  await run({ type: 'prepare', model }, onProgress);
  fs.writeFileSync(marker(cacheDir(), model), '');
}

function remove(model, dir = cacheDir()) {
  check(model);
  stopWorker('The model was removed.');
  fs.rmSync(marker(dir, model), { force: true });
  fs.rmSync(path.join(dir, ...model.split('/')), { recursive: true, force: true });
}

async function transcribe(audio, model, language) {
  if (!installed(model)) throw new Error('Download the Whisper model in Settings → Voice first.');
  if (!(audio instanceof Float32Array) || audio.length > MAX_SAMPLES) throw new Error('That recording is too long.');
  const r = await run({ type: 'transcribe', model, language: LANGUAGES.includes(language) ? language : '', audio });
  return r.text;
}

module.exports = { MODELS, LANGUAGES, installed, download, remove, transcribe };
