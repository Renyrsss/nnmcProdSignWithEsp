import { renderTemplate } from "./notification-rules";

export type EmailMessage = { subject: string; text: string; html: string };

type Options = {
    maxItems: number;
    documentUrl: (id: any) => string;
    listUrl: string;
    formatDate: (value: any) => string;
};

type Content = {
    subject: string;
    eyebrow?: string;
    heading: string;
    /** Абзацы до списка документов. */
    intro: string[];
    /** Для письма по шаблону: свой текст вместо стандартного пункта списка. */
    itemText?: (row: any) => string;
    hideItems?: boolean;
    note: string;
};

const escapeHtml = (value: any) =>
    String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");

const withLineBreaks = (value: string) => escapeHtml(value).replace(/\n/g, "<br>");

const oneLine = (value: any) => String(value || "").replace(/\s+/g, " ").trim();

const NETWORK_NOTE =
    "Для открытия подключитесь к корпоративной сети или VPN. Документы не прикладываются к письму из соображений безопасности.";

const sortByDeadline = (rows: any[]) => {
    const time = (row: any) =>
        row.documentDeadlineAt
            ? new Date(row.documentDeadlineAt).getTime()
            : Number.POSITIVE_INFINITY;
    return [...rows].sort((a, b) => {
        const [left, right] = [time(a), time(b)];
        return left === right ? Number(a.id) - Number(b.id) : left - right;
    });
};

const getVariables = (row: any, options: Options): Record<string, string> => ({
    title: row.documentTitle || "",
    uid: row.documentUid || "",
    deadline: options.formatDate(row.documentDeadlineAt) || "не указан",
    author: row.creatorName || "",
    recipientName: row.recipientName || "",
    signerName: "",
    reason: "не указана",
    errorMessage: "",
    ...(row.context?.variables || {}),
});

const buildContent = (
    event: string,
    rows: any[],
    template: any,
    options: Options
): Content => {
    const count = rows.length;
    const single = count === 1;
    const title = oneLine(rows[0].documentTitle).slice(0, 120);
    const variable = (row: any, name: string) =>
        oneLine(row.context?.variables?.[name]);

    if (template) {
        const subject =
            oneLine(renderTemplate(template.subject, getVariables(rows[0], options))) ||
            template.name;
        return {
            subject: (single ? subject : `${template.name} — ${count}`).slice(0, 200),
            heading: single ? subject : template.name,
            intro: single
                ? renderTemplate(template.body, getVariables(rows[0], options))
                      .split(/\n{2,}/)
                      .filter(Boolean)
                : [],
            hideItems: single,
            itemText: (row) => renderTemplate(template.body, getVariables(row, options)),
            note: NETWORK_NOTE,
        };
    }

    switch (event) {
        case "unsigned_reminder":
            return {
                subject: `Напоминание: документы ожидают вашей подписи — ${count}`,
                eyebrow: "ежедневное напоминание",
                heading: "Документы ожидают вашей подписи",
                intro: [`На конец рабочего дня неподписанными остаются документы: ${count}.`],
                note: "Это одно ежедневное напоминание. Письмо отправляется только при наличии документов, где сейчас ваша очередь подписывать. Для открытия подключитесь к корпоративной сети или VPN.",
            };
        case "manual_reminder":
            return {
                subject: single
                    ? `Напоминание: подпишите документ ${title}`
                    : `Напоминание: подпишите документы — ${count}`,
                eyebrow: "напоминание администратора",
                heading: single
                    ? "Документ ожидает вашей подписи"
                    : "Документы ожидают вашей подписи",
                intro: ["Администратор просит вас подписать:"],
                itemText: (row) =>
                    variable(row, "reason")
                        ? `Комментарий: ${variable(row, "reason")}`
                        : "",
                note: NETWORK_NOTE,
            };
        case "document_completed":
            return {
                subject: single
                    ? `Документ подписан: ${title}`
                    : `Документы подписаны — ${count}`,
                heading: single
                    ? "Документ подписан всеми участниками"
                    : `Подписаны всеми участниками: ${count}`,
                intro: ["Подписание завершено:"],
                note: NETWORK_NOTE,
            };
        case "signature_error":
            return {
                subject: single
                    ? `Ошибка подписания: ${title}`
                    : `Ошибки подписания — ${count}`,
                heading: "Ошибка подписания",
                intro: ["При подписании произошла ошибка:"],
                itemText: (row) =>
                    [variable(row, "signerName"), variable(row, "errorMessage")]
                        .filter(Boolean)
                        .join(": "),
                note: NETWORK_NOTE,
            };
        default:
            return {
                subject: single
                    ? `Новый документ на подпись: ${title}`
                    : `Новые документы на подпись — ${count}`,
                heading: single
                    ? "Новый документ на подпись"
                    : `Документы на подпись: ${count}`,
                intro: [
                    single
                        ? "Вам назначен новый документ на подпись."
                        : `Количество новых документов: ${count}. Мы объединили их в одно письмо, чтобы не перегружать вашу почту.`,
                ],
                note: NETWORK_NOTE,
            };
    }
};

