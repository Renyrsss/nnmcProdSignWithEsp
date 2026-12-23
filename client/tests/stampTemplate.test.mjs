import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import {
    renderQrText,
    renderStampLines,
    resolveStampTemplates,
} from "../src/lib/stampTemplate.js";
import { getPdfFileProblem } from "../src/lib/pdfFile.js";

const variables = { signerName: "Иванов И.И.", signedAt: "01.02.2026", iin: "", title: "Приказ" };

test("строка штампа без данных пропускается", () => {
    assert.deepEqual(
        renderStampLines("{{signerName}}\n{{signedAt}}\nИИН: {{iin}}\nОтдел кадров", variables),
        ["Иванов И.И.", "01.02.2026", "Отдел кадров"]
    );
    assert.equal(renderStampLines("а\nб\nв\nг\nд\nе", variables).length, 5);
});

test("шаблон вида документа важнее общего", () => {
    const settings = { qrTemplate: "общий", stampTemplate: "общий" };
    assert.deepEqual(resolveStampTemplates(settings, { stampTemplate: "свой" }), {
        qrTemplate: "общий",
        stampTemplate: "свой",
    });
    assert.ok(resolveStampTemplates({}, null).stampTemplate.includes("{{signerName}}"));
});

test("длинное название не раздувает QR", () => {
    const text = renderQrText("{{title}}|{{signerName}}", { ...variables, title: "я".repeat(300) });
    assert.equal(text, `${"я".repeat(60)}…|Иванов И.И.`);
});

test("файл проверяется до подписания", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const file = (parts, name) => new File(parts, name);
    const good = file([await pdf.save()], "скан.PDF");
    assert.equal(await getPdfFileProblem(good, 25), null);
    assert.match(await getPdfFileProblem(good, 0.0001), /больше/);
    assert.match(await getPdfFileProblem(file(["%PDF-1.4 мусор"], "a.pdf"), 25), /повреждён/);
    assert.match(await getPdfFileProblem(file(["x"], "a.docx"), 25), /только PDF/);
});
