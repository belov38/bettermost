import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  cleanupRunAttachments,
  formatAttachedFilesPromptBlock,
  materializeTurnAttachments,
} from "../src/core/attachments.js";
import {
  buildDocumentWorkerEnv,
  DocumentTextExtractor,
  extractedTextSidecarPath,
  isExtractableDocument,
} from "../src/core/documentText.js";
import { extractDocumentText } from "../src/core/documentTextWorker.js";

// --- Pure-Node ZIP builder for real Office/ODF/EPUB fixtures ---

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipFixtureEntry {
  readonly name: string;
  readonly content: string | Buffer;
  readonly compress?: boolean;
  readonly flags?: number;
}

function buildZip(entries: ReadonlyArray<ZipFixtureEntry>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const useDeflate = entry.compress === true;
    const dataBuf = useDeflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = entry.flags ?? 0;
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function makeSampleDocx(extraBody = ""): Buffer {
  return buildZip([
    {
      name: "_rels/.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    {
      name: "word/_rels/document.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
</Relationships>`,
    },
    {
      name: "word/styles.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Titre1">
    <w:name w:val="heading 1"/>
  </w:style>
  <w:style w:type="character" w:styleId="HiddenRun">
    <w:rPr><w:vanish/></w:rPr>
  </w:style>
</w:styles>`,
    },
    {
      name: "word/footnotes.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1">
    <w:p><w:r><w:t>Audited Q4 revenue footnote.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`,
    },
    {
      name: "word/document.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Titre1"/></w:pPr>
      <w:r><w:t>Quarterly Report</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Visible body text</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="HiddenRun"/></w:rPr><w:t>SECRET_VANISHED</w:t></w:r>
      <w:del><w:r><w:delText>DELETED_TEXT</w:delText></w:r></w:del>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
    <w:p>
      <w:r><w:fldChar w:fldCharType="begin"/></w:r>
      <w:r><w:instrText> HYPERLINK "https://example.com" </w:instrText></w:r>
      <w:r><w:fldChar w:fldCharType="separate"/></w:r>
      <w:r><w:t>Dashboard Link</w:t></w:r>
      <w:r><w:fldChar w:fldCharType="end"/></w:r>
    </w:p>
    ${extraBody}
  </w:body>
</w:document>`,
    },
  ]);
}

function makeSampleXlsx(): Buffer {
  return buildZip([
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <workbookPr date1904="1"/>
  <sheets>
    <sheet name="Q1_x0020_Sales" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: "xl/styles.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="$#,##0.00"/>
  </numFmts>
  <cellXfs count="2">
    <xf numFmtId="0"/>
    <xf numFmtId="164"/>
  </cellXfs>
</styleSheet>`,
    },
    {
      name: "xl/sharedStrings.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">
  <si><t>Region</t></si>
  <si><t>EMEA</t></si>
</sst>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="inlineStr"><is><t>Revenue</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>1</v></c>
      <c r="B2" s="1"><v>42000</v></c>
    </row>
  </sheetData>
</worksheet>`,
    },
  ]);
}