/** Письмо получателю: одно на все накопленные документы одного события. */
export const buildNotificationEmail = (
    event: string,
    rows: any[],
    template: any,
    options: Options
): EmailMessage => {
    const sorted = sortByDeadline(rows);
    const content = buildContent(event, sorted, template, options);
    const visible = content.hideItems ? [] : sorted.slice(0, options.maxItems);
    const remaining = content.hideItems ? 0 : sorted.length - visible.length;
    const singleId = sorted[0].documentDocumentId || sorted[0].documentNumericId;
    const isSingle = sorted.length === 1 && Boolean(singleId);
    const actionUrl = isSingle ? options.documentUrl(singleId) : options.listUrl;
    const actionText = isSingle ? "Открыть документ" : "Перейти к документам";
    const greeting = `Здравствуйте, ${sorted[0].recipientName || "пользователь"}!`;

    const text = [
        greeting,
        "",
        ...content.intro.flatMap((paragraph) => [paragraph, ""]),
        ...visible.map((row, index) => {
            const deadline = options.formatDate(row.documentDeadlineAt);
            const extra = content.itemText?.(row);
            return `${index + 1}. ${oneLine(row.documentTitle)}${deadline ? ` — до ${deadline}` : ""}${extra ? `\n   ${extra}` : ""}`;
        }),
        ...(remaining > 0 ? [`И ещё: ${remaining}.`] : []),
        ...(visible.length > 0 ? [""] : []),
        `${actionText}: ${actionUrl}`,
        "",
        content.note,
        "Это автоматическое письмо.",
    ].join("\n");

    const listItems = visible
        .map((row) => {
            const deadline = options.formatDate(row.documentDeadlineAt);
            const meta = [
                row.documentUid ? `ID ${escapeHtml(row.documentUid)}` : "",
                row.creatorName ? `от ${escapeHtml(row.creatorName)}` : "",
                deadline ? `до ${escapeHtml(deadline)}` : "",
            ].filter(Boolean);
            const extra = content.itemText?.(row);
            return `<li style="margin:0 0 12px"><strong>${escapeHtml(
                row.documentTitle
            )}</strong>${meta.length ? `<br><span style="color:#667085;font-size:13px">${meta.join(" · ")}</span>` : ""}${extra ? `<br><span style="color:#475467;font-size:14px">${withLineBreaks(extra)}</span>` : ""}</li>`;
        })
        .join("");

    const html = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    @media only screen and (max-width:600px) {
      .email-shell { padding:16px 0 !important; }
      .email-card { width:100% !important; max-width:100% !important; }
      .email-header, .email-content { padding-left:20px !important; padding-right:20px !important; }
      .email-title { font-size:21px !important; }
    }
  </style>
</head>
<body style="margin:0;background:#f4f6fb;font-family:Arial,sans-serif;color:#1f2937">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;background:#f4f6fb">
    <tr><td class="email-shell" align="center" style="padding:32px 16px">
      <table class="email-card" role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;max-width:640px;table-layout:fixed;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 8px 30px rgba(16,24,40,.08)">
        <tr><td class="email-header" style="padding:28px 32px;background:#4f35f5;color:#fff;overflow-wrap:anywhere;word-break:break-word">
          <div style="font-size:14px;opacity:.85">Электронная подпись${content.eyebrow ? ` · ${escapeHtml(content.eyebrow)}` : ""}</div>
          <h1 class="email-title" style="margin:8px 0 0;font-size:24px;line-height:1.3;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(content.heading)}</h1>
        </td></tr>
        <tr><td class="email-content" style="padding:30px 32px;overflow-wrap:anywhere;word-break:break-word">
          <p style="margin:0 0 20px;font-size:16px">${escapeHtml(greeting)}</p>
          ${content.intro.map((paragraph) => `<p style="margin:0 0 20px;color:#475467;line-height:1.6">${withLineBreaks(paragraph)}</p>`).join("")}
          ${listItems ? `<ol style="margin:0 0 20px;padding-left:22px;line-height:1.45">${listItems}</ol>` : ""}
          ${remaining > 0 ? `<p style="margin:0 0 22px;color:#667085">И ещё: ${remaining}.</p>` : ""}
          <a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:13px 22px;border-radius:10px;background:#4f35f5;color:#fff;text-decoration:none;font-weight:700">${actionText}</a>
          <div style="margin-top:24px;padding:14px 16px;border-radius:10px;background:#f8f9fc;color:#667085;font-size:13px;line-height:1.5">${escapeHtml(content.note)}</div>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

    return { subject: content.subject, text, html };
};
