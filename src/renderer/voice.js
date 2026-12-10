'use strict';
// The composer's microphone button and the Settings → Voice pane.
(() => {
  const mic = $('micBtn');
  let recording = null; // { recorder, stream }
  let busy = false;

  const say = (text) => { $('voiceNote').textContent = text; $('voiceNote').hidden = !text; };
  const show = () => {
    mic.classList.toggle('on', !!recording);
    mic.disabled = busy;
    mic.title = busy ? 'Transcribing…' : recording ? 'Stop and transcribe' : 'Dictate';
  };

  // Whisper wants 16 kHz mono samples.
  async function samples(blob) {
    const ctx = new AudioContext({ sampleRate: 16000 });
    try { return (await ctx.decodeAudioData(await blob.arrayBuffer())).getChannelData(0).slice(); }
    finally { ctx.close(); }
  }

  async function start() {
    const ready = await gc.voice.status(settings.whisperModel);
    if (!ready.installed) return say('Download the Whisper model in Settings → Voice before dictating.');
    if (!(await gc.voice.allowMic())) return say('Microphone access was denied. Allow GrizzyCode in System Settings → Privacy & Security → Microphone.');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream), chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = () => finish(new Blob(chunks, { type: recorder.mimeType }));
    recorder.start();
    recording = { recorder, stream };
    say('Recording… click the microphone to finish.');
  }

  async function finish(blob) {
    busy = true; show(); say('Transcribing…');
    try {
      const r = await gc.voice.transcribe(await samples(blob));
      if (r.error) return say(r.error);
      if (r.text) {
        const input = $('input');
        input.value = input.value ? input.value.replace(/\s*$/, ' ') + r.text : r.text;
        input.dispatchEvent(new Event('input'));
        input.focus();
      }
      say('');
    } catch (e) { say('Could not transcribe that: ' + (e?.message || e)); }
    finally { busy = false; show(); }
  }

  mic.onclick = async () => {
    if (busy) return;
    if (recording) {
      const { recorder, stream } = recording; recording = null;
      recorder.stop(); stream.getTracks().forEach((t) => t.stop());
      return show();
    }
    busy = true; show();
    try { await start(); } catch (e) { say('The microphone could not start: ' + (e?.message || e)); }
    busy = false; show();
  };

  let downloading = null;
  async function renderVoice() {
    const model = $('sWhisperModel').value;
    const { installed } = await gc.voice.status(model);
    $('whisperGet').hidden = installed; $('whisperRemove').hidden = !installed;
    $('whisperGet').disabled = !!downloading;
    if (!downloading) $('whisperMsg').textContent = installed ? 'Model downloaded ✓' : 'Needed once, from Hugging Face.';
  }
  gc.voice.onProgress((p) => { $('whisperMsg').textContent = p < 1 ? `Downloading… ${Math.round(p * 100)}%` : 'Preparing the model…'; });
  $('whisperGet').onclick = async () => {
    downloading = $('sWhisperModel').value; $('whisperGet').disabled = true; $('whisperMsg').textContent = 'Downloading…';
    const r = await gc.voice.download(downloading);
    downloading = null;
    await renderVoice();
    if (r.error) $('whisperMsg').textContent = r.error;
  };
  $('whisperRemove').onclick = async () => { await gc.voice.remove($('sWhisperModel').value); renderVoice(); };
  $('sWhisperModel').addEventListener('change', renderVoice);
  document.querySelector('#settings .rail button[data-tab="voice"]').addEventListener('click', renderVoice);
})();