function makeSamplePptx(): Buffer {
  return buildZip([
    {
      name: "ppt/presentation.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                firstSlideNum="5">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
  </p:sldIdLst>
</p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
    },
    {
      name: "ppt/slides/_rels/slide1.xml.rels",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`,
    },
    {
      name: "ppt/slides/slide1.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/></p:nvSpPr>
        <p:txBody>
          <a:p><a:r><a:t>Launch Roadmap</a:t></a:r></a:p>
          <a:p><a:fld type="slidenum"><a:t>&lt;number&gt;</a:t></a:fld></a:p>
        </p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="HiddenDraft" hidden="1"/></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>HIDDEN_SLIDE_TEXT</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`,
    },
    {
      name: "ppt/notesSlides/notesSlide1.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
         xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="1" name="SlideNumber"/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>5</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="SpeakerNotes"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>Mention GA target date.</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`,
    },
  ]);
}

function makeSampleEpub(): Buffer {
  return buildZip([
    {
      name: "META-INF/container.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
    },
    {
      name: "OEBPS/content.opf",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`,
    },
    {
      name: "OEBPS/ch1.xhtml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Ignored Title</title></head>
  <body>
    <h1>Chapter One</h1>
    <p>Hello&mdash;world <span style="display: none !important">HIDDEN_CSS</span><span hidden="hidden">HIDDEN_ATTR</span></p>
    <epub:switch>
      <epub:case required-namespace="http://www.w3.org/1998/Math/MathML">
        <p>MathML Branch</p>
      </epub:case>
      <epub:default>
        <p>Fallback Branch</p>
      </epub:default>
    </epub:switch>
  </body>
</html>`,
    },
  ]);
}

function makeSampleOdt(): Buffer {
  return buildZip([
    {
      name: "styles.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                        xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
                        xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:styles>
    <style:style style:name="HiddenSpan" style:family="text">
      <style:text-properties text:display="none"/>
    </style:style>
  </office:styles>
</office:document-styles>`,
    },
    {
      name: "content.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                         xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:text>
      <text:h text:outline-level="1">ODT Title</text:h>
      <text:p>Visible   collapsed<text:s text:c="2"/>spaces <text:span text:style-name="HiddenSpan">INVISIBLE</text:span></text:p>
    </office:text>
  </office:body>
</office:document-content>`,
    },
  ]);
}

function makeSampleOds(): Buffer {
  return buildZip([
    {
      name: "content.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                         xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
                         xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
  <office:body>
    <office:spreadsheet>
      <table:table table:name="Budget">
        <table:table-row>
          <table:table-cell office:value-type="string"><text:p>Item</text:p></table:table-cell>
          <table:table-cell office:value-type="currency" office:value="125" office:currency="USD"/>
        </table:table-row>
      </table:table>
    </office:spreadsheet>
  </office:body>
</office:document-content>`,
    },
  ]);
}

