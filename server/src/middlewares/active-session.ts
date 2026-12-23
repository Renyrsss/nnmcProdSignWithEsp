import {
    isAllowedWithExpiredPassword,
    isPasswordExpired,
} from "../utils/password-expiry";
import { isActiveUserSession } from "../utils/session";

const POLICY_TTL_MS = 10_000;

/**
 * Отзыв сессии и срок действия пароля проверяются на всех маршрутах API,
 * включая стандартные маршруты Strapi (/users, /upload, справочники).
 */
export default (_config: any, { strapi }: { strapi: any }) => {
    let rotateDays: any = null;
    let policyLoadedAt = 0;

    const getRotateDays = async () => {
        if (Date.now() - policyLoadedAt > POLICY_TTL_MS) {
            const settings = await strapi.db
                .query("api::security-setting.security-setting")
                .findOne({ orderBy: { createdAt: "asc" } });
            rotateDays = settings?.passwordPolicy?.rotateDays ?? null;
            policyLoadedAt = Date.now();
        }
        return rotateDays;
    };

    return async (ctx: any, next: () => Promise<any>) => {
        if (
            !ctx.request.headers.authorization ||
            !ctx.path.startsWith("/api/") ||
            ctx.path.startsWith("/api/auth/")
        ) {
            return next();
        }

        let userId: any;
        try {
            const token = await strapi
                .plugin("users-permissions")
                .service("jwt")
                .getToken(ctx);
            userId = token?.id;
        } catch {
            // Чужой или просроченный токен отклонит штатная авторизация Strapi.
            return next();
        }
        if (userId === undefined || userId === null) return next();

        const user = await strapi.db
            .query("plugin::users-permissions.user")
            .findOne({
                where: { id: userId },
                select: [
                    "id",
                    "blocked",
                    "forcedLogoutAt",
                    "sessionVersion",
                    "passwordChangedAt",
                ],
            });
        if (user && !isActiveUserSession(ctx, user)) {
            return ctx.unauthorized("Сессия завершена администратором");
        }
        if (
            user &&
            !isAllowedWithExpiredPassword(ctx.path) &&
            isPasswordExpired(user, await getRotateDays())
        ) {
            return ctx.forbidden(
                "Срок действия пароля истёк. Смените пароль в профиле.",
                { code: "PASSWORD_EXPIRED" }
            );
        }
        return next();
    };
};
