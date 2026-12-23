/** Чистые правила: кому, о чём и когда ещё уместно писать. */

const AWAITING_SIGNATURE = new Set(["pending", "in_progress"]);

/** События, письмо о которых теряет смысл, как только документ подписан. */
const WAITING_EVENTS = new Set([
    "document_assigned",
    "unsigned_reminder",
    "manual_reminder",
    "document_overdue",
]);

const getSigners = (document: any): any[] =>
    Array.isArray(document?.signers) ? document.signers : [];

export const getActiveSignerIds = (document: any): number[] => {
    if (!document || !AWAITING_SIGNATURE.has(document.status)) return [];
    if (document.archivedAt) return [];

    const signers = getSigners(document);
    const active = document.signatureSequential
        ? signers.filter(
              (signer, index) =>
                  signer?.status === "pending" &&
                  signers
                      .slice(0, index)
                      .every((previous) => previous?.status === "signed")
          )
        : signers.filter((signer) => signer?.status === "pending");

    return Array.from(
        new Set(
            active
                .map((signer) => Number(signer?.userId))
                .filter((userId) => Number.isInteger(userId) && userId > 0)
        )
    );
};

export type NotificationContext = {
    /** signer — ждём подпись самого получателя; other — письмо для сведения. */
    audience?: "signer" | "other";
    variables?: Record<string, string>;
    repeat?: number;
};

/** Стоит ли ещё отправлять письмо: с постановки в очередь всё могло измениться. */
export const isNotificationRelevant = (
    row: { event: string; recipientUserId: any; context?: NotificationContext | null },
    document: any
): boolean => {
    if (!document) return false;
    if (WAITING_EVENTS.has(row.event)) {
        const active = getActiveSignerIds(document);
        return row.context?.audience === "other"
            ? active.length > 0
            : active.includes(Number(row.recipientUserId));
    }
    if (row.event === "document_completed") return document.status === "completed";
    if (row.event === "document_cancelled") return document.status === "cancelled";
    return true;
};

/** Нужен ли после отправки ещё один повтор по настройкам шаблона. */
export const shouldRepeat = (template: any, event: string, repeat: number): boolean =>
    WAITING_EVENTS.has(event) &&
    Number(template?.repeatEveryHours) > 0 &&
    (!template.maxRepeats || repeat < Number(template.maxRepeats));

/** Подставляет {{переменные}}; неизвестные заменяются пустой строкой. */
export const renderTemplate = (
    template: any,
    variables: Record<string, any>
): string =>
    String(template || "")
        .replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, name) =>
            String(variables[name] ?? "")
        )
        .trim();

/** Один документ — один пункт письма, даже если событий накопилось несколько. */
export const uniqueNotificationRows = (rows: any[]): any[] => {
    const seen = new Map<string, any>();
    for (const row of rows) {
        const key = WAITING_EVENTS.has(row.event)
            ? String(row.documentNumericId)
            : `${row.documentNumericId}:${JSON.stringify(row.context?.variables || {})}`;
        seen.set(key, row);
    }
    return Array.from(seen.values());
};
