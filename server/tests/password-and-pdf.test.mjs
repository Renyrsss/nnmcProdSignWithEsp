import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { loadTs } from "./load-ts.mjs";

const require = createRequire(import.meta.url);
const { PDFDocument } = require("pdf-lib");
const { getPdfProblem } = loadTs("../src/utils/pdf.ts");
const { isAllowedWithExpiredPassword, isPasswordExpired } = loadTs(
    "../src/utils/password-expiry.ts"
);
const { toDocumentUid } = loadTs("../src/utils/document-workflow.ts");

const DAY = 24 * 60 * 60 * 1000;

test("пароль истекает по сроку, без срока и даты — нет", () => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    const user = { passwordChangedAt: new Date(now - 30 * DAY).toISOString() };
    assert.equal(isPasswordExpired(user, 30, now), true);
    assert.equal(isPasswordExpired(user, 31, now), false);
    assert.equal(isPasswordExpired(user, null, now), false);
    assert.equal(isPasswordExpired({}, 30, now), false);
});

test("с истёкшим паролем открыт только профиль", () => {
    assert.equal(isAllowedWithExpiredPassword("/api/profile/password"), true);
    assert.equal(isAllowedWithExpiredPassword("/api/admin/me"), true);
    assert.equal(isAllowedWithExpiredPassword("/api/documents/mine"), false);
    assert.equal(isAllowedWithExpiredPassword("/api/admin/users"), false);
});

test("повреждённый PDF не принимается", async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage();
    const good = await pdf.save();
    assert.equal(await getPdfProblem(good), null);
    assert.ok(await getPdfProblem(Buffer.from("%PDF-1.4 мусор")));
    assert.ok(await getPdfProblem(good.subarray(0, good.length >> 1)));
    assert.ok(await getPdfProblem(Buffer.from("")));
});

test("номер документа принимается только в своём формате", () => {
    assert.equal(toDocumentUid("ab12cd34ef"), "AB12CD34EF");
    for (const value of [undefined, "", "123", "ZZZZZZZZZZ", "AB12CD34EF1"]) {
        assert.equal(toDocumentUid(value), null);
    }
});
