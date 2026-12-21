import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadTs } from "./load-ts.mjs";

const { cmsMatchesDocument, extractIin } = loadTs("../src/utils/cms.ts");
const fixtures = JSON.parse(
    readFileSync(new URL("./cms-fixtures.json", import.meta.url), "utf8")
);
const document = Buffer.from(fixtures.document, "base64");

test("CMS сверяется с документом (DER и BER), ИИН читается", () => {
    const changed = Buffer.from(document);
    changed[30] ^= 1;
    for (const kind of ["der", "ber"]) {
        const cms = Buffer.from(fixtures[kind], "base64");
        assert.equal(cmsMatchesDocument(cms, document), true, kind);
        assert.equal(cmsMatchesDocument(cms, changed), false, kind);
        assert.equal(extractIin(cms), "000000000000", kind);
    }
});

test("повреждённые и вредоносные данные отклоняются без сбоя", () => {
    for (const bytes of [
        Buffer.alloc(0),
        Buffer.from("%PDF-1.7"),
        Buffer.alloc(100000, Buffer.from([0x30, 0x80])),
    ]) {
        assert.equal(cmsMatchesDocument(bytes, document), false);
        assert.equal(extractIin(bytes), null);
    }
});
