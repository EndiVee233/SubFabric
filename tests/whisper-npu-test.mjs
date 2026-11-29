import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { visibleModels } from '../editor/js/welcome-model.js';
import { isolatedServer } from './helpers/isolated-server.mjs';

const require = createRequire(import.meta.url);
const params = require('../editor/asr-params.js');
const id = 'whisper-large-v2-npu';
const server = await isolatedServer();
try {
  const status = await server.call('/api/asr/status').then(r => r.json());
  const model = status.models.find(x => x.id === id);
  assert.equal(model?.engine, 'whisper-npu');
  assert.equal(model.backend, 'npu');
  assert.equal(model.runtimeKey, 'runtime:whisper-npu');
  assert.equal(model.draftAllowed, true);
  assert.equal(model.nativeWordLevel, false);
  assert.equal(model.ready, false);
  assert.equal(model.runtimeReady, false);
  assert.ok(model.missing.includes('openvino_encoder_model.bin'));
  assert.ok(model.missing.includes('openvino_decoder_model.bin'));
  const devicesDisabled = { backends: { cuda: false, vulkan: false } };
  const pickerModel = { ...model, backendAllowed: true, ready: true };
  assert.deepEqual(visibleModels([pickerModel], { ...devicesDisabled, hardware: { npu: { available: true } } }), [pickerModel]);
  assert.deepEqual(visibleModels([pickerModel], { ...devicesDisabled, hardware: { npu: { available: false } } }), []);
  assert.deepEqual(params.defaultsFor(model), { language: 'en' });
  const settings = await server.call('/api/asr/params?model=' + id).then(r => r.json());
  assert.equal(settings.values.language, 'en');
  console.log('Whisper NPU: model files, runtime readiness, draft visibility, language and timestamp contract verified');
} finally {
  await server.close();
}
