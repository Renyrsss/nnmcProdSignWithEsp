import { factories } from "@strapi/strapi";
import { createHash, randomUUID } from "crypto";
import { buildNotificationEmail } from "../../../utils/email-messages";
import {
    getActiveSignerIds,
    isNotificationRelevant,
    shouldRepeat,
    uniqueNotificationRows,
} from "../../../utils/notification-rules";

const UID = "api::email-notification.email-notification" as any;
const DOCUMENT_UID = "api::document.document" as any;
const TEMPLATE_UID = "api::notification-template.notification-template" as any;
const USER_UID = "plugin::users-permissions.user" as any;
const BATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{8,80}$/;

let processorRunning = false;
let reminderSweepRunning = false;
let lastCleanupAt = 0;
let lastReminderSweepKey = "";

const boundedInt = (value: any, fallback: number, min: number, max: number) => {
    const parsed = Number.parseInt(String(value ?? fallback), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
};

const envFlag = (value: any, fallback = true) => {
    if (value === undefined || value === null || value === "") return fallback;
    return !["0", "false", "no", "off"].includes(String(value).toLowerCase());
};

const getClientUrl = () =>
    String(process.env.CLIENT_URL || process.env.FRONTEND_URL || "http://localhost:5173")
        .trim()
        .replace(/\/$/, "");

const getOrganizationCode = () => {
    const code = String(process.env.ORGANIZATION_CODE || "nnmc")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "");
    return code || "nnmc";
};

const buildClientUrl = (path: string) => {
    const url = new URL(path, `${getClientUrl()}/`);
    url.searchParams.set("organization", getOrganizationCode());
    return url.toString();
};

const getDigestWindowSeconds = () =>
    boundedInt(process.env.DOCUMENT_EMAIL_DIGEST_WINDOW_SECONDS, 120, 30, 1800);

const getBatchMaxWaitMinutes = () =>
    boundedInt(process.env.DOCUMENT_EMAIL_BATCH_MAX_WAIT_MINUTES, 30, 5, 180);

const getMaxAttempts = () =>
    boundedInt(process.env.DOCUMENT_EMAIL_MAX_ATTEMPTS, 3, 1, 10);

const getMaxDigestItems = () =>
    boundedInt(process.env.DOCUMENT_EMAIL_DIGEST_MAX_ITEMS, 20, 5, 50);

const getTimeZone = () => {
    const configured = String(
        process.env.DOCUMENT_REMINDER_TIME_ZONE || "Asia/Almaty"
    ).trim();
    try {
        new Intl.DateTimeFormat("en", { timeZone: configured }).format();
        return configured;
    } catch {
        return "Asia/Almaty";
    }
};

const getZonedClock = (date = new Date()) => {
    let formatter: Intl.DateTimeFormat;
    try {
        formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone: getTimeZone(),
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
            weekday: "short",
        });
    } catch {
        formatter = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Almaty",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
            weekday: "short",
        });
    }

    const parts = Object.fromEntries(
        formatter
            .formatToParts(date)
            .filter((part) => part.type !== "literal")
            .map((part) => [part.type, part.value])
    );
    return {
        dateKey: `${parts.year}-${parts.month}-${parts.day}`,
        time: `${parts.hour}:${parts.minute}`,
        weekday: parts.weekday,
    };
};

const addSeconds = (date: Date, seconds: number) =>
    new Date(date.getTime() + seconds * 1000).toISOString();

const addMinutes = (date: Date, minutes: number) =>
    new Date(date.getTime() + minutes * 60000).toISOString();

const getActivationRound = (document: any) => {
    const history = Array.isArray(document?.signatureHistory)
        ? document.signatureHistory
        : [];
    return history.filter((entry: any) => entry?.type === "resend").length;
};

const getSignedCount = (document: any) =>
    (Array.isArray(document?.signers) ? document.signers : []).filter(
        (signer: any) => signer?.status === "signed"
    ).length;

const normalizeBatchKey = (value: any) => {
    const batchKey = String(value || "").trim();
    return BATCH_ID_PATTERN.test(batchKey) ? batchKey : null;
};

