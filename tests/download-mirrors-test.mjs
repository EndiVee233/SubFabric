import assert from 'node:assert/strict';
import fs from 'node:fs';
import { serverFunctions } from './helpers/server-functions.mjs';

const { candidateUrls } = serverFunctions(['candidateUrls'], {
  GH_MIRRORS: ['https://gh-proxy.com/', 'https://gh.con.sh/'],
  HF_ENDPOINT: 'https://hf-mirror.com',
});
const gh = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/x/y.onnx';
assert.deepEqual(Array.from(candidateUrls(gh)), [gh, 'https://gh-proxy.com/' + gh, 'https://gh.con.sh/' + gh]);
const raw = 'https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/tokenizers/punkt_tab.zip';
assert.deepEqual(Array.from(candidateUrls(raw)), [raw, 'https://gh-proxy.com/' + raw, 'https://gh.con.sh/' + raw]);
const api = 'https://api.github.com/repos/GyanD/codexffmpeg/releases/latest';
assert.deepEqual(Array.from(candidateUrls(api)), [api, 'https://gh-proxy.com/' + api, 'https://gh.con.sh/' + api]);
const hf = 'https://hf-mirror.com/csukuangfj/model/resolve/main/model.bin';
assert.deepEqual(Array.from(candidateUrls(hf)), [hf, 'https://huggingface.co/csukuangfj/model/resolve/main/model.bin']);

const server = fs.readFileSync(new URL('../editor/server.js', import.meta.url), 'utf8');
assert.match(server, /getPipUrls: \[[\s\S]*?mirrors\.aliyun\.com\/pypi\/get-pip\.py/);
assert.match(server, /TORCH_CN_MIRROR = 'https:\/\/mirrors\.aliyun\.com\/pytorch-wheels\/'/);
assert.match(server, /'--find-links', TORCH_CN_MIRROR \+ 'cu128\/'/);
assert.doesNotMatch(server, /EMBEDDED_PY\.getPipUrl\b/);

const ffmpeg = fs.readFileSync(new URL('../editor/ffmpeg-tool.js', import.meta.url), 'utf8');
assert.match(ffmpeg, /const GH_MIRRORS = \['https:\/\/gh-proxy\.com\/', 'https:\/\/gh\.con\.sh\/'\]/);
assert.match(ffmpeg, /for \(const u of withGhMirrors\(api\)\)/);
assert.match(ffmpeg, /for \(const url of withGhMirrors\(asset\.browser_download_url\)\)/);

const vendor = fs.readFileSync(new URL('../editor/scripts/fetch-vendor.js', import.meta.url), 'utf8');
assert.match(vendor, /fastly\.jsdelivr\.net/);
assert.match(vendor, /gcore\.jsdelivr\.net/);
assert.match(vendor, /gh-proxy\.com\/https:\/\/raw\.githubusercontent\.com\/notofonts/);
assert.match(vendor, /for \(const url of f\.urls\)/);
console.log('download-mirrors: GitHub/raw/API、HF、get-pip、PyTorch、ffmpeg 与渲染依赖国内回退契约通过');
