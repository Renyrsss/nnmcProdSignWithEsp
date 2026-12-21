import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./load-ts.mjs";

const { resolveDocumentUpdate, buildDocumentForCreate } = loadTs(
    "../src/utils/document-workflow.ts"
);

const NOW = "2026-01-01T00:00:00.000Z";
const author = { id: 1, fullName: "Автор" };
const first = { id: 2, fullName: "Первый" };
const second = { id: 3, fullName: "Второй" };
const outsider = { id: 9, fullName: "Посторонний" };
const cms = { signatureType: "eds", cmsFileUrl: "/uploads/a.cms", role: "Врач" };

const makeDocument = (patch = {}) => ({
    status: "in_progress",
    signatureType: "eds",
    signatureSequential: false,
    creator: { id: 1 },
    signers: [
        { userId: 2, status: "pending" },
        { userId: 3, status: "pending" },
    ],
    signatureHistory: [{ userId: 1, signedAt: NOW }],
    ...patch,
});
const run = (document, actor, request) =>
    resolveDocumentUpdate(document, actor, request, NOW);
const denied = (status, ...args) =>
    assert.throws(() => run(...args), { name: "WorkflowError", status });

test("подпись меняет только своего подписанта, подделки игнорируются", () => {
    const { action, data } = run(makeDocument(), first, {
        currentFile: 50,
        status: "completed",
        creator: 2,
        signers: [
            { userId: 2, status: "signed" },
            { userId: 3, status: "signed" },
        ],
        signatureHistory: [
            { userId: 3, userName: "Второй", signedAt: NOW },
            { ...cms, userId: 3, userName: "Второй" },
        ],
    });
    assert.equal(action, "sign");
    assert.equal(data.status, "in_progress");
    assert.deepEqual(data.signers.map((s) => s.status), ["signed", "pending"]);
    assert.equal(data.signatureHistory.length, 2);
    assert.equal(data.signatureHistory[1].userId, 2);
    assert.equal(data.signatureHistory[1].userName, "Первый");
    assert.equal("creator" in data, false);
});

test("последняя подпись завершает документ", () => {
    const document = makeDocument({
        signers: [
            { userId: 2, status: "signed" },
            { userId: "3", status: "pending" },
        ],
    });
    const { data } = run(document, second, {
        currentFile: 50,
        signatureHistory: [cms],
    });
    assert.equal(data.status, "completed");
});

test("нельзя завершить документ без подписи и ЭЦП", () => {
    denied(403, makeDocument(), first, { status: "completed", signers: [] });
    denied(400, makeDocument(), first, {
        currentFile: 50,
        signatureHistory: [{ signatureType: "simple" }],
    });
});

test("подписать может только подписант, один раз и в свою очередь", () => {
    const request = { currentFile: 50, signatureHistory: [cms] };
    denied(403, makeDocument(), outsider, request);
    denied(403, makeDocument({ signatureSequential: true }), second, request);
    denied(409, makeDocument({ signers: [{ userId: 2, status: "signed" }] }), first, request);
    for (const status of ["completed", "cancelled", "revision"]) {
        assert.throws(() => run(makeDocument({ status }), first, request), {
            name: "WorkflowError",
        });
    }
});

test("простая подпись работает для документов без ЭЦП", () => {
    const { data } = run(makeDocument({ signatureType: "simple" }), first, {
        currentFile: 50,
        signatureHistory: [{ signatureType: "simple", role: "Врач" }],
    });
    assert.equal(data.signatureHistory[1].signatureType, "simple");
    assert.equal(data.signatureHistory[1].cmsFileUrl, null);
});

test("отмена и отзыв доступны только автору", () => {
    assert.deepEqual(run(makeDocument(), author, { status: "cancelled" }).data, {
        status: "cancelled",
    });
    denied(403, makeDocument(), first, { status: "cancelled" });
    denied(409, makeDocument({ status: "completed" }), author, { status: "cancelled" });

    const recall = { status: "revision", signatureHistory: [{ type: "recall", comment: "ошибка" }] };
    const { action, data } = run(makeDocument(), author, recall);
    assert.equal(action, "recall");
    assert.equal(data.signatureHistory.at(-1).comment, "ошибка");
    denied(403, makeDocument(), first, recall);
});

test("отклонить может подписант, чья сейчас очередь", () => {
    const request = {
        status: "revision",
        signatureHistory: [{ type: "rejection", comment: "нет" }],
    };
    const { action, data } = run(makeDocument(), first, request);
    assert.equal(action, "reject");
    assert.deepEqual(data.signers.map((s) => s.status), ["rejected", "pending"]);
    denied(403, makeDocument(), outsider, request);
});

test("повторная отправка сбрасывает подписи и подписывает автора", () => {
    const document = makeDocument({
        status: "revision",
        signers: [
            { userId: 2, status: "signed" },
            { userId: 3, status: "rejected" },
        ],
    });
    const request = { originalFile: 60, currentFile: 61, signatureHistory: [cms] };
    const { action, data } = run(document, author, request);
    assert.equal(action, "resend");
    assert.equal(data.status, "in_progress");
    assert.deepEqual(
        data.signers.map((s) => [s.userId, s.status, s.order]),
        [
            [1, "signed", 1],
            [2, "pending", 2],
            [3, "pending", 3],
        ]
    );
    assert.deepEqual(data.signatureHistory.slice(1).map((e) => e.type), ["resend", undefined]);
    denied(403, document, first, request);
});

test("новый документ нельзя создать с чужими подписями", () => {
    const { data } = buildDocumentForCreate(
        {
            title: "Приказ",
            originalFile: 1,
            currentFile: 2,
            status: "completed",
            creator: 3,
            signatureType: "eds",
            signers: [{ userId: 2, userName: "Первый", status: "signed", signedAt: NOW }],
            signatureHistory: [{ ...cms, userId: 2 }],
        },
        author,
        NOW
    );
    assert.equal(data.status, "in_progress");
    assert.equal(data.creator, 1);
    assert.equal(data.signers[0].status, "pending");
    assert.equal("signedAt" in data.signers[0], false);
    assert.deepEqual(data.assigned_users, [2]);
    assert.equal(data.signatureHistory[0].userId, 1);
});
