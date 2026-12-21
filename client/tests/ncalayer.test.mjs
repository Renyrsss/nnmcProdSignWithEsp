import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
    base64ToBytes,
    cmsMatchesDocument,
    normalizeCmsBase64,
    parseCertFromSignature,
} from "../src/lib/cms.js";
import {
    parseSignResponse,
    signDocuments,
    splitIntoPortions,
} from "../src/lib/ncalayer.js";

const fixtures = JSON.parse(
    readFileSync(new URL("./cms-fixtures.json", import.meta.url), "utf8")
);
const documentBytes = base64ToBytes(fixtures.document);

/** Фальшивый NCALayer: reply(request) возвращает ответ, null — разрыв связи. */
const fakeSocket = (reply, log = []) =>
    class {
        constructor() {
            queueMicrotask(() => {
                this.onopen();
                this.onmessage({ data: '{"result":{"version":"1.4"}}' });
            });
        }
        send(raw) {
            const request = JSON.parse(raw);
            log.push(request);
            const response = reply(request);
            queueMicrotask(() =>
                response === null
                    ? this.onclose()
                    : this.onmessage({ data: JSON.stringify(response) })
            );
        }
        close() {}
    };
const ok = (result) => ({ status: true, body: { result } });
const sign = (docs, reply, log) =>
    signDocuments(docs, { WebSocketImpl: fakeSocket(reply, log) });

test("200 документов подписываются одним запросом", async () => {
    const log = [];
    const docs = Array(200).fill(documentBytes);
    const result = await sign(docs, () => ok(docs.map(() => fixtures.pem)), log);
    assert.equal(result.length, 200);
    assert.equal(log.length, 1);
    assert.equal(log[0].args.data.length, 200);
    assert.equal(log[0].args.data[0], fixtures.document);
    assert.equal(log[0].args.signingParams.encapsulate, true);
});

test("PEM приводится к чистому base64", () => {
    assert.match(normalizeCmsBase64(fixtures.pem), /^[A-Za-z0-9+/]+=*$/);
    assert.equal(base64ToBytes(normalizeCmsBase64(fixtures.pem))[0], 0x30);
});

test("вложение CMS сверяется с документом: DER, BER, PEM", () => {
    const other = documentBytes.slice();
    other[other.length - 1] ^= 1;
    for (const kind of ["der", "ber", "pem"]) {
        assert.equal(cmsMatchesDocument(fixtures[kind], documentBytes), true, kind);
        assert.equal(cmsMatchesDocument(fixtures[kind], other), false, kind);
        assert.equal(
            cmsMatchesDocument(fixtures[kind], documentBytes.slice(0, -1)),
            false,
            kind
        );
    }
    assert.equal(cmsMatchesDocument("AAAA", documentBytes), false);
});

test("подпись чужого документа отклоняет всю пачку", async () => {
    const other = documentBytes.slice();
    other[20] ^= 1;
    await assert.rejects(
        sign([documentBytes, other], () => ok([fixtures.der, fixtures.der])),
        { code: "signature_document_mismatch" }
    );
});

test("ФИО и ИИН читаются из сертификата", () => {
    assert.deepEqual(parseCertFromSignature(fixtures.pem), {
        name: "ТЕСТОВ ТЕСТ ТЕСТОВИЧ",
        iin: "000000000000",
    });
});

test("отмена, старая версия, ошибки и разрыв связи", async () => {
    const docs = [documentBytes, documentBytes];
    await assert.rejects(sign(docs, () => ({ status: true, body: {} })), {
        canceled: true,
    });
    await assert.rejects(sign(docs, () => ok(fixtures.der)), /Обновите NCALayer/);
    await assert.rejects(
        sign(docs, () => ({ success: false, errorCode: "MODULE_NOT_FOUND" })),
        /Обновите NCALayer/
    );
    await assert.rejects(sign(docs, () => ok([fixtures.der])), {
        code: "signature_count_mismatch",
    });
    await assert.rejects(
        sign(docs, () => ({ status: false, code: "500", message: "oops" })),
        /oops/
    );
    await assert.rejects(sign(docs, () => null), { code: "websocket_closed" });
});

test("служебные сообщения игнорируются", () => {
    assert.equal(parseSignResponse({ result: { version: "1.4" } }, 1), null);
});

test("порции: порядок сохраняется, крупный файл идёт отдельно", () => {
    const items = [4, 4, 4, 20, 1].map((length, id) => ({ id, bytes: { length } }));
    assert.deepEqual(
        splitIntoPortions(items, 10).map((p) => p.map((i) => i.id)),
        [[0, 1], [2], [3], [4]]
    );
    assert.deepEqual(splitIntoPortions([], 10), []);
});