const getPlatformSettings = (strapi: any) =>
    strapi.db
        .query("api::platform-setting.platform-setting")
        .findOne({ orderBy: { createdAt: "asc" } });

const notificationsEnabled = async (strapi: any) => {
    if (!envFlag(process.env.DOCUMENT_EMAIL_NOTIFICATIONS_ENABLED, true)) {
        return false;
    }
    const settings = await getPlatformSettings(strapi);
    return settings ? settings.emailNotifications !== false : true;
};

const findEmailTemplates = (strapi: any, event: string): Promise<any[]> =>
    strapi.db.query(TEMPLATE_UID).findMany({
        where: { event, channel: "email", enabled: true },
        orderBy: { id: "asc" },
    });

/** Письма, которые уходят и без шаблона: стандартный текст и получатели. */
const DEFAULT_RECIPIENTS: Record<string, any> = {
    manual_reminder: { pendingSigners: true },
    document_completed: { author: true },
    signature_error: { admins: true },
};

/** Есть ли у письма стандартный текст, если его шаблон выключили или удалили. */
const hasDefaultText = (row: any) =>
    Boolean(DEFAULT_RECIPIENTS[row.event]) ||
    (row.event === "document_assigned" && row.context?.audience === "signer");

type Recipient = {
    userId: number;
    email: string;
    name: string;
    audience: "signer" | "other";
};

const toRecipient = (
    user: any,
    audience: Recipient["audience"]
): Recipient | null =>
    user?.email && user.blocked !== true
        ? {
              userId: Number(user.id),
              email: String(user.email).trim().toLowerCase(),
              name: user.fullName || user.username || user.email,
              audience,
          }
        : null;

const USER_SELECT = ["id", "username", "fullName", "email", "blocked"];

const findUsers = async (strapi: any, ids: number[]): Promise<any[]> =>
    ids.length > 0
        ? strapi.db.query(USER_UID).findMany({
              where: { id: { $in: ids } },
              select: USER_SELECT,
          })
        : [];

/** Получатели по правилам шаблона, без повторов одного адреса. */
const resolveRecipients = async (
    strapi: any,
    document: any,
    rules: any,
    signerId: number | null
): Promise<Recipient[]> => {
    const found: Array<Recipient | null> = [];

    if (rules?.pendingSigners) {
        const ids = getActiveSignerIds(document).filter(
            (id) => !signerId || id === signerId
        );
        for (const user of await findUsers(strapi, ids)) {
            found.push(toRecipient(user, "signer"));
        }
    }
    if (rules?.allSigners) {
        const ids = (Array.isArray(document.signers) ? document.signers : [])
            .map((signer: any) => Number(signer?.userId))
            .filter((id: number) => Number.isInteger(id) && id > 0);
        for (const user of await findUsers(strapi, ids)) {
            found.push(toRecipient(user, "other"));
        }
    }
    if (rules?.author || rules?.departmentManager) {
        const creatorId = Number(document.creator?.id);
        const author = creatorId
            ? await strapi.db.query(USER_UID).findOne({
                  where: { id: creatorId },
                  populate: { department: { populate: ["manager"] } },
              })
            : null;
        if (rules.author) found.push(toRecipient(author, "other"));
        if (rules.departmentManager) {
            found.push(toRecipient(author?.department?.manager, "other"));
        }
    }
    if (rules?.admins) {
        const admins = await strapi.db.query(USER_UID).findMany({
            where: {
                role: {
                    $or: [
                        { type: "app_admin" },
                        ...["admin", "administrator", "администратор"].map(
                            (name) => ({ name: { $eqi: name } })
                        ),
                    ],
                },
            },
            select: USER_SELECT,
        });
        for (const user of admins) found.push(toRecipient(user, "other"));
    }
    for (const email of Array.isArray(rules?.customEmails) ? rules.customEmails : []) {
        found.push({ userId: 0, email, name: email, audience: "other" });
    }

    const unique = new Map<string, Recipient>();
    for (const recipient of found) {
        if (recipient && !unique.has(recipient.email)) {
            unique.set(recipient.email, recipient);
        }
    }
    return Array.from(unique.values());
};