function makeSampleOdp(): Buffer {
  return buildZip([
    {
      name: "content.xml",
      content:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"' +
        ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"' +
        ' xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"' +
        ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
        "<office:body><office:presentation>" +
        '<draw:page draw:name="page1">' +
        "<draw:frame><draw:text-box><text:p>ODP Deck Intro <text:page-number>&lt;number&gt;</text:page-number></text:p></draw:text-box></draw:frame>" +
        "<presentation:notes><draw:frame><draw:text-box><text:p>Presenter reminder.</text:p></draw:text-box></draw:frame></presentation:notes>" +
        "</draw:page>" +
        "</office:presentation></office:body></office:document-content>",
    },
  ]);
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}/api/v4` };
}

describe("documentTextWorker format extraction", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-doctext-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts DOCX headings, body, inline footnotes, field results, and strips vanished/deleted text", async () => {
    const file = path.join(tmpDir, "report.docx");
    await fs.writeFile(file, makeSampleDocx());

    const extracted = await extractDocumentText(file, ".docx");
    expect(extracted).toContain("# Quarterly Report");
    expect(extracted).toContain("Visible body text[Note: Audited Q4 revenue footnote.]");
    expect(extracted).toContain("Dashboard Link");
    expect(extracted).not.toContain("SECRET_VANISHED");
    expect(extracted).not.toContain("DELETED_TEXT");
    expect(extracted).not.toContain("HYPERLINK");
  });

  it("extracts XLSX sheets, shared strings, ST_Xstring escapes, and custom number formats", async () => {
    const file = path.join(tmpDir, "metrics.xlsx");
    await fs.writeFile(file, makeSampleXlsx());

    const extracted = await extractDocumentText(file, ".xlsx");
    expect(extracted).toContain("## Sheet: Q1 Sales");
    expect(extracted).toContain("Region\tRevenue");
    expect(extracted).toContain("EMEA\t42000 [Excel numFmtId=164; format=$#,##0.00; date system 1904]");
  });

  it("keeps lowercase XLSX cell references in their columns and bounds long references (T3 Code #62322, #62477)", async () => {
    const sheet = (rows: string) => `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
    const xlsx = (rows: string) =>
      buildZip([
        {
          name: "xl/workbook.xml",
          content: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
        },
        { name: "xl/worksheets/sheet1.xml", content: sheet(rows) },
      ]);

    const lower = path.join(tmpDir, "lower.xlsx");
    await fs.writeFile(lower, xlsx('<row r="3"><c r="A3"><v>41</v></c><c r="c3"><v>73</v></c><c><v>86</v></c></row>'));
    expect(await extractDocumentText(lower, ".xlsx")).toContain("41\t\t73\t86");

    const long = path.join(tmpDir, "long.xlsx");
    await fs.writeFile(
      long,
      xlsx(`<row r="1"><c r="A1"><v>7</v></c><c r="${"Z".repeat(200_000)}1"><v>8</v></c></row>`),
    );
    const extracted = await extractDocumentText(long, ".xlsx");
    expect(extracted).toContain("7");
    expect(extracted).not.toContain("\t8");
  });

  it("extracts PPTX slides with firstSlideNum offset, omits hidden shapes, and extracts speaker notes", async () => {
    const file = path.join(tmpDir, "deck.pptx");
    await fs.writeFile(file, makeSamplePptx());

    const extracted = await extractDocumentText(file, ".pptx");
    expect(extracted).toContain("## Slide 1");
    expect(extracted).toContain("Launch Roadmap");
    expect(extracted).toContain("\n5\n");
    expect(extracted).toContain("Notes:\nMention GA target date.");
    expect(extracted).not.toContain("HIDDEN_SLIDE_TEXT");
  });

  it("extracts ODT, ODS, and ODP documents cleanly", async () => {
    const odt = path.join(tmpDir, "doc.odt");
    const ods = path.join(tmpDir, "sheet.ods");
    const odp = path.join(tmpDir, "slides.odp");
    await fs.writeFile(odt, makeSampleOdt());
    await fs.writeFile(ods, makeSampleOds());
    await fs.writeFile(odp, makeSampleOdp());

    const odtText = await extractDocumentText(odt, ".odt");
    expect(odtText).toContain("# ODT Title");
    expect(odtText).toContain("Visible collapsed  spaces");
    expect(odtText).not.toContain("INVISIBLE");

    const odsText = await extractDocumentText(ods, ".ods");
    expect(odsText).toContain("## Sheet: Budget");
    expect(odsText).toContain("Item\t125 USD");

    const odpText = await extractDocumentText(odp, ".odp");
    expect(odpText).toContain("## Slide 1");
    expect(odpText).toContain("ODP Deck Intro 1");
    expect(odpText).toContain("Notes:\nPresenter reminder.");
  });

  it("extracts RTF including KOI8-R, Mac Cyrillic CP10007, footnotes, tables, and omits hidden/deleted text", async () => {
    // KOI8-R "Привет" = 0xf0 0xd2 0xc9 0xd7 0xc5 0xd4
    const koi8Rtf = path.join(tmpDir, "koi8.rtf");
    await fs.writeFile(
      koi8Rtf,
      "{\\rtf1\\ansi\\ansicpg20866 \\'f0\\'d2\\'c9\\'d7\\'c5\\'d4{\\footnote Note body}\\par {\\v SECRET}{\\deleted GONE}Visible}",
      "latin1",
    );
    const koi8Text = await extractDocumentText(koi8Rtf, ".rtf");
    expect(koi8Text).toContain("Привет[Note: Note body]");
    expect(koi8Text).toContain("Visible");
    expect(koi8Text).not.toContain("SECRET");
    expect(koi8Text).not.toContain("GONE");

    // Mac Cyrillic CP10007 maps 0xa2 -> ¢ (instead of WHATWG Ґ), 0xb6 -> ∂, 0xff -> ¤
    const macCyrRtf = path.join(tmpDir, "maccyr.rtf");
    await fs.writeFile(macCyrRtf, "{\\rtf1\\ansi\\ansicpg10007 \\'a2\\'b6\\'ff}", "latin1");
    const macCyrText = await extractDocumentText(macCyrRtf, ".rtf");
    expect(macCyrText).toBe("¢∂¤");
  });

  it("extracts EPUB chapters with epub:switch, HTML entities, and hidden CSS/attribute omission", async () => {
    const file = path.join(tmpDir, "book.epub");
    await fs.writeFile(file, makeSampleEpub());

    const extracted = await extractDocumentText(file, ".epub");
    expect(extracted).toContain("## Chapter 1");
    expect(extracted).toContain("# Chapter One");
    expect(extracted).toContain("Hello—world");
    expect(extracted).toContain("MathML Branch");
    expect(extracted).not.toContain("Fallback Branch");
    expect(extracted).not.toContain("HIDDEN_CSS");
    expect(extracted).not.toContain("HIDDEN_ATTR");
    expect(extracted).not.toContain("Ignored Title");
  });

  it("extracts IPYNB cells, collapses tqdm carriage-return redraws, strips ANSI, and preserves errors", async () => {
    const file = path.join(tmpDir, "analysis.ipynb");
    const nb = {
      cells: [
        { cell_type: "markdown", source: ["# Notebook Title\n", "Summary line."] },
        {
          cell_type: "code",
          source: ["print('ok')"],
          outputs: [
            { output_type: "stream", name: "stdout", text: ["10% |#   |\r100%|####|\n"] },
            { output_type: "error", ename: "ValueError", evalue: "bad input", traceback: ["\u001b[31mTrace line\u001b[0m"] },
          ],
        },
      ],
    };
    await fs.writeFile(file, JSON.stringify(nb), "utf8");

    const extracted = await extractDocumentText(file, ".ipynb");
    expect(extracted).toContain("## Cell 1 (markdown)");
    expect(extracted).toContain("# Notebook Title");
    expect(extracted).toContain("## Cell 2 (code)");
    expect(extracted).toContain("100%|####|");
    expect(extracted).not.toContain("10% |");
    expect(extracted).toContain("ValueError: bad input");
    expect(extracted).toContain("Trace line");
    expect(extracted).not.toContain("\u001b[");
  });

  it("extracts DOCX inline image alt text (skipping decorative/path/repeated captions) and Office Math fractions", async () => {
    const docx = buildZip([
      {
        name: "_rels/.rels",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      },
      {
        name: "word/document.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
  xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:r><w:t>Chart:</w:t></w:r>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="1" name="Picture 1" descr="Revenue growth curve"/>
            <a:graphic><a:graphicData><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p1"/></pic:nvPicPr></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="2" name="Picture 2" descr="/tmp/diagram.png"/>
            <a:graphic><a:graphicData><pic:pic><pic:nvPicPr><pic:cNvPr id="2" name="p2"/></pic:nvPicPr></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="3" name="Picture 3" descr="Should be skipped"><a:extLst><a:ext><adec:decorative val="1"/></a:ext></a:extLst></wp:docPr>
            <a:graphic><a:graphicData><pic:pic><pic:nvPicPr><pic:cNvPr id="3" name="p3"/></pic:nvPicPr></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="4" name="Picture 4" descr="Repeated caption"/>
            <a:graphic><a:graphicData><pic:pic><pic:nvPicPr><pic:cNvPr id="4" name="p4"/></pic:nvPicPr></pic:pic></a:graphicData></a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Caption"/></w:pPr>
      <w:r><w:t>Repeated caption</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Mixed 2</w:t></w:r>
      <m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>
      <w:r><w:t>and </w:t></w:r>
      <m:f><m:fPr><m:type m:val="noBar"/></m:fPr><m:num><m:r><m:t>n</m:t></m:r></m:num><m:den><m:r><m:t>k</m:t></m:r></m:den></m:f>
      <w:r><w:t> plus </w:t></w:r>
      <m:f><m:num><m:r><m:t>a+b</m:t></m:r></m:num><m:den><m:r><m:t>c</m:t></m:r></m:den></m:f>
    </w:p>
  </w:body>
</w:document>`,
      },
    ]);
    const file = path.join(tmpDir, "images-math.docx");
    await fs.writeFile(file, docx);

    const extracted = await extractDocumentText(file, ".docx");
    expect(extracted).toContain("Chart: Revenue growth curve");
    expect(extracted).not.toContain("/tmp/diagram.png");
    expect(extracted).not.toContain("Should be skipped");
    expect(extracted.match(/Repeated caption/g)).toHaveLength(1);
    expect(extracted).toContain("Mixed 2 1/2 and (n, k) plus (a+b)/c");
  });

  it("preserves fractions in PPTX slides and keeps XLSX wrapped number formats on one line", async () => {
    const pptx = buildZip([
      {
        name: "ppt/presentation.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`,
      },
      {
        name: "ppt/_rels/presentation.xml.rels",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`,
      },
      {
        name: "ppt/slides/slide1.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
       xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p>
    <a:r><a:t>Ratio </a:t></a:r>
    <m:f><m:num><m:r><m:t>x</m:t></m:r></m:num><m:den><m:r><m:t>y</m:t></m:r></m:den></m:f>
  </a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
      },
    ]);
    const pptxFile = path.join(tmpDir, "math.pptx");
    await fs.writeFile(pptxFile, pptx);
    expect(await extractDocumentText(pptxFile, ".pptx")).toContain("Ratio x/y");

    const xlsx = buildZip([
      {
        name: "xl/workbook.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Rates" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
      },
      {
        name: "xl/styles.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="0.00&#9;USD&#10;net"/>
  </numFmts>
  <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>
</styleSheet>`,
      },
      {
        name: "xl/worksheets/sheet1.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" s="1"><v>12.5</v></c><c r="B1" t="inlineStr"><is><t>NextCol</t></is></c></row>
  </sheetData>
</worksheet>`,
      },
    ]);
    const xlsxFile = path.join(tmpDir, "wrapped.xlsx");
    await fs.writeFile(xlsxFile, xlsx);
    const xlsxText = await extractDocumentText(xlsxFile, ".xlsx");
    expect(xlsxText).toContain("12.5 [Excel numFmtId=164; format=0.00 USD net; date system 1900]\tNextCol");
  });

  it("resolves ODP slide names for titled and untitled slides", async () => {
    const odp = buildZip([
      {
        name: "content.xml",
        content:
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"' +
          ' xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"' +
          ' xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"' +
          ' xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
          "<office:body><office:presentation>" +
          '<draw:page draw:name="Architecture Overview">' +
          "<draw:frame><draw:text-box><text:p><text:page-name>&lt;slide-name&gt;</text:page-name></text:p></draw:text-box></draw:frame>" +
          "</draw:page>" +
          '<draw:page draw:name="page2">' +
          "<draw:frame><draw:text-box><text:p><loext:page-name>&lt;slide-name&gt;</loext:page-name></text:p></draw:text-box></draw:frame>" +
          "</draw:page>" +
          "</office:presentation></office:body></office:document-content>",
      },
    ]);
    const file = path.join(tmpDir, "named.odp");
    await fs.writeFile(file, odp);

    const extracted = await extractDocumentText(file, ".odp");
    expect(extracted).toContain("Architecture Overview");
    expect(extracted).toContain("Slide 2");
    expect(extracted).not.toContain("<slide-name>");
  });

  it("handles RTF ISO-8859 code pages, MACROBUTTON placeholders, empty first table cells, and in-cell tabs", async () => {
    // ISO-8859-1 (28591): caf\xe9 -> café
    const isoRtf = path.join(tmpDir, "iso.rtf");
    await fs.writeFile(isoRtf, "{\\rtf1\\ansi\\ansicpg28591 caf\\'e9}", "latin1");
    expect(await extractDocumentText(isoRtf, ".rtf")).toBe("café");

    // MACROBUTTON placeholder with escaped braces and accents
    const placeholderRtf = path.join(tmpDir, "placeholder.rtf");
    await fs.writeFile(
      placeholderRtf,
      "{\\rtf1\\ansi\\ansicpg1252 {\\field{\\*\\fldinst MACROBUTTON NoMacro Resum\\'e9 \\{draft\\}}}}",
      "latin1",
    );
    expect(await extractDocumentText(placeholderRtf, ".rtf")).toBe("Resumé {draft}");

    // Table with empty first header cell and a tab inside a body cell
    const tableRtf = path.join(tmpDir, "table.rtf");
    await fs.writeFile(
      tableRtf,
      "{\\rtf1\\ansi \\trowd\\cellx1000\\cellx2000\\intbl \\cell Q1\\cell\\row\\trowd\\cellx1000\\cellx2000\\intbl A\\tab B\\cell 10\\cell\\row}",
      "latin1",
    );
    const tableText = await extractDocumentText(tableRtf, ".rtf");
    expect(tableText.split("\n")).toEqual(["\tQ1\t", "A B\t10"]);
  });

  it("preserves MathML fractions and internal blank lines inside EPUB code blocks", async () => {
    const epub = buildZip([
      {
        name: "META-INF/container.xml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
      },
      {
        name: "OEBPS/content.opf",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`,
      },
      {
        name: "OEBPS/ch1.xhtml",
        content: `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:m="http://www.w3.org/1998/Math/MathML">
  <body>
    <p>Slope <m:math><m:mfrac><m:mrow><m:mi>y</m:mi><m:mo>-</m:mo><m:mn>1</m:mn></m:mrow><m:mi>x</m:mi></m:mfrac></m:math> and binomial <m:math><m:mfrac linethickness="0"><m:mi>n</m:mi><m:mi>k</m:mi></m:mfrac></m:math></p>
    <pre>line 1


line 2</pre>
    <p>After code</p>
  </body>
</html>`,
      },
    ]);
    const file = path.join(tmpDir, "math-pre.epub");
    await fs.writeFile(file, epub);

    const extracted = await extractDocumentText(file, ".epub");
    expect(extracted).toContain("Slope (y-1)/x and binomial n, k");
    expect(extracted).toContain("line 1\n\n\nline 2");
  });

  it("extracts IPYNB Markdown/LaTeX display outputs instead of IPython labels and honors HPA/HPR cursor moves", async () => {
    const file = path.join(tmpDir, "rich.ipynb");
    const nb = {
      cells: [
        {
          cell_type: "code",
          source: ["display(Markdown('**Bold**')), display(Math('E = mc^2'))"],
          outputs: [
            {
              output_type: "display_data",
              data: {
                "text/plain": ["<IPython.core.display.Markdown object>"],
                "text/markdown": ["**Bold** summary"],
              },
            },
            {
              output_type: "display_data",
              data: {
                "text/plain": ["<IPython.core.display.Math object>"],
                "text/latex": ["$$E = mc^2$$"],
              },
            },
            {
              output_type: "stream",
              name: "stdout",
              // HPA (CSI 4 `) moves to column 4 (1-based), HPR (CSI 2 a) advances by 2
              text: ["abcdef\u001b[4`X\u001b[2aZ\n"],
            },
          ],
        },
      ],
    };
    await fs.writeFile(file, JSON.stringify(nb), "utf8");

    const extracted = await extractDocumentText(file, ".ipynb");
    expect(extracted).toContain("**Bold** summary");
    expect(extracted).not.toContain("<IPython.core.display.Markdown object>");
    expect(extracted).toContain("$$E = mc^2$$");
    expect(extracted).not.toContain("<IPython.core.display.Math object>");
    expect(extracted).toContain("abcXefZ");
  });
});

