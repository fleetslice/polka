import type { PDFPageProxy } from 'pdfjs-dist';
import type { Illustration } from './pdfLayout';

type Ops = typeof import('pdfjs-dist').OPS;

// Используем геометрию PDF, а не внутренний кэш декодированных изображений.
// Вырезка из отрисованной страницы сохраняет маски, поворот и цветовой профиль.
export async function pageImages(page: PDFPageProxy, ops: Ops, budget: { remaining: number }): Promise<Illustration[]> {
  if (budget.remaining <= 0) return [];
  const view = page.getViewport({ scale: 1 });
  const list = await page.getOperatorList();
  const stack: DOMMatrix[] = [];
  let matrix = new DOMMatrix(view.transform);
  const boxes: { x: number; y: number; w: number; h: number }[] = [];
  for (let i = 0; i < list.fnArray.length; i++) {
    const op = list.fnArray[i];
    const args = list.argsArray[i];
    if (op === ops.save || op === ops.paintFormXObjectBegin) {
      stack.push(matrix);
      if (op === ops.paintFormXObjectBegin && args[0]) matrix = matrix.multiply(new DOMMatrix(args[0]));
    } else if (op === ops.restore || op === ops.paintFormXObjectEnd) {
      matrix = stack.pop() ?? matrix;
    } else if (op === ops.transform) {
      matrix = matrix.multiply(new DOMMatrix(args));
    } else if (op === ops.paintImageXObject || op === ops.paintInlineImageXObject) {
      const points = [0, 1].flatMap((x) => [0, 1].map((y) => matrix.transformPoint({ x, y })));
      const xs = points.map((p) => p.x);
      const ys = points.map((p) => p.y);
      const x = Math.max(0, Math.min(...xs));
      const y = Math.max(0, Math.min(...ys));
      const w = Math.min(view.width, Math.max(...xs)) - x;
      const h = Math.min(view.height, Math.max(...ys)) - y;
      if (w >= 20 && h >= 20) boxes.push({ x, y, w, h });
    }
  }
  if (!boxes.length) return [];
  const scale = Math.min(2, 2000 / Math.max(view.width, view.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return [];
  const crop = document.createElement('canvas');
  const images: Illustration[] = [];
  try {
    await page.render({ canvasContext: ctx, viewport }).promise;
    for (const box of boxes) {
      crop.width = Math.max(1, Math.round(box.w * scale));
      crop.height = Math.max(1, Math.round(box.h * scale));
      const c = crop.getContext('2d');
      if (!c) break;
      c.drawImage(canvas, box.x * scale, box.y * scale, box.w * scale, box.h * scale, 0, 0, crop.width, crop.height);
      const src = crop.toDataURL('image/webp', 0.9);
      if (src.length > budget.remaining) continue;
      budget.remaining -= src.length;
      images.push({ y: box.y, src });
    }
  } finally {
    canvas.width = crop.width = 0;
  }
  return images;
}
