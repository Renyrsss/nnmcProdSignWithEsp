import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { loadTs } from "./load-ts.mjs";

const {
    getDeleteRestriction,
    getDocumentFileKeys,
    isSameWorkflowState,
    isSignerTurn,
} = loadTs("../src/utils/document-rules.ts");
const { getRequestIp } = loadTs("../src/utils/request-ip.ts");
const { isActiveUserSession } = loadTs("../src/utils/session.ts");

const signed = (userId) => ({ userId, signedAt: "2026-01-01T00:00:00.000Z" });

test("подписанный или архивный документ автор удалить не может", () => {
    const draft = {
        status: "in_progress",
        creator: { id: 1 },
        signatureHistory: [signed(1)],
    };
    assert.equal(getDeleteRestriction(draft), null);
    assert.ok(getDeleteRestriction({ ...draft, status: "completed" }));
    assert.ok(getDeleteRestriction({ ...draft, archivedAt: "2026-01-01" }));
    assert.ok(
        getDeleteRestriction({ ...draft, signatureHistory: [signed(1), signed(2)] })
    );
});

test("ссылка выдаётся только на файлы самого документа", () => {
    const keys = getDocumentFileKeys({
        originalFile: { hash: "a", ext: ".pdf" },
        currentFile: { hash: "b", ext: ".pdf" },
        signatureHistory: [
            { cmsFileUrl: "/uploads/c.cms" },
            { cmsFileUrl: "http://minio:9000/bucket/d.cms" },
            { type: "resend" },
        ],
    });
    assert.deepEqual([...keys].sort(), ["a.pdf", "b.pdf", "c.cms", "d.cms"]);
});

test("очередь подписанта и сравнение состояния", () => {
    const document = {
        status: "in_progress",
        signatureSequential: true,
        currentFile: { id: 5 },
        signers: [
            { userId: 1, status: "pending" },
            { userId: 2, status: "pending" },
        ],
    };
    assert.equal(isSignerTurn(document, 1), true);
    assert.equal(isSignerTurn(document, 2), false);
    assert.equal(isSignerTurn({ ...document, status: "revision" }, 1), false);
    assert.equal(isSameWorkflowState(document, structuredClone(document)), true);
    assert.equal(
        isSameWorkflowState(document, { ...document, currentFile: { id: 6 } }),
        false
    );
    assert.equal(isSameWorkflowState(document, null), false);
});

const request = (forwarded) => ({
    req: { socket: { remoteAddress: "10.0.0.1" } },
    request: { headers: forwarded ? { "x-forwarded-for": forwarded } : {} },
});

afterEach(() => delete process.env.TRUSTED_PROXY_HOPS);

test("клиент не может подделать IP через X-Forwarded-For", () => {
    assert.equal(getRequestIp(request("6.6.6.6, 192.168.1.5")), "192.168.1.5");
    assert.equal(getRequestIp(request()), "10.0.0.1");
    process.env.TRUSTED_PROXY_HOPS = "0";
    assert.equal(getRequestIp(request("6.6.6.6")), "10.0.0.1");
    process.env.TRUSTED_PROXY_HOPS = "2";
    assert.equal(getRequestIp(request("6.6.6.6, 8.8.8.8, 10.0.0.9")), "8.8.8.8");
});

test("токен, выданный до принудительного выхода, недействителен", () => {
    const token = (iat) =>
        `x.${Buffer.from(JSON.stringify({ id: 1, iat })).toString("base64url")}.x`;
    const ctx = (iat) => ({
        request: { headers: { authorization: `Bearer ${token(iat)}` } },
    });
    const user = { forcedLogoutAt: "2026-01-01T00:00:00.000Z" };
    const forced = Date.parse(user.forcedLogoutAt) / 1000;
    assert.equal(isActiveUserSession(ctx(forced - 1), user), false);
    assert.equal(isActiveUserSession(ctx(forced + 1), user), true);
    assert.equal(isActiveUserSession(ctx(forced + 1), { blocked: true }), false);
});
