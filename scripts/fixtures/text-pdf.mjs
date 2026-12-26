/** Small text-layer PDF, with byte-accurate cross references (ASCII only). */
export function textPdf(pageCount = 1, paragraphCount = 1, label = 'Reader test', targetSize = 0) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const kids = [];
  for (let n = 1; n <= pageCount; n++) {
    const lines = Array.from({ length: paragraphCount }, (_, i) =>
      `BT /F1 12 Tf 50 ${690 - 50*i} Td (${label} page ${n} paragraph ${i}.) Tj ET`).join('\n');
    const id = objects.length + 1;
    kids.push(`${id} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id+1} 0 R >>`,
      `<< /Length ${lines.length} >>\nstream\n${lines}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>`;
  return assemble(objects, targetSize);
}

/** Plain ASCII except for the hex-encoded UCS-2 glyphs. No embedded ToUnicode map. */
export function layoutPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>',
    `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >>
      /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900]
        /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 740 /StemV 80 >> /DW 1000 >>`,
  ];
  const kids = [];
  function page(stream, rotation = 0) {
    const id = objects.length + 1;
    kids.push(`${id} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate ${rotation}
      /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id+1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  for (let i = 0; i < 3; i++) {
    page([760,390,342,40,12].map((y,j) =>
      `BT /F1 12 Tf 50 ${y} Td (${j === 2 ? '123' : j === 3 ? '2026' : 'Applications are closed.'}) Tj ET`).join('\n'));
  }
  page('BT /F2 20 Tf 72 520 Td <4F60597D4E16754C> Tj ET');
  page('q 200 0 0 200 100 400 cm BI /W 2 /H 2 /CS /G /BPC 8 /F /AHx ID 00FFFF00> EI Q');
  // Inverse rotations put the two baselines at 512 and 532 in each viewport.
  const matrices = [
    y => `1 0 0 1 76 ${792-y}`, y => `0 1 -1 0 ${y} 76`,
    y => `-1 0 0 -1 536 ${y}`, y => `0 -1 1 0 ${612-y} 716`,
  ];
  matrices.forEach((matrix,i) => page(['First','Second'].map((word,j) =>
    `BT /F1 12 Tf ${matrix(512+j*20)} Tm (${word} line.) Tj ET`).join('\n'), i*90));
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  return assemble(objects, 0);
}

// The scan has a transparency group without a bounding box. The text document
// has a damaged reference to its language metadata. Both still open in PDF.js.
export function viewerFixturePdf(kind) {
  const badText = kind === 'text-error';
  const stream = badText ? 'BT /F1 12 Tf 50 690 Td (Readable canvas.) Tj ET' : '/Scan Do';
  const image = '0 0 30 30 re f';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R' + (badText ? ' /Lang 6 1 R' : '') + ' >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> /XObject << /Scan 7 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '(en)',
    `<< /Type /XObject /Subtype /Form /Group << /S /Transparency >> ${kind === 'render-error' ? '' : '/BBox [0 0 40 40]'} /Length ${image.length} >>\nstream\n${image}\nendstream`,
  ];
  return assemble(objects, 0);
}

function assemble(objects, targetSize) {
  let file = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = file.length;
    file += `${i+1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const trailer = `xref\n0 ${objects.length+1}\n0000000000 65535 f \n${offsets.join('')}` +
    `trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n`;
  const end = '\n%%EOF';
  const xref = targetSize ? targetSize - trailer.length - end.length - String(targetSize).length : file.length;
  return Buffer.concat([Buffer.from(file), Buffer.alloc(xref-file.length,32), Buffer.from(trailer+xref+end)]);
}