describe("DocumentTextExtractor isolation, resource guards, and secret redaction", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-docextractor-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("identifies supported extensions case-insensitively", () => {
    for (const ext of ["docx", "xlsx", "pptx", "odt", "ods", "odp", "rtf", "epub", "ipynb"]) {
      expect(isExtractableDocument(`/tmp/file.${ext}`)).toBe(true);
      expect(isExtractableDocument(`/tmp/FILE.${ext.toUpperCase()}`)).toBe(true);
    }
    expect(isExtractableDocument("/tmp/image.png")).toBe(false);
    expect(isExtractableDocument("/tmp/plain.txt")).toBe(false);
  });

  it("sanitizes worker child environment and enforces --max-old-space-size", () => {
    const env = buildDocumentWorkerEnv(
      {
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        BETTERMOST_RUNNER_TOKEN: "bmr_super_secret_token_value",
        OPENAI_API_KEY: "sk-proj-secret1234567890",
        ANTHROPIC_API_KEY: "sk-ant-secret1234567890",
      },
      192,
    );
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.NODE_OPTIONS).toContain("--max-old-space-size=192");
    expect(env.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("runs isolated child worker, writes sidecar atomically, and redacts secrets from extracted text", async () => {
    const file = path.join(tmpDir, "secrets.docx");
    const knownToken = "bmrt_scoped_secret_9876543210";
    await fs.writeFile(
      file,
      makeSampleDocx(
        `<w:p><w:r><w:t>Keys: sk-proj-abcdef1234567890 and ${knownToken}</w:t></w:r></w:p>`,
      ),
    );

    const extractor = new DocumentTextExtractor();
    const sidecar = await extractor.ensureExtractedText(file, {
      knownSecrets: [knownToken],
    });
    expect(sidecar).toBe(extractedTextSidecarPath(file));
    const text = await fs.readFile(sidecar!, "utf8");
    expect(text).toContain("# Quarterly Report");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain("sk-proj-abcdef1234567890");
    expect(text).not.toContain(knownToken);
  });

  it("blocks zip-bomb archives exceeding compression ratio cap without hanging or OOM", async () => {
    // 2 MiB of zero bytes compresses down to ~2 KiB (> 200x compression ratio).
    const bomb = buildZip([
      {
        name: "word/document.xml",
        content: Buffer.alloc(2 * 1024 * 1024, 0x20),
        compress: true,
      },
    ]);
    const file = path.join(tmpDir, "bomb.docx");
    await fs.writeFile(file, bomb);

    // Worker truncates cleanly at archive limit without decompressing the payload.
    const extracted = await extractDocumentText(file, ".docx");
    expect(extracted).toContain("[Extracted text truncated at document extraction limits.]");
  });

  it("rejects encrypted zip archives cleanly (returns undefined, no sidecar written)", async () => {
    const encrypted = buildZip([
      {
        name: "word/document.xml",
        content: "<w:document/>",
        flags: 0x0001, // General purpose bit 0 = encrypted
      },
    ]);
    const file = path.join(tmpDir, "encrypted.docx");
    await fs.writeFile(file, encrypted);

    const extractor = new DocumentTextExtractor();
    const sidecar = await extractor.ensureExtractedText(file);
    expect(sidecar).toBeUndefined();
    await expect(fs.stat(extractedTextSidecarPath(file))).rejects.toThrow();
  });

  it("skips extraction when file exceeds maxInputBytes", async () => {
    const file = path.join(tmpDir, "large.rtf");
    await fs.writeFile(file, "{\\rtf1\\ansi " + "A".repeat(4096) + "}", "latin1");

    const extractor = new DocumentTextExtractor({ maxInputBytes: 512 });
    const sidecar = await extractor.ensureExtractedText(file);
    expect(sidecar).toBeUndefined();
  });

  it("kills stalled worker on timeout and returns undefined cleanly", async () => {
    const slowWorker = path.join(tmpDir, "slow-worker.mjs");
    await fs.writeFile(slowWorker, "setInterval(() => {}, 1000);\n", "utf8");
    const file = path.join(tmpDir, "doc.rtf");
    await fs.writeFile(file, "{\\rtf1\\ansi Hello}", "latin1");

    const warnings: string[] = [];
    const extractor = new DocumentTextExtractor({
      workerPath: slowWorker,
      timeoutMs: 150,
    });
    const sidecar = await extractor.ensureExtractedText(file, {
      log: (level, msg) => {
        if (level === "warn") warnings.push(msg);
      },
    });
    expect(sidecar).toBeUndefined();
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("propagates caller AbortSignal cancellation during worker execution", async () => {
    const slowWorker = path.join(tmpDir, "abort-worker.mjs");
    await fs.writeFile(slowWorker, "setInterval(() => {}, 1000);\n", "utf8");
    const file = path.join(tmpDir, "doc.rtf");
    await fs.writeFile(file, "{\\rtf1\\ansi Hello}", "latin1");

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("turn interrupted")), 80);

    const extractor = new DocumentTextExtractor({
      workerPath: slowWorker,
      timeoutMs: 10_000,
    });
    await expect(extractor.ensureExtractedText(file, { signal: ac.signal })).rejects.toThrow();
  });
});

describe("materializeTurnAttachments document sidecar integration", () => {
  let tmpWorkspace: string;
  const servers: http.Server[] = [];

  beforeEach(async () => {
    tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "bm-attach-doc-"));
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve, reject) => s.close((e) => (e ? reject(e) : resolve())));
    }
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  });

  it("extracts sidecar text for downloaded Office docs, references it in prompt block, tolerates corrupt docs, and cleans up sidecars", async () => {
    const docxBytes = makeSampleDocx();
    const { server, baseUrl } = await startServer((req, res) => {
      if (req.url?.endsWith("/f_docx")) {
        res.writeHead(200, {
          "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
        res.end(docxBytes);
        return;
      }
      if (req.url?.endsWith("/f_corrupt")) {
        res.writeHead(200, { "Content-Type": "application/rtf" });
        res.end("not a valid rtf payload");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);

    const result = await materializeTurnAttachments({
      runId: "run_doc_1",
      threadId: "thread_doc_1",
      attachments: [
        {
          id: "f_docx",
          name: "Quarterly.docx",
          mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        {
          id: "f_corrupt",
          name: "Broken.rtf",
          mime_type: "application/rtf",
        },
      ],
      scopedRunToken: "bmrt_test_token_1234567890",
      apiBaseUrl: baseUrl,
      workspaceRoot: tmpWorkspace,
    });

    expect(result.files).toHaveLength(2);
    const docxFile = result.files[0]!;
    const brokenFile = result.files[1]!;

    expect(docxFile.extractedTextPath).toBe(extractedTextSidecarPath(docxFile.localPath));
    const sidecarText = await fs.readFile(docxFile.extractedTextPath!, "utf8");
    expect(sidecarText).toContain("# Quarterly Report");
    expect(sidecarText).toContain("Audited Q4 revenue footnote.");

    // Corrupt RTF fails extraction gracefully without failing the turn materialization.
    expect(brokenFile.extractedTextPath).toBeUndefined();

    const promptBlock = formatAttachedFilesPromptBlock(result.files);
    expect(promptBlock).toContain(`(text extracted to: ${docxFile.extractedTextPath})`);
    expect(promptBlock).toContain(brokenFile.localPath);
    expect(promptBlock).not.toContain(`(text extracted to: ${brokenFile.localPath}`);

    // Cleanup removes original files AND extracted sidecars together.
    await cleanupRunAttachments(result.runDir);
    await expect(fs.stat(docxFile.localPath)).rejects.toThrow();
    await expect(fs.stat(docxFile.extractedTextPath!)).rejects.toThrow();
  });
});
