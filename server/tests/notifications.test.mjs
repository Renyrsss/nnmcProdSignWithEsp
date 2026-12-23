import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./load-ts.mjs";

const {
    getActiveSignerIds,
    isNotificationRelevant,
    renderTemplate,
    shouldRepeat,
    uniqueNotificationRows,
} = loadTs("../src/utils/notification-rules.ts");
const { buildNotificationEmail } = loadTs("../src/utils/email-messages.ts");

const documentWith = (statuses, extra = {}) => ({
    status: "in_progress",
    signatureSequential: true,
    signers: statuses.map((status, index) => ({ userId: index + 1, status })),
    ...extra,
});

test("ждём подпись только от тех, чья сейчас очередь", () => {
    assert.deepEqual(getActiveSignerIds(documentWith(["signed", "pending", "pending"])), [2]);
    assert.deepEqual(
        getActiveSignerIds(
            documentWith(["pending", "pending"], { signatureSequential: false })
        ),
        [1, 2]
    );
    for (const extra of [{ status: "cancelled" }, { status: "revision" }, { archivedAt: "2026-01-01" }]) {
        assert.deepEqual(getActiveSignerIds(documentWith(["pending"], extra)), []);
    }
});

test("письмо о подписанном или отменённом документе не отправляется", () => {
    const row = { event: "document_assigned", recipientUserId: 1, context: null };
    assert.equal(isNotificationRelevant(row, documentWith(["pending"])), true);
    assert.equal(isNotificationRelevant(row, documentWith(["signed", "pending"])), false);
    assert.equal(
        isNotificationRelevant(row, documentWith(["pending"], { status: "cancelled" })),
        false
    );
    assert.equal(isNotificationRelevant(row, undefined), false);
    // Автору для сведения — пока документ кого-то ждёт.
    const author = { ...row, recipientUserId: 9, context: { audience: "other" } };
    assert.equal(isNotificationRelevant(author, documentWith(["signed", "pending"])), true);
});

test("повторы идут до лимита и только по ожидающим событиям", () => {
    const template = { repeatEveryHours: 24, maxRepeats: 2 };
    assert.equal(shouldRepeat(template, "document_overdue", 1), true);
    assert.equal(shouldRepeat(template, "document_overdue", 2), false);
    assert.equal(shouldRepeat(template, "document_completed", 0), false);
    assert.equal(shouldRepeat({ repeatEveryHours: null }, "document_overdue", 0), false);
});

test("один документ попадает в письмо один раз", () => {
    const rows = [
        { id: 1, event: "document_assigned", documentNumericId: 5 },
        { id: 2, event: "document_assigned", documentNumericId: 5 },
        { id: 3, event: "document_assigned", documentNumericId: 6 },
    ];
    assert.deepEqual(uniqueNotificationRows(rows).map((row) => row.id), [2, 3]);
});

test("шаблон подставляет переменные и экранирует HTML", () => {
    assert.equal(renderTemplate("{{title}} / {{ нет }}{{unknown}}", { title: "А" }), "А / {{ нет }}");
    const options = {
        maxItems: 20,
        documentUrl: (id) => `https://example.test/documents/${id}`,
        listUrl: "https://example.test/documents",
        formatDate: () => "",
    };
    const row = {
        id: 1,
        documentNumericId: 5,
        documentTitle: "<b>Приказ</b>\r\nBcc: x",
        recipientName: "Иванов",
        context: { variables: { reason: "срочно" } },
    };
    const template = {
        name: "Отмена",
        subject: "Отмена: {{title}}",
        body: "{{title}}: {{reason}}",
    };
    const single = buildNotificationEmail("document_cancelled", [row], template, options);
    assert.equal(single.subject, "Отмена: <b>Приказ</b> Bcc: x");
    assert.ok(single.html.includes("&lt;b&gt;Приказ") && !single.html.includes("<b>Приказ"));
    assert.ok(single.text.includes("срочно"));

    const many = buildNotificationEmail(
        "document_cancelled",
        [row, { ...row, id: 2, documentNumericId: 6 }],
        template,
        options
    );
    assert.equal(many.subject, "Отмена — 2");
});
