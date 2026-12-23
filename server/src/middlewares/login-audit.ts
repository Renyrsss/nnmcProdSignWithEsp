import { createAuditLog } from "../utils/audit-log";
import { getRequestIp } from "../utils/request-ip";

const LOGIN_PATH = "/api/auth/local";
const WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_THRESHOLD = 5;
const AUDIT_UID = "api::audit-log.audit-log";
const USER_UID = "plugin::users-permissions.user";

const findUserByIdentifier = async (strapi: any, identifier: string) => {
    if (!identifier) return null;
    return strapi.db.query(USER_UID).findOne({
        where: {
            $or: [{ email: identifier.toLowerCase() }, { username: identifier }],
        },
        select: ["id", "username", "fullName", "email"],
    });
};

const getFailureReason = (user: any, message: string) => {
    if (!user) return "Неизвестный логин";
    if (/blocked/i.test(message)) return "Учётная запись заблокирована";
    if (/not confirmed/i.test(message)) return "Email не подтверждён";
    return "Неверный пароль";
};

/**
 * Порог риска: столько неудачных входов за 15 минут в одну учётную запись
 * (или с одного адреса под несуществующими логинами) дают событие риска.
 */
const reportSuspiciousLogins = async (strapi: any, ctx: any, user: any) => {
    const settings = await strapi.db
        .query("api::security-setting.security-setting")
        .findOne({ orderBy: { createdAt: "asc" } });
    const threshold =
        Number(settings?.suspiciousActivityThreshold) || DEFAULT_THRESHOLD;

    const createdAt = { $gte: new Date(Date.now() - WINDOW_MS) };
    const subject = user
        ? { targetUser: { id: user.id } }
        : { targetUser: { id: { $null: true } }, ip: getRequestIp(ctx) };

    const failures = await strapi.db.query(AUDIT_UID).count({
        where: { event: "user_login_failed", createdAt, ...subject },
    });
    if (failures < threshold) return;

    // Один эпизод — одна запись, а не по записи на каждую попытку.
    const alreadyReported = await strapi.db.query(AUDIT_UID).findOne({
        where: { event: "security_suspicious_action", createdAt, ...subject },
        select: ["id"],
    });
    if (alreadyReported) return;

    await createAuditLog(strapi, ctx, "security_suspicious_action", {
        targetUser: user,
        metadata: {
            reason: "login_failures",
            failures,
            threshold,
            windowMinutes: WINDOW_MS / 60000,
        },
    });
    strapi.log.warn(
        `[security] неудачных входов: ${failures}, порог ${threshold}, user=${user?.id || "unknown"}`
    );
};

/** Пишет входы и неудачные попытки в журнал аудита. */
export default (_config: any, { strapi }: { strapi: any }) =>
    async (ctx: any, next: () => Promise<any>) => {
        if (ctx.method !== "POST" || ctx.path !== LOGIN_PATH) return next();

        const recordFailure = async (message: string) => {
            try {
                const identifier = String(ctx.request.body?.identifier || "").trim();
                const user = await findUserByIdentifier(strapi, identifier);
                await createAuditLog(strapi, ctx, "user_login_failed", {
                    targetUser: user,
                    metadata: {
                        // Введённый логин не пишем: в это поле по ошибке
                        // нередко попадает пароль.
                        reason: getFailureReason(user, message),
                    },
                });
                await reportSuspiciousLogins(strapi, ctx, user);
            } catch (error) {
                strapi.log.warn(`[security] вход не записан в журнал: ${error}`);
            }
        };

        try {
            await next();
        } catch (error: any) {
            if (["ValidationError", "ApplicationError"].includes(error?.name)) {
                await recordFailure(error.message);
            }
            throw error;
        }

        if (ctx.status === 200 && ctx.body?.jwt) {
            await createAuditLog(strapi, ctx, "user_login", {
                actor: ctx.body.user,
                targetUser: ctx.body.user,
            });
        } else if (ctx.status === 400) {
            await recordFailure(ctx.body?.error?.message || "");
        }
    };
