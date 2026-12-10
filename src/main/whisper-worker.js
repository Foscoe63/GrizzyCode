'use strict';
// Runs Whisper in its own process so loading a model or transcribing never freezes the app.

let loaded = null; // { model, pipe }

async function load({ model, cacheDir }, onProgress) {
  if (loaded?.model === model) return loaded.pipe;
  const { pipeline, env } = await import('@huggingface/transformers');
  env.cacheDir = cacheDir;
  const files = new Map();
  const pipe = await pipeline('automatic-speech-recognition', model, {
    dtype: model.includes('large') ? { encoder_model: 'q4', decoder_model_merged: 'q4' } : 'q8',
    progress_callback: (p) => {
      if (p.status !== 'progress' || !p.total) return;
      files.set(p.file, [p.loaded, p.total]);
      const sum = [...files.values()].reduce((a, [l, t]) => [a[0] + l, a[1] + t], [0, 0]);
      onProgress?.(sum[0] / sum[1]);
    },
  });
  loaded = { model, pipe };
  return pipe;
}

// The library does not detect the language by itself (it assumes English), so ask the model: after the
// start token, its next token is its guess at the language of the first 30 seconds.
async function detectLanguage(pipe, audio) {
  const { Tensor } = await import('@huggingface/transformers');
  const config = pipe.model.generation_config;
  const { input_features } = await pipe.processor(audio.subarray(0, 16000 * 30));
  const start = new Tensor('int64', BigInt64Array.from([BigInt(config.decoder_start_token_id)]), [1, 1]);
  const { logits } = await pipe.model({ input_features, decoder_input_ids: start });
  let best = null;
  for (const [token, id] of Object.entries(config.lang_to_id || {})) {
    if (!best || logits.data[id] > best.score) best = { code: token.slice(2, -2), score: logits.data[id] };
  }
  return best?.code;
}

process.parentPort.on('message', async ({ data }) => {
  const { id, type } = data;
  const send = (m) => process.parentPort.postMessage({ id, ...m });
  try {
    const pipe = await load(data, (progress) => send({ progress }));
    if (type === 'prepare') return send({ done: true });
    const language = data.language || await detectLanguage(pipe, data.audio);
    const out = await pipe(data.audio, { task: 'transcribe', chunk_length_s: 30, stride_length_s: 5, ...(language ? { language } : {}) });
    // Whisper writes markers such as [BLANK_AUDIO] for silence.
    send({ done: true, text: String(out.text || '').replace(/\[[A-Z_ ]+\]/g, '').trim() });
  } catch (e) {
    send({ error: String(e?.message || e) });
  }
});
