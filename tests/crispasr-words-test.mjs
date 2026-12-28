/* CrispASR -ojf 逐词聚合回归测试（纯逻辑，不依赖模型或 GPU）。
 * 覆盖 Parakeet 1024-token 词表输出独立空格 token `" "` 导致的各类词粘连、
 * 精确毫秒时间戳切分、seg.text 对齐兜底、缺 tokens 回退以及 CJK/控制 token 防护。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const crispAsr = require('../editor/crispasr.js');

const tok = (text, from, to) => ({ text, offsets: { from, to } });

// 1. Parakeet 实测：独立空格 token 导致的 "to escape" → "toescape"（精确拆分时间戳）
{
  const seg = {
    text: "I had to escape while I was. This guy's not here.",
    words: [
      tok('I', 379400, 379480),
      tok('had', 379480, 379640),
      tok('toescape', 379640, 380040),
      tok('while', 380040, 380200),
      tok('I', 380200, 380280),
      tok('was.', 380360, 380520),
      tok('This', 380840, 380920),
      tok("guy's", 380920, 381160),
      tok('not', 381160, 381320),
      tok('here.', 381320, 381480),
    ],
    tokens: [
      tok(' I', 379400, 379480),
      tok(' had', 379480, 379640),
      tok(' to', 379640, 379720),
      tok(' ', 379720, 379800),
      tok('es', 379800, 379880),
      tok('ca', 379880, 379960),
      tok('pe', 379960, 380040),
      tok(' wh', 380040, 380120),
      tok('ile', 380120, 380200),
      tok(' I', 380200, 380280),
      tok(' was', 380360, 380440),
      tok('.', 380440, 380520),
      tok(' This', 380840, 380920),
      tok(' gu', 380920, 381000),
      tok('y', 381000, 381080),
      tok("'", 381080, 381160),
      tok('s', 381160, 381160),
      tok(' not', 381160, 381320),
      tok(' here', 381320, 381400),
      tok('.', 381400, 381480),
    ],
  };
  const words = crispAsr.extractWords({ transcription: [seg] });
  assert.deepEqual(words.map(w => w.word), ['I', 'had', 'to', 'escape', 'while', 'I', 'was.', 'This', "guy's", 'not', 'here.']);
  assert.deepEqual(words[2], { word: 'to', start: 379.64, end: 379.72 });
  assert.deepEqual(words[3], { word: 'escape', start: 379.8, end: 380.04 });
  assert.deepEqual(words[8], { word: "guy's", start: 380.92, end: 381.16 });
}

// 2. Parakeet 实测：英数粘连与标点后粘连（A 1v1 / by 800%. / bro? 100% / switching versions / Mapek, Zam,）
{
  const data = {
    transcription: [
      {
        text: 'offer. A 1v1 to the death',
        words: [
          tok('offer.', 28880, 29360), tok('A1v1', 29360, 30080),
          tok('to', 30320, 30560), tok('the', 30560, 30720), tok('death', 30720, 31040),
        ],
        tokens: [
          tok(' off', 28880, 29040), tok('er', 29040, 29200), tok('.', 29200, 29360),
          tok(' A', 29360, 29520), tok(' ', 29520, 29600), tok('1', 29600, 29760), tok('v', 29760, 30000), tok('1', 30000, 30080),
          tok(' to', 30320, 30560), tok(' the', 30560, 30720), tok(' de', 30720, 30880), tok('ath', 30880, 31040),
        ],
      },
      {
        text: 'by 800%. bro? 100% switching versions Mapek, Zam,',
        words: [tok('by800%.', 40000, 40500), tok('bro?100%', 40600, 41200), tok('switchingversions', 41300, 42000), tok('Mapek,Zam,', 42100, 42800)],
        tokens: [
          tok(' by', 40000, 40100), tok(' ', 40100, 40150), tok('8', 40150, 40250), tok('0', 40250, 40320), tok('0', 40320, 40400), tok('%', 40400, 40450), tok('.', 40450, 40500),
          tok(' b', 40600, 40680), tok('ro', 40680, 40760), tok('?', 40760, 40820), tok(' ', 40820, 40860), tok('1', 40860, 40960), tok('0', 40960, 41040), tok('0', 41040, 41120), tok('%', 41120, 41200),
          tok(' s', 41300, 41380), tok('w', 41380, 41440), tok('it', 41440, 41500), tok('ch', 41500, 41580), tok('ing', 41580, 41660), tok(' ', 41660, 41700), tok('vers', 41700, 41860), tok('ions', 41860, 42000),
          tok(' M', 42100, 42180), tok('a', 42180, 42240), tok('pe', 42240, 42320), tok('k', 42320, 42400), tok(',', 42400, 42460), tok(' ', 42460, 42500), tok('Z', 42500, 42600), tok('am', 42600, 42720), tok(',', 42720, 42800),
        ],
      },
    ],
  };
  const words = crispAsr.extractWords(data);
  assert.deepEqual(words.map(w => w.word), [
    'offer.', 'A', '1v1', 'to', 'the', 'death',
    'by', '800%.', 'bro?', '100%', 'switching', 'versions', 'Mapek,', 'Zam,',
  ]);
  assert.deepEqual(words[1], { word: 'A', start: 29.36, end: 29.52 });
  assert.deepEqual(words[2], { word: '1v1', start: 29.6, end: 30.08 });
}

// 3. 连字符复合词与开引号/美元符边界不误拼、不误拆
{
  const seg = {
    text: 'near-infinite re-gear $100',
    tokens: [
      tok(' near', 1000, 1200), tok('-', 1200, 1250), tok('in', 1250, 1350), tok('fin', 1350, 1450), tok('ite', 1450, 1600),
      tok(' re', 1700, 1850), tok('-', 1850, 1900), tok('gear', 1900, 2100),
      tok(' ', 2200, 2240), tok('$', 2240, 2300), tok('1', 2300, 2400), tok('0', 2400, 2500), tok('0', 2500, 2600),
    ],
  };
  assert.deepEqual(crispAsr.segmentToWords(seg).map(w => w.word), ['near-infinite', 're-gear', '$100']);
}

// 4. 即使孤立空格 token 也丢失，只要 seg.text 严格对齐仍能补回词边界；标点不拆成独立词
{
  const seg = {
    text: 'we escape now.',
    tokens: [
      tok(' we', 1000, 1150),
      tok('es', 1150, 1250),
      tok('cape', 1250, 1450),
      tok(' now', 1500, 1700),
      tok('.', 1700, 1760),
    ],
  };
  const words = crispAsr.segmentToWords(seg);
  assert.deepEqual(words.map(w => w.word), ['we', 'escape', 'now.']);
  assert.deepEqual(words[0], { word: 'we', start: 1.0, end: 1.15 });
  assert.deepEqual(words[1], { word: 'escape', start: 1.15, end: 1.45 });
}

// 5. seg.text 与 tokens 不一致（如后端做过文本改写）时不漂移、不误切
{
  const seg = {
    text: 'two hundred dollars',
    tokens: [tok(' $', 1000, 1100), tok('2', 1100, 1200), tok('0', 1200, 1300), tok('0', 1300, 1400)],
  };
  assert.deepEqual(crispAsr.segmentToWords(seg).map(w => w.word), ['$200']);
}

// 6. 缺少 tokens 时回退 seg.words，并用 seg.text 按字符比例拆开粘连词
{
  const seg = {
    text: 'I had to escape A 1v1',
    words: [
      tok('I', 1000, 1100),
      tok('had', 1100, 1300),
      tok('toescape', 1300, 2100),
      tok('A1v1', 2200, 2600),
    ],
  };
  const words = crispAsr.segmentToWords(seg);
  assert.deepEqual(words.map(w => w.word), ['I', 'had', 'to', 'escape', 'A', '1v1']);
  assert.equal(words[2].start, 1.3);
  assert.equal(words[2].end, 1.5);
  assert.equal(words[3].start, 1.5);
  assert.equal(words[3].end, 2.1);
}

// 7. 控制 token、原始 ▁ 前缀、厘秒 t0/t1 回退及零长词 0.2s 兜底
{
  const seg = {
    text: 'hello world',
    tokens: [
      { text: '[_BEG_]', t0: 0, t1: 0 },
      { text: '\u2581hello', t0: 100, t1: 100 },
      { text: '\u2581', t0: 120, t1: 125 },
      { text: 'world', t0: 130, t1: 160 },
      { text: '<|endoftext|>', t0: 160, t1: 160 },
    ],
  };
  const words = crispAsr.segmentToWords(seg);
  assert.deepEqual(words, [
    { word: 'hello', start: 1.0, end: 1.2 },
    { word: 'world', start: 1.3, end: 1.6 },
  ]);
}

// 8. 无空格 CJK 或残缺 UTF-8 字节片防护：不把多词 native words 糊成一句
{
  const cjk = {
    text: '你好世界',
    words: [tok('你好', 1000, 1400), tok('世界', 1400, 1800)],
    tokens: [tok('你', 1000, 1200), tok('好', 1200, 1400), tok('世', 1400, 1600), tok('界', 1600, 1800)],
  };
  assert.deepEqual(crispAsr.segmentToWords(cjk).map(w => w.word), ['你好', '世界']);

  const brokenUtf8 = {
    text: '你好',
    words: [tok('你好', 1000, 1400)],
    tokens: [tok('\uFFFD', 1000, 1200), tok('\uFFFD', 1200, 1400)],
  };
  assert.deepEqual(crispAsr.segmentToWords(brokenUtf8).map(w => w.word), ['你好']);
}

// 9. CrispASR 长音频流式分段交界实测：tokens 里的同时间戳重复片与段首溢出残片不污染输出
{
  const streaming = {
    text: 'Okay, I thought M y toescape',
    words: [
      tok('Okay,', 259510, 259830),
      tok('I', 445990, 446070),
      tok('thought', 446070, 446150),
      tok('M', 302520, 302600),
      tok('y', 302600, 302680),
      tok('toescape', 450000, 450400),
    ],
    tokens: [
      // 上一段末尾溢出的残片（不在 seg.words 中）
      tok('ive', 258950, 259190),
      tok('.', 259190, 259510),
      tok(' Okay', 259510, 259670),
      tok(',', 259670, 259830),
      // 分块交界同时间戳重复 token
      tok(' I', 445990, 446070),
      tok(' I', 445990, 446070),
      tok(' thought', 446070, 446150),
      tok(' thought', 446070, 446150),
      tok(' M', 302520, 302600),
      tok('y', 302600, 302680),
      tok('y', 302600, 302680),
      // 同时内部仍有粘连词需要拆分
      tok(' to', 450000, 450100),
      tok(' ', 450100, 450150),
      tok('es', 450150, 450220),
      tok('ca', 450220, 450310),
      tok('pe', 450310, 450400),
    ],
  };
  const words = crispAsr.segmentToWords(streaming);
  assert.deepEqual(words.map(w => w.word), ['Okay,', 'I', 'thought', 'M', 'y', 'to', 'escape']);
  assert.deepEqual(words[5], { word: 'to', start: 450.0, end: 450.1 });
  assert.deepEqual(words[6], { word: 'escape', start: 450.15, end: 450.4 });
}

console.log('crispasr-words-test: all 9 groups passed');
