// Кладёт движок распознавания (tesseract.js) и словари rus/eng в public/ocr, чтобы сайт не зависел от чужих CDN.
// Запускается перед сборкой (npm run build → prebuild). Файлы в git не хранятся.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const out = path.resolve('public/ocr');
mkdirSync(out, { recursive: true });
const pkg = (name) => path.dirname(require.resolve(`${name}/package.json`));

copyFileSync(path.join(pkg('tesseract.js'), 'dist/worker.min.js'), path.join(out, 'worker.min.js'));
for (const f of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm.js']) {
  copyFileSync(path.join(pkg('tesseract.js-core'), f), path.join(out, f));
}
for (const lang of ['rus', 'eng']) {
  copyFileSync(path.join(pkg(`@tesseract.js-data/${lang}`), '4.0.0_best_int', `${lang}.traineddata.gz`), path.join(out, `${lang}.traineddata.gz`));
}
console.log('OCR assets → public/ocr');
