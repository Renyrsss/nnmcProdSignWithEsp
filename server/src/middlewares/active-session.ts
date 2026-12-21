import { isActiveUserSession } from "../utils/session";

/**
 * Отзыв сессии действует на все маршруты API, включая стандартные маршруты
 * Strapi (/users, /upload, справочники).
 */
export default (_config: any, { strapi }: { strapi: any }) =>
    async (ctx: any, next: () => Promise<any>) => {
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
                select: ["id", "blocked", "forcedLogoutAt", "sessionVersion"],
            });
        if (user && !isActiveUserSession(ctx, user)) {
            return ctx.unauthorized("Сессия завершена администратором");
        }
        return next();
    };
