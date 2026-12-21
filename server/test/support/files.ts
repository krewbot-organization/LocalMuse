// Files as people attach them, made for the tests.
import { strToU8, zipSync } from "fflate";

export const zip = (files: Record<string, string | Uint8Array>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === "string" ? strToU8(v) : v])));

/** A Word file with this inside its body. */
export const docx = (body: string) =>
  zip({ "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="urn:w"><w:body>${body}</w:body></w:document>` });
export const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

/** An Excel file with one sheet, "Costs". */
export const xlsx = (rows: string, extra: Record<string, string> = {}) =>
  zip({
    "xl/workbook.xml": `<workbook xmlns:r="urn:r"><sheets><sheet name="Costs" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
    ...extra,
  });

/** A one-page PDF with this content stream. */
export function pdf(content: string, trailer = ""): Uint8Array {
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${content.length}>>stream\n${content}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>",
  ];
  let out = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj${o}endobj\n`;
    return start;
  });
  const xref = at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  return strToU8(`${out}xref\n0 6\n0000000000 65535 f \n${xref}trailer<</Size 6/Root 1 0 R${trailer}>>\nstartxref\n${out.length}\n%%EOF`);
}

export const pdfWith = (text: string) => pdf(`BT /F1 12 Tf 20 200 Td (${text}) Tj ET`);
