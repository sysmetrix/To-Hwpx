'use strict';
// 시험용 EMF·WMF를 직접 만든다. 빨간 네모 위의 파란 타원이며, 한글 2024에서 보이는 것을 확인했다.
const JSZip = require('jszip');

const i32 = (...values) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeInt32LE(v | 0, i * 4)); return b; };
const i16 = (...values) => { const b = Buffer.alloc(values.length * 2); values.forEach((v, i) => b.writeUInt16LE(v & 0xffff, i * 2)); return b; };

/** 200×100픽셀(96dpi) EMF */
function makeEmf() {
  const rec = (type, ...values) => i32(type, 8 + values.length * 4, ...values);
  const body = [rec(17, 8), rec(9, 200, 100), rec(11, 200, 100), rec(39, 1, 0, 0x0000ff, 0), rec(37, 1), rec(43, 0, 0, 199, 99),
    rec(39, 2, 0, 0xff0000, 0), rec(37, 2), rec(42, 50, 20, 150, 80), rec(14, 0, 0, 20)];
  const size = 88 + body.reduce((sum, b) => sum + b.length, 0);
  const header = Buffer.concat([i32(1, 88, 0, 0, 199, 99, 0, 0, 5292, 2646, 0x464d4520, 0x10000, size, body.length + 1), i16(3, 0),
    i32(0, 0, 0, 1920, 1080, 508, 286)]);
  return Buffer.concat([header, ...body]);
}

/** 200×100픽셀(96dpi) WMF. placeable=false면 배치형 머리글이 없다. */
function makeWmf(placeable = true) {
  const rec = (type, ...values) => Buffer.concat([i32(3 + values.length), i16(type, ...values)]);
  const body = [rec(0x0103, 8), rec(0x020b, 0, 0), rec(0x020c, 100, 200), rec(0x02fc, 0, 0x00ff, 0, 0), rec(0x012d, 0), rec(0x041b, 99, 199, 0, 0),
    rec(0x02fc, 0, 0, 0x00ff, 0), rec(0x012d, 1), rec(0x0418, 80, 150, 20, 50), rec(0)];
  const words = 9 + body.reduce((sum, b) => sum + b.length / 2, 0);
  const wmf = Buffer.concat([i16(1, 9, 0x300), i32(words), i16(2), i32(Math.max(...body.map(b => b.length / 2))), i16(0), ...body]);
  if (!placeable) return wmf;
  const head = Buffer.concat([i32(0x9ac6cdd7), i16(0, 0, 0, 200, 100, 96), i32(0)]);
  let sum = 0;
  for (let i = 0; i < 20; i += 2) sum ^= head.readUInt16LE(i);
  return Buffer.concat([head, i16(sum), wmf]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"';

/** @param {{name:string, data:Buffer, vml?:string, alt?:string, cx?:number, cy?:number}[]} pictures vml이면 끼워 넣은 개체의 미리 보기로 넣는다 */
async function makePictureDocx(pictures) {
  const zip = new JSZip();
  const body = pictures.map(({ vml, alt = '', cx, cy }, i) => `<w:p><w:r><w:t>그림 ${i + 1}</w:t></w:r><w:r>${vml !== undefined
    ? `<w:object><v:shape style="${vml}" alt="${alt}"><v:imagedata r:id="p${i}" o:title=""/></v:shape><o:OLEObject Type="Embed" ProgID="Sheet"/></w:object>`
    : `<w:drawing><wp:inline>${cx ? `<wp:extent cx="${cx}" cy="${cy}"/>` : ''}<wp:docPr id="${i + 1}" name="" descr="${alt}"/><a:blip r:embed="p${i}"/></wp:inline></w:drawing>`}</w:r></w:p>`).join('');
  zip.file('word/document.xml', `<w:document ${W}><w:body>${body}</w:body></w:document>`);
  zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${pictures
    .map(({ name }, i) => `<Relationship Id="p${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`).join('')}</Relationships>`);
  for (const { name, data } of pictures) zip.file(`word/media/${name}`, data);
  return zip.generateAsync({ type: 'nodebuffer' });
}

module.exports = { makeEmf, makeWmf, makePictureDocx };
