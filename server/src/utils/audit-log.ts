import { getRequestIp } from "./request-ip";

const displayName = (user: any) =>
    user
        ? user.fullName || user.username || user.email || String(user.id)
        : null;

/** Запись в журнал. Сбой журнала не должен ломать основное действие. */
export const createAuditLog = async (
    strapi: any,
    ctx: any,
    event: string,
    params: {
        document?: any;
        actor?: any;
        targetUser?: any;
        metadata?: Record<string, any>;
    } = {}
) => {
    try {
        const actor = params.actor || ctx.state.user || null;
        const document = params.document || null;
        const targetUser = params.targetUser || null;

        await strapi.db.query("api::audit-log.audit-log").create({
            data: {
                event,
                entityType: document ? "document" : "system",
                entityId: document?.id || null,
                entityUid: document?.uid || document?.documentId || null,
                document: document?.id || null,
                actor: actor?.id || null,
                actorName: displayName(actor),
                targetUser: targetUser?.id || null,
                targetUserName: displayName(targetUser),
                ip: getRequestIp(ctx),
                userAgent: String(ctx.request.headers["user-agent"] || ""),
                metadata: params.metadata || {},
            },
        });
    } catch (error) {
        strapi.log.warn(`[audit-log] событие ${event} не записано: ${error}`);
    }
};
