/** Проверка, что JWT не отозван принудительным выходом или сменой пароля. */

const getBearerToken = (ctx: any) => {
    const header = String(ctx.request.headers.authorization || "");
    const match = header.match(/^Bearer\s+(.+)$/i);
    return match?.[1] || "";
};

const decodeJwtPayload = (token: string) => {
    try {
        const payload = token.split(".")[1];
        if (!payload) return null;
        return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    } catch {
        return null;
    }
};

const getJwtIssuedAtMs = (ctx: any) => {
    const payload = decodeJwtPayload(getBearerToken(ctx));
    const iat = Number(payload?.iat);
    return Number.isFinite(iat) ? iat * 1000 : null;
};

const getClientSessionVersion = (ctx: any) => {
    const raw =
        ctx.request.headers["x-session-version"] ||
        ctx.request.body?.sessionVersion ||
        ctx.query?.sessionVersion;
    const value = Array.isArray(raw) ? raw[0] : raw;
    const parsed = Number.parseInt(String(value || ""), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

export const isActiveUserSession = (ctx: any, user: any) => {
    if (!user || user.blocked) return false;

    const forcedLogoutMs = user.forcedLogoutAt
        ? new Date(user.forcedLogoutAt).getTime()
        : 0;
    const tokenIssuedAtMs = getJwtIssuedAtMs(ctx);
    if (
        forcedLogoutMs &&
        (!tokenIssuedAtMs || tokenIssuedAtMs < forcedLogoutMs)
    ) {
        return false;
    }

    const clientVersion = getClientSessionVersion(ctx);
    return !clientVersion || clientVersion >= Number(user.sessionVersion || 1);
};