const toDocumentSnapshot = (document: any) => ({
    documentNumericId: document.id,
    documentDocumentId: document.documentId || null,
    documentUid: document.uid || null,
    documentTitle: document.title || "Документ без названия",
    documentDeadlineAt: document.signingDeadlineAt || null,
    creatorName:
        document.creator?.fullName ||
        document.creator?.username ||
        document.creator?.email ||
        null,
});

/** Ставит письмо в очередь; повтор того же события не создаёт дубль. */
const createOutboxRow = async (strapi: any, data: any): Promise<boolean> => {
    const findExisting = () =>
        strapi.db.query(UID).findOne({
            where: { dedupKey: data.dedupKey },
            select: ["id"],
        });
    if (await findExisting()) return false;
    try {
        await strapi.db.query(UID).create({
            data: { status: "pending", attempts: 0, batchClosed: true, ...data },
        });
        return true;
    } catch (error) {
        if (!(await findExisting())) throw error;
        return false;
    }
};

const buildDedupKey = (event: string, parts: any[]) =>
    `${event}:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

const formatDeadline = (value: any) => {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("ru-RU", {
        timeZone: process.env.TZ || "Asia/Almaty",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
    }).format(date);
};

const buildMessage = (event: string, rows: any[], template: any) =>
    buildNotificationEmail(event, rows, template, {
        maxItems: getMaxDigestItems(),
        documentUrl: (id) =>
            buildClientUrl(`/documents/${encodeURIComponent(id)}`),
        listUrl: buildClientUrl("/documents"),
        formatDate: formatDeadline,
    });

const cleanupOldRows = async (strapi: any) => {
    if (Date.now() - lastCleanupAt < 24 * 60 * 60 * 1000) return;
    lastCleanupAt = Date.now();
    const sentCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const failedCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    await Promise.all([
        strapi.db.query(UID).deleteMany({
            where: { status: "sent", sentAt: { $lt: sentCutoff } },
        }),
        strapi.db.query(UID).deleteMany({
            where: { status: "failed", updatedAt: { $lt: failedCutoff } },
        }),
        strapi.db.query(UID).deleteMany({
            where: { status: "skipped", updatedAt: { $lt: sentCutoff } },
        }),
    ]);
};

export default factories.createCoreService(UID, ({ strapi }) => ({
    async enqueueDocumentAssignments(
        document: any,
        previousDocument: any = null,
        options: {
            cause?: "created" | "next_signer" | "reassigned" | "resent";
            batchKey?: string | null;
            batchOwnerUserId?: number | null;
        } = {}
    ) {
        if (!(await notificationsEnabled(strapi))) return { queued: 0, disabled: true };

        const afterIds = getActiveSignerIds(document);
        const beforeIds = new Set(getActiveSignerIds(previousDocument));
        const recipientIds = afterIds.filter((userId) => !beforeIds.has(userId));
        if (recipientIds.length === 0) return { queued: 0 };

        const users = await strapi.db
            .query("plugin::users-permissions.user")
            .findMany({
                where: { id: { $in: recipientIds }, blocked: false },
                select: ["id", "username", "fullName", "email", "blocked"],
            });
        // Шаблон меняет текст письма подписанту; без шаблона уходит стандартное.
        const templates = await findEmailTemplates(strapi, "document_assigned");
        const template = templates.find((item) => item.recipientRules?.pendingSigners);
        const batchKey = normalizeBatchKey(options.batchKey);
        const now = new Date();
        const delaySeconds = Math.max(
            getDigestWindowSeconds(),
            Number(template?.sendDelayMinutes || 0) * 60
        );
        const availableAt = addSeconds(
            now,
            batchKey
                ? Math.max(delaySeconds, getBatchMaxWaitMinutes() * 60)
                : delaySeconds
        );
        const round = getActivationRound(document);
        const signedCount = getSignedCount(document);
        let queued = 0;

        for (const user of users) {
            const recipient = toRecipient(user, "signer");
            if (!recipient) continue;
            const created = await createOutboxRow(strapi, {
                ...toDocumentSnapshot(document),
                dedupKey: `document_assigned:${document.id}:${user.id}:${round}:${signedCount}`,
                recipientUserId: recipient.userId,
                recipientEmail: recipient.email,
                recipientName: recipient.name,
                event: "document_assigned",
                cause: options.cause || "created",
                templateCode: template?.code || null,
                context: { audience: "signer" },
                batchKey,
                batchOwnerUserId: batchKey
                    ? Number(options.batchOwnerUserId) || null
                    : null,
                batchClosed: !batchKey,
                availableAt,
            });
            if (created) queued++;
        }

        // Остальные получатели из шаблонов: автор, администраторы и другие.
        await this.enqueueDocumentEvent(document, "document_assigned", {
            occurrence: `${round}:${signedCount}`,
            templates: templates.map((item) => ({
                ...item,
                recipientRules: { ...item.recipientRules, pendingSigners: false },
            })),
            excludeEmails: users.map((user: any) => user.email),
        });

        if (queued > 0) {
            const log = batchKey ? strapi.log.debug : strapi.log.info;
            log.call(
                strapi.log,
                `[email-outbox] queued=${queued} document=${document.id} cause=${options.cause || "created"}${batchKey ? ` batch=${batchKey}` : ""}`
            );
        }
        return { queued };
    },

    /**
     * Письмо о событии документа по включённым email-шаблонам, а если их нет —
     * стандартное (для напоминания, завершения и ошибки подписания).
     */
    async enqueueDocumentEvent(
        document: any,
        event: string,
        options: {
            /** Отличает повторные события одного документа друг от друга. */
            occurrence?: string;
            variables?: Record<string, string>;
            signerId?: number | null;
            templates?: any[];
            excludeEmails?: string[];
            immediate?: boolean;
        } = {}
    ) {
        if (!document || !(await notificationsEnabled(strapi))) {
            return { queued: 0, disabled: true };
        }

        const settings = await getPlatformSettings(strapi);
        const templates =
            options.templates || (await findEmailTemplates(strapi, event));
        const letters =
            templates.length > 0 || !DEFAULT_RECIPIENTS[event]
                ? templates
                : [{ code: null, recipientRules: DEFAULT_RECIPIENTS[event] }];

        const excluded = new Set(
            (options.excludeEmails || []).map((email) =>
                String(email || "").trim().toLowerCase()
            )
        );
        const now = new Date();
        let queued = 0;

        for (const letter of letters) {
            const rules = { ...(letter.recipientRules || {}) };
            // Напоминание по кнопке всегда уходит тем, от кого ждут подпись.
            if (event === "manual_reminder") rules.pendingSigners = true;
            if (event === "document_completed" && settings?.notifyAuthorOnComplete === false) {
                rules.author = false;
            }
            if (event === "signature_error" && settings?.notifyAdminOnErrors === false) {
                rules.admins = false;
            }

            const recipients = await resolveRecipients(
                strapi,
                document,
                rules,
                options.signerId || null
            );
            const delaySeconds = Math.max(
                options.immediate ? 0 : getDigestWindowSeconds(),
                Number(letter.sendDelayMinutes || 0) * 60
            );
            for (const recipient of recipients) {
                if (excluded.has(recipient.email)) continue;
                const created = await createOutboxRow(strapi, {
                    ...toDocumentSnapshot(document),
                    dedupKey: buildDedupKey(event, [
                        document.id,
                        letter.code,
                        recipient.email,
                        options.occurrence || "",
                    ]),
                    recipientUserId: recipient.userId,
                    recipientEmail: recipient.email,
                    recipientName: recipient.name,
                    event,
                    cause: "event",
                    templateCode: letter.code,
                    context: {
                        audience: recipient.audience,
                        variables: options.variables || {},
                    },
                    availableAt: addSeconds(now, delaySeconds),
                });
                if (created) queued++;
            }
        }

        if (queued > 0) {
            strapi.log.info(
                `[email-outbox] queued=${queued} document=${document.id} event=${event}`
            );
        }
        return { queued };
    },

    /** Письма о просрочке: только если для события включён email-шаблон. */
    async queueOverdueNotifications(referenceDate: Date = new Date()) {
        if (!(await notificationsEnabled(strapi))) return { queued: 0, disabled: true };
        const templates = await findEmailTemplates(strapi, "document_overdue");
        if (templates.length === 0) return { queued: 0 };

        // Только свежие просрочки: включение шаблона не должно разослать
        // письма обо всех старых документах.
        const documents = await strapi.db.query(DOCUMENT_UID).findMany({
            where: {
                status: { $in: ["pending", "in_progress"] },
                archivedAt: { $null: true },
                signingDeadlineAt: {
                    $lt: referenceDate.toISOString(),
                    $gte: addSeconds(referenceDate, -24 * 60 * 60),
                },
            },
            populate: { creator: { select: USER_SELECT } },
            limit: 1000,
        });

        let queued = 0;
        for (const document of documents) {
            const active = new Set(getActiveSignerIds(document));
            if (active.size === 0) continue;
            const result = await this.enqueueDocumentEvent(document, "document_overdue", {
                occurrence: new Date(document.signingDeadlineAt).toISOString(),
                variables: {
                    signerName: document.signers
                        .filter((signer: any) => active.has(Number(signer?.userId)))
                        .map((signer: any) => signer.userName)
                        .filter(Boolean)
                        .join(", "),
                },
                templates,
            });
            queued += result.queued;
        }
        return { queued };
    },

    async queueDailyUnsignedReminders(referenceDate: Date = new Date()) {
        if (reminderSweepRunning) return { queued: 0, skipped: true };
        if (!envFlag(process.env.DOCUMENT_EMAIL_NOTIFICATIONS_ENABLED, true)) {
            return { queued: 0, disabled: true };
        }

        const settings = await strapi.db
            .query("api::platform-setting.platform-setting")
            .findOne({ orderBy: { createdAt: "asc" } });
        if (
            !settings?.unsignedReminderEnabled ||
            settings.emailNotifications === false
        ) {
            return { queued: 0, disabled: true };
        }

        const clock = getZonedClock(referenceDate);
        const configuredTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(
            String(settings.unsignedReminderTime || "")
        )
            ? String(settings.unsignedReminderTime)
            : "16:00";
        const weekdaysOnly = settings.unsignedReminderWeekdaysOnly !== false;
        const isWeekend = clock.weekday === "Sat" || clock.weekday === "Sun";

        if (weekdaysOnly && isWeekend) {
            lastReminderSweepKey = clock.dateKey;
            return { queued: 0, weekend: true };
        }
        if (clock.time < configuredTime) return { queued: 0, beforeSchedule: true };
        if (lastReminderSweepKey === clock.dateKey) {
            return { queued: 0, alreadyChecked: true };
        }

        reminderSweepRunning = true;
        try {
            const documents: any[] = [];
            const pageSize = 500;
            let offset = 0;
            while (true) {
                const page = await strapi.db
                    .query("api::document.document")
                    .findMany({
                        where: {
                            status: { $in: ["pending", "in_progress"] },
                            archivedAt: { $null: true },
                        },
                        select: [
                            "id",
                            "documentId",
                            "uid",
                            "title",
                            "status",
                            "signatureSequential",
                            "signers",
                            "signatureHistory",
                            "signingDeadlineAt",
                        ],
                        populate: {
                            creator: {
                                select: ["id", "username", "fullName", "email"],
                            },
                        },
                        orderBy: { id: "asc" },
                        offset,
                        limit: pageSize,
                    });
                documents.push(...page);
                if (page.length < pageSize) break;
                offset += pageSize;
            }

            const documentsByRecipient = new Map<number, any[]>();
            for (const document of documents) {
                for (const recipientUserId of getActiveSignerIds(document)) {
                    const recipientDocuments =
                        documentsByRecipient.get(recipientUserId) || [];
                    recipientDocuments.push(document);
                    documentsByRecipient.set(recipientUserId, recipientDocuments);
                }
            }

            const recipientIds = Array.from(documentsByRecipient.keys());
            const users: any[] = [];
            for (let index = 0; index < recipientIds.length; index += 500) {
                const userPage = await strapi.db
                    .query("plugin::users-permissions.user")
                    .findMany({
                        where: { id: { $in: recipientIds.slice(index, index + 500) } },
                        select: ["id", "username", "fullName", "email", "blocked"],
                    });
                users.push(...userPage);
            }

            let queued = 0;
            let recipients = 0;
            const nowIso = referenceDate.toISOString();
            for (const user of users) {
                if (!user?.email || user.blocked === true) continue;
                const userDocuments = documentsByRecipient.get(Number(user.id)) || [];
                if (userDocuments.length === 0) continue;

                const campaignKey = `unsigned_reminder_${clock.dateKey}_${user.id}`;
                const campaignRows = await strapi.db.query(UID).findMany({
                    where: { batchKey: campaignKey },
                    select: ["id", "status"],
                    limit: 1000,
                });
                if (
                    campaignRows.some((row: any) =>
                        ["processing", "sent", "failed"].includes(row.status)
                    )
                ) {
                    continue;
                }

                let userQueued = 0;
                for (const document of userDocuments) {
                    const dedupKey = `unsigned_reminder:${clock.dateKey}:${document.id}:${user.id}`;
                    try {
                        await strapi.db.query(UID).create({
                            data: {
                                dedupKey,
                                recipientUserId: user.id,
                                recipientEmail: String(user.email).trim().toLowerCase(),
                                recipientName:
                                    user.fullName || user.username || user.email,
                                documentNumericId: document.id,
                                documentDocumentId: document.documentId || null,
                                documentUid: document.uid || null,
                                documentTitle:
                                    document.title || "Документ без названия",
                                documentDeadlineAt:
                                    document.signingDeadlineAt || null,
                                creatorName:
                                    document.creator?.fullName ||
                                    document.creator?.username ||
                                    document.creator?.email ||
                                    null,
                                event: "unsigned_reminder",
                                cause: "daily_reminder",
                                batchKey: campaignKey,
                                batchClosed: true,
                                status: "pending",
                                availableAt: nowIso,
                                attempts: 0,
                            },
                        });
                        queued++;
                        userQueued++;
                    } catch (error) {
                        const existing = await strapi.db.query(UID).findOne({
                            where: { dedupKey },
                            select: ["id"],
                        });
                        if (!existing) throw error;
                    }
                }
                if (userQueued > 0) recipients++;
            }

            lastReminderSweepKey = clock.dateKey;
            if (queued > 0) {
                strapi.log.info(
                    `[email-reminder] queued=${queued} recipients=${recipients} date=${clock.dateKey} time=${configuredTime} tz=${getTimeZone()}`
                );
            }
            return { queued, recipients, date: clock.dateKey };
        } finally {
            reminderSweepRunning = false;
        }
    },

    async completeBatch(batchKeyValue: any, ownerUserId: number) {
        const batchKey = normalizeBatchKey(batchKeyValue);
        if (!batchKey || !Number.isFinite(Number(ownerUserId))) {
            return { completed: 0 };
        }

        const where = {
            batchKey,
            batchOwnerUserId: Number(ownerUserId),
            status: "pending",
        };
        // Задержка из шаблона действует и для массового создания.
        const templates = await findEmailTemplates(strapi, "document_assigned");
        const delayed = templates.filter((item) => Number(item.sendDelayMinutes) > 0);
        for (const template of delayed) {
            await strapi.db.query(UID).updateMany({
                where: { ...where, batchClosed: false, templateCode: template.code },
                data: {
                    batchClosed: true,
                    availableAt: addMinutes(
                        new Date(),
                        Number(template.sendDelayMinutes)
                    ),
                },
            });
        }
        const result = await strapi.db.query(UID).updateMany({
            where: { ...where, batchClosed: false },
            data: {
                batchClosed: true,
                availableAt: addSeconds(new Date(), 5),
            },
        });
        return { completed: Number(result?.count || 0) };
    },

    /** Оставляет в письме только то, что ещё актуально на момент отправки. */
    async dropOutdatedRows(rows: any[], templateMissing: boolean) {
        const documentIds = Array.from(
            new Set(rows.map((row) => Number(row.documentNumericId)))
        );
        const documents = await strapi.db.query(DOCUMENT_UID).findMany({
            where: { id: { $in: documentIds } },
            select: ["id", "status", "archivedAt", "signatureSequential", "signers"],
        });
        const documentById = new Map<number, any>(
            documents.map((document: any) => [Number(document.id), document])
        );
        const [user] = await findUsers(
            strapi,
            [Number(rows[0].recipientUserId)].filter((id) => id > 0)
        );
        const recipientGone =
            Number(rows[0].recipientUserId) > 0 && !toRecipient(user, "other");

        const relevant = recipientGone
            ? []
            : uniqueNotificationRows(
                  rows.filter(
                      (row) =>
                          isNotificationRelevant(
                              row,
                              documentById.get(Number(row.documentNumericId))
                          ) &&
                          (!templateMissing || hasDefaultText(row))
                  )
              );
        const relevantIds = new Set(relevant.map((row) => row.id));
        const outdatedIds = rows
            .map((row) => row.id)
            .filter((id) => !relevantIds.has(id));
        if (outdatedIds.length > 0) {
            await strapi.db.query(UID).updateMany({
                where: { id: { $in: outdatedIds } },
                data: { status: "skipped", lockToken: null, lockedAt: null },
            });
            strapi.log.info(
                `[email-outbox] skipped=${outdatedIds.length} event=${rows[0].event} recipient=${rows[0].recipientUserId}`
            );
        }
        return relevant;
    },

    async scheduleRepeats(rows: any[], template: any) {
        for (const row of rows) {
            const repeat = Number(row.context?.repeat || 0);
            if (!shouldRepeat(template, row.event, repeat)) continue;
            const { id, createdAt, updatedAt, ...rest } = row;
            await createOutboxRow(strapi, {
                ...rest,
                dedupKey: buildDedupKey(row.event, [row.dedupKey, "repeat"]),
                documentId: undefined,
                context: { ...row.context, repeat: repeat + 1 },
                status: "pending",
                batchKey: null,
                batchOwnerUserId: null,
                batchClosed: true,
                availableAt: addMinutes(
                    new Date(),
                    Number(template.repeatEveryHours) * 60
                ),
                attempts: 0,
                lockToken: null,
                lockedAt: null,
                sentAt: null,
                lastError: null,
            });
        }
    },

    async processPending() {
        if (processorRunning) return { processed: 0, skipped: true };
        processorRunning = true;
        let processed = 0;

        try {
            if (!(await notificationsEnabled(strapi))) {
                return { processed: 0, disabled: true };
            }
            await cleanupOldRows(strapi);

            const now = new Date();
            const nowIso = now.toISOString();
            const staleLock = new Date(now.getTime() - 10 * 60 * 1000).toISOString();
            await strapi.db.query(UID).updateMany({
                where: { status: "processing", lockedAt: { $lt: staleLock } },
                data: {
                    status: "pending",
                    lockToken: null,
                    lockedAt: null,
                    availableAt: nowIso,
                },
            });

            const dueRows = await strapi.db.query(UID).findMany({
                where: { status: "pending", availableAt: { $lte: nowIso } },
                select: ["recipientEmail", "event", "templateCode"],
                orderBy: { availableAt: "asc" },
                limit: 1000,
            });
            const groups = Array.from(
                new Map<string, any>(
                    dueRows.map((row: any) => [
                        JSON.stringify([row.recipientEmail, row.event, row.templateCode]),
                        row,
                    ])
                ).values()
            );

            for (const { recipientEmail, event, templateCode } of groups) {
                const pendingRows = await strapi.db.query(UID).findMany({
                    where: {
                        status: "pending",
                        recipientEmail,
                        event,
                        templateCode: templateCode ?? { $null: true },
                    },
                    orderBy: { createdAt: "asc" },
                    limit: 1000,
                });
                if (pendingRows.length === 0) continue;

                // Ждём только соседние события. Повтор через сутки или письмо с
                // задержкой не должны удерживать уже готовые.
                const debounceUntil = now.getTime() + getDigestWindowSeconds() * 1000;
                const hasDebouncingRows = pendingRows.some((row: any) => {
                    const availableAt = new Date(row.availableAt).getTime();
                    return (
                        availableAt > now.getTime() &&
                        availableAt <= debounceUntil &&
                        !row.context?.repeat &&
                        (!row.batchKey || row.batchClosed)
                    );
                });
                if (hasDebouncingRows) continue;

                // Незакрытые массовые операции другого автора не должны
                // задерживать уже готовый digest и не должны попасть в него
                // раньше completeBatch/max-wait.
                const readyRows = pendingRows.filter(
                    (row: any) =>
                        new Date(row.availableAt).getTime() <= now.getTime()
                );
                if (readyRows.length === 0) continue;

                const rowIds = readyRows.map((row: any) => row.id);
                const lockToken = randomUUID();
                const lockResult = await strapi.db.query(UID).updateMany({
                    where: { id: { $in: rowIds }, status: "pending" },
                    data: { status: "processing", lockToken, lockedAt: nowIso },
                });
                if (Number(lockResult?.count || 0) === 0) continue;

                const claimedRows = await strapi.db.query(UID).findMany({
                    where: { status: "processing", lockToken },
                    orderBy: { createdAt: "asc" },
                    limit: 1000,
                });
                if (claimedRows.length === 0) continue;
                let lockedRows = claimedRows;
                const recipientUserId = Number(claimedRows[0].recipientUserId);

                try {
                    const emailService = strapi.plugin("email")?.service("email");
                    if (!emailService) throw new Error("Email service is not configured");
                    const template = templateCode
                        ? await strapi.db.query(TEMPLATE_UID).findOne({
                              where: { code: templateCode, channel: "email", enabled: true },
                          })
                        : null;
                    lockedRows = await this.dropOutdatedRows(
                        claimedRows,
                        Boolean(templateCode && !template)
                    );
                    if (lockedRows.length === 0) continue;

                    await emailService.send({
                        to: recipientEmail,
                        ...buildMessage(event, lockedRows, template),
                    });
                    await strapi.db.query(UID).updateMany({
                        where: { lockToken },
                        data: {
                            status: "sent",
                            sentAt: new Date().toISOString(),
                            lockToken: null,
                            lockedAt: null,
                            lastError: null,
                        },
                    });
                    processed += lockedRows.length;
                    if (template) await this.scheduleRepeats(lockedRows, template);
                    strapi.log.info(
                        `[email-outbox] sent event=${event} recipient=${recipientUserId} documents=${lockedRows.length}`
                    );
                } catch (error: any) {
                    const errorMessage = String(error?.message || error || "Unknown error").slice(
                        0,
                        2000
                    );
                    for (const row of lockedRows) {
                        const attempts = Number(row.attempts || 0) + 1;
                        const failed = attempts >= getMaxAttempts();
                        const retryMinutes = Math.min(60, 5 * 2 ** (attempts - 1));
                        await strapi.db.query(UID).update({
                            where: { id: row.id, lockToken },
                            data: {
                                status: failed ? "failed" : "pending",
                                attempts,
                                availableAt: failed
                                    ? row.availableAt
                                    : addMinutes(new Date(), retryMinutes),
                                lockToken: null,
                                lockedAt: null,
                                lastError: errorMessage,
                            },
                        });
                    }
                    strapi.log.error(
                        `[email-outbox] send failed event=${event} recipient=${recipientUserId} attempts=${Number(lockedRows[0]?.attempts || 0) + 1}: ${errorMessage}`
                    );
                }
            }

            return { processed };
        } finally {
            processorRunning = false;
        }
    },
}));
